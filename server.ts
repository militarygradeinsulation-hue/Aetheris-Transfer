import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import express, { type Request, type Response } from 'express';
import { WebSocket, WebSocketServer } from 'ws';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const MAX_FILE_BYTES = 50 * 1024 * 1024 * 1024; // 50 GB specification cap
const MAX_SINGLE_CHUNK_BYTES = 16 * 1024 * 1024; // 16 MB per HTTP chunk upload
const VAULT_BASE_DIR = path.resolve(os.tmpdir(), 'aetheris-vault');

fs.mkdirSync(VAULT_BASE_DIR, { recursive: true });

interface VaultCapacityInfo {
  freeBytes: number;
  totalBytes: number;
  usableBytes: number;
}

async function getVaultCapacity(): Promise<VaultCapacityInfo> {
  try {
    const stat = await fs.promises.statfs(VAULT_BASE_DIR);
    const bsize = Number(stat.bsize || 4096);
    const freeBytes = Math.max(0, Number(stat.bavail ?? stat.bfree ?? 0) * bsize);
    const totalBytes = Math.max(0, Number(stat.blocks ?? 0) * bsize);
    const usableBytes = Math.floor(freeBytes * 0.85);
    return { freeBytes, totalBytes, usableBytes };
  } catch {
    return { freeBytes: 0, totalBytes: 0, usableBytes: 0 };
  }
}

const SESSION_ID_RE = /^[a-zA-Z0-9_-]{6,48}$/;

function isValidSessionId(id: unknown): id is string {
  return typeof id === 'string' && SESSION_ID_RE.test(id);
}

function sanitizeFileName(name: string): string {
  const base = path.basename(name || 'aetheris-file.bin');
  return base.replace(/[^\w.\- ()[\]]+/g, '_').slice(0, 180) || 'aetheris-file.bin';
}

function resolveVaultSessionDir(sessionId: string): string | null {
  if (!isValidSessionId(sessionId)) return null;
  const resolved = path.resolve(VAULT_BASE_DIR, sessionId);
  if (!resolved.startsWith(VAULT_BASE_DIR + path.sep)) return null;
  return resolved;
}

function resolveVaultChunkPath(sessionId: string, chunkIndex: number): string | null {
  const sessionDir = resolveVaultSessionDir(sessionId);
  if (!sessionDir) return null;
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex > 200000) return null;
  const chunkPath = path.resolve(sessionDir, `chunk-${chunkIndex}.bin`);
  if (!chunkPath.startsWith(sessionDir + path.sep)) return null;
  return chunkPath;
}

interface VaultSessionRecord {
  id: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  chunkSize: number;
  totalChunks: number;
  uploadedChunks: Set<number>;
  fileHash: string;
  encrypted: boolean;
  ivBase?: string;
  burnAfterDownload: boolean;
  downloadCount: number;
  createdAt: number;
  expiresAt: number;
  completed: boolean;
}

const vaultSessions = new Map<string, VaultSessionRecord>();

function serializeVaultSession(rec: VaultSessionRecord) {
  return {
    id: rec.id,
    fileName: rec.fileName,
    fileSize: rec.fileSize,
    mimeType: rec.mimeType,
    chunkSize: rec.chunkSize,
    totalChunks: rec.totalChunks,
    uploadedChunks: rec.uploadedChunks.size,
    presentChunkIndices: Array.from(rec.uploadedChunks).sort((a, b) => a - b),
    fileHash: rec.fileHash,
    encrypted: rec.encrypted,
    ivBase: rec.ivBase,
    burnAfterDownload: rec.burnAfterDownload,
    downloadCount: rec.downloadCount,
    createdAt: rec.createdAt,
    expiresAt: rec.expiresAt,
    completed: rec.completed,
  };
}

