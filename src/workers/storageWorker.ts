/// <reference lib="webworker" />
// Owns all OPFS sync handles for the main-thread receiver. One owner per file
// avoids lock conflicts between lanes and transports.
import { OpfsChunkWriter, opfsWriterSupported } from '../utils/opfsWriter';

type Req =
  | { id: number; op: 'probe' }
  | { id: number; op: 'write'; sessionId: string; chunkIndex: number; chunkSize: number; data: ArrayBuffer }
  | { id: number; op: 'received'; sessionId: string }
  | { id: number; op: 'close'; sessionId: string; finalSize?: number }
  | { id: number; op: 'getFile'; sessionId: string; finalSize?: number }
  | { id: number; op: 'remove'; sessionId: string };

const writer = new OpfsChunkWriter();
const reply = (id: number, ok: boolean, result?: unknown) =>
  (self as unknown as Worker).postMessage({ id, ok, result });

// Writes for one session are applied in arrival order.
let chain: Promise<unknown> = Promise.resolve();

self.onmessage = (e: MessageEvent<Req>) => {
  const req = e.data;
  chain = chain.then(async () => {
    try {
      switch (req.op) {
        case 'probe': {
          if (!opfsWriterSupported()) return reply(req.id, true, false);
          // Real probe: some browsers expose the API but block it (e.g. private mode).
          try {
            await writer.write('__probe__', 0, 16, new ArrayBuffer(16));
            await writer.remove('__probe__');
            return reply(req.id, true, true);
          } catch {
            return reply(req.id, true, false);
          }
        }
        case 'write':
          await writer.write(req.sessionId, req.chunkIndex, req.chunkSize, req.data);
          return reply(req.id, true);
        case 'received':
          return reply(req.id, true, await writer.receivedIndices(req.sessionId));
        case 'close':
          await writer.close(req.sessionId, req.finalSize);
          return reply(req.id, true);
        case 'getFile':
          return reply(req.id, true, await writer.getFile(req.sessionId, req.finalSize));
        case 'remove':
          await writer.remove(req.sessionId);
          return reply(req.id, true);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      reply(
        req.id,
        false,
        /space|quota/i.test(msg)
          ? 'Browser storage is full. Free disk space, clear saved copies, or use a normal (not private) window: private windows have a small storage limit.'
          : msg
      );
    }
  });
};
