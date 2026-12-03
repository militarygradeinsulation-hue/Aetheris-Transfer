import type { LaneMetrics, VaultSessionSummary } from '../types/transfer';
import {
  base64UrlToUint8Array,
  decryptChunk,
  encryptChunk,
  importEncryptionKey,
  sha256Hex,
} from './crypto';
import {
  assembleSessionBlob,
  buildContiguousPrefixBlob,
  getReceivedChunkIndices,
  saveChunk,
} from './idb';

export interface VaultUploadOptions {
  sessionId: string;
  file: File;
  chunkSize: number;
  parallelLanes: number;
  fileHash: string;
  encrypted: boolean;
  encryptionKey: CryptoKey | null;
  ivPrefix: Uint8Array | null;
  ivBase?: string;
  ttlSeconds: number;
  burnAfterDownload: boolean;
  signal: AbortSignal;
  onProgress: (info: {
    completedChunks: number;
    totalChunks: number;
    bytesTransferred: number;
    totalBytes: number;
    throughputMbps: number;
    etaSeconds: number;
    lanes: LaneMetrics[];
  }) => void;
}

export async function uploadFileToVault(opts: VaultUploadOptions): Promise<VaultSessionSummary> {
  const totalChunks = Math.max(1, Math.ceil(opts.file.size / opts.chunkSize));

  const initRes = await fetch('/api/vault/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: opts.signal,
    body: JSON.stringify({
      id: opts.sessionId,
      fileName: opts.file.name,
      fileSize: opts.file.size,
      mimeType: opts.file.type || 'application/octet-stream',
      chunkSize: opts.chunkSize,
      totalChunks,
      fileHash: opts.fileHash,
      encrypted: opts.encrypted,
      ivBase: opts.ivBase,
      ttlSeconds: opts.ttlSeconds,
      burnAfterDownload: opts.burnAfterDownload,
    }),
  });

  if (!initRes.ok) {
    const err = await initRes.json().catch(() => ({ error: 'Vault initialization failed.' }));
    throw new Error(err.error || 'Vault initialization failed.');
  }

  const { session } = (await initRes.json()) as { session: VaultSessionSummary & { presentChunkIndices?: number[] } };
  const presentSet = new Set(session.presentChunkIndices || []);
  const queue: number[] = [];
  for (let i = 0; i < totalChunks; i++) {
    if (!presentSet.has(i)) queue.push(i);
  }

  let completedChunks = presentSet.size;
  let bytesTransferred = Math.min(opts.file.size, completedChunks * opts.chunkSize);
  const startTime = performance.now();
  const laneMetrics: LaneMetrics[] = Array.from({ length: opts.parallelLanes }, (_, i) => ({
    laneId: i,
    bytesTransferred: 0,
    activeChunk: null,
    throughputMbps: 0,
  }));

  const emit = () => {
    const elapsed = Math.max(0.05, (performance.now() - startTime) / 1000);
    const throughputMbps = (bytesTransferred * 8) / (elapsed * 1_000_000);
    const bps = bytesTransferred / elapsed;
    const remaining = Math.max(0, opts.file.size - bytesTransferred);
    opts.onProgress({
      completedChunks,
      totalChunks,
      bytesTransferred: Math.min(opts.file.size, bytesTransferred),
      totalBytes: opts.file.size,
      throughputMbps,
      etaSeconds: bps > 0 ? remaining / bps : 0,
      lanes: laneMetrics.map((m) => ({ ...m })),
    });
  };

  const workers = Array.from({ length: opts.parallelLanes }, async (_, laneId) => {
    while (queue.length > 0) {
      if (opts.signal.aborted) throw new Error('Transfer paused or aborted.');
      const chunkIndex = queue.shift();
      if (chunkIndex === undefined) break;

      laneMetrics[laneId].activeChunk = chunkIndex;
      const start = chunkIndex * opts.chunkSize;
      const end = Math.min(opts.file.size, start + opts.chunkSize);
      const plainBuf = await opts.file.slice(start, end).arrayBuffer();

      let bodyBuf = plainBuf;
      if (opts.encrypted && opts.encryptionKey && opts.ivPrefix) {
        bodyBuf = await encryptChunk(opts.encryptionKey, opts.ivPrefix, chunkIndex, plainBuf);
      }
      const wireHash = await sha256Hex(bodyBuf);

      const putRes = await fetch(`/api/vault/sessions/${opts.sessionId}/chunks/${chunkIndex}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
          'x-chunk-hash': wireHash,
        },
        body: bodyBuf,
        signal: opts.signal,
      });

      if (!putRes.ok) {
        const err = await putRes.json().catch(() => ({ error: 'Chunk upload failed.' }));
        throw new Error(err.error || `Chunk ${chunkIndex} upload failed.`);
      }

      completedChunks += 1;
      bytesTransferred += plainBuf.byteLength;
      laneMetrics[laneId].bytesTransferred += plainBuf.byteLength;
      const elapsed = Math.max(0.05, (performance.now() - startTime) / 1000);
      laneMetrics[laneId].throughputMbps = (laneMetrics[laneId].bytesTransferred * 8) / (elapsed * 1_000_000);
      emit();
    }
    laneMetrics[laneId].activeChunk = null;
  });

  await Promise.all(workers);

  const finalRes = await fetch(`/api/vault/sessions/${opts.sessionId}`);
  const finalJson = await finalRes.json();
  return finalJson.session as VaultSessionSummary;
}

export async function downloadFileFromVault(opts: {
  sessionId: string;
  keyBase64Url: string | null;
  parallelLanes: number;
  signal: AbortSignal;
  onSession: (session: VaultSessionSummary) => void;
  onProgress: (info: {
    completedChunks: number;
    totalChunks: number;
    bytesTransferred: number;
    totalBytes: number;
    throughputMbps: number;
    etaSeconds: number;
    lanes: LaneMetrics[];
  }) => void;
}): Promise<{ blob: Blob; session: VaultSessionSummary; previewUrl: string | null }> {
  const metaRes = await fetch(`/api/vault/sessions/${opts.sessionId}`, { signal: opts.signal });
  if (!metaRes.ok) {
    const err = await metaRes.json().catch(() => ({ error: 'Vault session unavailable.' }));
    throw new Error(err.error || 'Vault session unavailable.');
  }
  const { session } = (await metaRes.json()) as {
    session: VaultSessionSummary & { ivBase?: string };
  };
  opts.onSession(session);

  if (!session.completed) {
    throw new Error('Sender is still uploading chunks to the temporary vault. Try again shortly.');
  }

  let decKey: CryptoKey | null = null;
  let ivPrefix: Uint8Array | null = null;
  if (session.encrypted) {
    if (!opts.keyBase64Url || !session.ivBase) {
      throw new Error('Decryption key missing from transfer URL fragment.');
    }
    decKey = await importEncryptionKey(opts.keyBase64Url);
    ivPrefix = base64UrlToUint8Array(session.ivBase);
  }

  const alreadySaved = new Set(await getReceivedChunkIndices(session.id));
  const queue: number[] = [];
  for (let i = 0; i < session.totalChunks; i++) {
    if (!alreadySaved.has(i)) queue.push(i);
  }

  let completedChunks = alreadySaved.size;
  let bytesTransferred = Math.min(session.fileSize, completedChunks * session.chunkSize);
  const startTime = performance.now();
  const laneMetrics: LaneMetrics[] = Array.from({ length: opts.parallelLanes }, (_, i) => ({
    laneId: i,
    bytesTransferred: 0,
    activeChunk: null,
    throughputMbps: 0,
  }));

  const workers = Array.from({ length: opts.parallelLanes }, async (_, laneId) => {
    while (queue.length > 0) {
      if (opts.signal.aborted) throw new Error('Download paused.');
      const chunkIndex = queue.shift();
      if (chunkIndex === undefined) break;

      laneMetrics[laneId].activeChunk = chunkIndex;
      const chunkRes = await fetch(`/api/vault/sessions/${session.id}/chunks/${chunkIndex}`, {
        signal: opts.signal,
      });
      if (!chunkRes.ok) throw new Error(`Failed fetching chunk ${chunkIndex}`);
      let buf = await chunkRes.arrayBuffer();

      if (session.encrypted && decKey && ivPrefix) {
        buf = await decryptChunk(decKey, ivPrefix, chunkIndex, buf);
      }

      await saveChunk(session.id, chunkIndex, buf);
      completedChunks += 1;
      bytesTransferred += buf.byteLength;
      laneMetrics[laneId].bytesTransferred += buf.byteLength;
      const elapsed = Math.max(0.05, (performance.now() - startTime) / 1000);
      laneMetrics[laneId].throughputMbps = (laneMetrics[laneId].bytesTransferred * 8) / (elapsed * 1_000_000);
      const totalMbps = (bytesTransferred * 8) / (elapsed * 1_000_000);
      const bps = bytesTransferred / elapsed;
      opts.onProgress({
        completedChunks,
        totalChunks: session.totalChunks,
        bytesTransferred: Math.min(session.fileSize, bytesTransferred),
        totalBytes: session.fileSize,
        throughputMbps: totalMbps,
        etaSeconds: bps > 0 ? Math.max(0, session.fileSize - bytesTransferred) / bps : 0,
        lanes: laneMetrics.map((m) => ({ ...m })),
      });
    }
    laneMetrics[laneId].activeChunk = null;
  });

  await Promise.all(workers);

  const blob = await assembleSessionBlob(session.id, session.totalChunks, session.mimeType);
  const prefix = await buildContiguousPrefixBlob(session.id, session.mimeType);

  // Notify server of completed download (triggers burn-after-download if enabled)
  await fetch(`/api/vault/sessions/${session.id}/downloaded`, { method: 'POST' }).catch(() => {});

  return {
    blob,
    session,
    previewUrl: prefix ? URL.createObjectURL(prefix.blob) : null,
  };
}
