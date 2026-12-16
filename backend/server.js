import express from 'express';
import cors from 'cors';
import multer from 'multer';
import { v4 as uuidv4 } from 'uuid';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { WebSocketServer } from 'ws';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 5001;
const CLIENT_URL = process.env.CLIENT_URL || 'http://localhost:5173';
const parsedSize = parseInt(process.env.MAX_FILE_SIZE_MB, 10);
const MAX_FILE_SIZE_MB = (process.env.MAX_FILE_SIZE_MB === 'unlimited' || !parsedSize || isNaN(parsedSize)) ? null : parsedSize;
const MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_MB ? MAX_FILE_SIZE_MB * 1024 * 1024 : Infinity;
const DEFAULT_EXPIRY_MS = 24 * 60 * 60 * 1000; // 24-hour default expiry

// Ensure temporary uploads directory exists
const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}
const metadataFilePath = path.join(uploadsDir, '.transfers.json');
const PROTECTED_UPLOAD_FILES = new Set(['.gitkeep', '.transfers.json']);

// In-memory file repository backed by disk metadata index
// Map<transferId, FileRecord> & Map<shortCode, transferId>
const filesStore = new Map();
const shortCodeMap = new Map();
const chunkUploads = new Map();
const p2pRooms = new Map();
const p2pCodeMap = new Map();

function saveStoreToDisk() {
  try {
    const records = Array.from(filesStore.values());
    fs.writeFileSync(metadataFilePath, JSON.stringify(records, null, 2), 'utf8');
  } catch (err) {
    console.error('[Storage] Failed to persist transfer index:', err);
  }
}

function loadStoreFromDisk() {
  if (!fs.existsSync(metadataFilePath)) return;
  try {
    const raw = fs.readFileSync(metadataFilePath, 'utf8');
    const records = JSON.parse(raw);
    if (!Array.isArray(records)) return;

    const now = Date.now();
    for (const record of records) {
      if (!record?.transferId || !record?.storedFileName) continue;
      if (record.expiresAt && new Date(record.expiresAt).getTime() <= now) continue;

      const filePath = path.join(uploadsDir, record.storedFileName);
      if (fs.existsSync(filePath)) {
        filesStore.set(record.transferId, record);
        if (record.shortCode) {
          shortCodeMap.set(record.shortCode, record.transferId);
        }
      }
    }
    console.log(`[Storage] Restored ${filesStore.size} active transfer(s) from disk.`);
  } catch (err) {
    console.error('[Storage] Failed to load transfer index:', err);
  }
}

// Helper: Generate sanitized unique stored filename
function buildStoredFileName(originalName) {
  const uniquePrefix = `${Date.now()}-${uuidv4().slice(0, 8)}`;
  const ext = path.extname(originalName || '');
  const sanitizedBase = path.basename(originalName || 'file', ext).replace(/[^a-zA-Z0-9_-]/g, '_');
  return `${uniquePrefix}-${sanitizedBase}${ext}`;
}

// Helper: Generate a unique 6-digit share code (e.g. 748291)
function generateUniqueShortCode() {
  let code;
  let attempts = 0;
  do {
    code = Math.floor(100000 + Math.random() * 900000).toString();
    attempts++;
  } while ((shortCodeMap.has(code) || p2pCodeMap.has(code)) && attempts < 100);
  return code;
}

// Helper: Calculate expiration date
function calculateExpiryDate(expiryOption) {
  const now = Date.now();
  switch (expiryOption) {
    case '10m':
      return new Date(now + 10 * 60 * 1000);
    case '1h':
      return new Date(now + 60 * 60 * 1000);
    case '24h':
    default:
      return new Date(now + DEFAULT_EXPIRY_MS); // 24 hours standard expiry
  }
}

