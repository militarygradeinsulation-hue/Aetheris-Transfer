import { getChunks } from './idb';

// Delta sync primitives (zsync-style, receiver-side matching).
//
// Sender: publishes a signature per fixed chunk: weak rolling checksum + SHA-256.
// Receiver: rolls the weak checksum over its previous version at every byte offset,
// confirms hits with SHA-256, and copies matching bytes locally. Only unmatched
// chunks cross the network. Byte insertions/deletions only cost the chunks they touch.

/** rsync-style weak checksum over buf[start, start+len). Returns uint32 (b << 16 | a). */
export function weakChecksum(buf: Uint8Array, start = 0, len = buf.length - start): number {
  let a = 0;
  let b = 0;
  for (let i = 0; i < len; i++) {
    const x = buf[start + i];
    a = (a + x) & 0xffff;
    b = (b + (len - i) * x) & 0xffff;
  }
  return ((b << 16) | a) >>> 0;
}

export interface ChunkSignature {
  weak: number[];
  /** base64 of concatenated 32-byte SHA-256 digests, same order as weak */
  strong: string;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export const SIGNATURE_BATCH = 512;

/**
 * Where the previous version lives: a file the user picked, or chunks of an
 * earlier completed transfer saved in this browser. IDB reads are lazy, so a
 * multi-GB previous version never sits in memory at once.
 */
export type BaseRef =
  | { kind: 'file'; file: Blob }
  | { kind: 'idb'; sessionId: string; chunkSize: number; totalChunks: number; size: number };

export function baseSize(ref: BaseRef): number {
  return ref.kind === 'file' ? ref.file.size : ref.size;
}

export async function readBaseRange(ref: BaseRef, start: number, end: number): Promise<Uint8Array<ArrayBuffer>> {
  if (ref.kind === 'file') {
    return new Uint8Array(await ref.file.slice(start, end).arrayBuffer());
  }
  const out = new Uint8Array(Math.max(0, end - start));
  if (out.length === 0) return out;
  const first = Math.floor(start / ref.chunkSize);
  const last = Math.min(ref.totalChunks - 1, Math.floor((end - 1) / ref.chunkSize));
  const indices: number[] = [];
  for (let i = first; i <= last; i++) indices.push(i);
  const parts = await getChunks(ref.sessionId, indices);
  for (let n = 0; n < indices.length; n++) {
    const part = parts[n];
    if (!part) throw new Error(`Saved copy is missing chunk ${indices[n]}.`);
    const partStart = indices[n] * ref.chunkSize;
    const from = Math.max(start, partStart);
    const to = Math.min(end, partStart + part.byteLength);
    if (to > from) out.set(new Uint8Array(part, from - partStart, to - from), from - start);
  }
  return out;
}

/** Matcher job sent to the delta worker. */
export interface DeltaJob {
  type: 'match';
  base: BaseRef;
  chunkSize: number;
  fileSize: number;
  totalChunks: number;
  weak: number[];
  strong: Uint8Array; // totalChunks * 32
  skip: number[]; // chunk indices already held
}

export type DeltaWorkerMessage =
  | { type: 'progress'; scannedBytes: number; totalBytes: number; matched: number }
  | { type: 'done'; matches: Array<[chunkIndex: number, baseOffset: number]> }
  | { type: 'error'; message: string };
