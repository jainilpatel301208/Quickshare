const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

const CHUNK_SIZE = 64 * 1024; // 64 KB chunks (universally safe across WebRTC DataChannels)
const MAX_BUFFERED_AMOUNT = 4 * 1024 * 1024; // 4 MB backpressure ceiling
const BUFFER_LOW_THRESHOLD = 512 * 1024; // 512 KB resume threshold
const DIRECT_PICKER_THRESHOLD = 500 * 1024 * 1024; // Use Save File Picker directly above 500 MB when available

function getSignalingUrl() {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws/p2p`;
}

function sendJson(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function waitForBufferLow(channel, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted || channel.readyState !== 'open') {
      reject(new Error('Transfer channel closed.'));
      return;
    }
    if (channel.bufferedAmount <= BUFFER_LOW_THRESHOLD) {
      resolve();
      return;
    }

    const onLow = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error('Receiver disconnected during transfer.'));
    };
    const onAbort = () => {
      cleanup();
      reject(new Error('Transfer cancelled.'));
    };

    const cleanup = () => {
      channel.removeEventListener('bufferedamountlow', onLow);
      channel.removeEventListener('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };

    channel.addEventListener('bufferedamountlow', onLow);
    channel.addEventListener('close', onClose);
    signal?.addEventListener('abort', onAbort);
  });
}

/**
 * Starts a P2P WebRTC sender session, keeps signaling alive until stop() is called,
 * and streams the File directly in 64 KB chunks to connected receivers.
 */
export function startP2PSenderSession({
  file,
  onStatusChange,
  onProgress,
  onPeerComplete,
  onError,
}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(getSignalingUrl());
    const peers = new Map();
    const abortController = new AbortController();
    let settled = false;

    const cleanupAll = () => {
      abortController.abort();
      for (const entry of peers.values()) {
        try {
          entry.channel?.close();
          entry.pc?.close();
        } catch {
          // Ignore close cleanup errors
        }
      }
      peers.clear();
      try {
        ws.close();
      } catch {
        // Ignore socket close errors
      }
    };

    ws.onopen = () => {
      sendJson(ws, {
        type: 'create-room',
        fileMeta: {
          originalName: file.name,
          size: file.size,
          mimeType: file.type || 'application/octet-stream',
        },
      });
    };

    ws.onerror = () => {
      const msg = 'Unable to connect to live P2P signaling server.';
      if (!settled) {
        settled = true;
        reject(new Error(msg));
      } else {
        onError?.(msg);
      }
    };

    ws.onclose = () => {
      if (!settled) {
        settled = true;
        reject(new Error('P2P signaling connection closed before room was created.'));
      }
    };

    const streamFileToPeer = async (peerId, channel) => {
      const startedAt = Date.now();
      let lastReportAt = startedAt;
      let offset = 0;

      channel.send(
        JSON.stringify({
          type: 'meta',
          name: file.name,
          size: file.size,
          mimeType: file.type || 'application/octet-stream',
        })
      );

      onStatusChange?.('streaming', 'Streaming directly to receiver...');

      while (offset < file.size) {
        if (abortController.signal.aborted || channel.readyState !== 'open') {
          throw new Error('Transfer interrupted.');
        }

        if (channel.bufferedAmount > MAX_BUFFERED_AMOUNT) {
          await waitForBufferLow(channel, abortController.signal);
        }

        const end = Math.min(file.size, offset + CHUNK_SIZE);
        const buffer = await file.slice(offset, end).arrayBuffer();
        channel.send(buffer);
        offset = end;

        const now = Date.now();
        if (now - lastReportAt >= 120 || offset === file.size) {
          const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
          onProgress?.({
            sent: offset,
            total: file.size,
            percent: file.size > 0 ? Math.round((offset / file.size) * 100) : 100,
            speedBps: offset / elapsedSec,
          });
          lastReportAt = now;
        }
      }

      channel.send(JSON.stringify({ type: 'done', totalBytes: file.size }));
      sendJson(ws, { type: 'transfer-complete', peerId });
      onStatusChange?.('completed', 'Transfer delivered directly!');
      onPeerComplete?.(peerId);
    };

    ws.onmessage = async (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.type === 'room-created') {
        settled = true;
        onStatusChange?.('waiting', 'Waiting for receiver to connect...');
        resolve({
          transferId: msg.transferId,
          shortCode: msg.shortCode,
          fileMeta: msg.fileMeta,
          stop: cleanupAll,
        });
        return;
      }

      if (msg.type === 'peer-joined' && msg.peerId) {
        const peerId = msg.peerId;
        const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
        const channel = pc.createDataChannel('quickshare-file', { ordered: true });
        channel.binaryType = 'arraybuffer';
        channel.bufferedAmountLowThreshold = BUFFER_LOW_THRESHOLD;

        const peerEntry = { pc, channel, pendingCandidates: [], remoteReady: false };
        peers.set(peerId, peerEntry);

        onStatusChange?.('connecting', 'Receiver joined! Establishing direct connection...');

        pc.onicecandidate = (e) => {
          if (e.candidate) {
            sendJson(ws, { type: 'ice-candidate', peerId, candidate: e.candidate });
          }
        };

        pc.onconnectionstatechange = () => {
          if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
            onError?.('Peer connection lost. Receiver may retry or refresh.');
          }
        };

        channel.onmessage = (ev) => {
          if (typeof ev.data === 'string') {
            try {
              const ctrl = JSON.parse(ev.data);
              if (ctrl.type === 'ack-done') {
                setTimeout(() => {
                  try {
                    channel.close();
                    pc.close();
                  } catch {
                    // Ignore close errors
                  }
                  peers.delete(peerId);
                }, 150);
              }
            } catch {
              // Ignore malformed control messages
            }
          }
        };

        channel.onopen = () => {
          streamFileToPeer(peerId, channel).catch((err) => {
            if (!abortController.signal.aborted) {
              onError?.(err.message || 'Streaming failed.');
              onStatusChange?.('waiting', 'Waiting for receiver to reconnect...');
            }
          });
        };

        try {
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          sendJson(ws, { type: 'offer', peerId, offer });
        } catch (err) {
          onError?.(err.message || 'Failed creating WebRTC offer.');
        }
        return;
      }

      if (msg.type === 'answer' && msg.peerId && msg.answer) {
        const entry = peers.get(msg.peerId);
        if (!entry) return;
        await entry.pc.setRemoteDescription(new RTCSessionDescription(msg.answer));
        entry.remoteReady = true;
        for (const candidate of entry.pendingCandidates) {
          await entry.pc.addIceCandidate(new RTCIceCandidate(candidate));
        }
        entry.pendingCandidates = [];
        return;
      }

      if (msg.type === 'ice-candidate' && msg.peerId && msg.candidate) {
        const entry = peers.get(msg.peerId);
        if (!entry) return;
        if (entry.remoteReady) {
          await entry.pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
        } else {
          entry.pendingCandidates.push(msg.candidate);
        }
        return;
      }

      if (msg.type === 'peer-left' && msg.peerId) {
        const entry = peers.get(msg.peerId);
        if (entry) {
          try {
            entry.channel?.close();
            entry.pc?.close();
          } catch {
            // Ignore cleanup errors
          }
          peers.delete(msg.peerId);
        }
      }
    };
  });
}

async function createDiskWriter(filename, totalSize) {
  // 1. For huge files (> 500 MB), try Save File Picker directly inside user gesture
  if (totalSize > DIRECT_PICKER_THRESHOLD && typeof window.showSaveFilePicker === 'function') {
    try {
      const handle = await window.showSaveFilePicker({ suggestedName: filename });
      const writable = await handle.createWritable();
      return {
        mode: 'picker',
        write: (chunk) => writable.write(chunk),
        finish: async () => {
          await writable.close();
        },
        abort: async () => {
          try {
            await writable.abort();
          } catch {
            // Ignore abort error
          }
        },
      };
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw new Error('Save dialog was cancelled.');
      }
      // Fall through to OPFS / Blob if picker isn't permitted in this context
    }
  }

  // 2. Fallback to OPFS for large files when writable streams are supported
  if (totalSize > 100 * 1024 * 1024 && navigator.storage?.getDirectory) {
    try {
      const root = await navigator.storage.getDirectory();
      const tempName = `qs-${Date.now()}-${filename}`;
      const handle = await root.getFileHandle(tempName, { create: true });
      if (typeof handle.createWritable === 'function') {
        const writable = await handle.createWritable();
        return {
          mode: 'opfs',
          write: (chunk) => writable.write(chunk),
          finish: async () => {
            await writable.close();
            const fileObj = await handle.getFile();
            const url = URL.createObjectURL(fileObj);
            const a = document.createElement('a');
            a.href = url;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(() => {
              URL.revokeObjectURL(url);
              root.removeEntry(tempName).catch(() => {});
            }, 30000);
          },
          abort: async () => {
            try {
              await writable.abort();
            } catch {
              // Ignore
            }
            root.removeEntry(tempName).catch(() => {});
          },
        };
      }
    } catch {
      // Fall through to memory Blob chunks
    }
  }

  // 3. Standard Blob array fallback
  const chunks = [];
  return {
    mode: 'blob',
    write: async (chunk) => {
      chunks.push(chunk);
    },
    finish: async (mimeType) => {
      const blob = new Blob(chunks, { type: mimeType || 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    },
    abort: async () => {
      chunks.length = 0;
    },
  };
}

/**
 * Joins a P2P transfer room and receives streamed chunks directly onto disk/browser.
 */
export async function startP2PDownload({
  idOrCode,
  originalName,
  size,
  mimeType,
  onStatusChange,
  onProgress,
  onComplete,
  onError,
}) {
  const writer = await createDiskWriter(originalName || 'download', size || 0);
  const ws = new WebSocket(getSignalingUrl());
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  const pendingCandidates = [];
  let remoteReady = false;
  let completed = false;
  let cancelled = false;

  const cleanup = () => {
    cancelled = true;
    try {
      pc.close();
    } catch {
      // Ignore
    }
    try {
      ws.close();
    } catch {
      // Ignore
    }
    if (!completed) {
      writer.abort().catch(() => {});
    }
  };

  onStatusChange?.('connecting', 'Connecting to sender...');

  ws.onopen = () => {
    sendJson(ws, { type: 'join-room', idOrCode });
  };

  ws.onerror = () => {
    if (!completed && !cancelled) {
      onError?.('Unable to connect to P2P signaling server.');
    }
  };

  pc.onicecandidate = (e) => {
    if (e.candidate) {
      sendJson(ws, { type: 'ice-candidate', candidate: e.candidate });
    }
  };

  pc.onconnectionstatechange = () => {
    if (!completed && !cancelled && (pc.connectionState === 'failed' || pc.connectionState === 'disconnected')) {
      onError?.('Direct peer connection lost before transfer finished.');
    }
  };

  pc.ondatachannel = (event) => {
    const channel = event.channel;
    channel.binaryType = 'arraybuffer';

    let fileMeta = { name: originalName, size: size || 0, mimeType: mimeType || 'application/octet-stream' };
    let receivedBytes = 0;
    let startedAt = Date.now();
    let lastReportAt = startedAt;
    let writeQueue = Promise.resolve();

    channel.onopen = () => {
      startedAt = Date.now();
      lastReportAt = startedAt;
      onStatusChange?.('receiving', 'Connected! Receiving file directly...');
    };

    channel.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        let ctrl;
        try {
          ctrl = JSON.parse(ev.data);
        } catch {
          return;
        }

        if (ctrl.type === 'meta') {
          fileMeta = {
            name: ctrl.name || originalName,
            size: ctrl.size || size || 0,
            mimeType: ctrl.mimeType || mimeType || 'application/octet-stream',
          };
          return;
        }

        if (ctrl.type === 'done') {
          writeQueue = writeQueue.then(async () => {
            await writer.finish(fileMeta.mimeType);
            completed = true;
            try {
              channel.send(JSON.stringify({ type: 'ack-done' }));
            } catch {
              // Ignore ack error
            }
            onProgress?.({
              received: receivedBytes,
              total: fileMeta.size || receivedBytes,
              percent: 100,
              speedBps: receivedBytes / Math.max(0.05, (Date.now() - startedAt) / 1000),
            });
            onStatusChange?.('completed', 'Download complete!');
            onComplete?.();
            setTimeout(() => {
              try {
                pc.close();
                ws.close();
              } catch {
                // Ignore
              }
            }, 300);
          });
        }
        return;
      }

      const chunk = ev.data;
      const chunkBytes = chunk.byteLength || chunk.size || 0;
      writeQueue = writeQueue.then(async () => {
        await writer.write(chunk);
        receivedBytes += chunkBytes;

        const now = Date.now();
        const total = fileMeta.size || receivedBytes;
        if (now - lastReportAt >= 120 || receivedBytes >= total) {
          const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
          onProgress?.({
            received: receivedBytes,
            total,
            percent: total > 0 ? Math.min(99, Math.round((receivedBytes / total) * 100)) : 0,
            speedBps: receivedBytes / elapsedSec,
          });
          lastReportAt = now;
        }
      });
    };
  };

  ws.onmessage = async (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }

    if (msg.type === 'error' || msg.type === 'room-closed') {
      if (!completed && !cancelled) {
        onError?.(msg.error || msg.reason || 'Sender went offline.');
      }
      return;
    }

    if (msg.type === 'offer' && msg.offer) {
      await pc.setRemoteDescription(new RTCSessionDescription(msg.offer));
      remoteReady = true;
      for (const candidate of pendingCandidates) {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      }
      pendingCandidates.length = 0;

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      sendJson(ws, { type: 'answer', answer });
      return;
    }

    if (msg.type === 'ice-candidate' && msg.candidate) {
      if (remoteReady) {
        await pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
      } else {
        pendingCandidates.push(msg.candidate);
      }
    }
  };

  return { cancel: cleanup };
}
