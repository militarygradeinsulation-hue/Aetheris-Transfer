// Worker-only. Writes received chunks straight into one disk-backed OPFS file per
// session at offset = chunkIndex * chunkSize, using synchronous access handles
// (Chrome 102+, Firefox 111+, Safari 15.2+). RAM use stays flat for any file size.
//
// Resume state is a chunk bitset in IndexedDB. A chunk is marked only after its
// bytes are flushed, so a crash can lose a mark (chunk re-downloads) but never
// claim bytes that are not on disk.

import { getOpfsDir, getReceivedBitmap, opfsFileName, putReceivedBitmap } from './idb';

interface SyncHandle {
  write(buffer: ArrayBufferView | ArrayBuffer, options?: { at?: number }): number;
  flush(): void;
  close(): void;
  getSize(): number;
}

interface SessionState {
  handle: SyncHandle | null;
  opening: Promise<SyncHandle> | null;
  bits: Uint8Array;
  dirty: boolean;
  persistTimer: ReturnType<typeof setTimeout> | null;
}

const PERSIST_DELAY_MS = 750;

export function opfsWriterSupported(): boolean {
  return (
    typeof FileSystemFileHandle !== 'undefined' &&
    'createSyncAccessHandle' in FileSystemFileHandle.prototype &&
    typeof navigator !== 'undefined' &&
    typeof navigator.storage?.getDirectory === 'function'
  );
}

export class OpfsChunkWriter {
  private sessions = new Map<string, SessionState>();

  private async state(sessionId: string): Promise<SessionState> {
    let st = this.sessions.get(sessionId);
    if (!st) {
      const stored = await getReceivedBitmap(sessionId).catch(() => null);
      st = { handle: null, opening: null, bits: stored ?? new Uint8Array(0), dirty: false, persistTimer: null };
      this.sessions.set(sessionId, st);
    }
    return st;
  }

  private async handleFor(sessionId: string, st: SessionState): Promise<SyncHandle> {
    if (st.handle) return st.handle;
    if (!st.opening) {
      st.opening = (async () => {
        const dir = await getOpfsDir();
        const fh = await dir.getFileHandle(opfsFileName(sessionId), { create: true });
        const h = (await (fh as unknown as { createSyncAccessHandle(): Promise<SyncHandle> }).createSyncAccessHandle());
        st.handle = h;
        st.opening = null;
        return h;
      })().catch((err) => {
        st.opening = null;
        throw err;
      });
    }
    return st.opening;
  }

  private markReceived(st: SessionState, chunkIndex: number) {
    const byte = chunkIndex >> 3;
    if (byte >= st.bits.length) {
      const grown = new Uint8Array(Math.max(byte + 1, st.bits.length * 2, 64));
      grown.set(st.bits);
      st.bits = grown;
    }
    st.bits[byte] |= 1 << (chunkIndex & 7);
    st.dirty = true;
  }

  private schedulePersist(sessionId: string, st: SessionState) {
    if (st.persistTimer) return;
    st.persistTimer = setTimeout(() => {
      st.persistTimer = null;
      void this.persist(sessionId, st);
    }, PERSIST_DELAY_MS);
  }

  private async persist(sessionId: string, st: SessionState) {
    if (!st.dirty) return;
    st.handle?.flush();
    st.dirty = false;
    await putReceivedBitmap(sessionId, st.bits.slice()).catch(() => {
      st.dirty = true;
    });
  }

  async write(sessionId: string, chunkIndex: number, chunkSize: number, data: ArrayBuffer): Promise<void> {
    const st = await this.state(sessionId);
    const h = await this.handleFor(sessionId, st);
    const at = chunkIndex * chunkSize;
    const view = new Uint8Array(data);
    let written = 0;
    while (written < view.byteLength) {
      written += h.write(view.subarray(written), { at: at + written });
    }
    this.markReceived(st, chunkIndex);
    this.schedulePersist(sessionId, st);
  }

  async receivedIndices(sessionId: string): Promise<number[]> {
    const st = await this.state(sessionId);
    const out: number[] = [];
    for (let i = 0; i < st.bits.length * 8; i++) {
      if (st.bits[i >> 3] & (1 << (i & 7))) out.push(i);
    }
    return out;
  }

  /** Flush, persist resume state, and release the lock so the file can be read. */
  async close(sessionId: string, finalSize?: number): Promise<void> {
    const st = this.sessions.get(sessionId);
    if (!st) return;
    if (st.opening) await st.opening.catch(() => {});
    if (st.persistTimer) {
      clearTimeout(st.persistTimer);
      st.persistTimer = null;
    }
    if (st.handle) {
      if (typeof finalSize === 'number' && st.handle.getSize() > finalSize) {
        (st.handle as unknown as { truncate(n: number): void }).truncate(finalSize);
      }
      await this.persist(sessionId, st);
      st.handle.close();
      st.handle = null;
    } else {
      await this.persist(sessionId, st);
    }
  }

  async remove(sessionId: string): Promise<void> {
    await this.close(sessionId);
    this.sessions.delete(sessionId);
    const dir = await getOpfsDir();
    await dir.removeEntry(opfsFileName(sessionId)).catch(() => {});
  }

  async getFile(sessionId: string, finalSize?: number): Promise<File> {
    await this.close(sessionId, finalSize);
    const dir = await getOpfsDir();
    const fh = await dir.getFileHandle(opfsFileName(sessionId));
    return fh.getFile();
  }
}
