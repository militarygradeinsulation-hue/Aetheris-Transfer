import type { FileManifest } from '../types/transfer';

const DB_NAME = 'aetheris-transfer-db';
const DB_VERSION = 1;
const CHUNK_STORE = 'chunks';
const MANIFEST_STORE = 'manifests';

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
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([CHUNK_STORE, MANIFEST_STORE], 'readwrite');
    tx.objectStore(MANIFEST_STORE).delete(sessionId);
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