// Helper: Register completed transfer record
function registerTransfer({ originalName, storedFileName, mimeType, size, expiry, burnAfterDownload, req }) {
  const isBurnAfterDownload = burnAfterDownload === 'true' || burnAfterDownload === true;
  const expiresAt = calculateExpiryDate(expiry);
  const transferId = uuidv4();
  const shortCode = generateUniqueShortCode();
  const host = req.get('host') || `localhost:${PORT}`;

  const record = {
    transferId,
    id: transferId,
    shortCode,
    originalName,
    storedFileName,
    mimeType: mimeType || 'application/octet-stream',
    size,
    uploadedAt: new Date().toISOString(),
    expiresAt: expiresAt.toISOString(),
    burnAfterDownload: isBurnAfterDownload,
    downloadCount: 0,
    downloadUrl: `${req.protocol}://${host}/api/download/${transferId}`,
  };

  filesStore.set(transferId, record);
  shortCodeMap.set(shortCode, transferId);
  saveStoreToDisk();

  console.log(`[Upload] Transfer created: ID=${transferId}, Name="${record.originalName}", Size=${record.size}B, Expires=${record.expiresAt}`);
  return record;
}

// Helper: Delete file from disk and store
function removeFileRecord(transferId) {
  const file = filesStore.get(transferId);
  if (!file) return;

  const filePath = path.join(uploadsDir, file.storedFileName);
  if (fs.existsSync(filePath)) {
    try {
      fs.unlinkSync(filePath);
      console.log(`[Storage] Deleted file from disk: ${file.storedFileName}`);
    } catch (err) {
      console.error(`[Storage] Error deleting ${file.storedFileName}:`, err);
    }
  }

  shortCodeMap.delete(file.shortCode);
  filesStore.delete(transferId);
  saveStoreToDisk();
}

// Helper: Clean up expired temporary files and orphan disk files
function cleanupExpiredFiles() {
  const now = new Date();
  const nowMs = now.getTime();
  let removedAny = false;

  // 1. Remove expired registered records
  for (const [id, file] of filesStore.entries()) {
    if (file.expiresAt && new Date(file.expiresAt) < now) {
      console.log(`[Auto-cleanup] Removing expired file: "${file.originalName}" (${id})`);
      removeFileRecord(id);
      removedAny = true;
    }
  }

  // 2. Clean stale incomplete chunk upload sessions (> 24h)
  for (const [uploadId, session] of chunkUploads.entries()) {
    if (nowMs - session.createdAt > DEFAULT_EXPIRY_MS) {
      if (fs.existsSync(session.tempFilePath)) {
        try {
          fs.unlinkSync(session.tempFilePath);
        } catch (err) {
          console.error('[Auto-cleanup] Failed deleting stale chunk temp file:', err);
        }
      }
      chunkUploads.delete(uploadId);
    }
  }

  // 3. Clean orphan disk files older than 24 hours (skipping protected metadata files)
  try {
    const diskFiles = fs.readdirSync(uploadsDir);
    const activeStoredNames = new Set(Array.from(filesStore.values()).map((f) => f.storedFileName));
    const activeTempNames = new Set(Array.from(chunkUploads.values()).map((s) => path.basename(s.tempFilePath)));

    for (const fileName of diskFiles) {
      if (PROTECTED_UPLOAD_FILES.has(fileName)) continue;
      if (!activeStoredNames.has(fileName) && !activeTempNames.has(fileName)) {
        const filePath = path.join(uploadsDir, fileName);
        try {
          const stats = fs.statSync(filePath);
          const ageMs = nowMs - stats.mtimeMs;
          if (ageMs > DEFAULT_EXPIRY_MS) {
            fs.unlinkSync(filePath);
            console.log(`[Auto-cleanup] Removed orphan temporary file: ${fileName}`);
          }
        } catch (err) {
          console.error(`[Auto-cleanup] Error inspecting ${fileName}:`, err);
        }
      }
    }
  } catch (err) {
    console.error('[Auto-cleanup] Error scanning uploads dir:', err);
  }

  if (removedAny) saveStoreToDisk();
}

loadStoreFromDisk();
// Run periodic cleanup every 60 seconds
setInterval(cleanupExpiredFiles, 60 * 1000);
cleanupExpiredFiles(); // Run on startup

// Configure Multer Storage
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadsDir);
  },
  filename: (req, file, cb) => {
    cb(null, buildStoredFileName(file.originalname));
  },
});

const upload = multer({
  storage,
  limits: {
    ...(Number.isFinite(MAX_FILE_SIZE_BYTES) ? { fileSize: MAX_FILE_SIZE_BYTES } : {}),
    files: 1, // 1 file at a time
  },
});

