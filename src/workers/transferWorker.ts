import type { LaneMetrics, VaultSessionSummary } from '../types/transfer';
import {
  base64UrlToUint8Array,
  decryptChunk,
  encryptChunk,
  importEncryptionKey,
  sha256Hex,
} from '../utils/crypto';
import {
  assembleSessionBlob,
  buildContiguousPrefixBlob,
  getReceivedChunkIndices,
  saveChunk,
} from '../utils/idb';
import { OpfsChunkWriter, opfsWriterSupported } from '../utils/opfsWriter';

// Disk-backed storage for vault downloads (large video/audio never sits in RAM).
async function openOpfsWriter(): Promise<OpfsChunkWriter | null> {
  if (!opfsWriterSupported()) return null;
  const w = new OpfsChunkWriter();
  try {
    await w.write('__probe__', 0, 16, new ArrayBuffer(16));
    await w.remove('__probe__');
    return w;
  } catch {
    return null;
  }
}

const HEADER_BYTES = 52;

function encodeRelayFrame(
  chunkIndex: number,
  sha256Bytes: Uint8Array,
  encrypted: boolean,
  payload: Uint8Array
): ArrayBuffer {
  const frame = new ArrayBuffer(HEADER_BYTES + payload.byteLength);
  const view = new DataView(frame);
  view.setUint32(0, chunkIndex, false);
  view.setUint32(4, 0, false);
  view.setUint32(8, 1, false);
  view.setUint32(12, payload.byteLength, false);
  const outBytes = new Uint8Array(frame);
  outBytes.set(sha256Bytes.subarray(0, 32), 16);
  view.setUint32(48, encrypted ? 1 : 0, false);
  outBytes.set(payload, HEADER_BYTES);
  return frame;
}