async function purgeVaultSession(sessionId: string): Promise<boolean> {
  const existed = vaultSessions.delete(sessionId);
  const dir = resolveVaultSessionDir(sessionId);
  if (dir && fs.existsSync(dir)) {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  return existed;
}

// Background automatic deletion sweeper for expired ephemeral vault sessions
const sweeper = setInterval(() => {
  const now = Date.now();
  for (const [id, rec] of vaultSessions.entries()) {
    if (now >= rec.expiresAt) {
      void purgeVaultSession(id);
    }
  }
}, 15_000);
sweeper.unref();

// --- Hybrid Signaling Rooms (WebSocket + HTTPS SSE/POST + Encrypted Chunk Relay) ---
interface PeerEndpoint {
  clientId: string;
  role: 'sender' | 'receiver';
  ws: WebSocket | null;
  sseRes: Response | null;
  lastSeenAt: number;
}

interface SignalingRoom {
  id: string;
  sender: PeerEndpoint | null;
  receivers: Map<string, PeerEndpoint>;
  relayChunks: Map<number, Buffer>;
  relayBytes: number;
  createdAt: number;
  lastActivityAt: number;
}

const MAX_ROOM_RELAY_BYTES = 64 * 1024 * 1024; // 64 MB rolling relay window per room
const signalingRooms = new Map<string, SignalingRoom>();

interface SocketMeta {
  sessionId?: string;
  role?: 'sender' | 'receiver';
  clientId?: string;
}

const socketMeta = new WeakMap<WebSocket, SocketMeta>();

function getOrCreateRoom(sessionId: string): SignalingRoom {
  let room = signalingRooms.get(sessionId);
  if (!room) {
    room = {
      id: sessionId,
      sender: null,
      receivers: new Map(),
      relayChunks: new Map(),
      relayBytes: 0,
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
    };
    signalingRooms.set(sessionId, room);
  }
  room.lastActivityAt = Date.now();
  return room;
}

function sendWs(ws: WebSocket | null | undefined, payload: unknown) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function dispatchToPeer(peer: PeerEndpoint | null | undefined, payload: unknown) {
  if (!peer) return;
  if (peer.ws && peer.ws.readyState === WebSocket.OPEN) {
    peer.ws.send(JSON.stringify(payload));
    return;
  }
  if (peer.sseRes && !peer.sseRes.writableEnded) {
    peer.sseRes.write(`data: ${JSON.stringify(payload)}\n\n`);
  }
}

function isPeerOnline(peer: PeerEndpoint | null | undefined): boolean {
  if (!peer) return false;
  if (peer.ws && peer.ws.readyState === WebSocket.OPEN) return true;
  if (peer.sseRes && !peer.sseRes.writableEnded) return true;
  return Date.now() - peer.lastSeenAt < 45_000;
}

function cleanupRoomIfEmpty(sessionId: string) {
  const room = signalingRooms.get(sessionId);
  if (!room) return;
  const senderAlive = isPeerOnline(room.sender);
  let activeRx = 0;
  for (const rx of room.receivers.values()) {
    if (isPeerOnline(rx)) activeRx += 1;
  }
  if (!senderAlive && activeRx === 0 && Date.now() - room.lastActivityAt > 120_000) {
    room.relayChunks.clear();
    room.relayBytes = 0;
    signalingRooms.delete(sessionId);
  }
}

const roomSweeper = setInterval(() => {
  for (const id of Array.from(signalingRooms.keys())) {
    cleanupRoomIfEmpty(id);
  }
}, 30_000);
roomSweeper.unref();

async function startServer() {
  const app = express();
  app.set('trust proxy', true);

  app.use('/api/vault/sessions/:id/chunks/:index', express.raw({
    type: 'application/octet-stream',
    limit: MAX_SINGLE_CHUNK_BYTES,
  }));

  app.use('/api/rooms/:id/relay-chunk/:index', express.raw({
    type: 'application/octet-stream',
    limit: MAX_SINGLE_CHUNK_BYTES,
  }));

  app.use(express.json({ limit: '2mb' }));

  // --- Health & Telemetry ---
  app.get('/api/health', async (_req: Request, res: Response) => {
    const vaultCapacity = await getVaultCapacity();
    res.json({
      status: 'operational',
      service: 'aetheris-transfer-engine',
      timestamp: Date.now(),
      maxFileBytes: MAX_FILE_BYTES,
      maxChunkBytes: MAX_SINGLE_CHUNK_BYTES,
      vaultCapacity,
      activeSignalingRooms: signalingRooms.size,
      activeVaultSessions: vaultSessions.size,
      protocols: ['WebRTC-DataChannel', 'HTTPS-Chunk-Vault', 'WSS-Signaling'],
    });
  });

  // --- ICE / TURN configuration ---
  // TURN_URLS: comma-separated (e.g. "turn:turn.example.com:3478,turns:turn.example.com:5349").
  // Without TURN, peers behind symmetric NAT fall back to the slower HTTP relay.
  app.get('/api/ice-config', (_req: Request, res: Response) => {
    const iceServers: Array<{ urls: string | string[]; username?: string; credential?: string }> = [
      { urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] },
    ];
    const turnUrls = (process.env.TURN_URLS || '')
      .split(',')
      .map((u) => u.trim())
      .filter((u) => /^turns?:/.test(u));
    if (turnUrls.length > 0) {
      iceServers.push({
        urls: turnUrls,
        username: process.env.TURN_USERNAME || undefined,
        credential: process.env.TURN_CREDENTIAL || undefined,
      });
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ iceServers });
  });

  app.get('/api/vault/capacity', async (_req: Request, res: Response) => {
    const vaultCapacity = await getVaultCapacity();
    res.json({
      ...vaultCapacity,
      maxFileBytes: MAX_FILE_BYTES,
      maxChunkBytes: MAX_SINGLE_CHUNK_BYTES,
    });
  });

  // --- Ecosystem Unified Transfer API ---
  app.get('/api/v1/ecosystem/routes', (_req: Request, res: Response) => {
    res.json({
      version: 'v1',
      baseEndpoint: '/api/v1',
      signalingWebSocket: '/ws/signaling',
      vaultEndpoint: '/api/vault/sessions',
      apps: [
        {
          id: 'verbatim-studio',
          name: 'The Verbatim Studio',
          domain: '4K & ProRes Production Stems',
          preferredTransport: 'webrtc-parallel-4x',
          maxFileSizeBytes: MAX_FILE_BYTES,
        },
        {
          id: 'clearcast-studio',
          name: 'Clearcast Studio',
          domain: 'Broadcast Audio & Master Deliverables',
          preferredTransport: 'webrtc-with-vault-fallback',
          maxFileSizeBytes: MAX_FILE_BYTES,
        },
        {
          id: 'aetheris-tech',
          name: 'Aetheris Technology',
          domain: 'Firmware Images & Hardware CAD Archives',
          preferredTransport: 'e2ee-sha256-verified',
          maxFileSizeBytes: MAX_FILE_BYTES,
        },
        {
          id: 'ask-intros',
          name: 'Ask Intros',
          domain: 'High-Bitrate Intro Reels & Press Kits',
          preferredTransport: 'progressive-playback-stream',
          maxFileSizeBytes: MAX_FILE_BYTES,
        },
      ],
    });
  });

  app.post('/api/v1/transfers/handshake', (req: Request, res: Response) => {
    const { appId, fileName, fileSize, mimeType, ttlSeconds } = req.body ?? {};
    const allowedApps = new Set(['verbatim-studio', 'clearcast-studio', 'aetheris-tech', 'ask-intros']);

    if (typeof appId !== 'string' || !allowedApps.has(appId)) {
      res.status(400).json({ error: 'Unknown ecosystem application identifier.' });
      return;
    }
    if (typeof fileName !== 'string' || fileName.trim().length === 0) {
      res.status(400).json({ error: 'Valid fileName is required.' });
      return;
    }
    if (typeof fileSize !== 'number' || !Number.isFinite(fileSize) || fileSize <= 0 || fileSize > MAX_FILE_BYTES) {
      res.status(400).json({ error: 'fileSize must be between 1 byte and 50 GB.' });
      return;
    }

    const sessionId = `aeth-${crypto.randomBytes(4).toString('hex')}`;
    const ttl = typeof ttlSeconds === 'number' && ttlSeconds >= 60 && ttlSeconds <= 86400 ? ttlSeconds : 3600;

    const recommendedChunkBytes =
      fileSize > 4 * 1024 * 1024 * 1024
        ? 12 * 1024 * 1024
        : fileSize > 512 * 1024 * 1024
          ? 8 * 1024 * 1024
          : fileSize > 64 * 1024 * 1024
            ? 4 * 1024 * 1024
            : 1048576;

    res.status(201).json({
      sessionId,
      appId,
      fileName: sanitizeFileName(fileName),
      fileSize,
      mimeType: typeof mimeType === 'string' ? mimeType : 'application/octet-stream',
      signalingPath: `/ws/signaling`,
      vaultInitPath: `/api/vault/sessions`,
      receivePath: `/?receive=${sessionId}`,
      recommendedChunkBytes,
      ttlSeconds: ttl,
      issuedAt: Date.now(),
    });
  });

  // --- Ephemeral Relay Vault API (for offline recipients / fallback storage) ---
  app.get('/api/vault/sessions', (_req: Request, res: Response) => {
    const now = Date.now();
    const list = [];
    for (const rec of vaultSessions.values()) {
      if (rec.expiresAt > now) {
        list.push(serializeVaultSession(rec));
      }
    }
    list.sort((a, b) => b.createdAt - a.createdAt);
    res.json({ sessions: list });
  });

  app.post('/api/vault/sessions', async (req: Request, res: Response) => {
    try {
      const body = req.body ?? {};
      const requestedId = typeof body.id === 'string' && isValidSessionId(body.id)
        ? body.id
        : `aeth-${crypto.randomBytes(4).toString('hex')}`;

      if (vaultSessions.has(requestedId)) {
        res.status(409).json({ error: 'Session ID already exists.' });
        return;
      }

      const fileName = sanitizeFileName(String(body.fileName || 'transfer.bin'));
      const fileSize = Number(body.fileSize);
      const chunkSize = Number(body.chunkSize || 524288);
      const totalChunks = Number(body.totalChunks);
      const ttlSeconds = Math.min(86400, Math.max(60, Number(body.ttlSeconds || 3600)));

      if (!Number.isFinite(fileSize) || fileSize <= 0 || fileSize > MAX_FILE_BYTES) {
        res.status(400).json({ error: 'File size exceeds 50 GB limit or is invalid.' });
        return;
      }
      if (!Number.isInteger(chunkSize) || chunkSize < 16384 || chunkSize > MAX_SINGLE_CHUNK_BYTES) {
        res.status(400).json({ error: 'Invalid chunkSize.' });
        return;
      }
      if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > 200000) {
        res.status(400).json({ error: 'Invalid totalChunks count.' });
        return;
      }

      const cap = await getVaultCapacity();
      if (cap.freeBytes > 0 && fileSize > cap.usableBytes) {
        const usableGb = (cap.usableBytes / (1024 * 1024 * 1024)).toFixed(2);
        res.status(507).json({
          error: `Temporary Vault currently has ${usableGb} GB available on server disk. Use Direct P2P (WebRTC) for files this size — peer-to-peer streams up to 50 GB directly with zero server storage.`,
          usableBytes: cap.usableBytes,
          freeBytes: cap.freeBytes,
        });
        return;
      }

      const sessionDir = resolveVaultSessionDir(requestedId);
      if (!sessionDir) {
        res.status(400).json({ error: 'Invalid session ID.' });
        return;
      }
      await fs.promises.mkdir(sessionDir, { recursive: true });

      const now = Date.now();
      const rec: VaultSessionRecord = {
        id: requestedId,
        fileName,
        fileSize,
        mimeType: typeof body.mimeType === 'string' ? body.mimeType.slice(0, 128) : 'application/octet-stream',
        chunkSize,
        totalChunks,
        uploadedChunks: new Set<number>(),
        fileHash: typeof body.fileHash === 'string' ? body.fileHash.slice(0, 128) : '',
        encrypted: Boolean(body.encrypted),
        ivBase: typeof body.ivBase === 'string' ? body.ivBase.slice(0, 64) : undefined,
        burnAfterDownload: Boolean(body.burnAfterDownload),
        downloadCount: 0,
        createdAt: now,
        expiresAt: now + ttlSeconds * 1000,
        completed: false,
      };

      vaultSessions.set(requestedId, rec);
      res.status(201).json({ session: serializeVaultSession(rec) });
    } catch {
      res.status(500).json({ error: 'Failed to initialize vault session.' });
    }
  });

  app.get('/api/vault/sessions/:id', (req: Request, res: Response) => {
    const id = req.params.id;
    if (!isValidSessionId(id)) {
      res.status(400).json({ error: 'Invalid session ID.' });
      return;
    }
    const rec = vaultSessions.get(id);
    if (!rec || Date.now() >= rec.expiresAt) {
      if (rec) void purgeVaultSession(id);
      res.status(404).json({ error: 'Transfer session not found or expired.' });
      return;
    }
    res.json({ session: serializeVaultSession(rec) });
  });

  app.put('/api/vault/sessions/:id/chunks/:index', async (req: Request, res: Response) => {
    const id = req.params.id;
    const chunkIndex = Number(req.params.index);
    if (!isValidSessionId(id) || !Number.isInteger(chunkIndex)) {
      res.status(400).json({ error: 'Invalid session or chunk index.' });
      return;
    }

    const rec = vaultSessions.get(id);
    if (!rec || Date.now() >= rec.expiresAt) {
      res.status(404).json({ error: 'Vault session not found or expired.' });
      return;
    }
    if (chunkIndex < 0 || chunkIndex >= rec.totalChunks) {
      res.status(400).json({ error: 'Chunk index out of bounds.' });
      return;
    }

    const chunkBuf = req.body;
    if (!Buffer.isBuffer(chunkBuf) || chunkBuf.length === 0) {
      res.status(400).json({ error: 'Empty or non-binary chunk payload.' });
      return;
    }

    const expectedHash = req.header('x-chunk-hash');
    if (expectedHash) {
      const actualHash = crypto.createHash('sha256').update(chunkBuf).digest('hex');
      if (actualHash !== expectedHash) {
        res.status(422).json({ error: 'Chunk integrity hash mismatch.' });
        return;
      }
    }

    const chunkPath = resolveVaultChunkPath(id, chunkIndex);
    if (!chunkPath) {
      res.status(400).json({ error: 'Invalid chunk storage path.' });
      return;
    }

    try {
      await fs.promises.writeFile(chunkPath, chunkBuf);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOSPC') {
        void purgeVaultSession(id);
        res.status(507).json({
          error: 'Temporary Vault ran out of disk space. Switch to Direct P2P (WebRTC) for direct device-to-device streaming up to 50 GB.',
        });
        return;
      }
      res.status(500).json({ error: 'Failed to store vault chunk.' });
      return;
    }

    rec.uploadedChunks.add(chunkIndex);
    if (rec.uploadedChunks.size === rec.totalChunks) {
      rec.completed = true;
    }

    res.json({
      chunkIndex,
      receivedBytes: chunkBuf.length,
      uploadedChunks: rec.uploadedChunks.size,
      totalChunks: rec.totalChunks,
      completed: rec.completed,
    });
  });

  app.get('/api/vault/sessions/:id/chunks/:index', async (req: Request, res: Response) => {
    const id = req.params.id;
    const chunkIndex = Number(req.params.index);
    if (!isValidSessionId(id) || !Number.isInteger(chunkIndex)) {
      res.status(400).json({ error: 'Invalid session or chunk index.' });
      return;
    }

    const rec = vaultSessions.get(id);
    if (!rec || Date.now() >= rec.expiresAt) {
      res.status(404).json({ error: 'Vault session not found or expired.' });
      return;
    }
    const chunkPath = resolveVaultChunkPath(id, chunkIndex);
    if (!chunkPath || !fs.existsSync(chunkPath)) {
      res.status(404).json({ error: 'Chunk not available.' });
      return;
    }

    res.setHeader('Content-Type', 'application/octet-stream');
    fs.createReadStream(chunkPath).pipe(res);
  });

  app.post('/api/vault/sessions/:id/downloaded', async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!isValidSessionId(id)) {
      res.status(400).json({ error: 'Invalid session ID.' });
      return;
    }
    const rec = vaultSessions.get(id);
    if (!rec) {
      res.status(404).json({ error: 'Vault session not found.' });
      return;
    }
    rec.downloadCount += 1;
    if (rec.burnAfterDownload) {
      await purgeVaultSession(id);
      res.json({ purged: true, downloadCount: rec.downloadCount });
      return;
    }
    res.json({ purged: false, downloadCount: rec.downloadCount });
  });

  app.get('/api/vault/sessions/:id/download', async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!isValidSessionId(id)) {
      res.status(400).json({ error: 'Invalid session ID.' });
      return;
    }
    const rec = vaultSessions.get(id);
    if (!rec || Date.now() >= rec.expiresAt) {
      res.status(404).json({ error: 'Vault session not found or expired.' });
      return;
    }
    if (!rec.completed) {
      res.status(409).json({ error: 'Upload not yet finalized.' });
      return;
    }

    res.setHeader('Content-Type', rec.mimeType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${rec.fileName}"`);

    try {
      for (let i = 0; i < rec.totalChunks; i++) {
        const chunkPath = resolveVaultChunkPath(id, i);
        if (!chunkPath || !fs.existsSync(chunkPath)) {
          res.destroy(new Error('Missing chunk during assembly'));
          return;
        }
        const buf = await fs.promises.readFile(chunkPath);
        if (!res.write(buf)) {
          await new Promise<void>((resolve) => res.once('drain', resolve));
        }
      }
      res.end();
      rec.downloadCount += 1;
      if (rec.burnAfterDownload) {
        await purgeVaultSession(id);
      }
    } catch {
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to stream vault file.' });
      }
    }
  });

  app.delete('/api/vault/sessions/:id', async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!isValidSessionId(id)) {
      res.status(400).json({ error: 'Invalid session ID.' });
      return;
    }
    const deleted = await purgeVaultSession(id);
    res.json({ deleted, id });
  });

  // --- HTTPS SSE + POST Room Signaling & Relay Fallback ---
  app.get('/api/rooms/:id/events', (req: Request, res: Response) => {
    const sessionId = req.params.id;
    const role = req.query.role === 'sender' ? 'sender' : req.query.role === 'receiver' ? 'receiver' : null;
    const clientId = typeof req.query.clientId === 'string' && req.query.clientId.length <= 64
      ? req.query.clientId
      : crypto.randomUUID();

    if (!isValidSessionId(sessionId) || !role) {
      res.status(400).json({ error: 'Invalid sessionId or role.' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const room = getOrCreateRoom(sessionId);
    let peer: PeerEndpoint;

    if (role === 'sender') {
      peer = room.sender ?? { clientId, role: 'sender', ws: null, sseRes: res, lastSeenAt: Date.now() };
      peer.clientId = clientId;
      peer.sseRes = res;
      peer.lastSeenAt = Date.now();
      room.sender = peer;

      dispatchToPeer(peer, {
        type: 'joined',
        sessionId,
        role: 'sender',
        clientId,
        receiverCount: room.receivers.size,
      });

      for (const [rxId, rxPeer] of room.receivers.entries()) {
        dispatchToPeer(rxPeer, { type: 'sender-online', sessionId });
        dispatchToPeer(peer, { type: 'receiver-joined', sessionId, clientId: rxId });
      }
    } else {
      peer = room.receivers.get(clientId) ?? { clientId, role: 'receiver', ws: null, sseRes: res, lastSeenAt: Date.now() };
      peer.sseRes = res;
      peer.lastSeenAt = Date.now();
      room.receivers.set(clientId, peer);

      dispatchToPeer(peer, {
        type: 'joined',
        sessionId,
        role: 'receiver',
        clientId,
        senderOnline: isPeerOnline(room.sender),
      });

      if (room.sender) {
        dispatchToPeer(room.sender, { type: 'receiver-joined', sessionId, clientId });
      }
    }

    const keepalive = setInterval(() => {
      if (!res.writableEnded) {
        peer.lastSeenAt = Date.now();
        res.write(': keepalive\n\n');
      }
    }, 15_000);

    req.on('close', () => {
      clearInterval(keepalive);
      if (peer.sseRes === res) peer.sseRes = null;
      if (role === 'sender' && room.sender === peer && !peer.ws) {
        for (const rxPeer of room.receivers.values()) {
          dispatchToPeer(rxPeer, { type: 'sender-offline', sessionId });
        }
      } else if (role === 'receiver' && !peer.ws) {
        room.receivers.delete(clientId);
        if (room.sender) {
          dispatchToPeer(room.sender, { type: 'receiver-left', sessionId, clientId });
        }
      }
      cleanupRoomIfEmpty(sessionId);
    });
  });

  app.post('/api/rooms/:id/signal', (req: Request, res: Response) => {
    const sessionId = req.params.id;
    if (!isValidSessionId(sessionId)) {
      res.status(400).json({ error: 'Invalid session ID.' });
      return;
    }
    const msg = req.body ?? {};
    const role = msg.role === 'sender' ? 'sender' : msg.role === 'receiver' ? 'receiver' : null;
    const clientId = typeof msg.clientId === 'string' ? msg.clientId : '';
    if (!role || !clientId || typeof msg.type !== 'string') {
      res.status(400).json({ error: 'Invalid signaling message.' });
      return;
    }

    const room = getOrCreateRoom(sessionId);
    const envelope = {
      ...msg,
      fromClientId: clientId,
      fromRole: role,
    };

    if (role === 'sender') {
      if (room.sender) room.sender.lastSeenAt = Date.now();
      if (typeof msg.targetClientId === 'string') {
        dispatchToPeer(room.receivers.get(msg.targetClientId), envelope);
      } else {
        for (const rxPeer of room.receivers.values()) {
          dispatchToPeer(rxPeer, envelope);
        }
      }
    } else {
      const rx = room.receivers.get(clientId);
      if (rx) rx.lastSeenAt = Date.now();
      dispatchToPeer(room.sender, envelope);
    }

    res.json({ ok: true });
  });

  app.put('/api/rooms/:id/relay-chunk/:index', (req: Request, res: Response) => {
    const sessionId = req.params.id;
    const chunkIndex = Number(req.params.index);
    if (!isValidSessionId(sessionId) || !Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex > 200000) {
      res.status(400).json({ error: 'Invalid session or chunk index.' });
      return;
    }
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      res.status(400).json({ error: 'Empty chunk payload.' });
      return;
    }

    const room = getOrCreateRoom(sessionId);
    const existing = room.relayChunks.get(chunkIndex);
    if (existing) room.relayBytes -= existing.length;

    // Backpressure if rolling relay buffer exceeds cap
    if (room.relayBytes + buf.length > MAX_ROOM_RELAY_BYTES) {
      res.status(429).json({ error: 'Relay buffer full; retry shortly.' });
      return;
    }

    room.relayChunks.set(chunkIndex, buf);
    room.relayBytes += buf.length;

    const targetClientId = req.header('x-target-client');
    const event = { type: 'relay-chunk-ready', chunkIndex, bytes: buf.length };
    if (targetClientId && room.receivers.has(targetClientId)) {
      dispatchToPeer(room.receivers.get(targetClientId), event);
    } else {
      for (const rxPeer of room.receivers.values()) {
        dispatchToPeer(rxPeer, event);
      }
    }

    res.json({ ok: true, chunkIndex, bytes: buf.length });
  });

  app.get('/api/rooms/:id/relay-chunk/:index', (req: Request, res: Response) => {
    const sessionId = req.params.id;
    const chunkIndex = Number(req.params.index);
    if (!isValidSessionId(sessionId) || !Number.isInteger(chunkIndex)) {
      res.status(400).json({ error: 'Invalid session or chunk index.' });
      return;
    }
    const room = signalingRooms.get(sessionId);
    const buf = room?.relayChunks.get(chunkIndex);
    if (!room || !buf) {
      res.status(404).json({ error: 'Relay chunk not found.' });
      return;
    }

    room.lastActivityAt = Date.now();
    res.setHeader('Content-Type', 'application/octet-stream');
    res.send(buf);

    // Free memory promptly once delivered in single-receiver sessions
    if (room.receivers.size <= 1) {
      room.relayChunks.delete(chunkIndex);
      room.relayBytes = Math.max(0, room.relayBytes - buf.length);
    }
  });

  // --- HTTP + WebSocket Server ---
  const server = http.createServer(app);
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_SINGLE_CHUNK_BYTES + 4096,
  });

  const aliveMap = new WeakMap<WebSocket, boolean>();

  server.on('upgrade', (req, socket, head) => {
    try {
      const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (reqUrl.pathname === '/ws/signaling') {
        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit('connection', ws, req);
        });
      }
    } catch {
      socket.destroy();
    }
  });

  const heartbeat = setInterval(() => {
    for (const client of wss.clients) {
      if (aliveMap.get(client) === false) {
        client.terminate();
        continue;
      }
      aliveMap.set(client, false);
      client.ping();
    }
  }, 20_000);
  heartbeat.unref();

  wss.on('connection', (ws: WebSocket) => {
    socketMeta.set(ws, {});
    aliveMap.set(ws, true);

    ws.on('pong', () => {
      aliveMap.set(ws, true);
    });

    ws.on('message', (raw, isBinary) => {
      const meta = socketMeta.get(ws);

      // Binary frames are encrypted relay fallback chunks forwarded strictly within the room
      if (isBinary) {
        if (!meta?.sessionId) return;
        const room = signalingRooms.get(meta.sessionId);
        if (!room) return;
        room.lastActivityAt = Date.now();

        if (meta.role === 'sender') {
          for (const rxPeer of room.receivers.values()) {
            if (rxPeer.ws && rxPeer.ws.readyState === WebSocket.OPEN) {
              rxPeer.ws.send(raw, { binary: true });
            }
          }
        } else if (room.sender?.ws && room.sender.ws.readyState === WebSocket.OPEN) {
          room.sender.ws.send(raw, { binary: true });
        }
        return;
      }

      try {
        const msg = JSON.parse(raw.toString());
        if (!msg || typeof msg.type !== 'string') return;

        if (msg.type === 'ping') {
          sendWs(ws, { type: 'pong' });
          return;
        }

        if (msg.type === 'join') {
          const { sessionId, role, clientId } = msg;
          if (!isValidSessionId(sessionId) || (role !== 'sender' && role !== 'receiver')) {
            sendWs(ws, { type: 'error', message: 'Invalid signaling room or role.' });
            return;
          }
          const cid = typeof clientId === 'string' && clientId.length <= 64 ? clientId : crypto.randomUUID();
          const room = getOrCreateRoom(sessionId);

          socketMeta.set(ws, { sessionId, role, clientId: cid });

          if (role === 'sender') {
            const peer: PeerEndpoint = room.sender ?? {
              clientId: cid,
              role: 'sender',
              ws,
              sseRes: null,
              lastSeenAt: Date.now(),
            };
            peer.clientId = cid;
            peer.ws = ws;
            peer.lastSeenAt = Date.now();
            room.sender = peer;

            sendWs(ws, {
              type: 'joined',
              sessionId,
              role: 'sender',
              clientId: cid,
              receiverCount: room.receivers.size,
            });
            for (const [rxId, rxPeer] of room.receivers.entries()) {
              dispatchToPeer(rxPeer, { type: 'sender-online', sessionId });
              sendWs(ws, { type: 'receiver-joined', sessionId, clientId: rxId });
            }
          } else {
            const peer: PeerEndpoint = room.receivers.get(cid) ?? {
              clientId: cid,
              role: 'receiver',
              ws,
              sseRes: null,
              lastSeenAt: Date.now(),
            };
            peer.ws = ws;
            peer.lastSeenAt = Date.now();
            room.receivers.set(cid, peer);

            sendWs(ws, {
              type: 'joined',
              sessionId,
              role: 'receiver',
              clientId: cid,
              senderOnline: isPeerOnline(room.sender),
            });
            if (room.sender) {
              dispatchToPeer(room.sender, { type: 'receiver-joined', sessionId, clientId: cid });
            }
          }
          return;
        }

        if (!meta?.sessionId) return;
        const room = signalingRooms.get(meta.sessionId);
        if (!room) return;
        room.lastActivityAt = Date.now();

        // Forward WebRTC signaling + encrypted relay control payloads strictly within the room (WS or SSE)
        if (
          msg.type === 'offer' ||
          msg.type === 'answer' ||
          msg.type === 'ice-candidate' ||
          msg.type === 'transfer-control' ||
          msg.type === 'relay-control'
        ) {
          const envelope = {
            ...msg,
            fromClientId: meta.clientId,
            fromRole: meta.role,
          };

          if (meta.role === 'sender') {
            if (typeof msg.targetClientId === 'string') {
              dispatchToPeer(room.receivers.get(msg.targetClientId), envelope);
            } else {
              for (const rxPeer of room.receivers.values()) {
                dispatchToPeer(rxPeer, envelope);
              }
            }
          } else {
            dispatchToPeer(room.sender, envelope);
          }
        }
      } catch {
        sendWs(ws, { type: 'error', message: 'Malformed signaling payload.' });
      }
    });

    ws.on('close', () => {
      const meta = socketMeta.get(ws);
      if (!meta?.sessionId) return;
      const room = signalingRooms.get(meta.sessionId);
      if (!room) return;

      if (meta.role === 'sender' && room.sender?.ws === ws) {
        room.sender.ws = null;
        if (!room.sender.sseRes) {
          for (const rxPeer of room.receivers.values()) {
            dispatchToPeer(rxPeer, { type: 'sender-offline', sessionId: meta.sessionId });
          }
        }
      } else if (meta.role === 'receiver' && meta.clientId) {
        const rxPeer = room.receivers.get(meta.clientId);
        if (rxPeer && rxPeer.ws === ws) {
          rxPeer.ws = null;
          if (!rxPeer.sseRes) {
            room.receivers.delete(meta.clientId);
            if (room.sender) {
              dispatchToPeer(room.sender, {
                type: 'receiver-left',
                sessionId: meta.sessionId,
                clientId: meta.clientId,
              });
            }
          }
        }
      }

      cleanupRoomIfEmpty(meta.sessionId);
    });
  });

  // --- Vite Dev Middleware / Production Static ---
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: { server, path: '/__vite_hmr' },
        watch: process.env.DISABLE_HMR === 'true' ? null : {},
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.use((_req: Request, res: Response) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Aetheris Transfer server listening on http://0.0.0.0:${PORT}`);
  });
}

void startServer();