// Middleware
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'x-upload-id', 'x-chunk-index'],
}));
app.use(express.json());

// Routes

// 1. Health check
app.get('/api/health', (req, res) => {
  cleanupExpiredFiles();
  res.json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    activeFiles: filesStore.size,
    maxFileSizeMB: MAX_FILE_SIZE_MB ? `${MAX_FILE_SIZE_MB}MB` : 'Unlimited (5GB+ supported)',
    defaultExpiryHours: 24,
  });
});

// 2. Upload single file (direct upload)
const uploadMiddleware = upload.fields([
  { name: 'file', maxCount: 1 },
  { name: 'files', maxCount: 1 },
]);

app.post('/api/upload', (req, res) => {
  req.setTimeout(0); // Unlimited streaming time for huge files (e.g. 5GB+)
  uploadMiddleware(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          error: `File size exceeds the configured limit of ${MAX_FILE_SIZE_MB} MB.`,
        });
      }
      if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
        return res.status(400).json({
          error: 'Please upload only one file at a time.',
        });
      }
      return res.status(400).json({ error: `Upload error: ${err.message}` });
    } else if (err) {
      return res.status(500).json({ error: 'Server error during file upload.' });
    }

    const file = (req.files?.file && req.files.file[0]) || (req.files?.files && req.files.files[0]) || req.file;

    if (!file) {
      return res.status(400).json({ error: 'No file received. Please select a file to upload.' });
    }

    const { expiry = '24h', burnAfterDownload = 'false' } = req.body;
    const record = registerTransfer({
      originalName: Buffer.from(file.originalname, 'latin1').toString('utf8'),
      storedFileName: file.filename,
      mimeType: file.mimetype,
      size: file.size,
      expiry,
      burnAfterDownload,
      req,
    });

    return res.status(201).json({
      message: 'File uploaded successfully!',
      transferId: record.transferId,
      file: record,
      files: [record],
    });
  });
});

// 2b. Chunked upload endpoints (prevents proxy timeouts for multi-GB uploads on Render/cloud)
app.post('/api/upload/init', (req, res) => {
  const { originalName, mimeType, totalSize, totalChunks, expiry = '24h', burnAfterDownload = false } = req.body || {};

  if (!originalName || !Number.isInteger(totalChunks) || totalChunks < 1) {
    return res.status(400).json({ error: 'Invalid chunked upload initialization payload.' });
  }

  if (Number.isFinite(MAX_FILE_SIZE_BYTES) && totalSize > MAX_FILE_SIZE_BYTES) {
    return res.status(413).json({
      error: `File size exceeds the configured limit of ${MAX_FILE_SIZE_MB} MB.`,
    });
  }

  const uploadId = uuidv4();
  const storedFileName = buildStoredFileName(originalName);
  const tempFilePath = path.join(uploadsDir, `.part-${uploadId}-${storedFileName}`);

  try {
    fs.writeFileSync(tempFilePath, Buffer.alloc(0));
  } catch (err) {
    console.error('[Chunked Upload] Failed to allocate temp file:', err);
    return res.status(500).json({ error: 'Failed to prepare server storage for upload.' });
  }

  chunkUploads.set(uploadId, {
    uploadId,
    originalName,
    storedFileName,
    tempFilePath,
    mimeType: mimeType || 'application/octet-stream',
    totalSize: Number(totalSize) || 0,
    totalChunks,
    receivedChunks: 0,
    expiry,
    burnAfterDownload,
    createdAt: Date.now(),
  });

  return res.status(201).json({ uploadId });
});

