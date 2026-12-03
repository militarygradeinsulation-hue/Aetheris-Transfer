import type { FileManifest, LaneMetrics, TransferStatus } from '../types/transfer';
import {
  base64UrlToUint8Array,
  decryptChunk,
  encryptChunk,
  importEncryptionKey,
} from './crypto';
import {
  assembleSessionBlob,
  buildContiguousPrefixBlob,
  getManifest,
  getReceivedChunkIndices,
  saveChunk,
  saveManifest,
} from './idb';

const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

const HEADER_BYTES = 44; // 4 chunkIndex + 4 payloadLen + 32 sha256 + 4 flags
const HIGH_WATER_MARK = 4 * 1024 * 1024; // 4 MB per DataChannel buffer ceiling

export interface EngineCallbacks {
  onStatus: (status: TransferStatus, detail?: string) => void;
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
  onComplete?: (result: { blob?: Blob; verified: boolean }) => void;
  onError: (message: string) => void;
}

function buildSignalingUrl(): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws/signaling`;
}

function encodeChunkFrame(
  chunkIndex: number,
  sha256Bytes: Uint8Array,
  encrypted: boolean,
  payload: ArrayBuffer
): ArrayBuffer {
  const frame = new ArrayBuffer(HEADER_BYTES + payload.byteLength);
  const view = new DataView(frame);
  view.setUint32(0, chunkIndex, false);
  view.setUint32(4, payload.byteLength, false);
  const outBytes = new Uint8Array(frame);
  outBytes.set(sha256Bytes.subarray(0, 32), 8);
  view.setUint32(40, encrypted ? 1 : 0, false);
  outBytes.set(new Uint8Array(payload), HEADER_BYTES);
  return frame;
}

function decodeChunkFrame(frame: ArrayBuffer): {
  chunkIndex: number;
  payloadLength: number;
  expectedHash: Uint8Array;
  encrypted: boolean;
  payload: ArrayBuffer;
} {
  const view = new DataView(frame);
  const chunkIndex = view.getUint32(0, false);
  const payloadLength = view.getUint32(4, false);
  const expectedHash = new Uint8Array(frame.slice(8, 40));
  const encrypted = view.getUint32(40, false) === 1;
  const payload = frame.slice(HEADER_BYTES, HEADER_BYTES + payloadLength);
  return { chunkIndex, payloadLength, expectedHash, encrypted, payload };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export class P2PSenderEngine {
  private ws: WebSocket | null = null;
  private pc: RTCPeerConnection | null = null;
  private controlChannel: RTCDataChannel | null = null;
  private dataLanes: RTCDataChannel[] = [];
  private paused = false;
  private cancelled = false;
  private pendingQueue: number[] = [];
  private sentChunkSet = new Set<number>();
  private ackedCount = 0;
  private retriedCount = 0;
  private bytesSent = 0;
  private startTime = 0;
  private laneMetrics: LaneMetrics[] = [];
  private activeTargetClientId: string | null = null;
  private pumpActive = false;

  constructor(
    private file: File,
    private manifest: FileManifest,
    private encryptionKey: CryptoKey | null,
    private ivPrefix: Uint8Array | null,
    private callbacks: EngineCallbacks
  ) {
    this.laneMetrics = Array.from({ length: manifest.parallelLanes }, (_, i) => ({
      laneId: i,
      bytesTransferred: 0,
      activeChunk: null,
      throughputMbps: 0,
    }));
  }

  public start(): void {
    this.callbacks.onStatus('waiting-peer', 'Waiting for recipient on signaling channel');
    this.ws = new WebSocket(buildSignalingUrl());

    this.ws.onopen = () => {
      this.ws?.send(
        JSON.stringify({
          type: 'join',
          sessionId: this.manifest.sessionId,
          role: 'sender',
        })
      );
    };

    this.ws.onmessage = async (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'receiver-joined') {
          this.activeTargetClientId = msg.clientId;
          await this.initiatePeerConnection(msg.clientId);
        } else if (msg.type === 'answer' && this.pc) {
          await this.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
        } else if (msg.type === 'ice-candidate' && this.pc && msg.candidate) {
          await this.pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
        } else if (msg.type === 'receiver-left') {
          this.callbacks.onStatus('waiting-peer', 'Recipient disconnected; ready to resume on reconnect');
        }
      } catch (err) {
        this.callbacks.onError(err instanceof Error ? err.message : 'Signaling error');
      }
    };

    this.ws.onerror = () => {
      this.callbacks.onError('WebSocket signaling connection failed.');
    };
  }

  private async initiatePeerConnection(targetClientId: string): Promise<void> {
    this.cleanupPeer();
    this.callbacks.onStatus('connecting', 'Establishing direct WebRTC peer tunnel');

    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    this.pc = pc;

    pc.onicecandidate = (e) => {
      if (e.candidate && this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(
          JSON.stringify({
            type: 'ice-candidate',
            targetClientId,
            candidate: e.candidate,
          })
        );
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        this.callbacks.onStatus('paused', 'Peer link interrupted — awaiting reconnect');
      }
    };

    // Control DataChannel
    const ctrl = pc.createDataChannel('aetheris-control', { ordered: true });
    this.controlChannel = ctrl;
    ctrl.onopen = () => {
      ctrl.send(JSON.stringify({ type: 'manifest', manifest: this.manifest }));
    };
    ctrl.onmessage = (e) => {
      this.handleControlMessage(String(e.data));
    };

    // Parallel Data Lanes
    this.dataLanes = [];
    for (let i = 0; i < this.manifest.parallelLanes; i++) {
      const dc = pc.createDataChannel(`aetheris-lane-${i}`, { ordered: false });
      dc.binaryType = 'arraybuffer';
      dc.bufferedAmountLowThreshold = 512 * 1024;
      this.dataLanes.push(dc);
    }

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    this.ws?.send(
      JSON.stringify({
        type: 'offer',
        targetClientId,
        sdp: offer,
      })
    );
  }

  private handleControlMessage(raw: string): void {
    try {
      const msg = JSON.parse(raw);
      if (msg.type === 'resume-bitmap') {
        const receivedSet = new Set<number>(Array.isArray(msg.receivedIndices) ? msg.receivedIndices : []);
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
          this.controlChannel?.send(JSON.stringify({ type: 'transfer-complete' }));
          this.callbacks.onStatus('completed', 'All chunks already verified on peer');
          this.callbacks.onComplete?.({ verified: true });
          return;
        }

        this.startTime = performance.now();
        this.paused = false;
        this.callbacks.onStatus('transferring', `Streaming ${this.manifest.parallelLanes} parallel lanes`);
        void this.pumpLanes();
      } else if (msg.type === 'chunk-ack') {
        this.ackedCount = Math.max(this.ackedCount, Number(msg.verifiedCount || 0));
        this.emitProgress();
      } else if (msg.type === 'chunk-nack' && Number.isInteger(msg.chunkIndex)) {
        this.retriedCount += 1;
        this.pendingQueue.unshift(msg.chunkIndex);
        void this.pumpLanes();
      } else if (msg.type === 'receiver-verified') {
        this.ackedCount = this.manifest.totalChunks;
        this.emitProgress();
        this.callbacks.onStatus('completed', 'Peer verified lossless file integrity');
        this.callbacks.onComplete?.({ verified: Boolean(msg.verified) });
      }
    } catch {
      // Ignore malformed control payload
    }
  }

  private async pumpLanes(): Promise<void> {
    if (this.pumpActive || this.paused || this.cancelled) return;
    this.pumpActive = true;

    try {
      const workers = this.dataLanes.map((dc, laneIdx) => this.runLaneWorker(dc, laneIdx));
      await Promise.all(workers);

      if (!this.paused && !this.cancelled && this.pendingQueue.length === 0) {
        if (this.controlChannel?.readyState === 'open') {
          this.controlChannel.send(JSON.stringify({ type: 'transfer-complete' }));
        }
        this.callbacks.onStatus('verifying', 'Waiting for peer final integrity confirmation');
      }
    } finally {
      this.pumpActive = false;
    }
  }

  private async runLaneWorker(dc: RTCDataChannel, laneIdx: number): Promise<void> {
    if (dc.readyState !== 'open') {
      await new Promise<void>((resolve) => {
        const onOpen = () => {
          dc.removeEventListener('open', onOpen);
          resolve();
        };
        dc.addEventListener('open', onOpen);
        setTimeout(resolve, 3000);
      });
    }

    while (!this.paused && !this.cancelled && this.pendingQueue.length > 0 && dc.readyState === 'open') {
      if (dc.bufferedAmount > HIGH_WATER_MARK) {
        await new Promise<void>((resolve) => {
          const handler = () => {
            dc.removeEventListener('bufferedamountlow', handler);
            resolve();
          };
          dc.addEventListener('bufferedamountlow', handler);
          setTimeout(resolve, 80);
        });
        continue;
      }

      const chunkIndex = this.pendingQueue.shift();
      if (chunkIndex === undefined) break;

      const start = chunkIndex * this.manifest.chunkSize;
      const end = Math.min(this.file.size, start + this.manifest.chunkSize);
      const plainBuf = await this.file.slice(start, end).arrayBuffer();
      const plainHash = new Uint8Array(await crypto.subtle.digest('SHA-256', plainBuf));

      let wirePayload = plainBuf;
      let isEncrypted = false;
      if (this.manifest.encrypted && this.encryptionKey && this.ivPrefix) {
        wirePayload = await encryptChunk(this.encryptionKey, this.ivPrefix, chunkIndex, plainBuf);
        isEncrypted = true;
      }

      const frame = encodeChunkFrame(chunkIndex, plainHash, isEncrypted, wirePayload);
      const laneStart = performance.now();
      dc.send(frame);
      const laneElapsed = Math.max(0.001, (performance.now() - laneStart) / 1000);

      this.sentChunkSet.add(chunkIndex);
      this.bytesSent += plainBuf.byteLength;
      const metric = this.laneMetrics[laneIdx];
      metric.bytesTransferred += plainBuf.byteLength;
      metric.activeChunk = chunkIndex;
      const totalElapsed = Math.max(0.05, (performance.now() - this.startTime) / 1000);
      metric.throughputMbps = (metric.bytesTransferred * 8) / (totalElapsed * 1_000_000);

      // Avoid starving UI thread on ultra-fast local channels
      if (laneElapsed < 0.002 && chunkIndex % 4 === 0) {
        await new Promise((r) => setTimeout(r, 0));
      }

      this.emitProgress();
    }

    this.laneMetrics[laneIdx].activeChunk = null;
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
    this.callbacks.onStatus('paused', 'Transfer paused (chunk state preserved)');
  }

  public resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.callbacks.onStatus('transferring', `Resuming ${this.manifest.parallelLanes} parallel lanes`);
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
    this.cleanupPeer();
    this.ws?.close();
    this.ws = null;
    void this.activeTargetClientId;
  }
}

export class P2PReceiverEngine {
  private ws: WebSocket | null = null;
  private pc: RTCPeerConnection | null = null;
  private controlChannel: RTCDataChannel | null = null;
  private manifest: FileManifest | null = null;
  private decryptionKey: CryptoKey | null = null;
  private ivPrefix: Uint8Array | null = null;
  private verifiedSet = new Set<number>();
  private bytesReceived = 0;
  private retriedCount = 0;
  private startTime = 0;
  private laneBytes = new Map<number, number>();
  private cancelled = false;
  private senderCompletedSignal = false;
  private finalizing = false;

  constructor(
    private sessionId: string,
    private keyBase64Url: string | null,
    private callbacks: EngineCallbacks
  ) {}

  public async start(): Promise<void> {
    if (this.keyBase64Url) {
      this.decryptionKey = await importEncryptionKey(this.keyBase64Url);
    }

    const savedManifest = await getManifest(this.sessionId);
    if (savedManifest) {
      this.manifest = savedManifest;
      this.callbacks.onManifest?.(savedManifest);
    }

    this.callbacks.onStatus('connecting', 'Joining WebRTC signaling channel');
    this.ws = new WebSocket(buildSignalingUrl());

    this.ws.onopen = () => {
      this.ws?.send(
        JSON.stringify({
          type: 'join',
          sessionId: this.sessionId,
          role: 'receiver',
        })
      );
    };

    this.ws.onmessage = async (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'joined' && !msg.senderOnline) {
          this.callbacks.onStatus('waiting-peer', 'Waiting for sender to come online');
        } else if (msg.type === 'offer') {
          await this.handleOffer(msg.sdp, msg.fromClientId);
        } else if (msg.type === 'ice-candidate' && this.pc && msg.candidate) {
          await this.pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
        } else if (msg.type === 'sender-offline') {
          this.callbacks.onStatus('paused', 'Sender went offline — saved chunks retained for resume');
        }
      } catch (err) {
        this.callbacks.onError(err instanceof Error ? err.message : 'Receiver signaling error');
      }
    };

    this.ws.onerror = () => {
      this.callbacks.onError('Failed to reach WebSocket signaling server.');
    };
  }

  private async handleOffer(sdp: RTCSessionDescriptionInit, senderClientId: string): Promise<void> {
    this.pc?.close();
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    this.pc = pc;

    pc.onicecandidate = (e) => {
      if (e.candidate && this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(
          JSON.stringify({
            type: 'ice-candidate',
            targetClientId: senderClientId,
            candidate: e.candidate,
          })
        );
      }
    };

    pc.ondatachannel = (event) => {
      const dc = event.channel;
      if (dc.label === 'aetheris-control') {
        this.controlChannel = dc;
        dc.onmessage = (e) => void this.handleControlMessage(String(e.data));
      } else if (dc.label.startsWith('aetheris-lane-')) {
        const laneId = Number(dc.label.replace('aetheris-lane-', '')) || 0;
        dc.binaryType = 'arraybuffer';
        dc.onmessage = (e) => void this.handleChunkFrame(laneId, e.data as ArrayBuffer);
      }
    };

    await pc.setRemoteDescription(new RTCSessionDescription(sdp));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    this.ws?.send(
      JSON.stringify({
        type: 'answer',
        targetClientId: senderClientId,
        sdp: answer,
      })
    );
  }

  private async handleControlMessage(raw: string): Promise<void> {
    try {
      const msg = JSON.parse(raw);
      if (msg.type === 'manifest' && msg.manifest) {
        const manifest = msg.manifest as FileManifest;
        this.manifest = manifest;
        if (manifest.encrypted && manifest.ivBase) {
          this.ivPrefix = base64UrlToUint8Array(manifest.ivBase);
          if (!this.decryptionKey) {
            this.callbacks.onError('Missing decryption key in transfer link (#fragment).');
            return;
          }
        }
        await saveManifest(manifest);
        this.callbacks.onManifest?.(manifest);

        const alreadyReceived = await getReceivedChunkIndices(manifest.sessionId);
        this.verifiedSet = new Set(alreadyReceived);
        this.bytesReceived = Math.min(manifest.fileSize, alreadyReceived.length * manifest.chunkSize);
        this.startTime = performance.now();

        this.callbacks.onStatus('transferring', `Receiving over ${manifest.parallelLanes} parallel WebRTC lanes`);
        this.controlChannel?.send(
          JSON.stringify({
            type: 'resume-bitmap',
            receivedIndices: alreadyReceived,
          })
        );
      } else if (msg.type === 'transfer-complete') {
        this.senderCompletedSignal = true;
        await this.tryFinalize();
      }
    } catch (err) {
      this.callbacks.onError(err instanceof Error ? err.message : 'Control message error');
    }
  }

  private async handleChunkFrame(laneId: number, frame: ArrayBuffer): Promise<void> {
    if (this.cancelled || !this.manifest) return;
    const decoded = decodeChunkFrame(frame);
    let plainBuf = decoded.payload;

    if (decoded.encrypted) {
      if (!this.decryptionKey || !this.ivPrefix) {
        this.callbacks.onError('Encrypted chunk arrived without valid E2EE key.');
        return;
      }
      try {
        plainBuf = await decryptChunk(
          this.decryptionKey,
          this.ivPrefix,
          decoded.chunkIndex,
          decoded.payload
        );
      } catch {
        this.retriedCount += 1;
        this.controlChannel?.send(JSON.stringify({ type: 'chunk-nack', chunkIndex: decoded.chunkIndex }));
        return;
      }
    }

    const actualHash = new Uint8Array(await crypto.subtle.digest('SHA-256', plainBuf));
    if (!bytesEqual(actualHash, decoded.expectedHash)) {
      this.retriedCount += 1;
      this.controlChannel?.send(JSON.stringify({ type: 'chunk-nack', chunkIndex: decoded.chunkIndex }));
      return;
    }

    await saveChunk(this.manifest.sessionId, decoded.chunkIndex, plainBuf);
    if (!this.verifiedSet.has(decoded.chunkIndex)) {
      this.verifiedSet.add(decoded.chunkIndex);
      this.bytesReceived += plainBuf.byteLength;
    }
    this.laneBytes.set(laneId, (this.laneBytes.get(laneId) || 0) + plainBuf.byteLength);

    if (this.verifiedSet.size % 4 === 0 || this.verifiedSet.size === this.manifest.totalChunks) {
      this.controlChannel?.send(
        JSON.stringify({
          type: 'chunk-ack',
          verifiedCount: this.verifiedSet.size,
        })
      );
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

    this.callbacks.onStatus('verifying', 'Reassembling and verifying lossless file');
    const blob = await assembleSessionBlob(
      this.manifest.sessionId,
      this.manifest.totalChunks,
      this.manifest.mimeType
    );

    this.controlChannel?.send(JSON.stringify({ type: 'receiver-verified', verified: true }));
    this.callbacks.onStatus('completed', 'Transfer verified and ready to save');
    this.callbacks.onComplete?.({ blob, verified: true });
  }

  public async getProgressivePreviewUrl(): Promise<{ url: string; contiguousChunks: number } | null> {
    if (!this.manifest) return null;
    const prefix = await buildContiguousPrefixBlob(this.manifest.sessionId, this.manifest.mimeType);
    if (!prefix) return null;
    return {
      url: URL.createObjectURL(prefix.blob),
      contiguousChunks: prefix.contiguousCount,
    };
  }

  private emitProgress(): void {
    if (!this.manifest) return;
    const elapsedSec = Math.max(0.05, (performance.now() - this.startTime) / 1000);
    const throughputMbps = (this.bytesReceived * 8) / (elapsedSec * 1_000_000);
    const bytesPerSec = this.bytesReceived / elapsedSec;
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
    this.controlChannel?.close();
    this.pc?.close();
    this.ws?.close();
  }
}
