import React, { useState, useRef } from 'react';
import { 
  CloudUpload, 
  FolderUp,
  File, 
  FileText, 
  Image as ImageIcon, 
  Film, 
  Music, 
  Archive, 
  Code, 
  X, 
  Clock, 
  Flame, 
  ArrowUpRight,
  AlertCircle,
  Loader2,
  Zap,
  Globe,
  Radio
} from 'lucide-react';
import { formatBytes, getFileCategory, computeExpiryIso } from '../utils/formatters';
import { saveClientTransfer } from '../utils/clientStorage';
import { startP2PSenderSession } from '../utils/p2pTransfer';

const CHUNK_THRESHOLD_BYTES = 20 * 1024 * 1024; // 20 MB
const CHUNK_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB per chunk (safe for cloud proxies like Render)
const OFFLINE_MAX_BYTES = 250 * 1024 * 1024; // 250 MB safety cap for browser IndexedDB fallback

export default function UploadSection({ onUploadSuccess, showToast, onP2PBind, onP2PUpdate }) {
  const [transferMode, setTransferMode] = useState('cloud'); // 'cloud' | 'p2p'
  const [isDragOver, setIsDragOver] = useState(false);
  const [selectedFile, setSelectedFile] = useState(null);
  const [expiry, setExpiry] = useState('24h');
  const [burnAfterDownload, setBurnAfterDownload] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadStatusText, setUploadStatusText] = useState('Uploading to server...');
  const [uploadStats, setUploadStats] = useState({ loaded: 0, total: 0, percent: 0 });
  const [uploadError, setUploadError] = useState('');
  const fileInputRef = useRef(null);

  const handleDragOver = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(true);
  };

  const handleDragLeave = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);
  };

  const handleDrop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);

    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      processFile(e.dataTransfer.files[0]);
    }
  };

  const handleFileInputChange = (e) => {
    if (e.target.files && e.target.files.length > 0) {
      processFile(e.target.files[0]);
    }
  };

  const processFile = (file) => {
    setUploadError('');
    setSelectedFile(file);
    showToast(`Selected "${file.name}" (${formatBytes(file.size)})`, 'info');
  };

  const removeFile = () => {
    setSelectedFile(null);
    setUploadError('');
    setUploadStats({ loaded: 0, total: 0, percent: 0 });
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const finishUploadSuccess = (record, toastMsg) => {
    setUploadProgress(100);
    setTimeout(() => {
      setIsUploading(false);
      setUploadProgress(0);
      setUploadStatusText('Uploading to server...');
      setSelectedFile(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
      onUploadSuccess([record]);
      if (toastMsg) showToast(toastMsg, 'success');
    }, 250);
  };

  const failUpload = (message) => {
    setIsUploading(false);
    setUploadProgress(0);
    setUploadStatusText('Uploading to server...');
    setUploadError(message);
    showToast(message, 'error');
  };

  const checkBackendReachable = async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    try {
      const res = await fetch('/api/health', { signal: controller.signal });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  };

  const performClientUpload = async (file) => {
    if (file.size > OFFLINE_MAX_BYTES) {
      failUpload(
        `File (${formatBytes(file.size)}) is too large for browser-only Client Mode. Start the QuickShare backend server to upload 5GB+ files.`
      );
      return;
    }

    try {
      setUploadStatusText('Saving to browser storage...');
      for (let p = 25; p <= 90; p += 25) {
        setUploadProgress(p);
        await new Promise((r) => setTimeout(r, 60));
      }

      const transferId = 't-' + Math.random().toString(36).substring(2, 9) + '-' + Date.now().toString(36);
      const shortCode = Math.floor(100000 + Math.random() * 900000).toString();
      const expiresAt = computeExpiryIso(expiry);

      const record = {
        transferId,
        id: transferId,
        shortCode,
        originalName: file.name,
        mimeType: file.type || 'application/octet-stream',
        size: file.size,
        uploadedAt: new Date().toISOString(),
        expiresAt,
        burnAfterDownload: burnAfterDownload === true,
        downloadCount: 0,
        isClientMode: true,
      };

      const saved = await saveClientTransfer(record, file);
      if (!saved) {
        throw new Error('Browser offline storage limit reached. Run the backend server for large transfers.');
      }

      finishUploadSuccess(record, 'File stored and share link generated!');
    } catch (err) {
      failUpload(err.message || 'Offline upload failed. Please ensure the QuickShare backend server is running.');
    }
  };

  const uploadSingleRequest = (file) =>
    new Promise((resolve, reject) => {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('expiry', expiry);
      formData.append('burnAfterDownload', burnAfterDownload);

      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/upload');

      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) {
          const percent = Math.min(99, Math.round((event.loaded / event.total) * 100));
          setUploadProgress(percent);
          setUploadStats({ loaded: event.loaded, total: event.total, percent });
        }
      };

      xhr.onload = () => {
        let data = {};
        try {
          data = JSON.parse(xhr.responseText || '{}');
        } catch {
          data = {};
        }

        if (xhr.status >= 200 && xhr.status < 300) {
          const fileResult = data.file || (data.files && data.files[0]);
          if (fileResult) {
            resolve(fileResult);
          } else {
            reject(new Error('Server returned an unexpected upload response.'));
          }
        } else {
          reject(new Error(data.error || `Upload failed with server status ${xhr.status}.`));
        }
      };

      xhr.onerror = () => {
        reject(new Error('Network connection interrupted while uploading to the server.'));
      };

      xhr.send(formData);
    });

  const uploadChunkWithProgress = (uploadId, chunkIndex, chunkBlob, baseLoaded, totalSize) =>
    new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/upload/chunk');
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.setRequestHeader('x-upload-id', uploadId);
      xhr.setRequestHeader('x-chunk-index', String(chunkIndex));

      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) {
          const loaded = Math.min(totalSize, baseLoaded + event.loaded);
          const percent = Math.min(99, Math.round((loaded / totalSize) * 100));
          setUploadProgress(percent);
          setUploadStats({ loaded, total: totalSize, percent });
        }
      };

      xhr.onload = () => {
        let data = {};
        try {
          data = JSON.parse(xhr.responseText || '{}');
        } catch {
          data = {};
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(data);
        } else {
          reject(new Error(data.error || `Chunk ${chunkIndex + 1} failed (HTTP ${xhr.status}).`));
        }
      };

      xhr.onerror = () => {
        reject(new Error(`Network error while sending chunk ${chunkIndex + 1}.`));
      };

      xhr.send(chunkBlob);
    });

  const uploadChunked = async (file) => {
    const totalChunks = Math.max(1, Math.ceil(file.size / CHUNK_SIZE_BYTES));
    setUploadStatusText(`Initializing upload (${totalChunks} chunks)...`);

    const initRes = await fetch('/api/upload/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        originalName: file.name,
        mimeType: file.type || 'application/octet-stream',
        totalSize: file.size,
        totalChunks,
        expiry,
        burnAfterDownload,
      }),
    });

    const initData = await initRes.json().catch(() => ({}));
    if (!initRes.ok || !initData.uploadId) {
      throw new Error(initData.error || `Failed to initialize upload (HTTP ${initRes.status}).`);
    }

    const { uploadId } = initData;

    try {
      for (let i = 0; i < totalChunks; i++) {
        const start = i * CHUNK_SIZE_BYTES;
        const end = Math.min(file.size, start + CHUNK_SIZE_BYTES);
        const chunk = file.slice(start, end);

        setUploadStatusText(`Uploading chunk ${i + 1} of ${totalChunks}...`);
        await uploadChunkWithProgress(uploadId, i, chunk, start, file.size);
      }

      setUploadStatusText('Finalizing file on server...');
      const completeRes = await fetch('/api/upload/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uploadId }),
      });

      const completeData = await completeRes.json().catch(() => ({}));
      const fileResult = completeData.file || (completeData.files && completeData.files[0]);
      if (!completeRes.ok || !fileResult) {
        throw new Error(completeData.error || `Failed to finalize upload (HTTP ${completeRes.status}).`);
      }

      return fileResult;
    } catch (err) {
      // Best-effort cleanup of incomplete upload session on server
      fetch(`/api/upload/${encodeURIComponent(uploadId)}`, { method: 'DELETE' }).catch(() => {});
      throw err;
    }
  };

  const handleUpload = async () => {
    if (!selectedFile) {
      showToast('Please select a file to upload.', 'error');
      return;
    }

    setIsUploading(true);
    setUploadError('');
    setUploadProgress(1);
    setUploadStatusText('Connecting to server...');
    setUploadStats({ loaded: 0, total: selectedFile.size, percent: 1 });

    const backendOnline = await checkBackendReachable();

    if (transferMode === 'p2p') {
      if (!backendOnline) {
        failUpload('Direct P2P signaling requires the QuickShare backend server (offline in static Client Mode).');
        return;
      }

      try {
        setUploadStatusText('Creating live P2P share room...');
        setUploadProgress(50);
        const session = await startP2PSenderSession({
          file: selectedFile,
          onStatusChange: (status, message) => {
            onP2PUpdate?.({ status, message, error: '' });
          },
          onProgress: (progress) => {
            onP2PUpdate?.({ progress });
          },
          onPeerComplete: () => {
            showToast('Direct P2P file delivery finished!', 'success');
          },
          onError: (message) => {
            onP2PUpdate?.({ error: message });
            showToast(message, 'error');
          },
        });

        onP2PBind?.(session.stop, {
          transferId: session.transferId,
          status: 'waiting',
          message: 'Waiting for receiver to connect...',
          progress: { sent: 0, total: selectedFile.size, percent: 0, speedBps: 0 },
          error: '',
        });

        finishUploadSuccess(
          {
            transferId: session.transferId,
            id: session.transferId,
            shortCode: session.shortCode,
            originalName: session.fileMeta.originalName,
            mimeType: session.fileMeta.mimeType,
            size: session.fileMeta.size,
            uploadedAt: new Date().toISOString(),
            expiresAt: null,
            burnAfterDownload: false,
            isP2P: true,
          },
          'Live P2P link ready! Keep this tab open while sharing.'
        );
      } catch (err) {
        failUpload(err.message || 'Failed to start Direct P2P session.');
      }
      return;
    }

    if (!backendOnline) {
      await performClientUpload(selectedFile);
      return;
    }

    try {
      setUploadStatusText('Uploading to server...');
      const fileResult =
        selectedFile.size > CHUNK_THRESHOLD_BYTES
          ? await uploadChunked(selectedFile)
          : await uploadSingleRequest(selectedFile);
      finishUploadSuccess(fileResult);
    } catch (err) {
      failUpload(err.message || 'Upload failed. Please try again.');
    }
  };

  const getFileIcon = (file) => {
    if (!file) return <File size={22} color="#ffffff" />;
    const category = getFileCategory(file.type, file.name);
    switch (category.type) {
      case 'image': return <ImageIcon size={22} color="#ffffff" />;
      case 'video': return <Film size={22} color="#ffffff" />;
      case 'audio': return <Music size={22} color="#ffffff" />;
      case 'pdf': return <FileText size={22} color="#ffffff" />;
      case 'archive': return <Archive size={22} color="#ffffff" />;
      case 'code': return <Code size={22} color="#ffffff" />;
      default: return <File size={22} color="#ffffff" />;
    }
  };

  return (
    <div className="transfer-card-wrapper" id="upload-card-wrapper">
      <div className="glass-card transfer-main-card" id="upload-zone-card">
        {/* Transfer Mode Switcher */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
            gap: '0.65rem',
            marginBottom: '1.25rem',
          }}
          role="group"
          aria-label="Transfer Mode"
        >
          <button
            type="button"
            onClick={() => !isUploading && setTransferMode('cloud')}
            disabled={isUploading}
            id="mode-cloud-btn"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '0.75rem',
              padding: '0.75rem 1rem',
              borderRadius: '12px',
              border: '2px solid #000000',
              background: transferMode === 'cloud' ? '#000000' : '#ffffff',
              color: transferMode === 'cloud' ? '#ffffff' : '#000000',
              cursor: isUploading ? 'not-allowed' : 'pointer',
              textAlign: 'left',
              transition: 'all 0.15s ease',
            }}
          >
            <CloudUpload size={20} color={transferMode === 'cloud' ? '#ffffff' : '#000000'} style={{ flexShrink: 0 }} />
            <div>
              <div style={{ fontSize: '0.88rem', fontWeight: 800 }}>Cloud Link (24h)</div>
              <div style={{ fontSize: '0.72rem', opacity: 0.78, fontWeight: 500 }}>
                Download anytime for 24h
              </div>
            </div>
          </button>

          <button
            type="button"
            onClick={() => !isUploading && setTransferMode('p2p')}
            disabled={isUploading}
            id="mode-p2p-btn"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '0.75rem',
              padding: '0.75rem 1rem',
              borderRadius: '12px',
              border: '2px solid #000000',
              background: transferMode === 'p2p' ? '#000000' : '#ffffff',
              color: transferMode === 'p2p' ? '#ffffff' : '#000000',
              cursor: isUploading ? 'not-allowed' : 'pointer',
              textAlign: 'left',
              transition: 'all 0.15s ease',
            }}
          >
            <Radio size={20} color={transferMode === 'p2p' ? '#ffffff' : '#000000'} style={{ flexShrink: 0 }} />
            <div>
              <div style={{ fontSize: '0.88rem', fontWeight: 800 }}>Direct P2P (5GB+ Free)</div>
              <div style={{ fontSize: '0.72rem', opacity: 0.78, fontWeight: 500 }}>
                Zero server storage • Keep tab open
              </div>
            </div>
          </button>
        </div>

        {/* Hidden File Input */}
        <input
          type="file"
          ref={fileInputRef}
          onChange={handleFileInputChange}
          multiple={false}
          style={{ display: 'none' }}
          id="file-input"
        />

        {/* Drag and Drop Zone */}
        <div
          className={`dropzone ${isDragOver ? 'is-active' : ''} ${selectedFile ? 'has-files' : ''}`}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          onClick={() => fileInputRef.current && fileInputRef.current.click()}
          id="drag-drop-area"
        >
          <div className="dropzone-icon-circle">
            <CloudUpload size={36} strokeWidth={2.2} color="#ffffff" />
          </div>

          <h3 className="dropzone-title">
            {isDragOver ? 'Drop file now' : 'Drag and drop your file here'}
          </h3>
          
          <p className="dropzone-desc">
            {transferMode === 'p2p'
              ? 'Device-to-device WebRTC stream • Unlimited 5GB+ • Zero server disk used'
              : 'Direct temporary storage • Unlimited file size (5GB+ supported) • 24h Auto-Expiry'}
          </p>

          <div className="dropzone-action-row" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="choose-file-btn"
              onClick={() => fileInputRef.current && fileInputRef.current.click()}
              id="choose-file-btn"
            >
              <FolderUp size={18} />
              <span>{selectedFile ? 'Change File' : 'Choose File'}</span>
            </button>
            <span className="dropzone-or-text">or drop file anywhere in this card</span>
          </div>
        </div>

        {/* Error Alert Banner */}
        {uploadError && (
          <div 
            style={{ 
              marginTop: '1.25rem', 
              padding: '0.9rem 1.25rem', 
              background: '#000000', 
              border: '2px solid #000000', 
              borderRadius: '10px',
              display: 'flex',
              alignItems: 'center',
              gap: '0.75rem',
              color: '#ffffff',
              fontSize: '0.88rem',
              fontWeight: 600
            }}
            id="upload-error-banner"
          >
            <AlertCircle size={18} color="#ffffff" style={{ flexShrink: 0 }} />
            <span style={{ flex: 1 }}>{uploadError}</span>
            <button 
              className="icon-btn" 
              onClick={() => setUploadError('')}
              style={{ color: '#ffffff', width: 24, height: 24, padding: 0 }}
            >
              <X size={14} color="#ffffff" />
            </button>
          </div>
        )}

        {/* Selected File Display */}
        {selectedFile && (
          <div className="selected-files-section" id="selected-files-section">
            <div className="selected-files-header">
              <div className="selected-summary">
                <span className="summary-count">Selected File</span>
                <span className="summary-bullet">&bull;</span>
                <span className="summary-size">{formatBytes(selectedFile.size)}</span>
              </div>
              <button
                type="button"
                className="clear-all-link"
                onClick={removeFile}
                disabled={isUploading}
                id="clear-selected-file-btn"
              >
                Remove
              </button>
            </div>

            <div className="selected-files-list">
              <div className="file-item-card" id="selected-file-card">
                <div className="file-info-group">
                  <div className="file-icon-box">
                    {getFileIcon(selectedFile)}
                  </div>
                  <div className="file-details">
                    <p className="file-name" title={selectedFile.name}>
                      {selectedFile.name}
                    </p>
                    <p className="file-meta">
                      <span className="file-size-badge">{formatBytes(selectedFile.size)}</span>
                      <span>&bull;</span>
                      <span className="file-type-text">{selectedFile.type || 'Document'}</span>
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  className="icon-btn danger"
                  onClick={removeFile}
                  disabled={isUploading}
                  title="Remove file"
                  aria-label="Remove selected file"
                >
                  <X size={16} />
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Large File Tip for Cloud Mode */}
        {selectedFile && transferMode === 'cloud' && selectedFile.size > 250 * 1024 * 1024 && (
          <div
            style={{
              marginTop: '1rem',
              padding: '0.85rem 1rem',
              background: '#f4f4f5',
              border: '2px solid #000000',
              borderRadius: '10px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '0.75rem',
              flexWrap: 'wrap',
              fontSize: '0.84rem',
              fontWeight: 600,
              color: '#000000',
            }}
            id="p2p-recommend-banner"
          >
            <span>
              Large file ({formatBytes(selectedFile.size)}): Use Direct P2P for instant zero-storage transfer without server disk limits.
            </span>
            <button
              type="button"
              className="btn-secondary"
              style={{ padding: '0.35rem 0.75rem', fontSize: '0.78rem' }}
              onClick={() => setTransferMode('p2p')}
              disabled={isUploading}
            >
              Switch to Direct P2P
            </button>
          </div>
        )}

        {/* Expiry and Burn Settings (Cloud Mode) or Live P2P Info */}
        {transferMode === 'cloud' ? (
          <div className="upload-options-bar">
            <div className="option-group">
              <Clock size={16} color="#000000" />
              <span className="option-label">Expires in:</span>
              <select
                className="select-input"
                value={expiry}
                onChange={(e) => setExpiry(e.target.value)}
                disabled={isUploading}
                id="expiry-select"
              >
                <option value="24h">24 Hours (Standard)</option>
                <option value="1h">1 Hour</option>
                <option value="10m">10 Minutes</option>
              </select>
            </div>

            <label className="toggle-label" title="Automatically destroys the file after it is downloaded once">
              <input
                type="checkbox"
                checked={burnAfterDownload}
                onChange={(e) => setBurnAfterDownload(e.target.checked)}
                disabled={isUploading}
                id="burn-checkbox"
              />
              <Flame size={16} color="#000000" />
              <span>Burn after 1st download</span>
            </label>
          </div>
        ) : (
          <div className="upload-options-bar" id="p2p-mode-info">
            <div className="option-group">
              <Radio size={16} color="#000000" />
              <span style={{ fontSize: '0.86rem', fontWeight: 700, color: '#000000' }}>
                Direct P2P Streaming: Instant link creation &bull; Streams while this tab stays open
              </span>
            </div>
          </div>
        )}

        {/* Upload Progress Bar */}
        {isUploading && (
          <div className="progress-container" id="upload-progress-container">
            <div className="progress-header">
              <span>
                {uploadStatusText}
                {uploadStats.total > 0 && (
                  <span style={{ marginLeft: '0.5rem', opacity: 0.85, fontSize: '0.8rem' }}>
                    ({formatBytes(uploadStats.loaded)} / {formatBytes(uploadStats.total)})
                  </span>
                )}
              </span>
              <span>{uploadProgress}%</span>
            </div>
            <div className="progress-track">
              <div 
                className="progress-fill" 
                style={{ width: `${uploadProgress}%` }} 
              />
            </div>
          </div>
        )}

        {/* Upload Button */}
        <div className="upload-btn-container">
          <button
            type="button"
            className="btn-upload-primary"
            onClick={handleUpload}
            disabled={isUploading || !selectedFile}
            id="start-upload-btn"
          >
            {isUploading ? (
              <>
                <Loader2 size={20} className="animate-spin" color="#ffffff" />
                <span>Uploading ({uploadProgress}%)...</span>
              </>
            ) : (
              <>
                {transferMode === 'p2p' ? <Radio size={20} color="#ffffff" /> : <CloudUpload size={20} color="#ffffff" />}
                <span>
                  {selectedFile 
                    ? `${transferMode === 'p2p' ? 'Share Live' : 'Upload'} "${selectedFile.name.length > 25 ? selectedFile.name.slice(0, 22) + '...' : selectedFile.name}"` 
                    : transferMode === 'p2p' ? 'Create Live P2P Link' : 'Upload'}
                </span>
                <ArrowUpRight size={18} color="#ffffff" />
              </>
            )}
          </button>
        </div>
      </div>

      {/* Feature Badges */}
      <div className="product-features-row">
        <div className="feature-pill">
          <Zap size={16} color="#000000" />
          <span>Unlimited File Size (5GB+)</span>
        </div>
        <div className="feature-pill">
          <Clock size={16} color="#000000" />
          <span>24h Auto-Expiry</span>
        </div>
        <div className="feature-pill">
          <Globe size={16} color="#000000" />
          <span>QR Code &amp; Instant Link</span>
        </div>
      </div>
    </div>
  );
}
