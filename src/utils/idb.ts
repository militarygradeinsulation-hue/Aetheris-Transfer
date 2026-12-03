import type { FileManifest } from '../types/transfer';

const DB_NAME = 'aetheris-transfer-db';
const DB_VERSION = 3;
const CHUNK_STORE = 'chunks';
const MANIFEST_STORE = 'manifests';
const LIBRARY_STORE = 'library';
// Bitset of chunks written to an OPFS session file (resume state for disk-backed sessions).
const RECEIVED_STORE = 'received';
// Completed files kept for delta sync. Oldest beyond this are evicted.
const MAX_LIBRARY_ENTRIES = 20;

/** Last completed copy of a file, keyed by file name. Its chunks stay in CHUNK_STORE. */
export interface LibraryEntry {
  fileName: string;
  sessionId: string;
  fileSize: number;
  chunkSize: number;
  totalChunks: number;
  mimeType: string;
  completedAt: number;
  /** Where the bytes live. Missing = legacy IndexedDB chunks. */
  storage?: 'opfs' | 'idb';
}

interface StoredChunk {
  id: string;
  sessionId: string;
  chunkIndex: number;
  data: ArrayBuffer;
}

// One shared connection. Opening IndexedDB per chunk cost a full open handshake on every write.
let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(CHUNK_STORE)) {
        const store = db.createObjectStore(CHUNK_STORE, { keyPath: 'id' });
        store.createIndex('by_session', 'sessionId', { unique: false });
      }
      if (!db.objectStoreNames.contains(MANIFEST_STORE)) {
        db.createObjectStore(MANIFEST_STORE, { keyPath: 'sessionId' });
      }
      if (!db.objectStoreNames.contains(LIBRARY_STORE)) {
        db.createObjectStore(LIBRARY_STORE, { keyPath: 'fileName' });
      }
      if (!db.objectStoreNames.contains(RECEIVED_STORE)) {
        db.createObjectStore(RECEIVED_STORE, { keyPath: 'sessionId' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => {
        dbPromise = null;
      };
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

export async function saveManifest(manifest: FileManifest): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(MANIFEST_STORE, 'readwrite');
    tx.objectStore(MANIFEST_STORE).put(manifest);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getManifest(sessionId: string): Promise<FileManifest | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(MANIFEST_STORE, 'readonly');
    const req = tx.objectStore(MANIFEST_STORE).get(sessionId);
    req.onsuccess = () => resolve((req.result as FileManifest | undefined) ?? null);
    req.onerror = () => reject(req.error);
  });
}

export async function saveChunk(sessionId: string, chunkIndex: number, data: ArrayBuffer): Promise<void> {
  const db = await openDb();
  const record: StoredChunk = {
    id: `${sessionId}:${chunkIndex}`,
    sessionId,
    chunkIndex,
    data,
  };
  await new Promise<void>((resolve, reject) => {
    // Relaxed durability skips the per-commit fsync. Chunks are hash-verified and
    // re-fetchable, so a lost write on power failure only costs a resend.
    const tx = db.transaction(CHUNK_STORE, 'readwrite', { durability: 'relaxed' });
    tx.objectStore(CHUNK_STORE).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getReceivedChunkIndices(sessionId: string): Promise<number[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CHUNK_STORE, 'readonly');
    const index = tx.objectStore(CHUNK_STORE).index('by_session');
    const req = index.getAllKeys(IDBKeyRange.only(sessionId));
    req.onsuccess = () => {
      const keys = req.result as string[];
      const indices = keys
        .map((k) => Number(String(k).split(':')[1]))
        .filter((n) => Number.isInteger(n))
        .sort((a, b) => a - b);
      resolve(indices);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function assembleSessionBlob(sessionId: string, totalChunks: number, mimeType: string): Promise<Blob> {
  const db = await openDb();
  const parts: ArrayBuffer[] = new Array(totalChunks);

  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(CHUNK_STORE, 'readonly');
    const index = tx.objectStore(CHUNK_STORE).index('by_session');
    const req = index.openCursor(IDBKeyRange.only(sessionId));
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor) {
        const val = cursor.value as StoredChunk;
        if (val.chunkIndex >= 0 && val.chunkIndex < totalChunks) {
          parts[val.chunkIndex] = val.data;
        }
        cursor.continue();
      } else {
        resolve();
      }
    };
    req.onerror = () => reject(req.error);
  });

  const missing = parts.findIndex((p) => p === undefined);
  if (missing !== -1) {
    throw new Error(`Missing chunk ${missing} during file assembly.`);
  }

  return new Blob(parts, { type: mimeType || 'application/octet-stream' });
}

export async function buildContiguousPrefixBlob(
  sessionId: string,
  mimeType: string
): Promise<{ blob: Blob; contiguousCount: number } | null> {
  const db = await openDb();
  const map = new Map<number, ArrayBuffer>();

  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(CHUNK_STORE, 'readonly');
    const index = tx.objectStore(CHUNK_STORE).index('by_session');
    const req = index.openCursor(IDBKeyRange.only(sessionId));
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor) {
        const val = cursor.value as StoredChunk;
        map.set(val.chunkIndex, val.data);
        cursor.continue();
      } else {
        resolve();
      }
    };
    req.onerror = () => reject(req.error);
  });

  const ordered: ArrayBuffer[] = [];
  let idx = 0;
  while (map.has(idx)) {
    ordered.push(map.get(idx)!);
    idx++;
  }

  if (ordered.length === 0) return null;
  return {
    blob: new Blob(ordered, { type: mimeType || 'application/octet-stream' }),
    contiguousCount: ordered.length,
  };
}

