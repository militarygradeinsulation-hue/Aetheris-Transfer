// Worker pool for the lossless PCM codec. Spreads chunks across cores so audio
// coding keeps pace with the network and never blocks the UI thread.
import { decodePcmChunk, encodePcmChunk, type PcmLayout } from './pcmCodec';

interface PoolWorker {
  worker: Worker;
  busy: number;
}

const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
let pool: PoolWorker[] | null = null;
let nextId = 1;

function getPool(): PoolWorker[] | null {
  if (typeof Worker === 'undefined') return null;
  if (!pool) {
    const size = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 4) - 1));
    pool = Array.from({ length: size }, () => {
      const worker = new Worker(new URL('../workers/pcmWorker.ts', import.meta.url), { type: 'module' });
      const pw: PoolWorker = { worker, busy: 0 };
      worker.onmessage = (e: MessageEvent) => {
        pw.busy -= 1;
        const p = pending.get(e.data.id);
        if (!p) return;
        pending.delete(e.data.id);
        if (e.data.ok) p.resolve(e.data);
        else p.reject(new Error(e.data.error));
      };
      return pw;
    });
  }
  return pool;
}

function dispatch<T>(msg: Record<string, unknown>, transfer: Transferable[]): Promise<T> {
  const workers = getPool()!;
  let target = workers[0];
  for (const w of workers) if (w.busy < target.busy) target = w;
  target.busy += 1;
  const id = nextId++;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    target.worker.postMessage({ id, ...msg }, transfer);
  });
}

/**
 * Lossless-code one chunk. `data` is transferred to a worker and handed back as
 * `original`, so always use the returned buffer afterwards.
 */
export async function pcmEncode(
  data: ArrayBuffer,
  chunkStart: number,
  layout: PcmLayout
): Promise<{ packed: ArrayBuffer | null; original: ArrayBuffer }> {
  if (!getPool()) {
    const p = encodePcmChunk(new Uint8Array(data), chunkStart, layout);
    return { packed: p ? (p.buffer.slice(p.byteOffset, p.byteOffset + p.byteLength) as ArrayBuffer) : null, original: data };
  }
  const r = await dispatch<{ packed: ArrayBuffer | null; original: ArrayBuffer }>(
    { op: 'encode', data, chunkStart, layout },
    [data]
  );
  return { packed: r.packed, original: r.original };
}

export async function pcmDecode(data: ArrayBuffer): Promise<ArrayBuffer> {
  if (!getPool()) return decodePcmChunk(new Uint8Array(data)).buffer as ArrayBuffer;
  const r = await dispatch<{ plain: ArrayBuffer }>({ op: 'decode', data }, [data]);
  return r.plain;
}
