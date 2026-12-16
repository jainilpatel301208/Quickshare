import React, { useState, useEffect, useCallback, useRef } from 'react';
import { 
  Search, 
  Download, 
  File,
  AlertCircle,
  Loader2,
  Flame,
  Radio
} from 'lucide-react';
import { formatBytes, formatExpiry } from '../utils/formatters';
import { getClientTransfer, deleteClientTransfer } from '../utils/clientStorage';
import { startP2PDownload } from '../utils/p2pTransfer';

export default function ReceiveSection({ initialCode = '', showToast }) {
  const [code, setCode] = useState(initialCode);
  const [fileData, setFileData] = useState(null);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [isDownloading, setIsDownloading] = useState(false);
  const [p2pProgress, setP2pProgress] = useState(null);
  const p2pCancelRef = useRef(null);

  useEffect(() => () => {
    p2pCancelRef.current?.cancel?.();
  }, []);

  const lookupFile = useCallback(async (codeToLookup) => {
    const trimmed = (codeToLookup ?? '').trim();
    if (!trimmed) {
      showToast('Please enter a 6-digit code or file ID.', 'error');
      return;
    }

    setIsLoading(true);
    setErrorMessage('');
    setFileData(null);

    try {
      const res = await fetch(`/api/files/${trimmed}`);
      if (res.ok) {
        const data = await res.json();
        setFileData(data);
        setIsLoading(false);
        return;
      }
    } catch {
      // Backend unreachable; fall through to client storage
    }

    // Check clientStorage (and verify expiry)
    try {
      const clientFile = await getClientTransfer(trimmed);
      if (clientFile) {
        if (clientFile.expiresAt && new Date(clientFile.expiresAt).getTime() < Date.now()) {
          await deleteClientTransfer(clientFile.id);
          setErrorMessage('This file transfer has expired.');
          showToast('File transfer expired', 'error');
        } else {
          setFileData(clientFile);
        }
        setIsLoading(false);
        return;
      }
    } catch {
      // IndexedDB unavailable
    }

    setErrorMessage('File not found or link has expired.');
    showToast('File not found', 'error');
    setIsLoading(false);
  }, [showToast]);

  useEffect(() => {
    if (initialCode) {
      setCode(initialCode);
      lookupFile(initialCode);
    }
  }, [initialCode, lookupFile]);

  const handleDownload = async () => {
    if (!fileData) return;

    if (fileData.isP2P) {
      setIsDownloading(true);
      setErrorMessage('');
      setP2pProgress({ received: 0, total: fileData.size, percent: 0, speedBps: 0 });
      try {
        p2pCancelRef.current = await startP2PDownload({
          idOrCode: fileData.transferId || fileData.id,
          originalName: fileData.originalName,
          size: fileData.size,
          mimeType: fileData.mimeType,
          onProgress: (progress) => setP2pProgress(progress),
          onComplete: () => {
            setIsDownloading(false);
            showToast(`Downloaded "${fileData.originalName}"!`, 'success');
          },
          onError: (msg) => {
            setIsDownloading(false);
            setErrorMessage(msg);
            showToast(msg, 'error');
          },
        });
      } catch (err) {
        setIsDownloading(false);
        setErrorMessage(err.message || 'Unable to receive P2P transfer.');
      }
      return;
    }

    showToast(`Downloading "${fileData.originalName}"...`, 'success');

    if (fileData.blob) {
      const url = URL.createObjectURL(fileData.blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileData.originalName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } else {
      const downloadId = fileData.transferId || fileData.id;
      const downloadUrl = `/api/download/${downloadId}`;
      window.location.href = downloadUrl;
    }

    if (fileData.burnAfterDownload) {
      if (fileData.isClientMode) {
        deleteClientTransfer(fileData.id);
      }
      setTimeout(() => {
        setFileData(null);
        setErrorMessage('This file was set to burn after 1 download and has been destroyed.');
      }, 3000);
    }
  };

  return (
    <div className="glass-card receive-box" id="receive-card">
      <div style={{ textAlign: 'center', marginBottom: '1.5rem' }}>
        <h3 style={{ fontSize: '1.6rem', fontWeight: 800, marginBottom: '0.4rem', color: '#000000' }}>
          Receive a File
        </h3>
        <p style={{ color: 'var(--text-muted)', fontSize: '0.92rem', fontWeight: 500 }}>
          Enter the 6-digit Quick Code or paste a Transfer ID.
        </p>
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          lookupFile(code);
        }}
        style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}
      >
        <div style={{ position: 'relative' }}>
          <input
            type="text"
            className="code-input-large"
            placeholder="e.g. 748291"
            maxLength={36}
            value={code}
            onChange={(e) => setCode(e.target.value)}
            id="receive-code-input"
            autoFocus
          />
        </div>

        <button
          type="submit"
          className="btn-upload-primary"
          disabled={isLoading || !code.trim()}
          id="fetch-file-btn"
          style={{ width: '100%', padding: '0.95rem' }}
        >
          {isLoading ? (
            <>
              <Loader2 size={18} className="animate-spin" color="#ffffff" />
              <span>Searching for File...</span>
            </>
          ) : (
            <>
              <Search size={18} color="#ffffff" />
              <span>Find File</span>
            </>
          )}
        </button>
      </form>

      {/* Error State */}
      {errorMessage && (
        <div 
          style={{ 
            marginTop: '1.5rem', 
            padding: '1rem', 
            background: '#000000', 
            borderRadius: '10px',
            display: 'flex',
            alignItems: 'center',
            gap: '0.75rem',
            color: '#ffffff',
            fontSize: '0.9rem',
            fontWeight: 600
          }}
          id="receive-error-box"
        >
          <AlertCircle size={20} color="#ffffff" style={{ flexShrink: 0 }} />
          <span>{errorMessage}</span>
        </div>
      )}

      {/* File Found Preview */}
      {fileData && (
        <div 
          style={{ 
            marginTop: '1.75rem', 
            padding: '1.5rem', 
            background: '#fafafa', 
            border: '2px solid #000000', 
            borderRadius: '14px' 
          }}
          id="file-preview-card"
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', marginBottom: '1.25rem' }}>
            <div 
              style={{ 
                width: 48, 
                height: 48, 
                borderRadius: '10px', 
                background: '#000000', 
                color: '#ffffff',
                display: 'flex', 
                alignItems: 'center', 
                justifyContent: 'center' 
              }}
            >
              <File size={26} color="#ffffff" />
            </div>
            <div style={{ minWidth: 0, flex: 1 }}>
              <h4 style={{ fontSize: '1.15rem', fontWeight: 800, color: '#000000', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {fileData.originalName}
              </h4>
              <p style={{ color: 'var(--text-muted)', fontSize: '0.82rem', marginTop: '0.2rem', fontWeight: 600 }}>
                {formatBytes(fileData.size)} &bull; {fileData.mimeType || 'Document'}
              </p>
            </div>
          </div>

          <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap', marginBottom: '1.5rem' }}>
            <span className="chip chip-code">Code: {fileData.shortCode}</span>
            {fileData.isP2P ? (
              <span className="chip chip-expiry">
                <Radio size={12} color="#000000" /> Direct P2P (Live)
              </span>
            ) : (
              fileData.expiresAt && <span className="chip chip-expiry">{formatExpiry(fileData.expiresAt)}</span>
            )}
            {fileData.burnAfterDownload && (
              <span className="chip chip-burn">
                <Flame size={12} color="#ffffff" /> 1-time download
              </span>
            )}
            <span className="chip chip-downloads">Downloads: {fileData.downloadCount}</span>
          </div>

          {fileData.isP2P && isDownloading && p2pProgress && (
            <div className="progress-container" style={{ marginBottom: '1rem', marginTop: 0 }}>
              <div className="progress-header">
                <span>
                  Receiving ({formatBytes(p2pProgress.received)} / {formatBytes(p2pProgress.total)})
                  {p2pProgress.speedBps > 0 ? ` • ${formatBytes(p2pProgress.speedBps)}/s` : ''}
                </span>
                <span>{p2pProgress.percent}%</span>
              </div>
              <div className="progress-track">
                <div className="progress-fill" style={{ width: `${p2pProgress.percent}%` }} />
              </div>
            </div>
          )}

          <button
            type="button"
            className="btn-upload-primary"
            onClick={handleDownload}
            disabled={isDownloading}
            id="download-file-btn"
          >
            {isDownloading ? (
              <>
                <Loader2 size={18} className="animate-spin" color="#ffffff" />
                <span>Receiving ({p2pProgress?.percent || 0}%)...</span>
              </>
            ) : (
              <>
                <Download size={18} color="#ffffff" />
                <span>Download File Now</span>
              </>
            )}
          </button>
        </div>
      )}
    </div>
  );
}
