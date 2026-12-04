import type { FileManifest, LaneMetrics, TransferStatus } from '../types/transfer';
import {
  base64UrlToUint8Array,
  decryptChunk,
  encryptChunk,
  importEncryptionKey,
  normalizeKeyString,
} from './crypto';
import { getLibraryEntry, getManifest, saveManifest } from './idb';
import {
  ensureCapacity,
  getCompletedFile,
  getContiguousPrefix,
  getReceivedChunkIndices,
  openSavedFile,
  rememberCompleted,
  saveChunk,
} from './chunkStore';
import { AdaptiveCompressor, inflateChunk } from './compress';
import { detectPcmLayout, looksLikePcmFile, type PcmLayout } from './pcmCodec';
import { pcmDecode, pcmEncode } from './pcmClient';
import {
  SIGNATURE_BATCH,
  base64ToBytes,
  bytesToBase64,
  readBaseRange,
  type BaseRef,
  weakChecksum,
  type DeltaJob,
  type DeltaWorkerMessage,
} from './delta';
import { formatBytes } from './format';
import { getDriveStreamSource } from './googleDriveAuth';

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

// TURN servers come from the server (/api/ice-config) so credentials stay out of the bundle.
// With TURN, peers behind strict NATs keep a direct-speed media path instead of
// dropping to the slow HTTP relay.
let iceServersPromise: Promise<RTCIceServer[]> | null = null;
function getIceServers(): Promise<RTCIceServer[]> {
  if (!iceServersPromise) {
    iceServersPromise = fetch('/api/ice-config')
      .then((r) => (r.ok ? r.json() : null))
      .then((j) =>
        j && Array.isArray(j.iceServers) && j.iceServers.length > 0
          ? (j.iceServers as RTCIceServer[])
          : DEFAULT_ICE_SERVERS
      )
      .catch(() => DEFAULT_ICE_SERVERS);
  }
  return iceServersPromise;
}
// Warm the ICE config at load so negotiation never waits on it.
if (typeof window !== 'undefined') void getIceServers();

// 52-byte binary frame header:
// [0..3] chunkIndex, [4..7] sliceIndex, [8..11] sliceCount,
// [12..15] slicePayloadLen, [16..47] plainSha256 (32B), [48..51] flags
// flags: bit0 = AES-GCM encrypted, bit1 = deflate-raw compressed,
//        bit2 = lossless PCM audio coded (codecs apply before encryption)
const CODEC_DEFLATE = 2;
const CODEC_PCM = 4;
const HEADER_BYTES = 52;
// Slice size adapts to the negotiated SCTP max message size (up to 256 KB).
// Larger messages cut per-message overhead in the SCTP stack by ~8x vs 32 KB.
const WEBRTC_MIN_SLICE_BYTES = 16 * 1024;
const WEBRTC_MAX_SLICE_BYTES = 256 * 1024;
// Per-lane send buffer. Chrome closes a channel above 16 MB buffered, so stay well below.
const WEBRTC_HIGH_WATER_MARK = 8 * 1024 * 1024;
const WEBRTC_LOW_WATER_MARK = 2 * 1024 * 1024;
const WS_HIGH_WATER_MARK = 24 * 1024 * 1024;
const WEBRTC_CONNECT_TIMEOUT_MS = 2800;
const WS_FALLBACK_TIMEOUT_MS = 800;

interface PreparedChunk {
  chunkIndex: number;
  plainLen: number;
  plainHash: Uint8Array;
  wireBytes: Uint8Array;
  encrypted: boolean;
  codecFlags: number;
}

export type ActiveTransport = 'webrtc' | 'ws-relay' | 'http-relay';

export interface SaveFileWritable {
  write: (data: { type: 'write'; position: number; data: ArrayBuffer | Uint8Array }) => Promise<void>;
  close: () => Promise<void>;
  abort?: () => Promise<void>;
}

export interface EngineCallbacks {
  onStatus: (status: TransferStatus, detail?: string) => void;
  onTransportChange?: (transport: ActiveTransport) => void;
  onSignalingChange?: (channel: 'websocket' | 'https-sse') => void;
  onProgress: (info: {
    completedChunks: number;
    totalChunks: number;
    bytesTransferred: number;
    totalBytes: number;
    throughputMbps: number;
    etaSeconds: number;
    lanes: LaneMetrics[];
    verifiedChunks: number;
    retriedChunks: number;
  }) => void;
  onManifest?: (manifest: FileManifest) => void;
  onMissingKey?: (manifest: FileManifest) => void;
  onComplete?: (result: { blob?: Blob; verified: boolean; savedToDisk?: boolean }) => void;
  onError: (message: string) => void;
}

