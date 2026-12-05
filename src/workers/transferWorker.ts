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
import { fetchDriveByteRange, type DriveStreamSource } from '../utils/driveRange';
import { OpfsChunkWriter, opfsWriterSupported } from '../utils/opfsWriter';

// Disk-backed storage for vault downloads (large video/audio never sits in RAM).
async function openOpfsWriter(): Promise<OpfsChunkWriter | null> {
  if (!opfsWriterSupported()) return null;
  const w = new OpfsChunkWriter();
  const probeId = `__probe_${Math.random().toString(36).slice(2, 10)}__`;
  try {
    await w.write(probeId, 0, 16, new ArrayBuffer(16));
    await w.remove(probeId);
    return w;
  } catch {
    await w.remove(probeId).catch(() => {});
    return null;
  }
}

const HEADER_BYTES = 52;

const workerPostMessage = self.postMessage.bind(self) as (
  message: unknown,
  transfer?: Transferable[]
) => void;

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
let relayFetchAbort: AbortController | null = null;
const pendingDiskAck = new Map<number, () => void>();

self.onmessage = async (event: MessageEvent) => {
  const msg = event.data;
  if (!msg || typeof msg.type !== 'string') return;

  if (msg.type === 'abort') {
    activeAbort?.abort();
    activeAbort = null;
    relayFetchAbort?.abort();
    relayFetchAbort = null;
    for (const resolve of pendingDiskAck.values()) resolve();
    pendingDiskAck.clear();
    return;
  }

  if (msg.type === 'vault-chunk-written') {
    const resolver = pendingDiskAck.get(Number(msg.chunkIndex));
    if (resolver) {
      pendingDiskAck.delete(Number(msg.chunkIndex));
      resolver();
    }
    return;
  }

  // Concurrent per-chunk relay fetches must NOT abort sibling in-flight fetches
  if (msg.type === 'http-relay-fetch') {
    if (!relayFetchAbort || relayFetchAbort.signal.aborted) {
      relayFetchAbort = new AbortController();
    }
    const signal = relayFetchAbort.signal;
    const { sessionId, chunkIndex, encrypted, exportedKey, ivBase, streamToDisk } = msg as {
      sessionId: string;
      chunkIndex: number;
      encrypted: boolean;
      exportedKey: string | null;
      ivBase?: string;
      streamToDisk?: boolean;
    };

    try {
      const res = await fetch(`/api/rooms/${sessionId}/relay-chunk/${chunkIndex}`, { signal });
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

      // The main thread owns the destination (picked file, OPFS or IndexedDB):
      // always hand the bytes over, zero-copy.
      void streamToDisk;
      workerPostMessage(
        {
          type: 'relay-chunk-received',
          chunkIndex: decoded.chunkIndex,
          plainBytes: plainBuf.byteLength,
          data: plainBuf,
        },
        [plainBuf]
      );
    } catch (err) {
      if ((err as Error).name === 'AbortError') return;
      self.postMessage({
        type: 'relay-chunk-nack',
        chunkIndex,
        message: err instanceof Error ? err.message : 'Relay fetch failed.',
      });
    }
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
        driveSource,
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
        file?: File;
        driveSource?: DriveStreamSource;
        chunkSize: number;
        parallelLanes: number;
        fileHash: string;
        encrypted: boolean;
        exportedKey: string | null;
        ivBase?: string;
        ttlSeconds: number;
        burnAfterDownload: boolean;
      };

      if (!file && !driveSource) {
        throw new Error('Missing source file for vault upload.');
      }

      const fileName = driveSource ? driveSource.fileName : file!.name;
      const fileSize = driveSource ? driveSource.fileSize : file!.size;
      const mimeType = (driveSource ? driveSource.mimeType : file!.type) || 'application/octet-stream';

      const totalChunks = Math.max(1, Math.ceil(fileSize / chunkSize));
      const encKey = encrypted && exportedKey ? await importEncryptionKey(exportedKey) : null;
      const ivPrefix = encrypted && ivBase ? base64UrlToUint8Array(ivBase) : null;

      const initRes = await fetch('/api/vault/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          id: sessionId,
          fileName,
          fileSize,
          mimeType,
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

      const laneCount = Math.max(1, Math.min(12, parallelLanes));
      let completedChunks = presentSet.size;
      let bytesTransferred = Math.min(fileSize, completedChunks * chunkSize);
      const startTime = performance.now();
      const laneMetrics: LaneMetrics[] = Array.from({ length: laneCount }, (_, i) => ({
        laneId: i,
        bytesTransferred: 0,
        activeChunk: null,
        throughputMbps: 0,
      }));

      let lastEmit = 0;
      const emit = (force = false) => {
        const now = performance.now();
        if (!force && now - lastEmit < 120 && completedChunks < totalChunks) return;
        lastEmit = now;
        const elapsed = Math.max(0.05, (now - startTime) / 1000);
        const throughputMbps = (bytesTransferred * 8) / (elapsed * 1_000_000);
        const bps = bytesTransferred / elapsed;
        const remaining = Math.max(0, fileSize - bytesTransferred);
        self.postMessage({
          type: 'progress',
          payload: {
            completedChunks,
            totalChunks,
            bytesTransferred: Math.min(fileSize, bytesTransferred),
            totalBytes: fileSize,
            throughputMbps,
            etaSeconds: bps > 0 ? remaining / bps : 0,
            lanes: laneMetrics.map((m) => ({ ...m })),
          },
        });
      };

      const prepareChunk = async (chunkIndex: number) => {
        const start = chunkIndex * chunkSize;
        const end = Math.min(fileSize, start + chunkSize);
        const plainBuf = driveSource
          ? await fetchDriveByteRange(driveSource, start, end, controller.signal)
          : await file!.slice(start, end).arrayBuffer();
        let bodyBuf = plainBuf;
        if (encrypted && encKey && ivPrefix) {
          bodyBuf = await encryptChunk(encKey, ivPrefix, chunkIndex, plainBuf);
        }
        const wireHash = await sha256Hex(bodyBuf);
        return { chunkIndex, plainBytes: plainBuf.byteLength, bodyBuf, wireHash };
      };

      const workers = Array.from({ length: laneCount }, async (_, laneId) => {
        let nextIndex = queue.shift();
        let nextPrep = nextIndex !== undefined ? prepareChunk(nextIndex) : null;

        while (nextPrep !== null) {
          if (controller.signal.aborted) throw new Error('Transfer aborted.');
          const prepared = await nextPrep;
          const lookaheadIndex = queue.shift();
          nextPrep = lookaheadIndex !== undefined ? prepareChunk(lookaheadIndex) : null;

          laneMetrics[laneId].activeChunk = prepared.chunkIndex;

          const putRes = await fetch(`/api/vault/sessions/${sessionId}/chunks/${prepared.chunkIndex}`, {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/octet-stream',
              'x-chunk-hash': prepared.wireHash,
            },
            body: prepared.bodyBuf,
            signal: controller.signal,
          });

          if (!putRes.ok) {
            const err = await putRes.json().catch(() => ({ error: 'Chunk upload failed.' }));
            throw new Error(err.error || `Chunk ${prepared.chunkIndex} upload failed.`);
          }

          completedChunks += 1;
          bytesTransferred += prepared.plainBytes;
          laneMetrics[laneId].bytesTransferred += prepared.plainBytes;
          const elapsed = Math.max(0.05, (performance.now() - startTime) / 1000);
          laneMetrics[laneId].throughputMbps =
            (laneMetrics[laneId].bytesTransferred * 8) / (elapsed * 1_000_000);
          emit(completedChunks === totalChunks);
        }
        laneMetrics[laneId].activeChunk = null;
      });

      if (queue.length === 0) {
        emit(true);
      } else {
        await Promise.all(workers);
      }

      const finalRes = await fetch(`/api/vault/sessions/${sessionId}`, { signal: controller.signal });
      const finalJson = await finalRes.json();
      self.postMessage({ type: 'vault-upload-done', session: finalJson.session });
    } else if (msg.type === 'vault-download') {
      const { sessionId, keyBase64Url, parallelLanes, streamToDisk } = msg as {
        sessionId: string;
        keyBase64Url: string | null;
        parallelLanes: number;
        streamToDisk?: boolean;
      };

      const metaRes = await fetch(`/api/vault/sessions/${sessionId}`, { signal: controller.signal });
      if (!metaRes.ok) {
        const err = await metaRes.json().catch(() => ({ error: 'Vault session unavailable.' }));
        throw new Error(err.error || 'Vault session unavailable.');
      }
      const { session } = (await metaRes.json()) as {
        session: VaultSessionSummary & { ivBase?: string; presentChunkIndices?: number[] };
      };
      self.postMessage({ type: 'vault-session', session });

      if (!streamToDisk && !session.encrypted && session.fileSize > 512 * 1024 * 1024) {
        let hasOpfsRoom = false;
        const canOpfs = typeof navigator !== 'undefined' && Boolean(navigator.storage?.getDirectory);
        if (canOpfs && navigator.storage?.estimate) {
          const { quota = 0, usage = 0 } = await navigator.storage.estimate();
          if (quota === 0 || quota - usage >= session.fileSize + 32 * 1024 * 1024) {
            hasOpfsRoom = true;
          }
        }
        if (!hasOpfsRoom) {
          self.postMessage({
            type: 'vault-download-done',
            blob: null,
            session,
            previewBlob: null,
            savedToDisk: false,
            directBridge: true,
          });
          return;
        }
      }

      const decKey = session.encrypted && keyBase64Url ? await importEncryptionKey(keyBase64Url) : null;
      const ivPrefix = session.encrypted && session.ivBase ? base64UrlToUint8Array(session.ivBase) : null;
      if (session.encrypted && (!decKey || !ivPrefix)) {
        throw new Error('Decryption key missing from transfer URL fragment.');
      }

      // A picked save location (streamToDisk) wins; otherwise OPFS, then IndexedDB.
      const opfs = streamToDisk ? null : await openOpfsWriter();
      const alreadySaved = streamToDisk
        ? new Set<number>()
        : new Set(opfs ? await opfs.receivedIndices(session.id) : await getReceivedChunkIndices(session.id));
      if (!streamToDisk && navigator.storage?.estimate) {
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
      const enqueuedOrSaved = new Set<number>(alreadySaved);
      let serverCompleted = Boolean(session.completed || session.sourceType === 'drive-bridge');
      let fatalWaitError: Error | null = null;
      let waiters: Array<() => void> = [];

      const wakeWaiters = () => {
        const list = waiters;
        waiters = [];
        for (const fn of list) fn();
      };

      const enqueueChunk = (idx: number) => {
        if (idx >= 0 && idx < session.totalChunks && !enqueuedOrSaved.has(idx)) {
          enqueuedOrSaved.add(idx);
          queue.push(idx);
          wakeWaiters();
        }
      };

      if (serverCompleted) {
        for (let i = 0; i < session.totalChunks; i++) {
          enqueueChunk(i);
        }
      } else if (Array.isArray(session.presentChunkIndices)) {
        for (const idx of session.presentChunkIndices) {
          enqueueChunk(idx);
        }
      }

      let liveEventSource: EventSource | null = null;
      let pollTimer: ReturnType<typeof setInterval> | null = null;

      const syncFromSessionSnapshot = async () => {
        try {
          const r = await fetch(`/api/vault/sessions/${session.id}`, { signal: controller.signal });
          if (r.status === 404) {
            fatalWaitError = new Error('Transfer session expired or was removed before completion.');
            wakeWaiters();
            return;
          }
          if (!r.ok) return;
          const json = (await r.json()) as {
            session: VaultSessionSummary & { presentChunkIndices?: number[] };
          };
          if (Array.isArray(json.session.presentChunkIndices)) {
            for (const idx of json.session.presentChunkIndices) enqueueChunk(idx);
          }
          if (json.session.completed) {
            serverCompleted = true;
            for (let i = 0; i < session.totalChunks; i++) enqueueChunk(i);
            wakeWaiters();
          }
        } catch {
          // ignore transient poll failures while upload is active
        }
      };

      if (!serverCompleted) {
        if (typeof EventSource !== 'undefined') {
          liveEventSource = new EventSource(`/api/vault/sessions/${session.id}/events`);
          liveEventSource.addEventListener('snapshot', (ev) => {
            try {
              const data = JSON.parse((ev as MessageEvent).data) as {
                presentChunkIndices?: number[];
                completed?: boolean;
              };
              if (Array.isArray(data.presentChunkIndices)) {
                for (const idx of data.presentChunkIndices) enqueueChunk(idx);
              }
              if (data.completed) {
                serverCompleted = true;
                for (let i = 0; i < session.totalChunks; i++) enqueueChunk(i);
                wakeWaiters();
              }
            } catch {
              // ignore malformed SSE
            }
          });
          liveEventSource.addEventListener('chunk-ready', (ev) => {
            try {
              const data = JSON.parse((ev as MessageEvent).data) as {
                chunkIndex?: number;
                completed?: boolean;
              };
              if (typeof data.chunkIndex === 'number') {
                enqueueChunk(data.chunkIndex);
              }
              if (data.completed) {
                serverCompleted = true;
                for (let i = 0; i < session.totalChunks; i++) enqueueChunk(i);
                wakeWaiters();
              }
            } catch {
              // ignore malformed SSE
            }
          });
          liveEventSource.addEventListener('completed', () => {
            serverCompleted = true;
            for (let i = 0; i < session.totalChunks; i++) enqueueChunk(i);
            wakeWaiters();
          });
        }
        pollTimer = setInterval(() => {
          if (!serverCompleted && !controller.signal.aborted && !fatalWaitError) {
            void syncFromSessionSnapshot();
          }
        }, 1200);
      }

      const nextChunkToDownload = async (): Promise<number | null> => {
        while (true) {
          if (controller.signal.aborted) throw new Error('Download aborted.');
          if (fatalWaitError) throw fatalWaitError;
          const idx = queue.shift();
          if (idx !== undefined) return idx;
          if (serverCompleted && enqueuedOrSaved.size >= session.totalChunks) {
            return null;
          }
          await new Promise<void>((resolve) => {
            const onAbort = () => resolve();
            controller.signal.addEventListener('abort', onAbort, { once: true });
            waiters.push(() => {
              controller.signal.removeEventListener('abort', onAbort);
              resolve();
            });
          });
        }
      };

      const laneCount = Math.max(1, Math.min(12, parallelLanes));
      let completedChunks = alreadySaved.size;
      let bytesTransferred = Math.min(session.fileSize, completedChunks * session.chunkSize);
      const startTime = performance.now();
      const laneMetrics: LaneMetrics[] = Array.from({ length: laneCount }, (_, i) => ({
        laneId: i,
        bytesTransferred: 0,
        activeChunk: null,
        throughputMbps: 0,
      }));

      let lastEmit = 0;
      if (completedChunks > 0) {
        self.postMessage({
          type: 'progress',
          payload: {
            completedChunks,
            totalChunks: session.totalChunks,
            bytesTransferred,
            totalBytes: session.fileSize,
            throughputMbps: 0,
            etaSeconds: 0,
            lanes: laneMetrics.map((m) => ({ ...m })),
          },
        });
      }

      const fetchChunkWithRetry = async (chunkIndex: number): Promise<ArrayBuffer> => {
        let lastErr: Error | null = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          if (controller.signal.aborted) throw new Error('Download aborted.');
          const chunkRes = await fetch(`/api/vault/sessions/${session.id}/chunks/${chunkIndex}`, {
            signal: controller.signal,
          });
          if (chunkRes.ok) {
            return chunkRes.arrayBuffer();
          }
          lastErr = new Error(`Failed fetching chunk ${chunkIndex} (${chunkRes.status})`);
          if (chunkRes.status === 404 && attempt === 0) {
            await new Promise((r) => setTimeout(r, 250));
          } else if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
          }
        }
        throw lastErr ?? new Error(`Failed fetching chunk ${chunkIndex}`);
      };

      const workers = Array.from({ length: laneCount }, async (_, laneId) => {
        while (true) {
          const chunkIndex = await nextChunkToDownload();
          if (chunkIndex === null) break;
          if (controller.signal.aborted) throw new Error('Download aborted.');

          laneMetrics[laneId].activeChunk = chunkIndex;
          let buf = await fetchChunkWithRetry(chunkIndex);

          if (session.encrypted && decKey && ivPrefix) {
            buf = await decryptChunk(decKey, ivPrefix, chunkIndex, buf);
          }

          const plainLen = buf.byteLength;
          if (streamToDisk) {
            await new Promise<void>((resolve) => {
              pendingDiskAck.set(chunkIndex, resolve);
              workerPostMessage(
                {
                  type: 'vault-chunk-data',
                  chunkIndex,
                  offset: chunkIndex * session.chunkSize,
                  data: buf,
                },
                [buf]
              );
            });
          } else if (opfs) {
            await opfs.write(session.id, chunkIndex, session.chunkSize, buf);
          } else {
            await saveChunk(session.id, chunkIndex, buf);
          }

          completedChunks += 1;
          bytesTransferred += plainLen;
          laneMetrics[laneId].bytesTransferred += plainLen;

          const now = performance.now();
          if (now - lastEmit >= 100 || completedChunks === session.totalChunks) {
            lastEmit = now;
            const elapsed = Math.max(0.05, (now - startTime) / 1000);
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
        }
        laneMetrics[laneId].activeChunk = null;
      });

      try {
        await Promise.all(workers);
      } finally {
        liveEventSource?.close();
        if (pollTimer) clearInterval(pollTimer);
      }

      if (streamToDisk) {
        await fetch(`/api/vault/sessions/${session.id}/downloaded`, { method: 'POST' }).catch(() => {});
        self.postMessage({
          type: 'vault-download-done',
          blob: null,
          session,
          previewBlob: null,
          savedToDisk: true,
        });
      } else if (opfs) {
        const file = await opfs.getFile(session.id, session.fileSize);
        if (file.size !== session.fileSize) {
          throw new Error(`Assembled size ${file.size} does not match expected ${session.fileSize}.`);
        }
        await fetch(`/api/vault/sessions/${session.id}/downloaded`, { method: 'POST' }).catch(() => {});
        self.postMessage({
          type: 'vault-download-done',
          blob: null,
          session,
          previewBlob: null,
          savedToDisk: false,
          usedOpfs: true,
        });
      } else {
        const blob = await assembleSessionBlob(session.id, session.totalChunks, session.mimeType);
        const previewBlob = (await buildContiguousPrefixBlob(session.id, session.mimeType))?.blob ?? null;
        if (blob.size !== session.fileSize) {
          throw new Error(`Assembled size ${blob.size} does not match expected ${session.fileSize}.`);
        }
        await fetch(`/api/vault/sessions/${session.id}/downloaded`, { method: 'POST' }).catch(() => {});
        self.postMessage({
          type: 'vault-download-done',
          blob,
          session,
          previewBlob,
          savedToDisk: false,
        });
      }
    } else if (msg.type === 'http-relay-send') {
      const {
        sessionId,
        file,
        driveSource,
        chunkSize,
        pendingChunks,
        parallelLanes,
        encrypted,
        exportedKey,
        ivBase,
        targetClientId,
      } = msg as {
        sessionId: string;
        file?: File;
        driveSource?: DriveStreamSource;
        chunkSize: number;
        pendingChunks: number[];
        parallelLanes: number;
        encrypted: boolean;
        exportedKey: string | null;
        ivBase?: string;
        targetClientId: string | null;
      };

      if (!file && !driveSource) {
        throw new Error('Missing source file for HTTP relay send.');
      }

      const fileSize = driveSource ? driveSource.fileSize : file!.size;
      const encKey = encrypted && exportedKey ? await importEncryptionKey(exportedKey) : null;
      const ivPrefix = encrypted && ivBase ? base64UrlToUint8Array(ivBase) : null;
      const queue = [...pendingChunks];
      const concurrency = Math.max(1, Math.min(12, parallelLanes));

      const workers = Array.from({ length: concurrency }, async (_, laneId) => {
        while (queue.length > 0) {
          if (controller.signal.aborted) return;
          const chunkIndex = queue.shift();
          if (chunkIndex === undefined) break;

          const start = chunkIndex * chunkSize;
          const end = Math.min(fileSize, start + chunkSize);
          const plainBuf = driveSource
            ? await fetchDriveByteRange(driveSource, start, end, controller.signal)
            : await file!.slice(start, end).arrayBuffer();
          const plainHash = new Uint8Array(await crypto.subtle.digest('SHA-256', plainBuf));

          let wirePayload = plainBuf;
          let isEncrypted = false;
          if (encrypted && encKey && ivPrefix) {
            wirePayload = await encryptChunk(encKey, ivPrefix, chunkIndex, plainBuf);
            isEncrypted = true;
          }

          const frame = encodeRelayFrame(chunkIndex, plainHash, isEncrypted, new Uint8Array(wirePayload));

          let uploaded = false;
          for (let attempt = 0; attempt < 40; attempt++) {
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
              await new Promise((r) => setTimeout(r, 25));
              continue;
            }
            throw new Error(`HTTP relay chunk ${chunkIndex} failed (${res.status})`);
          }

          if (!uploaded) {
            throw new Error(`HTTP relay timed out waiting for receiver buffer on chunk ${chunkIndex}`);
          }

          self.postMessage({
            type: 'relay-chunk-sent',
            laneId,
            chunkIndex,
            plainBytes: plainBuf.byteLength,
          });
        }
      });

      await Promise.all(workers);
      self.postMessage({ type: 'http-relay-send-done' });
    }
  } catch (err) {
    if ((err as Error).name === 'AbortError') return;
    self.postMessage({
      type: 'error',
      message: err instanceof Error ? err.message : 'Background worker error.',
    });
  }
};
