/// <reference lib="webworker" />
import { decodePcmChunk, encodePcmChunk, type PcmLayout } from '../utils/pcmCodec';

type Req =
  | { id: number; op: 'encode'; data: ArrayBuffer; chunkStart: number; layout: PcmLayout }
  | { id: number; op: 'decode'; data: ArrayBuffer };

const post = (msg: unknown, transfer: Transferable[] = []) =>
  (self as unknown as Worker).postMessage(msg, transfer);

self.onmessage = (e: MessageEvent<Req>) => {
  const req = e.data;
  try {
    if (req.op === 'encode') {
      const packed = encodePcmChunk(new Uint8Array(req.data), req.chunkStart, req.layout);
      const out = packed ? packed.buffer.slice(packed.byteOffset, packed.byteOffset + packed.byteLength) : null;
      // Always hand the original back: the caller sends it raw when coding did not pay off.
      post({ id: req.id, ok: true, packed: out, original: req.data }, out ? [out, req.data] : [req.data]);
    } else {
      const plain = decodePcmChunk(new Uint8Array(req.data));
      const out = plain.buffer as ArrayBuffer;
      post({ id: req.id, ok: true, plain: out }, [out]);
    }
  } catch (err) {
    post({ id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};