function buildSignalingUrl(): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws/signaling`;
}

function encodeSliceFrame(
  chunkIndex: number,
  sliceIndex: number,
  sliceCount: number,
  sha256Bytes: Uint8Array,
  encrypted: boolean,
  slicePayload: Uint8Array,
  codecFlags = 0
): ArrayBuffer {
  const frame = new ArrayBuffer(HEADER_BYTES + slicePayload.byteLength);
  const view = new DataView(frame);
  view.setUint32(0, chunkIndex, false);
  view.setUint32(4, sliceIndex, false);
  view.setUint32(8, sliceCount, false);
  view.setUint32(12, slicePayload.byteLength, false);
  const outBytes = new Uint8Array(frame);
  outBytes.set(sha256Bytes.subarray(0, 32), 16);
  view.setUint32(48, (encrypted ? 1 : 0) | (codecFlags & (CODEC_DEFLATE | CODEC_PCM)), false);
  outBytes.set(slicePayload, HEADER_BYTES);
  return frame;
}

function decodeSliceFrame(frame: ArrayBuffer): {
  chunkIndex: number;
  sliceIndex: number;
  sliceCount: number;
  slicePayloadLen: number;
  expectedHash: Uint8Array;
  encrypted: boolean;
  compressed: boolean;
  pcm: boolean;
  payload: Uint8Array;
} {
  const view = new DataView(frame);
  const chunkIndex = view.getUint32(0, false);
  const sliceIndex = view.getUint32(4, false);
  const sliceCount = view.getUint32(8, false);
  const slicePayloadLen = view.getUint32(12, false);
  const expectedHash = new Uint8Array(frame.slice(16, 48));
  const flags = view.getUint32(48, false);
  const encrypted = (flags & 1) !== 0;
  const compressed = (flags & CODEC_DEFLATE) !== 0;
  const pcm = (flags & CODEC_PCM) !== 0;
  const payload = new Uint8Array(frame, HEADER_BYTES, slicePayloadLen);
  return {
    chunkIndex,
    sliceIndex,
    sliceCount,
    slicePayloadLen,
    expectedHash,
    encrypted,
    compressed,
    pcm,
    payload,
  };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Yields to browser paint ONLY when tab is visible (via MessageChannel, avoiding setTimeout),
 * and yields a microtask when hidden so background tabs are never throttled to 1s/tick.
 */
function yieldWithoutThrottle(): Promise<void> {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    return Promise.resolve();
  }
  if (typeof MessageChannel !== 'undefined') {
    return new Promise((resolve) => {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => resolve();
      ch.port2.postMessage(null);
    });
  }
  return Promise.resolve();
}

async function acquireWakeLock(): Promise<{ release: () => Promise<void> } | null> {
  try {
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> };
    };
    if (nav.wakeLock && document.visibilityState === 'visible') {
      return await nav.wakeLock.request('screen');
    }
  } catch {
    // Ignore unsupported or denied wake lock
  }
  return null;
}

/**
 * Dual-transport signaling client: prefers WebSocket, automatically falls back to HTTPS SSE + POST
 * if WebSocket is blocked or takes >2s, and recovers on visibility/network changes.
 */
class DualSignalingClient {
  public readonly clientId: string;
  public ws: WebSocket | null = null;
  private sse: EventSource | null = null;
  private wsFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  private wsJoined = false;
  private activeChannel: 'websocket' | 'https-sse' | null = null;

  constructor(
    private sessionId: string,
    private role: 'sender' | 'receiver',
    private handlers: {
      onJson: (msg: Record<string, unknown>) => void | Promise<void>;
      onBinary?: (buf: ArrayBuffer) => void | Promise<void>;
      onChannelChange?: (ch: 'websocket' | 'https-sse') => void;
      onError: (msg: string) => void;
    }
  ) {
    this.clientId =
      typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${role}-${Math.random().toString(36).slice(2, 10)}`;
  }

  public get isWsOpen(): boolean {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  public connect(): void {
    this.closed = false;
    this.connectWebSocket();

    // If WS doesn't confirm join within 2s, automatically open HTTPS SSE signaling stream
    this.wsFallbackTimer = setTimeout(() => {
      if (!this.closed && !this.wsJoined) {
        this.connectSse();
      }
    }, WS_FALLBACK_TIMEOUT_MS);

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibility);
    }
  }

  private handleVisibility = () => {
    if (this.closed || document.visibilityState !== 'visible') return;
    if (!this.isWsOpen && (!this.sse || this.sse.readyState === EventSource.CLOSED)) {
      this.connectWebSocket();
      this.connectSse();
    }
  };

  private connectWebSocket(): void {
    if (this.closed) return;
    try {
      const ws = new WebSocket(buildSignalingUrl());
      ws.binaryType = 'arraybuffer';
      this.ws = ws;

      ws.onopen = () => {
        if (this.closed) {
          ws.close();
          return;
        }
        ws.send(
          JSON.stringify({
            type: 'join',
            sessionId: this.sessionId,
            role: this.role,
            clientId: this.clientId,
          })
        );
        if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
        this.keepaliveTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'ping' }));
          }
        }, 15_000);
      };

      ws.onmessage = (event) => {
        if (event.data instanceof ArrayBuffer) {
          void this.handlers.onBinary?.(event.data);
          return;
        }
        if (typeof event.data !== 'string') return;
        try {
          const msg = JSON.parse(event.data) as Record<string, unknown>;
          if (msg.type === 'pong') return;
          if (msg.type === 'joined') {
            this.wsJoined = true;
            if (this.wsFallbackTimer) {
              clearTimeout(this.wsFallbackTimer);
              this.wsFallbackTimer = null;
            }
            if (this.activeChannel !== 'websocket') {
              this.activeChannel = 'websocket';
              this.handlers.onChannelChange?.('websocket');
            }
            // Close redundant SSE if WS succeeded
            if (this.sse) {
              this.sse.close();
              this.sse = null;
            }
          }
          void this.handlers.onJson(msg);
        } catch {
          // ignore malformed payload
        }
      };

      ws.onerror = () => {
        if (!this.closed && !this.sse) {
          this.connectSse();
        }
      };

      ws.onclose = () => {
        if (this.keepaliveTimer) {
          clearInterval(this.keepaliveTimer);
          this.keepaliveTimer = null;
        }
        this.wsJoined = false;
        if (!this.closed && !this.sse) {
          this.connectSse();
        }
      };
    } catch {
      this.connectSse();
    }
  }

  private connectSse(): void {
    if (this.closed || this.sse) return;
    const url = `/api/rooms/${encodeURIComponent(this.sessionId)}/events?role=${this.role}&clientId=${encodeURIComponent(this.clientId)}`;
    const sse = new EventSource(url);
    this.sse = sse;

    sse.onopen = () => {
      if (this.activeChannel !== 'https-sse') {
        this.activeChannel = 'https-sse';
        this.handlers.onChannelChange?.('https-sse');
      }
    };

    sse.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data) as Record<string, unknown>;
        void this.handlers.onJson(msg);
      } catch {
        // ignore malformed SSE event
      }
    };

    sse.onerror = () => {
      // EventSource natively auto-reconnects unless closed
      if (sse.readyState === EventSource.CLOSED && !this.closed) {
        this.sse = null;
      }
    };
  }

  public sendJson(payload: Record<string, unknown>): void {
    if (this.closed) return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
      return;
    }
    void fetch(`/api/rooms/${encodeURIComponent(this.sessionId)}/signal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...payload,
        role: this.role,
        clientId: this.clientId,
      }),
    }).catch(() => {});
  }

  public sendBinary(frame: ArrayBuffer): boolean {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(frame);
      return true;
    }
    return false;
  }

  public close(): void {
    this.closed = true;
    if (this.wsFallbackTimer) clearTimeout(this.wsFallbackTimer);
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleVisibility);
    }
    this.ws?.close();
    this.ws = null;
    this.sse?.close();
    this.sse = null;
  }
}

export class P2PSenderEngine {
  private signaling: DualSignalingClient;
  private connectWatchdog: ReturnType<typeof setTimeout> | null = null;
  private pc: RTCPeerConnection | null = null;
  private controlChannel: RTCDataChannel | null = null;
  private dataLanes: RTCDataChannel[] = [];
  private pendingIceCandidates: RTCIceCandidateInit[] = [];
  private transport: ActiveTransport = 'webrtc';
  private paused = false;
  private cancelled = false;
  private pendingQueue: number[] = [];
  private sentChunkSet = new Set<number>();
  private ackedCount = 0;
  private retriedCount = 0;
  private bytesSent = 0;
  private startTime = 0;
  private laneMetrics: LaneMetrics[] = [];
  private compressor: AdaptiveCompressor;
  private pcmLayoutPromise: Promise<PcmLayout | null> | null = null;
  private pcmIn = 0;
  private pcmOut = 0;
  private activeTargetClientId: string | null = null;
  private pumpActive = false;
  private signatureSending = false;
  private worker: Worker | null = null;
  private wakeLock: { release: () => Promise<void> } | null = null;

  constructor(
    private file: File,
    private manifest: FileManifest,
    private encryptionKey: CryptoKey | null,
    private ivPrefix: Uint8Array | null,
    private callbacks: EngineCallbacks,
    private exportedKeyBase64: string | null = null
  ) {
    this.compressor = new AdaptiveCompressor(manifest.fileName, manifest.mimeType);
    this.laneMetrics = Array.from({ length: manifest.parallelLanes }, (_, i) => ({
      laneId: i,
      bytesTransferred: 0,
      activeChunk: null,
      throughputMbps: 0,
    }));

    this.signaling = new DualSignalingClient(manifest.sessionId, 'sender', {
      onChannelChange: (ch) => this.callbacks.onSignalingChange?.(ch),
      onJson: (msg) => this.handleSignalingMessage(msg),
      onError: (m) => this.callbacks.onError(m),
    });
  }

  public start(): void {
    this.callbacks.onStatus('waiting-peer', 'Waiting for recipient to open link or scan QR');
    this.signaling.connect();
  }

  private async handleSignalingMessage(msg: Record<string, unknown>): Promise<void> {
    try {
      if (msg.type === 'receiver-joined' && typeof msg.clientId === 'string') {
        this.activeTargetClientId = msg.clientId;
        await this.initiatePeerConnection(msg.clientId);
      } else if (msg.type === 'answer' && this.pc && msg.sdp) {
        await this.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp as RTCSessionDescriptionInit));
        await this.flushIceCandidates();
      } else if (msg.type === 'ice-candidate' && msg.candidate) {
        const cand = msg.candidate as RTCIceCandidateInit;
        if (this.pc && this.pc.remoteDescription) {
          await this.pc.addIceCandidate(new RTCIceCandidate(cand));
        } else {
          this.pendingIceCandidates.push(cand);
        }
      } else if (msg.type === 'relay-control' && msg.payload) {
        this.handleControlPayload(msg.payload as Record<string, unknown>);
      } else if (msg.type === 'receiver-left') {
        this.clearWatchdog();
        this.callbacks.onStatus('waiting-peer', 'Recipient disconnected; ready to resume on reconnect');
      } else if (msg.type === 'error') {
        this.callbacks.onError(String(msg.message || 'Signaling error.'));
      }
    } catch (err) {
      this.callbacks.onError(err instanceof Error ? err.message : 'Signaling error');
    }
  }

  private async flushIceCandidates(): Promise<void> {
    if (!this.pc) return;
    while (this.pendingIceCandidates.length > 0) {
      const candidate = this.pendingIceCandidates.shift();
      if (candidate) {
        await this.pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => {});
      }
    }
  }

  private clearWatchdog(): void {
    if (this.connectWatchdog) {
      clearTimeout(this.connectWatchdog);
      this.connectWatchdog = null;
    }
  }

  private async initiatePeerConnection(targetClientId: string): Promise<void> {
    this.cleanupPeer();
    this.transport = 'webrtc';
    this.callbacks.onTransportChange?.('webrtc');
    this.pendingIceCandidates = [];
    this.callbacks.onStatus('connecting', 'Recipient joined — negotiating direct WebRTC tunnel');

    this.clearWatchdog();
    this.connectWatchdog = setTimeout(() => {
      if (!this.cancelled && this.transport === 'webrtc' && this.controlChannel?.readyState !== 'open') {
        this.switchToRelay('Direct P2P blocked by NAT — switched to encrypted relay tunnel');
      }
    }, WEBRTC_CONNECT_TIMEOUT_MS);

    const pc = new RTCPeerConnection({ iceServers: await getIceServers(), iceCandidatePoolSize: 2 });
    this.pc = pc;

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        this.signaling.sendJson({
          type: 'ice-candidate',
          targetClientId,
          candidate: e.candidate.toJSON(),
        });
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'failed') {
        this.clearWatchdog();
        if (this.transport === 'webrtc' && !this.cancelled) {
          this.switchToRelay('Direct P2P ICE failed — switched to encrypted relay tunnel');
        }
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' && this.transport === 'webrtc' && !this.cancelled) {
        this.clearWatchdog();
        this.switchToRelay('Peer connection failed — switched to encrypted relay tunnel');
      } else if (pc.connectionState === 'disconnected' && this.transport === 'webrtc') {
        this.callbacks.onStatus('paused', 'Peer link interrupted — awaiting reconnect');
      }
    };

    const ctrl = pc.createDataChannel('aetheris-control', { ordered: true });
    this.controlChannel = ctrl;
    ctrl.onopen = () => {
      this.clearWatchdog();
      if (this.transport === 'webrtc') {
        ctrl.send(JSON.stringify({ type: 'manifest', manifest: this.manifest }));
      }
    };
    ctrl.onmessage = (e) => {
      this.handleControlPayload(JSON.parse(String(e.data)));
    };

    this.dataLanes = [];
    for (let i = 0; i < this.manifest.parallelLanes; i++) {
      const dc = pc.createDataChannel(`aetheris-lane-${i}`, { ordered: false });
      dc.binaryType = 'arraybuffer';
      dc.bufferedAmountLowThreshold = WEBRTC_LOW_WATER_MARK;
      this.dataLanes.push(dc);
    }

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    this.signaling.sendJson({
      type: 'offer',
      targetClientId,
      sdp: offer,
    });
  }

  public forceRelayFallback(): void {
    if (this.cancelled) return;
    this.clearWatchdog();
    this.switchToRelay('Switched to encrypted background relay tunnel');
  }

  private switchToRelay(reason: string): void {
    if (this.cancelled) return;
    const nextTransport: ActiveTransport = this.signaling.isWsOpen ? 'ws-relay' : 'http-relay';
    if (this.transport === nextTransport) return;

    this.transport = nextTransport;
    this.cleanupPeer();
    this.callbacks.onTransportChange?.(nextTransport);
    this.callbacks.onStatus('connecting', reason);

    this.signaling.sendJson({
      type: 'relay-control',
      targetClientId: this.activeTargetClientId,
      payload: { type: 'manifest', manifest: this.manifest, relayTransport: nextTransport },
    });
  }

  private sendControl(payload: unknown): void {
    if (this.transport === 'webrtc' && this.controlChannel?.readyState === 'open') {
      this.controlChannel.send(JSON.stringify(payload));
    } else {
      this.signaling.sendJson({
        type: 'relay-control',
        targetClientId: this.activeTargetClientId,
        payload,
      });
    }
  }

  private handleControlPayload(msg: Record<string, unknown>): void {
    try {
      if (msg.type === 'resume-bitmap') {
        const receivedSet = new Set<number>(
          Array.isArray(msg.receivedIndices) ? (msg.receivedIndices as number[]) : []
        );
        this.pendingQueue = [];
        this.sentChunkSet.clear();
        this.ackedCount = receivedSet.size;
        this.bytesSent = Math.min(this.file.size, receivedSet.size * this.manifest.chunkSize);

        for (let i = 0; i < this.manifest.totalChunks; i++) {
          if (!receivedSet.has(i)) {
            this.pendingQueue.push(i);
          } else {
            this.sentChunkSet.add(i);
          }
        }

        if (this.pendingQueue.length === 0) {
          this.sendControl({ type: 'transfer-complete' });
          this.callbacks.onStatus('completed', 'All chunks already verified on peer');
          this.callbacks.onComplete?.({ verified: true });
          return;
        }

        this.startTime = performance.now();
        this.paused = false;
        const label =
          this.transport === 'webrtc'
            ? `Streaming direct over ${this.manifest.parallelLanes} parallel WebRTC lanes`
            : this.transport === 'ws-relay'
              ? 'Streaming over encrypted WebSocket relay tunnel'
              : 'Streaming in background worker over encrypted HTTPS relay';
        this.callbacks.onStatus('transferring', label);
        void acquireWakeLock().then((wl) => {
          this.wakeLock = wl;
        });
        void this.pumpLanes();
      } else if (msg.type === 'signature-request') {
        void this.sendSignature();
      } else if (msg.type === 'chunk-ack') {
        this.ackedCount = Math.max(this.ackedCount, Number(msg.verifiedCount || 0));
        this.emitProgress();
      } else if (msg.type === 'chunk-nack' && Number.isInteger(msg.chunkIndex)) {
        this.retriedCount += 1;
        this.pendingQueue.unshift(Number(msg.chunkIndex));
        void this.pumpLanes();
      } else if (msg.type === 'receiver-verified') {
        this.ackedCount = this.manifest.totalChunks;
        this.emitProgress();
        void this.wakeLock?.release();
        this.wakeLock = null;
        this.callbacks.onStatus('completed', 'Peer verified lossless file integrity');
        this.callbacks.onComplete?.({ verified: Boolean(msg.verified) });
      }
    } catch {
      // Ignore malformed control payload
    }
  }

  /** Delta sync: weak + SHA-256 fingerprint per chunk, streamed in batches. */
  private async sendSignature(): Promise<void> {
    if (this.signatureSending) return;
    this.signatureSending = true;
    try {
      this.callbacks.onStatus('preparing', 'Fingerprinting file so the recipient can reuse its previous version');
      const { chunkSize, totalChunks } = this.manifest;
      for (let from = 0; from < totalChunks; from += SIGNATURE_BATCH) {
        if (this.cancelled) return;
        const to = Math.min(totalChunks, from + SIGNATURE_BATCH);
        const weak: number[] = [];
        const strong = new Uint8Array((to - from) * 32);
        for (let i = from; i < to; i++) {
          const start = i * chunkSize;
          const bytes = new Uint8Array(
            await this.file.slice(start, Math.min(this.file.size, start + chunkSize)).arrayBuffer()
          );
          const digest = crypto.subtle.digest('SHA-256', bytes);
          weak.push(weakChecksum(bytes));
          strong.set(new Uint8Array(await digest), (i - from) * 32);
        }
        this.sendControl({ type: 'signature', from, weak, strong: bytesToBase64(strong) });
      }
    } catch (err) {
      this.callbacks.onError(err instanceof Error ? err.message : 'Failed to fingerprint file.');
    } finally {
      this.signatureSending = false;
    }
  }

  private async pumpLanes(): Promise<void> {
    if (this.pumpActive || this.paused || this.cancelled) return;
    this.pumpActive = true;

    try {
      while (!this.paused && !this.cancelled && this.pendingQueue.length > 0) {
        if (this.transport === 'webrtc') {
          const workers = this.dataLanes.map((dc, laneIdx) => this.runWebRtcLaneWorker(dc, laneIdx));
          await Promise.all(workers);
        } else if (this.transport === 'ws-relay') {
          const ok = await this.runWsRelayWorker();
          if (!ok && !this.paused && !this.cancelled && this.pendingQueue.length > 0) {
            this.transport = 'http-relay';
            this.callbacks.onTransportChange?.('http-relay');
            this.callbacks.onStatus(
              'transferring',
              'Continuing in background worker over encrypted HTTPS relay'
            );
            await this.runHttpWorkerRelay();
          }
        } else {
          await this.runHttpWorkerRelay();
        }
      }

      if (!this.paused && !this.cancelled && this.pendingQueue.length === 0) {
        this.sendControl({ type: 'transfer-complete' });
        const c = this.compressor;
        const inBytes = c.bytesIn + this.pcmIn;
        const outBytes = c.bytesOut + this.pcmOut;
        const saved = inBytes > 0 ? Math.round((1 - outBytes / inBytes) * 100) : 0;
        const what = this.pcmIn > 0 ? 'lossless audio coding' : 'compression';
        this.callbacks.onStatus(
          'verifying',
          saved > 0
            ? `Waiting for peer final integrity confirmation (${what} saved ${saved}%, ${formatBytes(inBytes - outBytes)} not sent)`
            : 'Waiting for peer final integrity confirmation'
        );
      }
    } catch (err) {
      if (!this.cancelled && !this.paused) {
        this.callbacks.onError(err instanceof Error ? err.message : 'Transfer stream error.');
      }
    } finally {
      this.pumpActive = false;
      if (!this.paused && !this.cancelled && this.pendingQueue.length > 0) {
        void this.pumpLanes();
      }
    }
  }

  private async waitForChannelOpen(dc: RTCDataChannel): Promise<boolean> {
    if (dc.readyState === 'open') return true;
    if (dc.readyState === 'closed' || dc.readyState === 'closing') return false;
    return new Promise<boolean>((resolve) => {
      const timeout = setTimeout(() => {
        cleanup();
        resolve(dc.readyState === 'open');
      }, WEBRTC_CONNECT_TIMEOUT_MS);
      const onOpen = () => {
        cleanup();
        resolve(true);
      };
      const onClose = () => {
        cleanup();
        resolve(false);
      };
      const cleanup = () => {
        clearTimeout(timeout);
        dc.removeEventListener('open', onOpen);
        dc.removeEventListener('close', onClose);
      };
      dc.addEventListener('open', onOpen);
      dc.addEventListener('close', onClose);
    });
  }

  private getPcmLayout(): Promise<PcmLayout | null> {
    if (!this.pcmLayoutPromise) {
      this.pcmLayoutPromise = looksLikePcmFile(this.manifest.fileName, this.manifest.mimeType)
        ? detectPcmLayout(this.file).catch(() => null)
        : Promise.resolve(null);
    }
    return this.pcmLayoutPromise;
  }

  private async prepareChunk(chunkIndex: number): Promise<PreparedChunk> {
    const start = chunkIndex * this.manifest.chunkSize;
    const end = Math.min(this.file.size, start + this.manifest.chunkSize);
    let plainBuf = await this.file.slice(start, end).arrayBuffer();
    const plainLen = plainBuf.byteLength;
    const useEnc = Boolean(this.manifest.encrypted && this.encryptionKey && this.ivPrefix);
    // digest() copies its input synchronously, so the buffer can move to a worker right after.
    const hashPromise = crypto.subtle.digest('SHA-256', plainBuf);

    let body: ArrayBuffer | null = null;
    let codecFlags = 0;
    const layout = await this.getPcmLayout();
    if (layout) {
      // Lossless audio coding on the worker pool; falls back below if it does not pay off.
      try {
        const r = await pcmEncode(plainBuf, start, layout);
        plainBuf = r.original;
        if (r.packed) {
          body = r.packed;
          codecFlags = CODEC_PCM;
          this.pcmIn += plainLen;
          this.pcmOut += r.packed.byteLength;
        }
      } catch {
        // Worker failure: re-read the chunk (the buffer may have been transferred) and continue.
        plainBuf = await this.file.slice(start, end).arrayBuffer();
      }
    }
    if (!body) {
      const packed = await this.compressor.maybeCompress(plainBuf);
      if (packed) {
        body = packed;
        codecFlags = CODEC_DEFLATE;
      } else {
        body = plainBuf;
      }
    }

    const [hashBuf, wirePayload] = await Promise.all([
      hashPromise,
      useEnc ? encryptChunk(this.encryptionKey!, this.ivPrefix!, chunkIndex, body) : Promise.resolve(body),
    ]);
    return {
      chunkIndex,
      plainLen,
      plainHash: new Uint8Array(hashBuf),
      wireBytes: new Uint8Array(wirePayload),
      encrypted: useEnc,
      codecFlags,
    };
  }

  private getWebRtcSliceBytes(): number {
    const negotiated = this.pc?.sctp?.maxMessageSize;
    const cap = typeof negotiated === 'number' && negotiated > 0 && Number.isFinite(negotiated)
      ? negotiated
      : 64 * 1024;
    return Math.max(
      WEBRTC_MIN_SLICE_BYTES,
      Math.min(WEBRTC_MAX_SLICE_BYTES, cap) - HEADER_BYTES
    );
  }

  private async runWebRtcLaneWorker(dc: RTCDataChannel, laneIdx: number): Promise<void> {
    const isOpen = await this.waitForChannelOpen(dc);
    if (!isOpen) return;

    const sliceBytes = this.getWebRtcSliceBytes();
    const waitForDrain = () =>
      new Promise<void>((resolve) => {
        const done = () => {
          dc.removeEventListener('bufferedamountlow', done);
          dc.removeEventListener('close', done);
          clearTimeout(t);
          resolve();
        };
        const t = setTimeout(done, 250);
        dc.addEventListener('bufferedamountlow', done);
        dc.addEventListener('close', done);
      });

    // Pipeline: disk read + hash + encrypt of chunk N+1 overlaps the send of chunk N.
    const takeNext = (): Promise<PreparedChunk> | null => {
      const idx = this.pendingQueue.shift();
      return idx === undefined ? null : this.prepareChunk(idx);
    };
    let nextPrep = takeNext();
    let current: PreparedChunk | null = null;

    try {
      while (nextPrep && !this.paused && !this.cancelled && dc.readyState === 'open') {
        current = await nextPrep;
        nextPrep = takeNext();

        const { chunkIndex, wireBytes, plainHash, encrypted, codecFlags, plainLen } = current;
        const sliceCount = Math.max(1, Math.ceil(wireBytes.byteLength / sliceBytes));

        for (let s = 0; s < sliceCount; s++) {
          if (this.paused || this.cancelled || dc.readyState !== 'open') return;
          while (dc.bufferedAmount > WEBRTC_HIGH_WATER_MARK && dc.readyState === 'open') {
            await waitForDrain();
          }
          if (dc.readyState !== 'open') return;
          const sliceStart = s * sliceBytes;
          const sliceEnd = Math.min(wireBytes.byteLength, sliceStart + sliceBytes);
          dc.send(
            encodeSliceFrame(
              chunkIndex,
              s,
              sliceCount,
              plainHash,
              encrypted,
              wireBytes.subarray(sliceStart, sliceEnd),
              codecFlags
            )
          );
        }

        this.sentChunkSet.add(chunkIndex);
        this.bytesSent += plainLen;
        current = null;
        const metric = this.laneMetrics[laneIdx];
        metric.bytesTransferred += plainLen;
        metric.activeChunk = chunkIndex;
        const totalElapsed = Math.max(0.05, (performance.now() - this.startTime) / 1000);
        metric.throughputMbps = (metric.bytesTransferred * 8) / (totalElapsed * 1_000_000);
        this.emitProgress();
      }
    } finally {
      // Return unsent work to the queue so resume / relay fallback picks it up.
      if (current) this.pendingQueue.unshift(current.chunkIndex);
      if (nextPrep) {
        const pending = await nextPrep.catch(() => null);
        if (pending) this.pendingQueue.unshift(pending.chunkIndex);
      }
      this.laneMetrics[laneIdx].activeChunk = null;
    }
  }

  private async runWsRelayWorker(): Promise<boolean> {
    if (!this.signaling.isWsOpen) return false;

    const takeNext = (): Promise<PreparedChunk> | null => {
      const idx = this.pendingQueue.shift();
      return idx === undefined ? null : this.prepareChunk(idx);
    };

    let nextPrep = takeNext();
    let sentBatch = 0;

    while (nextPrep && !this.paused && !this.cancelled) {
      if (!this.signaling.isWsOpen) {
        const pending = await nextPrep.catch(() => null);
        if (pending) this.pendingQueue.unshift(pending.chunkIndex);
        return false;
      }

      const ws = this.signaling.ws!;
      while (ws.bufferedAmount > WS_HIGH_WATER_MARK) {
        if (!this.signaling.isWsOpen || this.paused || this.cancelled) {
          const pending = await nextPrep.catch(() => null);
          if (pending) this.pendingQueue.unshift(pending.chunkIndex);
          return false;
        }
        await yieldWithoutThrottle();
      }

      const prepared = await nextPrep;
      nextPrep = takeNext();

      const frame = encodeSliceFrame(
        prepared.chunkIndex,
        0,
        1,
        prepared.plainHash,
        prepared.encrypted,
        prepared.wireBytes,
        prepared.codecFlags
      );
      if (!this.signaling.sendBinary(frame)) {
        this.pendingQueue.unshift(prepared.chunkIndex);
        const pending = nextPrep ? await nextPrep.catch(() => null) : null;
        if (pending) this.pendingQueue.unshift(pending.chunkIndex);
        return false;
      }

      this.sentChunkSet.add(prepared.chunkIndex);
      this.bytesSent += prepared.plainLen;
      const metric = this.laneMetrics[0];
      if (metric) {
        metric.bytesTransferred += prepared.plainLen;
        metric.activeChunk = prepared.chunkIndex;
        const totalElapsed = Math.max(0.05, (performance.now() - this.startTime) / 1000);
        metric.throughputMbps = (metric.bytesTransferred * 8) / (totalElapsed * 1_000_000);
      }
      this.emitProgress();

      sentBatch += 1;
      if (sentBatch % 8 === 0) {
        await yieldWithoutThrottle();
      }
    }

    if (nextPrep) {
      const pending = await nextPrep.catch(() => null);
      if (pending) this.pendingQueue.unshift(pending.chunkIndex);
    }

    return true;
  }

  private async runHttpWorkerRelay(): Promise<void> {
    if (this.pendingQueue.length === 0) return;

    await new Promise<void>((resolve, reject) => {
      this.worker?.terminate();
      const worker = new Worker(new URL('../workers/transferWorker.ts', import.meta.url), {
        type: 'module',
      });
      this.worker = worker;

      const pendingSnapshot = [...this.pendingQueue];
      worker.onmessage = (event: MessageEvent) => {
        const msg = event.data;
        if (!msg) return;
        if (msg.type === 'relay-chunk-sent') {
          const idx = this.pendingQueue.indexOf(msg.chunkIndex);
          if (idx !== -1) this.pendingQueue.splice(idx, 1);
          this.sentChunkSet.add(msg.chunkIndex);
          this.bytesSent += Number(msg.plainBytes || 0);
          const laneIdx = Number(msg.laneId || 0);
          const metric = this.laneMetrics[laneIdx] ?? this.laneMetrics[0];
          if (metric) {
            metric.bytesTransferred += Number(msg.plainBytes || 0);
            metric.activeChunk = msg.chunkIndex;
            const totalElapsed = Math.max(0.05, (performance.now() - this.startTime) / 1000);
            metric.throughputMbps = (metric.bytesTransferred * 8) / (totalElapsed * 1_000_000);
          }
          this.emitProgress();
        } else if (msg.type === 'http-relay-send-done') {
          worker.terminate();
          this.worker = null;
          resolve();
        } else if (msg.type === 'error') {
          worker.terminate();
          this.worker = null;
          reject(new Error(msg.message || 'HTTP relay worker failed.'));
        }
      };

      worker.onerror = (err) => {
        worker.terminate();
        this.worker = null;
        reject(new Error(err.message || 'HTTP relay worker crashed.'));
      };

      const driveSource = getDriveStreamSource(this.file);
      worker.postMessage({
        type: 'http-relay-send',
        sessionId: this.manifest.sessionId,
        file: driveSource ? undefined : this.file,
        driveSource: driveSource ?? undefined,
        chunkSize: this.manifest.chunkSize,
        pendingChunks: pendingSnapshot,
        parallelLanes: this.manifest.parallelLanes,
        encrypted: this.manifest.encrypted,
        exportedKey: this.exportedKeyBase64,
        ivBase: this.manifest.ivBase,
        targetClientId: this.activeTargetClientId,
      });
    });
  }

  private emitProgress(): void {
    const elapsedSec = Math.max(0.05, (performance.now() - this.startTime) / 1000);
    const throughputMbps = (this.bytesSent * 8) / (elapsedSec * 1_000_000);
    const bytesPerSec = this.bytesSent / elapsedSec;
    const remainingBytes = Math.max(0, this.file.size - this.bytesSent);
    const etaSeconds = bytesPerSec > 0 ? remainingBytes / bytesPerSec : 0;

    this.callbacks.onProgress({
      completedChunks: this.sentChunkSet.size,
      totalChunks: this.manifest.totalChunks,
      bytesTransferred: Math.min(this.file.size, this.bytesSent),
      totalBytes: this.file.size,
      throughputMbps,
      etaSeconds,
      lanes: this.laneMetrics.map((m) => ({ ...m })),
      verifiedChunks: this.ackedCount,
      retriedChunks: this.retriedCount,
    });
  }

  public pause(): void {
    this.paused = true;
    this.worker?.postMessage({ type: 'abort' });
    this.worker?.terminate();
    this.worker = null;
    this.callbacks.onStatus('paused', 'Transfer paused (chunk state preserved)');
  }

  public resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.callbacks.onStatus('transferring', 'Resuming transfer lanes');
    void this.pumpLanes();
  }

  private cleanupPeer(): void {
    this.dataLanes.forEach((dc) => dc.close());
    this.dataLanes = [];
    this.controlChannel?.close();
    this.controlChannel = null;
    this.pc?.close();
    this.pc = null;
  }

  public destroy(): void {
    this.cancelled = true;
    this.clearWatchdog();
    this.worker?.postMessage({ type: 'abort' });
    this.worker?.terminate();
    this.worker = null;
    void this.wakeLock?.release();
    this.wakeLock = null;
    this.cleanupPeer();
    this.signaling.close();
  }
}

interface PendingChunkAssembly {
  sliceCount: number;
  slices: Map<number, Uint8Array>;
  expectedHash: Uint8Array;
  encrypted: boolean;
  compressed: boolean;
  pcm: boolean;
}

export class P2PReceiverEngine {
  private signaling: DualSignalingClient;
  private pc: RTCPeerConnection | null = null;
  private controlChannel: RTCDataChannel | null = null;
  private pendingIceCandidates: RTCIceCandidateInit[] = [];
  private transport: ActiveTransport = 'webrtc';
  private manifest: FileManifest | null = null;
  private decryptionKey: CryptoKey | null = null;
  private ivPrefix: Uint8Array | null = null;
  private pendingSlices = new Map<number, PendingChunkAssembly>();
  private verifiedSet = new Set<number>();
  private bytesReceived = 0;
  private retriedCount = 0;
  private startTime = 0;
  private laneBytes = new Map<number, number>();
  private cancelled = false;
  private senderCompletedSignal = false;
  private baseFile: File | null = null;
  private baseRef: BaseRef | null = null;
  private baseLabel = '';
  private sigWeak: number[] = [];
  private sigStrong: Uint8Array | null = null;
  private sigReceived = 0;
  private deltaWorker: Worker | null = null;
  private localBytes = 0;
  private finalizing = false;
  private senderClientId: string | null = null;
  private worker: Worker | null = null;
  private httpFetchQueue: number[] = [];
  private httpFetching = false;
  private pendingManifestAwaitingKey: FileManifest | null = null;
  private diskWriteChain: Promise<void> = Promise.resolve();
  private wakeLock: { release: () => Promise<void> } | null = null;

  constructor(
    private sessionId: string,
    private keyBase64Url: string | null,
    private callbacks: EngineCallbacks,
    private saveWritable: SaveFileWritable | null = null
  ) {
    this.keyBase64Url = normalizeKeyString(keyBase64Url);
    this.signaling = new DualSignalingClient(sessionId, 'receiver', {
      onChannelChange: (ch) => this.callbacks.onSignalingChange?.(ch),
      onJson: (msg) => this.handleSignalingMessage(msg),
      onBinary: (buf) => this.handleWsBinary(buf),
      onError: (m) => this.callbacks.onError(m),
    });
  }

  public async start(): Promise<void> {
    if (this.keyBase64Url) {
      try {
        this.decryptionKey = await importEncryptionKey(this.keyBase64Url);
      } catch {
        this.decryptionKey = null;
        this.callbacks.onError('Invalid decryption key in transfer link (#fragment).');
      }
    }

    const savedManifest = await getManifest(this.sessionId);
    if (savedManifest) {
      this.manifest = savedManifest;
      this.callbacks.onManifest?.(savedManifest);
    }

    this.callbacks.onStatus('connecting', 'Joining transfer room');
    this.signaling.connect();
  }

  public async supplyDecryptionKey(rawKey: string): Promise<void> {
    const normalized = normalizeKeyString(rawKey);
    if (!normalized) {
      throw new Error('Enter a valid decryption key.');
    }
    this.decryptionKey = await importEncryptionKey(normalized);
    this.keyBase64Url = normalized;
    if (this.pendingManifestAwaitingKey) {
      const m = this.pendingManifestAwaitingKey;
      this.pendingManifestAwaitingKey = null;
      await this.continueWithManifest(m);
    }
  }

  private async handleWsBinary(buf: ArrayBuffer): Promise<void> {
    if (this.transport !== 'ws-relay') {
      this.transport = 'ws-relay';
      this.callbacks.onTransportChange?.('ws-relay');
    }
    await this.handleSliceFrame(0, buf);
  }

  private async handleSignalingMessage(msg: Record<string, unknown>): Promise<void> {
    try {
      if (msg.type === 'joined' && !msg.senderOnline) {
        this.callbacks.onStatus('waiting-peer', 'Waiting for sending device to come online');
      } else if (msg.type === 'sender-online') {
        this.callbacks.onStatus('connecting', 'Sender online — establishing transfer tunnel');
      } else if (msg.type === 'offer' && msg.sdp && typeof msg.fromClientId === 'string') {
        this.senderClientId = msg.fromClientId;
        await this.handleOffer(msg.sdp as RTCSessionDescriptionInit, msg.fromClientId);
      } else if (msg.type === 'ice-candidate' && msg.candidate) {
        const cand = msg.candidate as RTCIceCandidateInit;
        if (this.pc && this.pc.remoteDescription) {
          await this.pc.addIceCandidate(new RTCIceCandidate(cand));
        } else {
          this.pendingIceCandidates.push(cand);
        }
      } else if (msg.type === 'relay-control' && msg.payload) {
        const payload = msg.payload as Record<string, unknown>;
        const nextT: ActiveTransport =
          payload.relayTransport === 'http-relay'
            ? 'http-relay'
            : this.signaling.isWsOpen
              ? 'ws-relay'
              : 'http-relay';
        this.transport = nextT;
        this.callbacks.onTransportChange?.(nextT);
        if (typeof msg.fromClientId === 'string') {
          this.senderClientId = msg.fromClientId;
        }
        await this.handleControlPayload(payload);
      } else if (msg.type === 'relay-chunk-ready' && Number.isInteger(msg.chunkIndex)) {
        if (this.transport !== 'http-relay') {
          this.transport = 'http-relay';
          this.callbacks.onTransportChange?.('http-relay');
        }
        const idx = Number(msg.chunkIndex);
        if (!this.verifiedSet.has(idx) && !this.httpFetchQueue.includes(idx)) {
          this.httpFetchQueue.push(idx);
          void this.drainHttpFetchQueue();
        }
      } else if (msg.type === 'sender-offline') {
        this.callbacks.onStatus('paused', 'Sender went offline — saved chunks retained for resume');
      } else if (msg.type === 'error') {
        this.callbacks.onError(String(msg.message || 'Signaling error.'));
      }
    } catch (err) {
      this.callbacks.onError(err instanceof Error ? err.message : 'Receiver signaling error');
    }
  }

  private async handleOffer(sdp: RTCSessionDescriptionInit, senderClientId: string): Promise<void> {
    this.pc?.close();
    this.pc = null;
    this.pendingIceCandidates = [];
    this.transport = 'webrtc';
    this.callbacks.onTransportChange?.('webrtc');
    this.callbacks.onStatus('connecting', 'Negotiating direct WebRTC peer connection');

    const pc = new RTCPeerConnection({ iceServers: await getIceServers(), iceCandidatePoolSize: 2 });
    this.pc = pc;

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        this.signaling.sendJson({
          type: 'ice-candidate',
          targetClientId: senderClientId,
          candidate: e.candidate.toJSON(),
        });
      }
    };

    pc.ondatachannel = (event) => {
      const dc = event.channel;
      if (dc.label === 'aetheris-control') {
        this.controlChannel = dc;
        dc.onmessage = (e) => void this.handleControlPayload(JSON.parse(String(e.data)));
      } else if (dc.label.startsWith('aetheris-lane-')) {
        const laneId = Number(dc.label.replace('aetheris-lane-', '')) || 0;
        dc.binaryType = 'arraybuffer';
        dc.onmessage = (e) => void this.handleSliceFrame(laneId, e.data as ArrayBuffer);
      }
    };

    await pc.setRemoteDescription(new RTCSessionDescription(sdp));
    while (this.pendingIceCandidates.length > 0) {
      const candidate = this.pendingIceCandidates.shift();
      if (candidate) {
        await pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => {});
      }
    }

    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    this.signaling.sendJson({
      type: 'answer',
      targetClientId: senderClientId,
      sdp: answer,
    });
  }

  private sendControl(payload: unknown): void {
    if (this.transport === 'webrtc' && this.controlChannel?.readyState === 'open') {
      this.controlChannel.send(JSON.stringify(payload));
    } else {
      this.signaling.sendJson({
        type: 'relay-control',
        targetClientId: this.senderClientId,
        payload,
      });
    }
  }

  private async continueWithManifest(manifest: FileManifest): Promise<void> {
    this.manifest = manifest;
    await saveManifest(manifest);
    this.callbacks.onManifest?.(manifest);

    if (manifest.encrypted && manifest.ivBase) {
      this.ivPrefix = base64UrlToUint8Array(manifest.ivBase);
      if (!this.decryptionKey) {
        this.pendingManifestAwaitingKey = manifest;
        this.callbacks.onStatus('paused', 'Waiting for decryption key to unlock file');
        this.callbacks.onMissingKey?.(manifest);
        this.callbacks.onError('Missing decryption key in transfer link (#fragment). Paste the key from the sender below to unlock.');
        return;
      }
    }
    this.pendingManifestAwaitingKey = null;

    const alreadyReceived = this.saveWritable
      ? []
      : await getReceivedChunkIndices(manifest.sessionId);
    if (!this.saveWritable) {
      try {
        await ensureCapacity(Math.max(0, manifest.fileSize - alreadyReceived.length * manifest.chunkSize));
      } catch (err) {
        this.callbacks.onError(err instanceof Error ? err.message : 'Not enough storage.');
        return;
      }
    }
    this.verifiedSet = new Set(alreadyReceived);
    this.bytesReceived = Math.min(manifest.fileSize, alreadyReceived.length * manifest.chunkSize);
    this.startTime = performance.now();

    const statusDetail =
      this.transport === 'webrtc'
        ? `Receiving direct over ${manifest.parallelLanes} parallel WebRTC lanes`
        : this.transport === 'ws-relay'
          ? 'Receiving over encrypted WebSocket relay tunnel'
          : 'Receiving in background worker over encrypted HTTPS relay';
    this.callbacks.onStatus('transferring', statusDetail);
    void acquireWakeLock().then((wl) => {
      this.wakeLock = wl;
    });

    this.baseRef = await this.resolveBase(manifest);
    if (this.baseRef && manifest.totalChunks > 0 && alreadyReceived.length < manifest.totalChunks) {
      this.sigWeak = new Array(manifest.totalChunks).fill(0);
      this.sigStrong = new Uint8Array(manifest.totalChunks * 32);
      this.sigReceived = 0;
      this.callbacks.onStatus('preparing', 'Requesting fingerprints to reuse your previous version');
      this.sendControl({ type: 'signature-request' });
      return;
    }

    this.sendControl({
      type: 'resume-bitmap',
      receivedIndices: alreadyReceived,
    });
  }

  private async handleControlPayload(msg: Record<string, unknown>): Promise<void> {
    try {
      if (msg.type === 'manifest' && msg.manifest) {
        await this.continueWithManifest(msg.manifest as FileManifest);
      } else if (msg.type === 'signature' && this.manifest && this.sigStrong) {
        const from = Number(msg.from);
        const weak = Array.isArray(msg.weak) ? (msg.weak as number[]) : [];
        const strong = base64ToBytes(String(msg.strong || ''));
        if (!Number.isInteger(from) || from < 0 || from + weak.length > this.manifest.totalChunks) return;
        if (strong.length !== weak.length * 32) return;
        for (let j = 0; j < weak.length; j++) this.sigWeak[from + j] = weak[j] >>> 0;
        this.sigStrong.set(strong, from * 32);
        this.sigReceived += weak.length;
        if (this.sigReceived >= this.manifest.totalChunks) {
          await this.runDeltaMatch();
        }
      } else if (msg.type === 'transfer-complete') {
        this.senderCompletedSignal = true;
        await this.tryFinalize();
      }
    } catch (err) {
      this.callbacks.onError(err instanceof Error ? err.message : 'Control message error');
    }
  }

  /**
   * Optional previous version of the incoming file. Set it before the manifest
   * arrives. Matching chunks are copied from it locally instead of downloaded.
   */
  public setBaseFile(file: File | null): void {
    this.baseFile = file;
  }

  /** Picked file wins; otherwise the last completed copy of the same file name in this browser. */
  private async resolveBase(manifest: FileManifest): Promise<BaseRef | null> {
    if (this.baseFile) {
      this.baseLabel = 'your previous version';
      return { kind: 'file', file: this.baseFile };
    }
    try {
      const entry = await getLibraryEntry(manifest.fileName);
      if (entry && entry.sessionId !== manifest.sessionId && entry.fileSize > 0) {
        this.baseLabel = 'the copy saved in this browser';
        if (entry.storage === 'opfs') {
          return { kind: 'file', file: await openSavedFile(entry.sessionId) };
        }
        return {
          kind: 'idb',
          sessionId: entry.sessionId,
          chunkSize: entry.chunkSize,
          totalChunks: entry.totalChunks,
          size: entry.fileSize,
        };
      }
    } catch (err) {
      console.warn('[aetheris] saved copy unavailable:', err);
    }
    return null;
  }

  private async runDeltaMatch(): Promise<void> {
    const manifest = this.manifest!;
    const base = this.baseRef!;
    const strong = this.sigStrong!;
    this.sigStrong = null;
    this.callbacks.onStatus('preparing', `Scanning ${this.baseLabel} for reusable data`);

    let matches: Array<[number, number]> = [];
    try {
      matches = await new Promise<Array<[number, number]>>((resolve, reject) => {
        const w = new Worker(new URL('../workers/deltaWorker.ts', import.meta.url), { type: 'module' });
        this.deltaWorker = w;
        w.onmessage = (e: MessageEvent<DeltaWorkerMessage>) => {
          const m = e.data;
          if (m.type === 'progress') {
            const pct = Math.round((m.scannedBytes / Math.max(1, m.totalBytes)) * 100);
            this.callbacks.onStatus(
              'preparing',
              `Scanning ${this.baseLabel}: ${pct}% (${m.matched} chunks reusable so far)`
            );
          } else if (m.type === 'done') {
            w.terminate();
            resolve(m.matches);
          } else {
            w.terminate();
            reject(new Error(m.message));
          }
        };
        w.onerror = (ev) => {
          w.terminate();
          reject(new Error(ev.message || 'Delta worker failed'));
        };
        const job: DeltaJob = {
          type: 'match',
          base,
          chunkSize: manifest.chunkSize,
          fileSize: manifest.fileSize,
          totalChunks: manifest.totalChunks,
          weak: this.sigWeak,
          strong,
          skip: Array.from(this.verifiedSet),
        };
        w.postMessage(job);
      });
    } catch (err) {
      console.warn('[aetheris] delta match failed, falling back to full download:', err);
      matches = []; // Fall back to a full download.
    } finally {
      this.deltaWorker = null;
      this.sigWeak = [];
    }
    if (this.cancelled) return;

    let reused = 0;
    for (const [idx, offset] of matches) {
      if (this.verifiedSet.has(idx)) continue;
      const len = Math.min(manifest.chunkSize, manifest.fileSize - idx * manifest.chunkSize);
      try {
        const data = await readBaseRange(base, offset, offset + len);
        await this.persistVerifiedChunk(idx, data.buffer);
      } catch {
        continue; // This chunk will be downloaded instead.
      }
      this.verifiedSet.add(idx);
      this.bytesReceived += len;
      reused += len;
    }
    this.localBytes += reused;
    this.startTime = performance.now();

    const needed = manifest.totalChunks - this.verifiedSet.size;
    this.callbacks.onStatus(
      'transferring',
      reused > 0
        ? `Reused ${formatBytes(reused)} from ${this.baseLabel}. Downloading ${needed} changed chunk(s).`
        : `No reusable data in ${this.baseLabel}. Downloading full file.`
    );
    this.emitProgress();
    this.sendControl({
      type: 'resume-bitmap',
      receivedIndices: Array.from(this.verifiedSet).sort((a, b) => a - b),
    });
  }

  private ensureWorker(): Worker {
    if (!this.worker) {
      this.worker = new Worker(new URL('../workers/transferWorker.ts', import.meta.url), {
        type: 'module',
      });
    }
    return this.worker;
  }

  private persistVerifiedChunk(chunkIndex: number, plainBuf: ArrayBuffer): Promise<void> {
    if (!this.manifest) return Promise.resolve();
    const sessionId = this.manifest.sessionId;
    const position = chunkIndex * this.manifest.chunkSize;
    if (this.saveWritable) {
      const writable = this.saveWritable;
      this.diskWriteChain = this.diskWriteChain.then(() =>
        writable.write({ type: 'write', position, data: plainBuf })
      );
      return this.diskWriteChain;
    }
    return saveChunk(sessionId, chunkIndex, this.manifest.chunkSize, plainBuf);
  }

  private async drainHttpFetchQueue(): Promise<void> {
    if (this.httpFetching || this.cancelled || !this.manifest) return;
    this.httpFetching = true;

    try {
      const worker = this.ensureWorker();
      const concurrency = Math.max(1, Math.min(12, this.manifest.parallelLanes || 8));
      const streamToDisk = Boolean(this.saveWritable);

      const runners = Array.from({ length: concurrency }, async (_, laneIdx) => {
        while (this.httpFetchQueue.length > 0 && !this.cancelled && this.manifest) {
          const chunkIndex = this.httpFetchQueue.shift();
          if (chunkIndex === undefined) break;
          if (this.verifiedSet.has(chunkIndex)) continue;

          const result = await new Promise<{
            ok: boolean;
            plainBytes: number;
            data?: ArrayBuffer;
          }>((resolve) => {
            const onMsg = (event: MessageEvent) => {
              const m = event.data;
              if (!m) return;
              if (m.type === 'relay-chunk-received' && m.chunkIndex === chunkIndex) {
                worker.removeEventListener('message', onMsg);
                resolve({
                  ok: true,
                  plainBytes: Number(m.plainBytes || 0),
                  data: m.data as ArrayBuffer | undefined,
                });
              } else if (m.type === 'relay-chunk-nack' && m.chunkIndex === chunkIndex) {
                worker.removeEventListener('message', onMsg);
                resolve({ ok: false, plainBytes: 0 });
              }
            };
            worker.addEventListener('message', onMsg);
            worker.postMessage({
              type: 'http-relay-fetch',
              sessionId: this.manifest!.sessionId,
              chunkIndex,
              encrypted: this.manifest!.encrypted,
              exportedKey: this.keyBase64Url,
              ivBase: this.manifest!.ivBase,
              streamToDisk,
            });
          });

          if (!result.ok) {
            this.retriedCount += 1;
            this.sendControl({ type: 'chunk-nack', chunkIndex });
            continue;
          }

          try {
            if (!result.data) throw new Error('Relay chunk arrived without data.');
            await this.persistVerifiedChunk(chunkIndex, result.data);
          } catch {
            this.retriedCount += 1;
            this.sendControl({ type: 'chunk-nack', chunkIndex });
            continue;
          }

          if (!this.verifiedSet.has(chunkIndex)) {
            this.verifiedSet.add(chunkIndex);
            this.bytesReceived += result.plainBytes;
          }
          this.laneBytes.set(laneIdx, (this.laneBytes.get(laneIdx) || 0) + result.plainBytes);
          if (
            this.verifiedSet.size % 4 === 0 ||
            this.verifiedSet.size === this.manifest.totalChunks
          ) {
            this.sendControl({ type: 'chunk-ack', verifiedCount: this.verifiedSet.size });
          }
          this.emitProgress();

          if (this.verifiedSet.size === this.manifest.totalChunks || this.senderCompletedSignal) {
            await this.tryFinalize();
          }
        }
      });

      await Promise.all(runners);
    } finally {
      this.httpFetching = false;
      if (this.httpFetchQueue.length > 0 && !this.cancelled) {
        void this.drainHttpFetchQueue();
      }
    }
  }

  private async handleSliceFrame(laneId: number, frame: ArrayBuffer): Promise<void> {
    if (this.cancelled || !this.manifest) return;
    const decoded = decodeSliceFrame(frame);

    let assembly = this.pendingSlices.get(decoded.chunkIndex);
    if (!assembly) {
      assembly = {
        sliceCount: decoded.sliceCount,
        slices: new Map(),
        expectedHash: decoded.expectedHash,
        encrypted: decoded.encrypted,
        compressed: decoded.compressed,
        pcm: decoded.pcm,
      };
      this.pendingSlices.set(decoded.chunkIndex, assembly);
    }
    assembly.slices.set(decoded.sliceIndex, decoded.payload);

    if (assembly.slices.size < assembly.sliceCount) {
      return;
    }

    this.pendingSlices.delete(decoded.chunkIndex);

    let totalLen = 0;
    for (let s = 0; s < assembly.sliceCount; s++) {
      const part = assembly.slices.get(s);
      if (!part) {
        this.retriedCount += 1;
        this.sendControl({ type: 'chunk-nack', chunkIndex: decoded.chunkIndex });
        return;
      }
      totalLen += part.byteLength;
    }

    const combined = new Uint8Array(totalLen);
    let offset = 0;
    for (let s = 0; s < assembly.sliceCount; s++) {
      const part = assembly.slices.get(s)!;
      combined.set(part, offset);
      offset += part.byteLength;
    }

    let plainBuf: ArrayBuffer = combined.buffer;
    if (assembly.encrypted) {
      if (!this.decryptionKey || !this.ivPrefix) {
        this.callbacks.onError('Encrypted chunk arrived without valid E2EE key.');
        return;
      }
      try {
        plainBuf = await decryptChunk(
          this.decryptionKey,
          this.ivPrefix,
          decoded.chunkIndex,
          combined.buffer
        );
      } catch {
        this.retriedCount += 1;
        this.sendControl({ type: 'chunk-nack', chunkIndex: decoded.chunkIndex });
        return;
      }
    }

    if (assembly.pcm) {
      try {
        plainBuf = await pcmDecode(plainBuf);
      } catch {
        this.retriedCount += 1;
        this.sendControl({ type: 'chunk-nack', chunkIndex: decoded.chunkIndex });
        return;
      }
    } else if (assembly.compressed) {
      try {
        plainBuf = await inflateChunk(plainBuf);
      } catch {
        this.retriedCount += 1;
        this.sendControl({ type: 'chunk-nack', chunkIndex: decoded.chunkIndex });
        return;
      }
    }

    const actualHash = new Uint8Array(await crypto.subtle.digest('SHA-256', plainBuf));
    if (!bytesEqual(actualHash, assembly.expectedHash)) {
      this.retriedCount += 1;
      this.sendControl({ type: 'chunk-nack', chunkIndex: decoded.chunkIndex });
      return;
    }

    // persistVerifiedChunk may transfer the buffer to the storage worker: read the length first.
    const plainLen = plainBuf.byteLength;
    await this.persistVerifiedChunk(decoded.chunkIndex, plainBuf);
    if (!this.verifiedSet.has(decoded.chunkIndex)) {
      this.verifiedSet.add(decoded.chunkIndex);
      this.bytesReceived += plainLen;
    }
    this.laneBytes.set(laneId, (this.laneBytes.get(laneId) || 0) + plainLen);

    if (this.verifiedSet.size % 4 === 0 || this.verifiedSet.size === this.manifest.totalChunks) {
      this.sendControl({
        type: 'chunk-ack',
        verifiedCount: this.verifiedSet.size,
      });
    }

    this.emitProgress();
    if (this.verifiedSet.size === this.manifest.totalChunks || this.senderCompletedSignal) {
      await this.tryFinalize();
    }
  }

  private async tryFinalize(): Promise<void> {
    if (this.finalizing || !this.manifest) return;
    if (this.verifiedSet.size < this.manifest.totalChunks) return;
    this.finalizing = true;

    if (this.saveWritable) {
      this.callbacks.onStatus('verifying', 'Flushing verified file stream to disk');
      await this.diskWriteChain;
      await this.saveWritable.close();
      this.sendControl({ type: 'receiver-verified', verified: true });
      void this.wakeLock?.release();
      this.wakeLock = null;
      this.callbacks.onStatus('completed', 'Verified file saved directly to disk');
      this.callbacks.onComplete?.({ verified: true, savedToDisk: true });
      return;
    }

    this.callbacks.onStatus('verifying', 'Finalizing file on disk');
    const m = this.manifest;
    let blob: Blob;
    try {
      blob = await getCompletedFile(m.sessionId, m.totalChunks, m.fileSize, m.mimeType, m.fileName);
      if (blob.size !== m.fileSize) {
        throw new Error(`Assembled size ${blob.size} does not match expected ${m.fileSize}.`);
      }
    } catch (err) {
      this.finalizing = false;
      this.callbacks.onError(err instanceof Error ? err.message : 'Failed to finalize file.');
      return;
    }

    // Keep this copy so the next version of the same file only downloads changes.
    void rememberCompleted({
      fileName: m.fileName,
      sessionId: m.sessionId,
      fileSize: m.fileSize,
      chunkSize: m.chunkSize,
      totalChunks: m.totalChunks,
      mimeType: m.mimeType,
      completedAt: Date.now(),
    }).catch(() => {});

    this.sendControl({ type: 'receiver-verified', verified: true });
    void this.wakeLock?.release();
    this.wakeLock = null;
    this.callbacks.onStatus('completed', 'Transfer verified and ready to save');
    this.callbacks.onComplete?.({ blob, verified: true });
  }

  public async getProgressivePreviewUrl(): Promise<{ url: string; contiguousChunks: number } | null> {
    if (!this.manifest) return null;
    const prefix = await getContiguousPrefix(
      this.manifest.sessionId,
      this.manifest.chunkSize,
      this.manifest.fileSize,
      this.manifest.mimeType
    );
    if (!prefix) return null;
    return {
      url: URL.createObjectURL(prefix.blob),
      contiguousChunks: prefix.contiguousCount,
    };
  }

  private emitProgress(): void {
    if (!this.manifest) return;
    const elapsedSec = Math.max(0.05, (performance.now() - this.startTime) / 1000);
    const networkBytes = Math.max(0, this.bytesReceived - this.localBytes);
    const throughputMbps = (networkBytes * 8) / (elapsedSec * 1_000_000);
    const bytesPerSec = networkBytes / elapsedSec;
    const remainingBytes = Math.max(0, this.manifest.fileSize - this.bytesReceived);
    const etaSeconds = bytesPerSec > 0 ? remainingBytes / bytesPerSec : 0;

    const lanes: LaneMetrics[] = Array.from({ length: this.manifest.parallelLanes }, (_, i) => {
      const b = this.laneBytes.get(i) || 0;
      return {
        laneId: i,
        bytesTransferred: b,
        activeChunk: null,
        throughputMbps: (b * 8) / (elapsedSec * 1_000_000),
      };
    });

    this.callbacks.onProgress({
      completedChunks: this.verifiedSet.size,
      totalChunks: this.manifest.totalChunks,
      bytesTransferred: Math.min(this.manifest.fileSize, this.bytesReceived),
      totalBytes: this.manifest.fileSize,
      throughputMbps,
      etaSeconds,
      lanes,
      verifiedChunks: this.verifiedSet.size,
      retriedChunks: this.retriedCount,
    });
  }

  public destroy(): void {
    this.cancelled = true;
    this.deltaWorker?.terminate();
    this.worker?.postMessage({ type: 'abort' });
    this.worker?.terminate();
    this.worker = null;
    if (this.saveWritable && !this.finalizing) {
      void this.saveWritable.abort?.().catch(() => {});
      this.saveWritable = null;
    }
    void this.wakeLock?.release();
    this.wakeLock = null;
    this.controlChannel?.close();
    this.pc?.close();
    this.signaling.close();
  }
}
