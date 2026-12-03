/// <reference lib="webworker" />
import { weakChecksum, type DeltaJob, type DeltaWorkerMessage } from '../utils/delta';

// Reads the base file in 64 MB windows and rolls a weak checksum one byte at a time.
// Weak hits are confirmed with SHA-256 before a chunk counts as matched.
const SEGMENT_BYTES = 64 * 1024 * 1024;
const BLOOM_BITS = 1 << 20;

const post = (m: DeltaWorkerMessage) => (self as unknown as Worker).postMessage(m);

function bloomSlot(weak: number): number {
  return (weak ^ (weak >>> 13) ^ (weak >>> 23)) & (BLOOM_BITS - 1);
}

function sameDigest(a: Uint8Array, b: Uint8Array, bOffset: number): boolean {
  for (let i = 0; i < 32; i++) if (a[i] !== b[bOffset + i]) return false;
  return true;
}

async function sha256(view: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', view));
}

async function runMatch(job: DeltaJob): Promise<void> {
  const L = job.chunkSize;
  const base = job.baseFile;
  const baseSize = base.size;
  const skip = new Set(job.skip);
  const matched = new Set<number>();
  const matches: Array<[number, number]> = [];

  // Index the full-length chunks we still need.
  const byWeak = new Map<number, number[]>();
  const bloom = new Uint8Array(BLOOM_BITS);
  const lastIdx = job.totalChunks - 1;
  const lastLen = job.fileSize - lastIdx * L;
  for (let i = 0; i < job.totalChunks; i++) {
    if (skip.has(i)) continue;
    if (i === lastIdx && lastLen !== L) continue;
    const w = job.weak[i];
    const list = byWeak.get(w);
    if (list) list.push(i);
    else byWeak.set(w, [i]);
    bloom[bloomSlot(w)] = 1;
  }
  let remaining = Array.from(byWeak.values()).reduce((n, l) => n + l.length, 0);

  if (remaining > 0 && baseSize >= L) {
    const Lmod = L & 0xffff;
    let buf: Uint8Array<ArrayBuffer> = new Uint8Array(0);
    let bufStart = 0;
    let bufEnd = 0;
    let a = 0;
    let b = 0;
    let fresh = true;
    let nextReport = 16 * 1024 * 1024;
    let k = 0;

    while (k + L <= baseSize && remaining > 0) {
      if (k + L > bufEnd || k < bufStart) {
        bufStart = k;
        bufEnd = Math.min(baseSize, k + SEGMENT_BYTES + L);
        buf = new Uint8Array(await base.slice(bufStart, bufEnd).arrayBuffer());
        fresh = true;
      }
      const off = k - bufStart;
      if (fresh) {
        const w = weakChecksum(buf, off, L);
        a = w & 0xffff;
        b = w >>> 16;
        fresh = false;
      }

      const weak = ((b << 16) | a) >>> 0;
      if (bloom[bloomSlot(weak)] === 1) {
        const candidates = byWeak.get(weak);
        if (candidates && candidates.length > 0) {
          const digest = await sha256(buf.subarray(off, off + L));
          const hit = candidates.filter((idx) => sameDigest(digest, job.strong, idx * 32));
          if (hit.length > 0) {
            for (const idx of hit) {
              matched.add(idx);
              matches.push([idx, k]);
            }
            const left = candidates.filter((idx) => !matched.has(idx));
            if (left.length > 0) byWeak.set(weak, left);
            else byWeak.delete(weak);
            remaining -= hit.length;
            k += L;
            fresh = true;
            continue;
          }
        }
      }

      // Roll one byte forward.
      if (k + L < bufEnd) {
        const xo = buf[off];
        const xi = buf[off + L];
        a = (a - xo + xi) & 0xffff;
        b = (b - Lmod * xo + a) & 0xffff;
      } else {
        fresh = true;
      }
      k += 1;

      if (k >= nextReport) {
        nextReport += 16 * 1024 * 1024;
        post({ type: 'progress', scannedBytes: k, totalBytes: baseSize, matched: matches.length });
      }
    }
  }

  // Short final chunk: check the two places it most likely lives.
  if (lastLen > 0 && lastLen !== L && !skip.has(lastIdx)) {
    const candidates = new Set([lastIdx * L, baseSize - lastLen]);
    for (const start of candidates) {
      if (start < 0 || start + lastLen > baseSize) continue;
      const bytes = new Uint8Array(await base.slice(start, start + lastLen).arrayBuffer());
      if (weakChecksum(bytes) !== job.weak[lastIdx]) continue;
      if (sameDigest(await sha256(bytes), job.strong, lastIdx * 32)) {
        matches.push([lastIdx, start]);
        break;
      }
    }
  }

  post({ type: 'done', matches });
}

self.onmessage = (e: MessageEvent<DeltaJob>) => {
  if (e.data?.type !== 'match') return;
  runMatch(e.data).catch((err) =>
    post({ type: 'error', message: err instanceof Error ? err.message : 'Delta match failed' })
  );
};
