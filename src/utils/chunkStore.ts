// Receiver chunk storage. Disk-backed OPFS file (via storageWorker) when the
// browser supports it, IndexedDB chunks otherwise. The finished file is a
// disk-backed File, so large video/audio never has to fit in RAM.

import { formatBytes } from './format';
import {
  assembleSessionBlob,
  buildContiguousPrefixBlob,
  clearSessionStorage,
  getReceivedChunkIndices as idbReceived,
  rememberCompletedFile,
  saveChunk as idbSave,
  type LibraryEntry,
} from './idb';

export type StorageKind = 'opfs' | 'idb';

// In-progress preview copies at most this much of the file into memory.
const PREVIEW_MAX_BYTES = 256 * 1024 * 1024;

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
let kindPromise: Promise<StorageKind> | null = null;

function call<T>(msg: Record<string, unknown>, transfer: Transferable[] = []): Promise<T> {
  if (!worker) {
    worker = new Worker(new URL('../workers/storageWorker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (e: MessageEvent<{ id: number; ok: boolean; result: unknown }>) => {
      const p = pending.get(e.data.id);
      if (!p) return;
      pending.delete(e.data.id);
      if (e.data.ok) p.resolve(e.data.result);
      else p.reject(new Error(String(e.data.result)));
    };
  }
  const id = nextId++;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
    worker!.postMessage({ id, ...msg }, transfer);
  });
}

export function storageKind(): Promise<StorageKind> {
  if (!kindPromise) {
    kindPromise =
      typeof Worker === 'undefined' || typeof navigator === 'undefined' || !navigator.storage?.getDirectory
        ? Promise.resolve('idb')
        : call<boolean>({ op: 'probe' })
            .then((ok) => (ok ? 'opfs' : 'idb') as StorageKind)
            .catch(() => 'idb' as StorageKind);
  }
  return kindPromise;
}

/**
 * Ask the browser not to evict our data and check there is room for the file.
 * Throws a readable error when the file will not fit.
 */
export async function ensureCapacity(bytesNeeded: number): Promise<void> {
  if (typeof navigator === 'undefined' || !navigator.storage?.estimate) return;
  await navigator.storage.persist?.().catch(() => false);
  const { quota = 0, usage = 0 } = await navigator.storage.estimate();
  if (quota > 0 && quota - usage < bytesNeeded) {
    throw new Error(
      `Not enough browser storage for this file: needs ${formatBytes(bytesNeeded)}, ` +
        `${formatBytes(Math.max(0, quota - usage))} available. Free disk space or clear saved copies.`
    );
  }
}

/** Half of the browser quota is the most we keep as saved copies for delta sync. */
export async function libraryByteCap(): Promise<number> {
  try {
    const { quota = 0 } = (await navigator.storage?.estimate?.()) ?? {};
    return quota > 0 ? quota * 0.5 : Infinity;
  } catch {
    return Infinity;
  }
}

export async function saveChunk(
  sessionId: string,
  chunkIndex: number,
  chunkSize: number,
  data: ArrayBuffer
): Promise<void> {
  if ((await storageKind()) === 'opfs') {
    // Transfer ownership: zero-copy hand-off to the storage worker.
    await call({ op: 'write', sessionId, chunkIndex, chunkSize, data }, [data]);
  } else {
    await idbSave(sessionId, chunkIndex, data);
  }
}

export async function getReceivedChunkIndices(sessionId: string): Promise<number[]> {
  if ((await storageKind()) === 'opfs') {
    return call<number[]>({ op: 'received', sessionId });
  }
  return idbReceived(sessionId);
}

/** The finished file. Disk-backed with OPFS (no RAM copy). */
export async function getCompletedFile(
  sessionId: string,
  totalChunks: number,
  fileSize: number,
  mimeType: string,
  fileName: string
): Promise<Blob> {
  if ((await storageKind()) === 'opfs') {
    const file = await call<File>({ op: 'getFile', sessionId, finalSize: fileSize });
    // Re-wrap with the real name and type; slicing a File keeps it disk-backed.
    const typed = file.slice(0, fileSize, mimeType || 'application/octet-stream');
    return new File([typed], fileName, { type: mimeType || 'application/octet-stream' });
  }
  return assembleSessionBlob(sessionId, totalChunks, mimeType);
}

/** Saved copy of a completed transfer, for delta sync. */
export async function openSavedFile(sessionId: string): Promise<File> {
  return call<File>({ op: 'getFile', sessionId });
}

/** Playable prefix while downloading: contiguous chunks from the start. */
export async function getContiguousPrefix(
  sessionId: string,
  chunkSize: number,
  fileSize: number,
  mimeType: string
): Promise<{ blob: Blob; contiguousCount: number } | null> {
  if ((await storageKind()) !== 'opfs') {
    return buildContiguousPrefixBlob(sessionId, mimeType);
  }
  const have = new Set(await call<number[]>({ op: 'received', sessionId }));
  let count = 0;
  while (have.has(count)) count++;
  if (count === 0) return null;
  const bytes = Math.min(fileSize, count * chunkSize, PREVIEW_MAX_BYTES);
  const file = await call<File>({ op: 'getFile', sessionId });
  // Copy the prefix: the OPFS file keeps changing while chunks arrive, and a
  // changed file invalidates live File references.
  const copy = await file.slice(0, bytes).arrayBuffer();
  return { blob: new Blob([copy], { type: mimeType || 'application/octet-stream' }), contiguousCount: count };
}

export async function closeSession(sessionId: string): Promise<void> {
  if ((await storageKind()) === 'opfs') await call({ op: 'close', sessionId }).catch(() => {});
}

export async function clearSession(sessionId: string): Promise<void> {
  if ((await storageKind()) === 'opfs') await call({ op: 'remove', sessionId }).catch(() => {});
  await clearSessionStorage(sessionId).catch(() => {});
}

export async function rememberCompleted(entry: Omit<LibraryEntry, 'storage'>): Promise<void> {
  const storage = await storageKind();
  await rememberCompletedFile({ ...entry, storage }, await libraryByteCap());
}
