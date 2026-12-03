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

/** Matcher job sent to the delta worker. */
export interface DeltaJob {
  type: 'match';
  baseFile: File;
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
