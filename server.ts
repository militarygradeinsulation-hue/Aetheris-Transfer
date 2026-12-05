import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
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
const MAX_SINGLE_CHUNK_BYTES = 32 * 1024 * 1024; // 32 MB per HTTP chunk upload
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

interface DriveBridgeInfo {
  fileId: string;
  accessToken: string;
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
  sourceType: 'disk' | 'drive-bridge';
  driveBridge?: DriveBridgeInfo;
  sseSubscribers: Set<Response>;
  chunkWaiters: Set<() => void>;
}

const vaultSessions = new Map<string, VaultSessionRecord>();
const completedFingerprintMap = new Map<string, string>();

const BRIDGE_ID_RE = /^drv-[a-f0-9]{12}$/;
const DRIVE_FILE_ID_RE = /^[a-zA-Z0-9_-]{5,128}$/;

interface DriveGatewaySession {
  id: string;
  secretHash: Buffer;
  ownerEmail: string;
  accessToken: string;
  allowedOrigins: Set<string>;
  createdAt: number;
  expiresAt: number;
}

const driveGatewaySessions = new Map<string, DriveGatewaySession>();

const GATEWAY_EXPORT_MAP: Record<string, { mimeType: string; ext: string }> = {
  'application/vnd.google-apps.document': {
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ext: '.docx',
  },
  'application/vnd.google-apps.spreadsheet': {
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ext: '.xlsx',
  },
  'application/vnd.google-apps.presentation': {
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    ext: '.pptx',
  },
  'application/vnd.google-apps.drawing': {
    mimeType: 'image/png',
    ext: '.png',
  },
};

function normalizeAllowedOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const isLocalHttp =
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
    if (parsed.protocol !== 'https:' && !isLocalHttp) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function purgeDriveGatewaySession(bridgeId: string): boolean {
  const rec = driveGatewaySessions.get(bridgeId);
  if (rec) {
    rec.accessToken = '';
  }
  return driveGatewaySessions.delete(bridgeId);
}