app.post(
  '/api/upload/chunk',
  express.raw({ type: 'application/octet-stream', limit: '64mb' }),
  async (req, res) => {
    const uploadId = req.headers['x-upload-id'] || req.query.uploadId;
    const chunkIndex = parseInt(req.headers['x-chunk-index'] ?? req.query.chunkIndex, 10);

    const session = chunkUploads.get(uploadId);
    if (!session) {
      return res.status(404).json({ error: 'Upload session not found or expired.' });
    }

    if (Number.isNaN(chunkIndex) || chunkIndex !== session.receivedChunks) {
      return res.status(409).json({
        error: `Out-of-order chunk received (expected ${session.receivedChunks}, got ${chunkIndex}).`,
      });
    }

    if (!Buffer.isBuffer(req.body)) {
      return res.status(400).json({ error: 'Missing binary chunk payload.' });
    }

    try {
      await fs.promises.appendFile(session.tempFilePath, req.body);
      session.receivedChunks += 1;
      return res.status(200).json({
        receivedChunks: session.receivedChunks,
        totalChunks: session.totalChunks,
      });
    } catch (err) {
      console.error('[Chunked Upload] Error writing chunk:', err);
      return res.status(500).json({ error: 'Failed writing file chunk to server disk.' });
    }
  }
);

app.post('/api/upload/complete', (req, res) => {
  const { uploadId } = req.body || {};
  const session = chunkUploads.get(uploadId);

  if (!session) {
    return res.status(404).json({ error: 'Upload session not found or already completed.' });
  }

  if (session.receivedChunks !== session.totalChunks) {
    return res.status(400).json({
      error: `Upload incomplete (${session.receivedChunks}/${session.totalChunks} chunks received).`,
    });
  }

  const finalPath = path.join(uploadsDir, session.storedFileName);
  try {
    fs.renameSync(session.tempFilePath, finalPath);
    const stats = fs.statSync(finalPath);
    chunkUploads.delete(uploadId);

    const record = registerTransfer({
      originalName: session.originalName,
      storedFileName: session.storedFileName,
      mimeType: session.mimeType,
      size: stats.size,
      expiry: session.expiry,
      burnAfterDownload: session.burnAfterDownload,
      req,
    });

    return res.status(201).json({
      message: 'File uploaded successfully!',
      transferId: record.transferId,
      file: record,
      files: [record],
    });
  } catch (err) {
    console.error('[Chunked Upload] Finalize error:', err);
    return res.status(500).json({ error: 'Failed to finalize uploaded file on server.' });
  }
});

app.delete('/api/upload/:uploadId', (req, res) => {
  const session = chunkUploads.get(req.params.uploadId);
  if (!session) {
    return res.status(404).json({ error: 'Upload session not found.' });
  }
  if (fs.existsSync(session.tempFilePath)) {
    try {
      fs.unlinkSync(session.tempFilePath);
    } catch (err) {
      console.error('[Chunked Upload] Failed deleting aborted temp file:', err);
    }
  }
  chunkUploads.delete(req.params.uploadId);
  return res.json({ message: 'Upload session cancelled.' });
});

// 3. Get active files
app.get('/api/files', (req, res) => {
  cleanupExpiredFiles();
  const serverFiles = Array.from(filesStore.values()).map((f) => ({
    transferId: f.transferId,
    id: f.id,
    shortCode: f.shortCode,
    originalName: f.originalName,
    mimeType: f.mimeType,
    size: f.size,
    uploadedAt: f.uploadedAt,
    expiresAt: f.expiresAt,
    burnAfterDownload: f.burnAfterDownload,
    downloadCount: f.downloadCount,
    downloadUrl: f.downloadUrl,
  }));

  const p2pFiles = Array.from(p2pRooms.values()).map((room) => ({
    transferId: room.roomId,
    id: room.roomId,
    shortCode: room.shortCode,
    originalName: room.fileMeta.originalName,
    mimeType: room.fileMeta.mimeType,
    size: room.fileMeta.size,
    uploadedAt: room.createdAt,
    expiresAt: null,
    burnAfterDownload: false,
    downloadCount: room.downloadCount || 0,
    isP2P: true,
  }));

  const fileList = [...serverFiles, ...p2pFiles];
  fileList.sort((a, b) => new Date(b.uploadedAt).getTime() - new Date(a.uploadedAt).getTime());

  res.json({
    total: fileList.length,
    files: fileList,
  });
});