function decodeRelayFrame(frame: ArrayBuffer) {
  const view = new DataView(frame);
  const chunkIndex = view.getUint32(0, false);
  const slicePayloadLen = view.getUint32(12, false);
  const expectedHash = new Uint8Array(frame.slice(16, 48));
  const encrypted = view.getUint32(48, false) === 1;
  const payload = frame.slice(HEADER_BYTES, HEADER_BYTES + slicePayloadLen);
  return { chunkIndex, expectedHash, encrypted, payload };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

let activeAbort: AbortController | null = null;

self.onmessage = async (event: MessageEvent) => {
  const msg = event.data;
  if (!msg || typeof msg.type !== 'string') return;

  if (msg.type === 'abort') {
    activeAbort?.abort();
    activeAbort = null;
    return;
  }

  activeAbort?.abort();
  const controller = new AbortController();
  activeAbort = controller;

  try {
    if (msg.type === 'vault-upload') {
      const {
        sessionId,
        file,
        chunkSize,
        parallelLanes,
        fileHash,
        encrypted,
        exportedKey,
        ivBase,
        ttlSeconds,
        burnAfterDownload,
      } = msg as {
        sessionId: string;
        file: File;
        chunkSize: number;
        parallelLanes: number;
        fileHash: string;
        encrypted: boolean;
        exportedKey: string | null;
        ivBase?: string;
        ttlSeconds: number;
        burnAfterDownload: boolean;
      };

      const totalChunks = Math.max(1, Math.ceil(file.size / chunkSize));
      const encKey = encrypted && exportedKey ? await importEncryptionKey(exportedKey) : null;
      const ivPrefix = encrypted && ivBase ? base64UrlToUint8Array(ivBase) : null;

      const initRes = await fetch('/api/vault/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          id: sessionId,
          fileName: file.name,
          fileSize: file.size,
          mimeType: file.type || 'application/octet-stream',
          chunkSize,
          totalChunks,
          fileHash,
          encrypted,
          ivBase,
          ttlSeconds,
          burnAfterDownload,
        }),
      });

      if (!initRes.ok) {
        const err = await initRes.json().catch(() => ({ error: 'Vault initialization failed.' }));
        throw new Error(err.error || 'Vault initialization failed.');
      }

      const { session } = (await initRes.json()) as {
        session: VaultSessionSummary & { presentChunkIndices?: number[] };
      };
      const presentSet = new Set(session.presentChunkIndices || []);
      const queue: number[] = [];
      for (let i = 0; i < totalChunks; i++) {
        if (!presentSet.has(i)) queue.push(i);
      }

      let completedChunks = presentSet.size;
      let bytesTransferred = Math.min(file.size, completedChunks * chunkSize);
      const startTime = performance.now();
      const laneMetrics: LaneMetrics[] = Array.from({ length: parallelLanes }, (_, i) => ({
        laneId: i,
        bytesTransferred: 0,
        activeChunk: null,
        throughputMbps: 0,
      }));

      const emit = () => {
        const elapsed = Math.max(0.05, (performance.now() - startTime) / 1000);
        const throughputMbps = (bytesTransferred * 8) / (elapsed * 1_000_000);
        const bps = bytesTransferred / elapsed;
        const remaining = Math.max(0, file.size - bytesTransferred);
        self.postMessage({
          type: 'progress',
          payload: {
            completedChunks,
            totalChunks,
            bytesTransferred: Math.min(file.size, bytesTransferred),
            totalBytes: file.size,
            throughputMbps,
            etaSeconds: bps > 0 ? remaining / bps : 0,
            lanes: laneMetrics.map((m) => ({ ...m })),
          },
        });
      };

      const workers = Array.from({ length: parallelLanes }, async (_, laneId) => {
        while (queue.length > 0) {
          if (controller.signal.aborted) throw new Error('Transfer aborted.');
          const chunkIndex = queue.shift();
          if (chunkIndex === undefined) break;

          laneMetrics[laneId].activeChunk = chunkIndex;
          const start = chunkIndex * chunkSize;
          const end = Math.min(file.size, start + chunkSize);
          const plainBuf = await file.slice(start, end).arrayBuffer();

          let bodyBuf = plainBuf;
          if (encrypted && encKey && ivPrefix) {
            bodyBuf = await encryptChunk(encKey, ivPrefix, chunkIndex, plainBuf);
          }
          const wireHash = await sha256Hex(bodyBuf);

          const putRes = await fetch(`/api/vault/sessions/${sessionId}/chunks/${chunkIndex}`, {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/octet-stream',
              'x-chunk-hash': wireHash,
            },
            body: bodyBuf,
            signal: controller.signal,
          });

          if (!putRes.ok) {
            const err = await putRes.json().catch(() => ({ error: 'Chunk upload failed.' }));
            throw new Error(err.error || `Chunk ${chunkIndex} upload failed.`);
          }

          completedChunks += 1;
          bytesTransferred += plainBuf.byteLength;
          laneMetrics[laneId].bytesTransferred += plainBuf.byteLength;
          const elapsed = Math.max(0.05, (performance.now() - startTime) / 1000);
          laneMetrics[laneId].throughputMbps =
            (laneMetrics[laneId].bytesTransferred * 8) / (elapsed * 1_000_000);
          emit();
        }
        laneMetrics[laneId].activeChunk = null;
      });

      await Promise.all(workers);

      const finalRes = await fetch(`/api/vault/sessions/${sessionId}`, { signal: controller.signal });
      const finalJson = await finalRes.json();
      self.postMessage({ type: 'vault-upload-done', session: finalJson.session });
    } else if (msg.type === 'vault-download') {
      const { sessionId, keyBase64Url, parallelLanes } = msg as {
        sessionId: string;
        keyBase64Url: string | null;
        parallelLanes: number;
      };

      const metaRes = await fetch(`/api/vault/sessions/${sessionId}`, { signal: controller.signal });
      if (!metaRes.ok) {
        const err = await metaRes.json().catch(() => ({ error: 'Vault session unavailable.' }));
        throw new Error(err.error || 'Vault session unavailable.');
      }
      const { session } = (await metaRes.json()) as {
        session: VaultSessionSummary & { ivBase?: string };
      };
      self.postMessage({ type: 'vault-session', session });

      if (!session.completed) {
        throw new Error('Sender is still uploading chunks to the temporary vault. Try again shortly.');
      }

      const decKey = session.encrypted && keyBase64Url ? await importEncryptionKey(keyBase64Url) : null;
      const ivPrefix = session.encrypted && session.ivBase ? base64UrlToUint8Array(session.ivBase) : null;
      if (session.encrypted && (!decKey || !ivPrefix)) {
        throw new Error('Decryption key missing from transfer URL fragment.');
      }

      const opfs = await openOpfsWriter();
      const alreadySaved = new Set(
        opfs ? await opfs.receivedIndices(session.id) : await getReceivedChunkIndices(session.id)
      );
      if (navigator.storage?.estimate) {
        const { quota = 0, usage = 0 } = await navigator.storage.estimate();
        const needed = Math.max(0, session.fileSize - alreadySaved.size * session.chunkSize);
        if (quota > 0 && quota - usage < needed) {
          throw new Error(
            `Not enough browser storage for this file: needs ${Math.ceil(needed / 1048576)} MB, ` +
              `${Math.floor(Math.max(0, quota - usage) / 1048576)} MB available.`
          );
        }
      }
      const queue: number[] = [];
      for (let i = 0; i < session.totalChunks; i++) {
        if (!alreadySaved.has(i)) queue.push(i);
      }

      let completedChunks = alreadySaved.size;
      let bytesTransferred = Math.min(session.fileSize, completedChunks * session.chunkSize);
      const startTime = performance.now();
      const laneMetrics: LaneMetrics[] = Array.from({ length: parallelLanes }, (_, i) => ({
        laneId: i,
        bytesTransferred: 0,
        activeChunk: null,
        throughputMbps: 0,
      }));

      const workers = Array.from({ length: parallelLanes }, async (_, laneId) => {
        while (queue.length > 0) {
          if (controller.signal.aborted) throw new Error('Download aborted.');
          const chunkIndex = queue.shift();
          if (chunkIndex === undefined) break;

          laneMetrics[laneId].activeChunk = chunkIndex;
          const chunkRes = await fetch(`/api/vault/sessions/${session.id}/chunks/${chunkIndex}`, {
            signal: controller.signal,
          });
          if (!chunkRes.ok) throw new Error(`Failed fetching chunk ${chunkIndex}`);
          let buf = await chunkRes.arrayBuffer();

          if (session.encrypted && decKey && ivPrefix) {
            buf = await decryptChunk(decKey, ivPrefix, chunkIndex, buf);
          }

          if (opfs) await opfs.write(session.id, chunkIndex, session.chunkSize, buf);
          else await saveChunk(session.id, chunkIndex, buf);
          completedChunks += 1;
          bytesTransferred += buf.byteLength;
          laneMetrics[laneId].bytesTransferred += buf.byteLength;
          const elapsed = Math.max(0.05, (performance.now() - startTime) / 1000);
          laneMetrics[laneId].throughputMbps =
            (laneMetrics[laneId].bytesTransferred * 8) / (elapsed * 1_000_000);
          const totalMbps = (bytesTransferred * 8) / (elapsed * 1_000_000);
          const bps = bytesTransferred / elapsed;

          self.postMessage({
            type: 'progress',
            payload: {
              completedChunks,
              totalChunks: session.totalChunks,
              bytesTransferred: Math.min(session.fileSize, bytesTransferred),
              totalBytes: session.fileSize,
              throughputMbps: totalMbps,
              etaSeconds: bps > 0 ? Math.max(0, session.fileSize - bytesTransferred) / bps : 0,
              lanes: laneMetrics.map((m) => ({ ...m })),
            },
          });
        }
        laneMetrics[laneId].activeChunk = null;
      });

      await Promise.all(workers);

      let blob: Blob;
      let previewBlob: Blob | null;
      if (opfs) {
        const file = await opfs.getFile(session.id, session.fileSize);
        const type = session.mimeType || 'application/octet-stream';
        blob = new File([file.slice(0, session.fileSize, type)], session.fileName, { type });
        previewBlob = blob; // Disk-backed: safe to play and seek at any size.
      } else {
        blob = await assembleSessionBlob(session.id, session.totalChunks, session.mimeType);
        previewBlob = (await buildContiguousPrefixBlob(session.id, session.mimeType))?.blob ?? null;
      }
      if (blob.size !== session.fileSize) {
        throw new Error(`Assembled size ${blob.size} does not match expected ${session.fileSize}.`);
      }
      await fetch(`/api/vault/sessions/${session.id}/downloaded`, { method: 'POST' }).catch(() => {});

      self.postMessage({
        type: 'vault-download-done',
        blob,
        session,
        previewBlob,
      });
    } else if (msg.type === 'http-relay-send') {
      const {
        sessionId,
        file,
        chunkSize,
        pendingChunks,
        parallelLanes,
        encrypted,
        exportedKey,
        ivBase,
        targetClientId,
      } = msg as {
        sessionId: string;
        file: File;
        chunkSize: number;
        pendingChunks: number[];
        parallelLanes: number;
        encrypted: boolean;
        exportedKey: string | null;
        ivBase?: string;
        targetClientId: string | null;
      };

      const encKey = encrypted && exportedKey ? await importEncryptionKey(exportedKey) : null;
      const ivPrefix = encrypted && ivBase ? base64UrlToUint8Array(ivBase) : null;
      const queue = [...pendingChunks];
      const concurrency = Math.max(1, Math.min(4, parallelLanes));

      const workers = Array.from({ length: concurrency }, async () => {
        while (queue.length > 0) {
          if (controller.signal.aborted) return;
          const chunkIndex = queue.shift();
          if (chunkIndex === undefined) break;

          const start = chunkIndex * chunkSize;
          const end = Math.min(file.size, start + chunkSize);
          const plainBuf = await file.slice(start, end).arrayBuffer();
          const plainHash = new Uint8Array(await crypto.subtle.digest('SHA-256', plainBuf));

          let wirePayload = plainBuf;
          let isEncrypted = false;
          if (encrypted && encKey && ivPrefix) {
            wirePayload = await encryptChunk(encKey, ivPrefix, chunkIndex, plainBuf);
            isEncrypted = true;
          }

          const frame = encodeRelayFrame(chunkIndex, plainHash, isEncrypted, new Uint8Array(wirePayload));

          let uploaded = false;
          for (let attempt = 0; attempt < 25; attempt++) {
            if (controller.signal.aborted) return;
            const res = await fetch(`/api/rooms/${sessionId}/relay-chunk/${chunkIndex}`, {
              method: 'PUT',
              headers: {
                'Content-Type': 'application/octet-stream',
                ...(targetClientId ? { 'x-target-client': targetClientId } : {}),
              },
              body: frame,
              signal: controller.signal,
            });
            if (res.ok) {
              uploaded = true;
              break;
            }
            if (res.status === 429) {
              await new Promise((r) => setTimeout(r, 150));
              continue;
            }
            throw new Error(`HTTP relay chunk ${chunkIndex} failed (${res.status})`);
          }

          if (!uploaded) {
            throw new Error(`HTTP relay timed out waiting for receiver buffer on chunk ${chunkIndex}`);
          }

          self.postMessage({
            type: 'relay-chunk-sent',
            chunkIndex,
            plainBytes: plainBuf.byteLength,
          });
        }
      });

      await Promise.all(workers);
      self.postMessage({ type: 'http-relay-send-done' });
    } else if (msg.type === 'http-relay-fetch') {
      const { sessionId, chunkIndex, encrypted, exportedKey, ivBase } = msg as {
        sessionId: string;
        chunkIndex: number;
        encrypted: boolean;
        exportedKey: string | null;
        ivBase?: string;
      };

      const res = await fetch(`/api/rooms/${sessionId}/relay-chunk/${chunkIndex}`, {
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Relay chunk ${chunkIndex} unavailable (${res.status})`);
      }
      const frame = await res.arrayBuffer();
      const decoded = decodeRelayFrame(frame);

      let plainBuf = decoded.payload;
      if (decoded.encrypted) {
        if (!encrypted || !exportedKey || !ivBase) {
          throw new Error('Missing E2EE key for encrypted relay chunk.');
        }
        const decKey = await importEncryptionKey(exportedKey);
        const ivPrefix = base64UrlToUint8Array(ivBase);
        plainBuf = await decryptChunk(decKey, ivPrefix, decoded.chunkIndex, decoded.payload);
      }

      const actualHash = new Uint8Array(await crypto.subtle.digest('SHA-256', plainBuf));
      if (!bytesEqual(actualHash, decoded.expectedHash)) {
        self.postMessage({ type: 'relay-chunk-nack', chunkIndex });
        return;
      }

      // The main thread owns the session file: hand the bytes over (zero-copy).
      self.postMessage(
        {
          type: 'relay-chunk-received',
          chunkIndex: decoded.chunkIndex,
          plainBytes: plainBuf.byteLength,
          data: plainBuf,
        },
        [plainBuf]
      );
    }
  } catch (err) {
    if ((err as Error).name === 'AbortError') return;
    self.postMessage({
      type: 'error',
      message: err instanceof Error ? err.message : 'Background worker error.',
    });
  }
};