export async function clearSessionStorage(sessionId: string): Promise<void> {
  await removeOpfsSessionFile(sessionId).catch(() => {});
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([CHUNK_STORE, MANIFEST_STORE, RECEIVED_STORE], 'readwrite');
    tx.objectStore(MANIFEST_STORE).delete(sessionId);
    tx.objectStore(RECEIVED_STORE).delete(sessionId);
    const index = tx.objectStore(CHUNK_STORE).index('by_session');
    const req = index.openKeyCursor(IDBKeyRange.only(sessionId));
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor) {
        tx.objectStore(CHUNK_STORE).delete(cursor.primaryKey);
        cursor.continue();
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/** Read several chunks in one transaction. Missing chunks come back undefined. */
export async function getChunks(
  sessionId: string,
  indices: number[]
): Promise<Array<ArrayBuffer | undefined>> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CHUNK_STORE, 'readonly');
    const store = tx.objectStore(CHUNK_STORE);
    const out: Array<ArrayBuffer | undefined> = new Array(indices.length);
    indices.forEach((idx, i) => {
      const req = store.get(`${sessionId}:${idx}`);
      req.onsuccess = () => {
        out[i] = (req.result as StoredChunk | undefined)?.data;
      };
    });
    tx.oncomplete = () => resolve(out);
    tx.onerror = () => reject(tx.error);
  });
}

export async function getLibraryEntry(fileName: string): Promise<LibraryEntry | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(LIBRARY_STORE, 'readonly');
    const req = tx.objectStore(LIBRARY_STORE).get(fileName);
    req.onsuccess = () => resolve((req.result as LibraryEntry | undefined) ?? null);
    req.onerror = () => reject(req.error);
  });
}

export async function listLibrary(): Promise<LibraryEntry[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(LIBRARY_STORE, 'readonly');
    const req = tx.objectStore(LIBRARY_STORE).getAll();
    req.onsuccess = () =>
      resolve((req.result as LibraryEntry[]).sort((a, b) => b.completedAt - a.completedAt));
    req.onerror = () => reject(req.error);
  });
}

async function deleteLibraryRecord(fileName: string): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(LIBRARY_STORE, 'readwrite');
    tx.objectStore(LIBRARY_STORE).delete(fileName);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/** Remove a saved copy and free its chunks. */
export async function forgetLibraryEntry(fileName: string): Promise<void> {
  const entry = await getLibraryEntry(fileName);
  await deleteLibraryRecord(fileName);
  if (entry) await clearSessionStorage(entry.sessionId);
}

/**
 * Record a completed file as the newest copy of its name. Frees the chunks of the
 * copy it replaces and evicts the oldest entries beyond the cap.
 */
export async function rememberCompletedFile(entry: LibraryEntry, maxTotalBytes = Infinity): Promise<void> {
  const previous = await getLibraryEntry(entry.fileName);
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(LIBRARY_STORE, 'readwrite');
    tx.objectStore(LIBRARY_STORE).put(entry);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  if (previous && previous.sessionId !== entry.sessionId) {
    await clearSessionStorage(previous.sessionId).catch(() => {});
  }
  const all = await listLibrary();
  let total = 0;
  for (let i = 0; i < all.length; i++) {
    total += all[i].fileSize;
    // Always keep the newest; evict older copies past the count or byte cap.
    if (i > 0 && (i >= MAX_LIBRARY_ENTRIES || total > maxTotalBytes)) {
      await forgetLibraryEntry(all[i].fileName).catch(() => {});
    }
  }
}

// --- Disk-backed (OPFS) session files ---

export const OPFS_DIR = 'aetheris-rx';

export function opfsFileName(sessionId: string): string {
  return `${sessionId}.bin`;
}

export async function getOpfsDir(): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(OPFS_DIR, { create: true });
}

export async function removeOpfsSessionFile(sessionId: string): Promise<void> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return;
  const dir = await getOpfsDir();
  await dir.removeEntry(opfsFileName(sessionId)).catch(() => {});
}

export async function getReceivedBitmap(sessionId: string): Promise<Uint8Array | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(RECEIVED_STORE, 'readonly');
    const req = tx.objectStore(RECEIVED_STORE).get(sessionId);
    req.onsuccess = () => resolve((req.result as { bits: Uint8Array } | undefined)?.bits ?? null);
    req.onerror = () => reject(req.error);
  });
}

export async function putReceivedBitmap(sessionId: string, bits: Uint8Array): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(RECEIVED_STORE, 'readwrite', { durability: 'relaxed' });
    tx.objectStore(RECEIVED_STORE).put({ sessionId, bits });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export function bitmapToIndices(bits: Uint8Array | null): number[] {
  const out: number[] = [];
  if (!bits) return out;
  for (let i = 0; i < bits.length * 8; i++) {
    if (bits[i >> 3] & (1 << (i & 7))) out.push(i);
  }
  return out;
}