// 4. Get file metadata by Transfer ID or Short Code (checks server files & live P2P rooms)
app.get('/api/files/:idOrCode', (req, res) => {
  const { idOrCode } = req.params;
  const transferId = shortCodeMap.get(idOrCode) || idOrCode;
  const file = filesStore.get(transferId);

  if (!file) {
    const p2pRoomId = p2pCodeMap.get(idOrCode) || idOrCode;
    const p2pRoom = p2pRooms.get(p2pRoomId);
    if (p2pRoom && p2pRoom.senderWs.readyState === 1) {
      return res.json({
        transferId: p2pRoom.roomId,
        id: p2pRoom.roomId,
        shortCode: p2pRoom.shortCode,
        originalName: p2pRoom.fileMeta.originalName,
        mimeType: p2pRoom.fileMeta.mimeType,
        size: p2pRoom.fileMeta.size,
        uploadedAt: p2pRoom.createdAt,
        expiresAt: null,
        burnAfterDownload: false,
        downloadCount: p2pRoom.downloadCount || 0,
        isP2P: true,
      });
    }
    return res.status(404).json({ error: 'Transfer not found, expired, or sender went offline.' });
  }

  // Check 24-hour expiration
  if (file.expiresAt && new Date(file.expiresAt) < new Date()) {
    removeFileRecord(transferId);
    return res.status(410).json({ error: 'This file transfer has reached its 24-hour expiry limit and has been deleted.' });
  }

  res.json({
    transferId: file.transferId,
    id: file.id,
    shortCode: file.shortCode,
    originalName: file.originalName,
    mimeType: file.mimeType,
    size: file.size,
    uploadedAt: file.uploadedAt,
    expiresAt: file.expiresAt,
    burnAfterDownload: file.burnAfterDownload,
    downloadCount: file.downloadCount,
    downloadUrl: file.downloadUrl,
  });
});

// 5. Download file by Transfer ID or Short Code
app.get('/api/download/:idOrCode', (req, res) => {
  const { idOrCode } = req.params;
  const transferId = shortCodeMap.get(idOrCode) || idOrCode;
  const file = filesStore.get(transferId);

  if (!file) {
    return res.status(404).json({ error: 'Transfer file not found or has been removed.' });
  }

  // Check 24-hour expiration
  if (file.expiresAt && new Date(file.expiresAt) < new Date()) {
    removeFileRecord(transferId);
    return res.status(410).json({ error: 'This transfer link has expired (24h limit) and the file has been removed.' });
  }

  const filePath = path.join(uploadsDir, file.storedFileName);
  if (!fs.existsSync(filePath)) {
    removeFileRecord(transferId);
    return res.status(404).json({ error: 'File data missing on server.' });
  }

  file.downloadCount += 1;
  saveStoreToDisk();

  res.download(filePath, file.originalName, (err) => {
    if (err) {
      console.error('Download stream error:', err);
    } else {
      if (file.burnAfterDownload) {
        removeFileRecord(transferId);
        console.log(`[Burn-After-Download] Deleted file ${file.originalName} (${transferId})`);
      }
    }
  });
});

// 6. Delete file or close P2P room manually
app.delete('/api/files/:id', (req, res) => {
  const { id } = req.params;
  const file = filesStore.get(id);

  if (file) {
    removeFileRecord(id);
    return res.json({ message: 'File deleted successfully.' });
  }

  const p2pRoom = p2pRooms.get(id);
  if (p2pRoom) {
    closeP2PRoom(id, 'Transfer closed by user.');
    return res.json({ message: 'Live P2P transfer closed.' });
  }

  return res.status(404).json({ error: 'Transfer not found.' });
});

// 7. Serve compiled frontend in production (Single-Service full-stack deployment)
const frontendDist = path.join(__dirname, '../frontend/dist');
if (fs.existsSync(frontendDist)) {
  app.use(express.static(frontendDist));
  app.use((req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/ws')) return next();
    res.sendFile(path.join(frontendDist, 'index.html'));
  });
}

// Helper: Cleanly close a P2P WebRTC signaling room
function sendWsJson(ws, payload) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(payload));
  }
}

function closeP2PRoom(roomId, reason = 'Sender disconnected') {
  const room = p2pRooms.get(roomId);
  if (!room) return;
  for (const receiverWs of room.receivers.values()) {
    sendWsJson(receiverWs, { type: 'room-closed', reason });
  }
  p2pCodeMap.delete(room.shortCode);
  p2pRooms.delete(roomId);
  console.log(`[P2P] Closed room ${roomId} (${reason})`);
}