function sha256Buffer(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

function verifyBearerSecret(authHeader: string, expectedHash: Buffer): boolean {
  if (!authHeader.startsWith('Bearer ')) return false;
  const token = authHeader.slice(7).trim();
  if (!token) return false;
  const providedHash = sha256Buffer(token);
  return providedHash.length === expectedHash.length && crypto.timingSafeEqual(providedHash, expectedHash);
}

function headerSafeFileName(name: string): string {
  return (sanitizeFileName(name) || 'aetheris-file.bin').replace(/["\\]/g, '_');
}

function pipeDriveMediaToResponse(opts: {
  req: Request;
  res: Response;
  url: string;
  accessToken: string;
  rangeHeader?: string;
  mimeType: string;
  fileName: string;
  disposition: 'inline' | 'attachment';
  totalSize?: number;
  rangeStart?: number;
  rangeEnd?: number;
  isPartial?: boolean;
  onAuthExpired?: () => void;
  onComplete?: () => void;
}): void {
  const {
    req,
    res,
    accessToken,
    rangeHeader,
    mimeType,
    fileName,
    disposition,
    totalSize = 0,
    rangeStart = 0,
    rangeEnd = 0,
    isPartial = false,
    onAuthExpired,
    onComplete,
  } = opts;

  let activeUpstreamReq: http.ClientRequest | null = null;
  let activeUpstreamRes: http.IncomingMessage | null = null;
  let closedByClient = false;

  const abortUpstream = () => {
    closedByClient = true;
    activeUpstreamReq?.destroy();
    activeUpstreamRes?.destroy();
  };

  res.on('close', () => {
    if (!res.writableEnded) {
      abortUpstream();
    }
  });

  const openHop = (targetUrl: string, hopsLeft: number, includeAuth: boolean) => {
    if (closedByClient || res.destroyed) return;
    let parsed: URL;
    try {
      parsed = new URL(targetUrl);
    } catch {
      if (!res.headersSent) res.status(502).json({ error: 'Invalid Google Drive redirect URL.' });
      return;
    }

    const headers: Record<string, string> = {
      'Accept-Encoding': 'identity',
    };
    if (includeAuth) {
      headers.Authorization = `Bearer ${accessToken}`;
    }
    if (rangeHeader) {
      headers.Range = rangeHeader;
    }

    const upstreamReq = https.request(
      parsed,
      {
        method: 'GET',
        headers,
        timeout: 0,
      },
      (upstreamRes) => {
        activeUpstreamRes = upstreamRes;
        const status = upstreamRes.statusCode ?? 502;

        if (
          (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) &&
          upstreamRes.headers.location &&
          hopsLeft > 0
        ) {
          upstreamRes.resume();
          const nextUrl = new URL(upstreamRes.headers.location, parsed).toString();
          const nextHost = new URL(nextUrl).hostname;
          const keepAuth = nextHost.endsWith('.googleapis.com') || nextHost === 'googleapis.com';
          openHop(nextUrl, hopsLeft - 1, keepAuth);
          return;
        }

        if (status === 401) {
          upstreamRes.resume();
          onAuthExpired?.();
          if (!res.headersSent) {
            res.status(401).json({
              error: 'Google Drive authorization expired. Re-connect Google Drive and create a fresh link.',
            });
          }
          return;
        }

        if (status < 200 || status >= 300) {
          const chunks: Buffer[] = [];
          let collected = 0;
          upstreamRes.on('data', (chunk: Buffer) => {
            if (collected < 8192) {
              chunks.push(chunk);
              collected += chunk.length;
            }
          });
          upstreamRes.on('end', () => {
            if (res.headersSent) return;
            let message = `Google Drive upstream stream failed (${status}).`;
            try {
              const parsedErr = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              if (parsedErr?.error?.message) message = parsedErr.error.message;
            } catch {
              // ignore non-JSON error body
            }
            res.status(status).json({ error: message });
          });
          return;
        }

        if (closedByClient || res.destroyed) {
          upstreamRes.destroy();
          return;
        }

        const safeName = headerSafeFileName(fileName);
        const encodedName = encodeURIComponent(safeName);
        const upstreamEncoding = (upstreamRes.headers['content-encoding'] || '').toLowerCase();
        const isIdentity = !upstreamEncoding || upstreamEncoding === 'identity';
        const rawUpstreamLen = Number(upstreamRes.headers['content-length'] || 0);
        const expectedPartialLen = isPartial && totalSize > 0 ? rangeEnd - rangeStart + 1 : 0;

        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Accel-Buffering', 'no');
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Type', mimeType || 'application/octet-stream');
        res.setHeader(
          'Content-Disposition',
          `${disposition}; filename="${safeName}"; filename*=UTF-8''${encodedName}`
        );

        if (isPartial && totalSize > 0 && status === 206) {
          res.status(206);
          res.setHeader(
            'Content-Range',
            upstreamRes.headers['content-range'] || `bytes ${rangeStart}-${rangeEnd}/${totalSize}`
          );
          if (isIdentity && rawUpstreamLen > 0) {
            res.setHeader('Content-Length', String(rawUpstreamLen));
          } else if (isIdentity && expectedPartialLen > 0) {
            res.setHeader('Content-Length', String(expectedPartialLen));
          }
        } else if (isIdentity && rawUpstreamLen > 0) {
          res.setHeader('Content-Length', String(rawUpstreamLen));
        } else if (isIdentity && totalSize > 0 && !isPartial) {
          res.setHeader('Content-Length', String(totalSize));
        }

        if (req.method === 'HEAD') {
          upstreamRes.destroy();
          res.end();
          return;
        }

        res.flushHeaders?.();

        let streamFailed = false;
        upstreamRes.on('error', () => {
          streamFailed = true;
          if (!res.destroyed) res.destroy();
        });
        upstreamRes.on('end', () => {
          if (!streamFailed && !closedByClient && !res.destroyed) {
            onComplete?.();
          }
        });
        upstreamRes.pipe(res);
      }
    );

    activeUpstreamReq = upstreamReq;
    upstreamReq.setTimeout(0);
    upstreamReq.on('error', () => {
      if (closedByClient || res.destroyed) return;
      if (!res.headersSent) {
        res.status(502).json({ error: 'Failed to stream Google Drive file.' });
      } else if (!res.destroyed) {
        res.destroy();
      }
    });
    upstreamReq.end();
  };

  openHop(opts.url, 5, true);
}

function fingerprintKey(fileHash: string, fileSize: number): string {
  return `${fileHash}:${fileSize}`;
}

function serializeVaultSession(rec: VaultSessionRecord) {
  return {
    id: rec.id,
    fileName: rec.fileName,
    fileSize: rec.fileSize,
    mimeType: rec.mimeType,
    chunkSize: rec.chunkSize,
    totalChunks: rec.totalChunks,
    uploadedChunks: rec.driveBridge ? rec.totalChunks : rec.uploadedChunks.size,
    presentChunkIndices: rec.driveBridge ? [] : Array.from(rec.uploadedChunks).sort((a, b) => a - b),
    fileHash: rec.fileHash,
    encrypted: rec.encrypted,
    ivBase: rec.ivBase,
    burnAfterDownload: rec.burnAfterDownload,
    downloadCount: rec.downloadCount,
    createdAt: rec.createdAt,
    expiresAt: rec.expiresAt,
    completed: rec.completed,
    sourceType: rec.sourceType,
  };
}

function notifyVaultSubscribers(rec: VaultSessionRecord, eventName: string, payload: unknown) {
  const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of rec.sseSubscribers) {
    if (!res.writableEnded) {
      res.write(frame);
    } else {
      rec.sseSubscribers.delete(res);
    }
  }
}

async function purgeVaultSession(sessionId: string): Promise<boolean> {
  const rec = vaultSessions.get(sessionId);
  if (rec) {
    if (rec.fileHash && !rec.encrypted) {
      const fpKey = fingerprintKey(rec.fileHash, rec.fileSize);
      if (completedFingerprintMap.get(fpKey) === sessionId) {
        completedFingerprintMap.delete(fpKey);
      }
    }
    if (rec.driveBridge) {
      rec.driveBridge.accessToken = '';
      rec.driveBridge = undefined;
    }
    for (const res of rec.sseSubscribers) {
      if (!res.writableEnded) {
        res.end();
      }
    }
    rec.sseSubscribers.clear();
    for (const wake of rec.chunkWaiters) {
      wake();
    }
    rec.chunkWaiters.clear();
  }
  const existed = vaultSessions.delete(sessionId);
  const dir = resolveVaultSessionDir(sessionId);
  if (dir && fs.existsSync(dir)) {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  return existed;
}

// Background automatic deletion sweeper for expired ephemeral vault & gateway sessions
const sweeper = setInterval(() => {
  const now = Date.now();
  for (const [id, rec] of vaultSessions.entries()) {
    if (now >= rec.expiresAt) {
      void purgeVaultSession(id);
    }
  }
  for (const [bridgeId, bridgeRec] of driveGatewaySessions.entries()) {
    if (now >= bridgeRec.expiresAt) {
      purgeDriveGatewaySession(bridgeId);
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

const MAX_ROOM_RELAY_BYTES = 256 * 1024 * 1024; // 256 MB rolling relay window per room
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

  // Validated CORS for capability-URL vault transfers, public metadata, and ecosystem APIs
  app.use((req, res, next) => {
    const reqPath = req.path;
    const isCrossOriginCapabilityRoute =
      /^\/api\/vault\/sessions\/[^/]+(?:\/(?:download|events|chunks\/\d+|downloaded))?$/.test(reqPath) ||
      /^\/api\/v1\//.test(reqPath) ||
      reqPath === '/api/health' ||
      reqPath === '/api/ice-config';

    if (!isCrossOriginCapabilityRoute) {
      next();
      return;
    }

    const origin = normalizeAllowedOrigin(req.header('origin'));
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Range, X-Chunk-Hash');
      res.setHeader(
        'Access-Control-Expose-Headers',
        'Content-Length, Content-Range, Accept-Ranges, Content-Disposition'
      );
    }

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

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
      fileSize > 1024 * 1024 * 1024
        ? 16 * 1024 * 1024
        : fileSize > 256 * 1024 * 1024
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

      const fileHash = typeof body.fileHash === 'string' ? body.fileHash.slice(0, 128) : '';
      const encrypted = Boolean(body.encrypted);

      // Content-addressed instant deduplication for matching active unencrypted uploads
      let dedupSource: VaultSessionRecord | null = null;
      if (!encrypted && fileHash) {
        const existingId = completedFingerprintMap.get(fingerprintKey(fileHash, fileSize));
        const candidate = existingId ? vaultSessions.get(existingId) : undefined;
        if (
          candidate &&
          Date.now() < candidate.expiresAt &&
          candidate.completed &&
          !candidate.encrypted &&
          candidate.sourceType === 'disk' &&
          candidate.chunkSize === chunkSize &&
          candidate.totalChunks === totalChunks
        ) {
          dedupSource = candidate;
        }
      }

      if (!dedupSource) {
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
      }

      const sessionDir = resolveVaultSessionDir(requestedId);
      if (!sessionDir) {
        res.status(400).json({ error: 'Invalid session ID.' });
        return;
      }
      await fs.promises.mkdir(sessionDir, { recursive: true });

      const uploadedChunks = new Set<number>();
      let completed = false;

      if (dedupSource) {
        try {
          for (let i = 0; i < totalChunks; i++) {
            const srcPath = resolveVaultChunkPath(dedupSource.id, i);
            const dstPath = resolveVaultChunkPath(requestedId, i);
            if (!srcPath || !dstPath || !fs.existsSync(srcPath)) {
              throw new Error('Missing dedup chunk');
            }
            await fs.promises.link(srcPath, dstPath);
            uploadedChunks.add(i);
          }
          completed = uploadedChunks.size === totalChunks;
        } catch {
          uploadedChunks.clear();
          completed = false;
        }
      }

      const now = Date.now();
      const rec: VaultSessionRecord = {
        id: requestedId,
        fileName,
        fileSize,
        mimeType: typeof body.mimeType === 'string' ? body.mimeType.slice(0, 128) : 'application/octet-stream',
        chunkSize,
        totalChunks,
        uploadedChunks,
        fileHash,
        encrypted,
        ivBase: typeof body.ivBase === 'string' ? body.ivBase.slice(0, 64) : undefined,
        burnAfterDownload: Boolean(body.burnAfterDownload),
        downloadCount: 0,
        createdAt: now,
        expiresAt: now + ttlSeconds * 1000,
        completed,
        sourceType: 'disk',
        sseSubscribers: new Set(),
        chunkWaiters: new Set(),
      };

      vaultSessions.set(requestedId, rec);
      res.status(201).json({ session: serializeVaultSession(rec), deduplicated: completed });
    } catch {
      res.status(500).json({ error: 'Failed to initialize vault session.' });
    }
  });

  // Instant Cloud-to-Cloud Drive Bridge: 0s upload, 0 bytes of server disk
  app.post('/api/vault/drive-bridge', async (req: Request, res: Response) => {
    try {
      const authHeader = req.header('authorization') || '';
      const accessToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!accessToken) {
        res.status(401).json({ error: 'Google Drive authorization bearer token is required.' });
        return;
      }

      const body = req.body ?? {};
      const requestedId = typeof body.id === 'string' && isValidSessionId(body.id)
        ? body.id
        : `aeth-${crypto.randomBytes(4).toString('hex')}`;

      if (vaultSessions.has(requestedId)) {
        res.status(409).json({ error: 'Session ID already exists.' });
        return;
      }

      const fileId = typeof body.fileId === 'string' ? body.fileId.trim() : '';
      const fileName = sanitizeFileName(String(body.fileName || 'drive-file.bin'));
      const fileSize = Number(body.fileSize);
      const chunkSize = Number(body.chunkSize || 16 * 1024 * 1024);
      const ttlSeconds = Math.min(86400, Math.max(60, Number(body.ttlSeconds || 3600)));

      if (!fileId || fileId.length > 256) {
        res.status(400).json({ error: 'Valid Google Drive fileId is required.' });
        return;
      }
      if (!Number.isFinite(fileSize) || fileSize <= 0 || fileSize > MAX_FILE_BYTES) {
        res.status(400).json({ error: 'File size must be between 1 byte and 50 GB.' });
        return;
      }
      if (!Number.isInteger(chunkSize) || chunkSize < 16384 || chunkSize > MAX_SINGLE_CHUNK_BYTES) {
        res.status(400).json({ error: 'Invalid chunkSize.' });
        return;
      }

      // Quick metadata verification with Google Drive before issuing instant link
      const verifyRes = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,size&supportsAllDrives=true`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      if (verifyRes.status === 401) {
        res.status(401).json({ error: 'Google Drive session expired. Please sign in with Google again.' });
        return;
      }
      if (!verifyRes.ok) {
        const errBody = await verifyRes.json().catch(() => null);
        res.status(verifyRes.status).json({
          error: errBody?.error?.message || 'Unable to verify Google Drive file access.',
        });
        return;
      }

      const totalChunks = Math.max(1, Math.ceil(fileSize / chunkSize));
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
        encrypted: false,
        burnAfterDownload: Boolean(body.burnAfterDownload),
        downloadCount: 0,
        createdAt: now,
        expiresAt: now + ttlSeconds * 1000,
        completed: true,
        sourceType: 'drive-bridge',
        driveBridge: { fileId, accessToken },
        sseSubscribers: new Set(),
        chunkWaiters: new Set(),
      };

      vaultSessions.set(requestedId, rec);
      res.status(201).json({ session: serializeVaultSession(rec) });
    } catch {
      res.status(500).json({ error: 'Failed to create Google Drive cloud bridge session.' });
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

  // Live SSE feed for stream-while-uploading downloads
  app.get('/api/vault/sessions/:id/events', (req: Request, res: Response) => {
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

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    rec.sseSubscribers.add(res);
    res.write(
      `event: snapshot\ndata: ${JSON.stringify({
        uploadedChunks: rec.driveBridge ? rec.totalChunks : rec.uploadedChunks.size,
        totalChunks: rec.totalChunks,
        presentChunkIndices: rec.driveBridge ? [] : Array.from(rec.uploadedChunks).sort((a, b) => a - b),
        completed: rec.completed,
      })}\n\n`
    );

    const keepalive = setInterval(() => {
      if (!res.writableEnded) {
        res.write(': keepalive\n\n');
      }
    }, 15_000);

    req.on('close', () => {
      clearInterval(keepalive);
      rec.sseSubscribers.delete(res);
    });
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
    if (rec.sourceType === 'drive-bridge') {
      res.status(409).json({ error: 'Drive bridge sessions stream directly from Google Drive.' });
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
      if (rec.fileHash && !rec.encrypted) {
        completedFingerprintMap.set(fingerprintKey(rec.fileHash, rec.fileSize), rec.id);
      }
    }

    for (const wake of rec.chunkWaiters) {
      wake();
    }

    notifyVaultSubscribers(rec, 'chunk-ready', {
      chunkIndex,
      uploadedChunks: rec.uploadedChunks.size,
      totalChunks: rec.totalChunks,
      completed: rec.completed,
    });
    if (rec.completed) {
      notifyVaultSubscribers(rec, 'completed', {
        uploadedChunks: rec.uploadedChunks.size,
        totalChunks: rec.totalChunks,
      });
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

    if (rec.driveBridge) {
      if (chunkIndex < 0 || chunkIndex >= rec.totalChunks) {
        res.status(400).json({ error: 'Chunk index out of bounds.' });
        return;
      }
      const start = chunkIndex * rec.chunkSize;
      const endInclusive = Math.min(rec.fileSize, start + rec.chunkSize) - 1;
      const len = endInclusive - start + 1;
      pipeDriveMediaToResponse({
        req,
        res,
        url: `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(rec.driveBridge.fileId)}?alt=media&supportsAllDrives=true`,
        accessToken: rec.driveBridge.accessToken,
        rangeHeader: `bytes=${start}-${endInclusive}`,
        mimeType: 'application/octet-stream',
        fileName: `${rec.fileName}.chunk-${chunkIndex}`,
        disposition: 'attachment',
        totalSize: len,
        isPartial: false,
      });
      return;
    }

    const chunkPath = resolveVaultChunkPath(id, chunkIndex);
    if (!chunkPath || !fs.existsSync(chunkPath)) {
      res.status(404).json({ error: 'Chunk not available yet.' });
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
    if (rec.encrypted) {
      res.status(409).json({ error: 'Encrypted files must be decrypted client-side via Receive tab.' });
      return;
    }

    const disposition = req.query.inline === '1' ? 'inline' : 'attachment';
    const encodedName = encodeURIComponent(rec.fileName);
    const rangeHeader = req.header('range');
    let start = 0;
    let end = rec.fileSize - 1;
    let isPartial = false;

    if (rangeHeader && /^bytes=\d*-\d*$/i.test(rangeHeader.trim())) {
      const [rawStart, rawEnd] = rangeHeader.replace(/^bytes=/i, '').split('-');
      if (rawStart === '' && rawEnd !== '') {
        const suffix = Number(rawEnd);
        if (Number.isFinite(suffix) && suffix > 0) {
          start = Math.max(0, rec.fileSize - suffix);
          isPartial = true;
        }
      } else {
        const parsedStart = Number(rawStart || 0);
        const parsedEnd = rawEnd ? Number(rawEnd) : rec.fileSize - 1;
        if (Number.isFinite(parsedStart) && parsedStart >= 0 && parsedStart < rec.fileSize) {
          start = parsedStart;
          end = Math.min(rec.fileSize - 1, Number.isFinite(parsedEnd) ? parsedEnd : rec.fileSize - 1);
          if (end < start) {
            res.status(416).setHeader('Content-Range', `bytes */${rec.fileSize}`).end();
            return;
          }
          isPartial = true;
        }
      }
    }

    const safeName = headerSafeFileName(rec.fileName);
    const applyDownloadHeaders = (byteLength: number) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Accel-Buffering', 'no');
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', rec.mimeType || 'application/octet-stream');
      res.setHeader(
        'Content-Disposition',
        `${disposition}; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`
      );
      res.setHeader('Content-Length', String(byteLength));
      if (isPartial) {
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${rec.fileSize}`);
      }
    };

    const contentLen = end - start + 1;

    if (rec.driveBridge) {
      const rangeStr =
        isPartial || start > 0 || end < rec.fileSize - 1 ? `bytes=${start}-${end}` : undefined;
      pipeDriveMediaToResponse({
        req,
        res,
        url: `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(rec.driveBridge.fileId)}?alt=media&supportsAllDrives=true`,
        accessToken: rec.driveBridge.accessToken,
        rangeHeader: rangeStr,
        mimeType: rec.mimeType || 'application/octet-stream',
        fileName: safeName,
        disposition,
        totalSize: rec.fileSize,
        rangeStart: start,
        rangeEnd: end,
        isPartial,
        onComplete: () => {
          if (!isPartial || end === rec.fileSize - 1) {
            rec.downloadCount += 1;
            if (rec.burnAfterDownload && !isPartial) {
              void purgeVaultSession(id);
            }
          }
        },
      });
      return;
    }

    if (req.method === 'HEAD') {
      applyDownloadHeaders(contentLen);
      res.end();
      return;
    }

    const waitForChunk = (chunkIndex: number): Promise<boolean> => {
      if (rec.uploadedChunks.has(chunkIndex)) return Promise.resolve(true);
      if (req.destroyed || res.destroyed || !vaultSessions.has(id) || Date.now() >= rec.expiresAt) {
        return Promise.resolve(false);
      }
      return new Promise<boolean>((resolve) => {
        const onWake = () => {
          if (rec.uploadedChunks.has(chunkIndex)) {
            cleanup();
            resolve(true);
          } else if (!vaultSessions.has(id) || Date.now() >= rec.expiresAt || req.destroyed || res.destroyed) {
            cleanup();
            resolve(false);
          }
        };
        const onClose = () => {
          cleanup();
          resolve(false);
        };
        const timer = setInterval(onWake, 1000);
        const cleanup = () => {
          clearInterval(timer);
          rec.chunkWaiters.delete(onWake);
          req.off('close', onClose);
        };
        rec.chunkWaiters.add(onWake);
        req.on('close', onClose);
      });
    };

    applyDownloadHeaders(contentLen);
    res.flushHeaders?.();

    try {
      const startChunk = Math.floor(start / rec.chunkSize);
      const endChunk = Math.floor(end / rec.chunkSize);
      for (let i = startChunk; i <= endChunk; i++) {
        if (req.destroyed || res.destroyed) return;
        if (!rec.uploadedChunks.has(i)) {
          const ready = await waitForChunk(i);
          if (!ready || req.destroyed || res.destroyed) {
            if (!res.destroyed) res.destroy();
            return;
          }
        }
        const chunkPath = resolveVaultChunkPath(id, i);
        if (!chunkPath || !fs.existsSync(chunkPath)) {
          res.destroy(new Error('Missing chunk during assembly'));
          return;
        }
        const buf = await fs.promises.readFile(chunkPath);
        const chunkOffsetStart = i * rec.chunkSize;
        const sliceFrom = Math.max(0, start - chunkOffsetStart);
        const sliceTo = Math.min(buf.length, end - chunkOffsetStart + 1);
        const out = sliceFrom === 0 && sliceTo === buf.length ? buf : buf.subarray(sliceFrom, sliceTo);
        if (!res.write(out)) {
          await new Promise<void>((resolve) => res.once('drain', resolve));
        }
      }
      res.end();
      if (!isPartial || end === rec.fileSize - 1) {
        rec.downloadCount += 1;
        if (rec.burnAfterDownload && !isPartial) {
          await purgeVaultSession(id);
        }
      }
    } catch {
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to stream vault file.' });
      } else if (!res.destroyed) {
        res.destroy();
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

  // --- Authenticated Cross-Website Google Drive Gateway (strict origin + bearer secret, RAM-only) ---
  app.post('/api/bridge/drive/session', async (req: Request, res: Response) => {
    try {
      const authHeader = req.header('authorization') || '';
      const accessToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!accessToken) {
        res.status(401).json({ error: 'Google OAuth 2.0 bearer token is required.' });
        return;
      }

      const userRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!userRes.ok) {
        res.status(401).json({ error: 'Google OAuth 2.0 token could not be verified.' });
        return;
      }
      const userInfo = (await userRes.json()) as { email?: string };
      const ownerEmail = typeof userInfo.email === 'string' ? userInfo.email.trim() : '';
      if (!ownerEmail) {
        res.status(401).json({ error: 'Unable to determine Google account email for bridge session.' });
        return;
      }

      const body = req.body ?? {};
      const rawOrigins: unknown[] = Array.isArray(body.allowedOrigins) ? body.allowedOrigins : [];
      const allowedOrigins = new Set<string>();
      for (const candidate of rawOrigins.slice(0, 20)) {
        const norm = normalizeAllowedOrigin(candidate);
        if (norm) allowedOrigins.add(norm);
      }

      const ownOrigin = normalizeAllowedOrigin(req.header('origin') || `${req.protocol}://${req.get('host') || ''}`);
      if (ownOrigin) {
        allowedOrigins.add(ownOrigin);
      }
      if (allowedOrigins.size === 0) {
        res.status(400).json({ error: 'At least one valid HTTPS or localhost origin is required.' });
        return;
      }

      const ttlSeconds = Math.min(86400, Math.max(60, Number(body.ttlSeconds || 3600)));
      const bridgeId = `drv-${crypto.randomBytes(6).toString('hex')}`;
      const bridgeSecret = crypto.randomBytes(24).toString('base64url');
      const now = Date.now();

      const rec: DriveGatewaySession = {
        id: bridgeId,
        secretHash: sha256Buffer(bridgeSecret),
        ownerEmail,
        accessToken,
        allowedOrigins,
        createdAt: now,
        expiresAt: now + ttlSeconds * 1000,
      };
      driveGatewaySessions.set(bridgeId, rec);

      res.status(201).json({
        bridgeId,
        bridgeSecret,
        ownerEmail,
        allowedOrigins: Array.from(allowedOrigins),
        expiresAt: rec.expiresAt,
        gatewayBasePath: `/api/bridge/drive/${bridgeId}`,
      });
    } catch {
      res.status(500).json({ error: 'Failed to provision cross-website Google Drive gateway.' });
    }
  });

  app.use('/api/bridge/drive/:bridgeId', (req: Request, res: Response, next) => {
    const bridgeId = req.params.bridgeId;
    if (!BRIDGE_ID_RE.test(bridgeId)) {
      res.status(400).json({ error: 'Invalid Drive bridge ID.' });
      return;
    }
    const rec = driveGatewaySessions.get(bridgeId);
    if (!rec || Date.now() >= rec.expiresAt) {
      if (rec) purgeDriveGatewaySession(bridgeId);
      res.status(404).json({ error: 'Drive bridge session not found or expired.' });
      return;
    }

    const requestOrigin = req.header('origin');
    if (requestOrigin) {
      const normOrigin = normalizeAllowedOrigin(requestOrigin);
      const serverSelfOrigin = normalizeAllowedOrigin(`${req.protocol}://${req.get('host') || ''}`);
      const isPermitted =
        Boolean(normOrigin) && (rec.allowedOrigins.has(normOrigin!) || normOrigin === serverSelfOrigin);

      if (!isPermitted) {
        res.status(403).json({ error: 'Origin is not permitted for this Google Drive gateway.' });
        return;
      }

      res.setHeader('Access-Control-Allow-Origin', normOrigin!);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Range');
      res.setHeader(
        'Access-Control-Expose-Headers',
        'Content-Length, Content-Range, Accept-Ranges, Content-Disposition'
      );
    }

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }

    if (!verifyBearerSecret(req.header('authorization') || '', rec.secretHash)) {
      res.status(401).json({ error: 'Valid Drive gateway bearer secret is required.' });
      return;
    }

    (req as Request & { driveGateway?: DriveGatewaySession }).driveGateway = rec;
    next();
  });

  app.patch('/api/bridge/drive/:bridgeId/token', async (req: Request, res: Response) => {
    const rec = (req as Request & { driveGateway?: DriveGatewaySession }).driveGateway;
    if (!rec) {
      res.status(404).json({ error: 'Drive bridge session not found.' });
      return;
    }
    const nextToken = typeof req.body?.accessToken === 'string' ? req.body.accessToken.trim() : '';
    if (!nextToken) {
      res.status(400).json({ error: 'New Google OAuth 2.0 accessToken is required.' });
      return;
    }
    try {
      const userRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${nextToken}` },
      });
      if (!userRes.ok) {
        res.status(401).json({ error: 'Replacement Google OAuth token is invalid.' });
        return;
      }
      const userInfo = (await userRes.json()) as { email?: string };
      if (!userInfo.email || userInfo.email.toLowerCase() !== rec.ownerEmail.toLowerCase()) {
        res.status(403).json({ error: 'Replacement token belongs to a different Google account.' });
        return;
      }
      rec.accessToken = nextToken;
      res.json({ ok: true, ownerEmail: rec.ownerEmail });
    } catch {
      res.status(502).json({ error: 'Unable to verify replacement Google OAuth token.' });
    }
  });

  app.get('/api/bridge/drive/:bridgeId/files', async (req: Request, res: Response) => {
    const rec = (req as Request & { driveGateway?: DriveGatewaySession }).driveGateway;
    if (!rec) {
      res.status(404).json({ error: 'Drive bridge session not found.' });
      return;
    }

    try {
      const searchQ = typeof req.query.q === 'string' ? req.query.q.slice(0, 200).trim() : '';
      const qParts = ['trashed = false', "mimeType != 'application/vnd.google-apps.folder'"];
      if (searchQ) {
        const escaped = searchQ.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
        qParts.push(`name contains '${escaped}'`);
      }

      const pageSize = Math.min(50, Math.max(1, Number(req.query.pageSize || 25) || 25));
      const params = new URLSearchParams({
        pageSize: String(pageSize),
        orderBy: 'modifiedTime desc',
        fields: 'nextPageToken, files(id, name, mimeType, size, modifiedTime, webViewLink)',
        q: qParts.join(' and '),
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
      });
      if (typeof req.query.pageToken === 'string' && req.query.pageToken.trim()) {
        params.set('pageToken', req.query.pageToken.trim());
      }

      const upstream = await fetch(`https://www.googleapis.com/drive/v3/files?${params.toString()}`, {
        headers: { Authorization: `Bearer ${rec.accessToken}` },
      });
      if (!upstream.ok) {
        const errBody = await upstream.json().catch(() => null);
        res.status(upstream.status).json({
          error: errBody?.error?.message || 'Google Drive file listing failed.',
        });
        return;
      }
      const data = (await upstream.json()) as { files?: unknown[]; nextPageToken?: string };
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        ownerEmail: rec.ownerEmail,
        files: Array.isArray(data.files) ? data.files : [],
        nextPageToken: data.nextPageToken,
      });
    } catch {
      res.status(502).json({ error: 'Failed to query Google Drive.' });
    }
  });

  app.get('/api/bridge/drive/:bridgeId/files/:fileId/meta', async (req: Request, res: Response) => {
    const rec = (req as Request & { driveGateway?: DriveGatewaySession }).driveGateway;
    const fileId = req.params.fileId;
    if (!rec || !DRIVE_FILE_ID_RE.test(fileId)) {
      res.status(400).json({ error: 'Invalid Drive file ID.' });
      return;
    }

    try {
      const upstream = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,size,modifiedTime,webViewLink&supportsAllDrives=true`,
        { headers: { Authorization: `Bearer ${rec.accessToken}` } }
      );
      if (!upstream.ok) {
        const errBody = await upstream.json().catch(() => null);
        res.status(upstream.status).json({
          error: errBody?.error?.message || 'Failed to read Google Drive file metadata.',
        });
        return;
      }
      const file = await upstream.json();
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ownerEmail: rec.ownerEmail, file });
    } catch {
      res.status(502).json({ error: 'Failed to inspect Google Drive file.' });
    }
  });

  app.get('/api/bridge/drive/:bridgeId/files/:fileId/extract', async (req: Request, res: Response) => {
    const rec = (req as Request & { driveGateway?: DriveGatewaySession }).driveGateway;
    const fileId = req.params.fileId;
    if (!rec || !DRIVE_FILE_ID_RE.test(fileId)) {
      res.status(400).json({ error: 'Invalid Drive file ID.' });
      return;
    }

    const upstreamController = new AbortController();
    req.on('close', () => upstreamController.abort());

    try {
      const metaRes = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,size&supportsAllDrives=true`,
        {
          headers: { Authorization: `Bearer ${rec.accessToken}` },
          signal: upstreamController.signal,
        }
      );
      if (!metaRes.ok) {
        const errBody = await metaRes.json().catch(() => null);
        res.status(metaRes.status).json({
          error: errBody?.error?.message || 'Failed to access Google Drive file.',
        });
        return;
      }

      const meta = (await metaRes.json()) as {
        id: string;
        name: string;
        mimeType?: string;
        size?: string;
      };
      const rawMime = meta.mimeType || 'application/octet-stream';
      const exportTarget = GATEWAY_EXPORT_MAP[rawMime];
      const disposition = req.query.inline === '1' ? 'inline' : 'attachment';

      if (exportTarget) {
        const baseName = headerSafeFileName(meta.name || 'document');
        const outName = baseName.toLowerCase().endsWith(exportTarget.ext)
          ? baseName
          : `${baseName}${exportTarget.ext}`;
        const exportUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
          fileId
        )}/export?mimeType=${encodeURIComponent(exportTarget.mimeType)}`;
        pipeDriveMediaToResponse({
          req,
          res,
          url: exportUrl,
          accessToken: rec.accessToken,
          mimeType: exportTarget.mimeType,
          fileName: outName,
          disposition,
        });
        return;
      }

      const safeName = headerSafeFileName(meta.name || 'drive-file.bin');
      const totalSize = Number(meta.size || 0);
      const rangeHeader = req.header('range');
      let start = 0;
      let end = totalSize > 0 ? totalSize - 1 : 0;
      let isPartial = false;

      if (totalSize > 0 && rangeHeader && /^bytes=\d*-\d*$/i.test(rangeHeader.trim())) {
        const [rawStart, rawEnd] = rangeHeader.replace(/^bytes=/i, '').split('-');
        if (rawStart === '' && rawEnd !== '') {
          const suffix = Number(rawEnd);
          if (Number.isFinite(suffix) && suffix > 0) {
            start = Math.max(0, totalSize - suffix);
            isPartial = true;
          }
        } else {
          const parsedStart = Number(rawStart || 0);
          const parsedEnd = rawEnd ? Number(rawEnd) : totalSize - 1;
          if (Number.isFinite(parsedStart) && parsedStart >= 0 && parsedStart < totalSize) {
            start = parsedStart;
            end = Math.min(totalSize - 1, Number.isFinite(parsedEnd) ? parsedEnd : totalSize - 1);
            if (end < start) {
              res.status(416).setHeader('Content-Range', `bytes */${totalSize}`).end();
              return;
            }
            isPartial = true;
          }
        }
      }

      pipeDriveMediaToResponse({
        req,
        res,
        url: `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`,
        accessToken: rec.accessToken,
        rangeHeader: isPartial ? `bytes=${start}-${end}` : undefined,
        mimeType: rawMime,
        fileName: safeName,
        disposition,
        totalSize,
        rangeStart: start,
        rangeEnd: end,
        isPartial,
      });
    } catch (err) {
      if ((err as Error).name === 'AbortError' || req.destroyed) return;
      if (!res.headersSent) {
        res.status(502).json({ error: 'Failed to stream extracted Google Drive file.' });
      } else if (!res.destroyed) {
        res.destroy();
      }
    }
  });

  app.delete('/api/bridge/drive/:bridgeId', (req: Request, res: Response) => {
    const bridgeId = req.params.bridgeId;
    const deleted = purgeDriveGatewaySession(bridgeId);
    res.json({ deleted, bridgeId });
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
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.keepAliveTimeout = 65_000;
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