// Start Server
const server = app.listen(PORT, () => {
  console.log(`🚀 QuickShare Backend running on http://localhost:${PORT}`);
  console.log(`📂 Upload directory: ${uploadsDir} (24h Auto-Expiry Active, File Limit: ${MAX_FILE_SIZE_MB ? `${MAX_FILE_SIZE_MB}MB` : 'Unlimited / 5GB+'})`);
});

// Configure server timeouts for streaming 5GB+ files
server.timeout = 0; // No socket timeout
server.requestTimeout = 0; // Disable Node 18+ default 5-minute request timeout
server.keepAliveTimeout = 300000; // 5 minutes keepalive
server.headersTimeout = 305000;

// WebSocket Signaling Server for Unlimited Direct P2P (WebRTC) Transfers
const wss = new WebSocketServer({ server, path: '/ws/p2p' });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  let role = null;
  let activeRoomId = null;
  let peerId = null;

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === 'create-room' && msg.fileMeta) {
      const roomId = `p2p-${uuidv4()}`;
      const shortCode = generateUniqueShortCode();
      const room = {
        roomId,
        shortCode,
        fileMeta: {
          originalName: String(msg.fileMeta.originalName || 'file'),
          size: Number(msg.fileMeta.size) || 0,
          mimeType: String(msg.fileMeta.mimeType || 'application/octet-stream'),
        },
        senderWs: ws,
        receivers: new Map(),
        downloadCount: 0,
        createdAt: new Date().toISOString(),
      };
      p2pRooms.set(roomId, room);
      p2pCodeMap.set(shortCode, roomId);
      role = 'sender';
      activeRoomId = roomId;

      console.log(`[P2P] Room created: ${roomId} (code ${shortCode}) for "${room.fileMeta.originalName}" (${room.fileMeta.size}B)`);
      sendWsJson(ws, {
        type: 'room-created',
        transferId: roomId,
        shortCode,
        fileMeta: room.fileMeta,
      });
      return;
    }

    if (msg.type === 'join-room' && msg.idOrCode) {
      const targetId = p2pCodeMap.get(msg.idOrCode) || msg.idOrCode;
      const room = p2pRooms.get(targetId);
      if (!room || room.senderWs.readyState !== 1) {
        sendWsJson(ws, { type: 'error', error: 'P2P transfer not found or sender is offline.' });
        return;
      }

      role = 'receiver';
      activeRoomId = room.roomId;
      peerId = uuidv4();
      room.receivers.set(peerId, ws);

      sendWsJson(ws, {
        type: 'joined-room',
        transferId: room.roomId,
        peerId,
        fileMeta: room.fileMeta,
      });
      sendWsJson(room.senderWs, {
        type: 'peer-joined',
        peerId,
      });
      return;
    }

    if (msg.type === 'transfer-complete' && role === 'sender' && activeRoomId) {
      const room = p2pRooms.get(activeRoomId);
      if (room) room.downloadCount += 1;
      return;
    }

    // Relay SDP offers, answers, and ICE candidates
    if (['offer', 'answer', 'ice-candidate'].includes(msg.type) && activeRoomId) {
      const room = p2pRooms.get(activeRoomId);
      if (!room) return;

      if (role === 'sender' && msg.peerId) {
        const target = room.receivers.get(msg.peerId);
        sendWsJson(target, msg);
      } else if (role === 'receiver' && peerId) {
        sendWsJson(room.senderWs, { ...msg, peerId });
      }
    }
  });

  ws.on('close', () => {
    if (role === 'sender' && activeRoomId) {
      closeP2PRoom(activeRoomId, 'Sender closed the transfer.');
    } else if (role === 'receiver' && activeRoomId && peerId) {
      const room = p2pRooms.get(activeRoomId);
      if (room) {
        room.receivers.delete(peerId);
        sendWsJson(room.senderWs, { type: 'peer-left', peerId });
      }
    }
  });
});

// Keepalive ping to prevent cloud proxies (Render) from dropping idle WebSockets
setInterval(() => {
  for (const client of wss.clients) {
    if (client.isAlive === false) {
      client.terminate();
      continue;
    }
    client.isAlive = false;
    client.ping();
  }
}, 25000);
