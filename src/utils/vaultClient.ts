import type { LaneMetrics, VaultSessionSummary } from '../types/transfer';
import { getDriveStreamSource } from './googleDriveAuth';

export interface VaultUploadOptions {
  sessionId: string;
  file: File;
  chunkSize: number;
  parallelLanes: number;
  fileHash: string;
  encrypted: boolean;
  encryptionKey: CryptoKey | null;
  exportedKey?: string | null;
  ivPrefix: Uint8Array | null;
  ivBase?: string;
  ttlSeconds: number;
  burnAfterDownload: boolean;
  signal: AbortSignal;
  onProgress: (info: {
    completedChunks: number;
    totalChunks: number;
    bytesTransferred: number;
    totalBytes: number;
    throughputMbps: number;
    etaSeconds: number;
    lanes: LaneMetrics[];
  }) => void;
}

export async function uploadFileToVault(opts: VaultUploadOptions): Promise<VaultSessionSummary> {
  return new Promise<VaultSessionSummary>((resolve, reject) => {
    const worker = new Worker(new URL('../workers/transferWorker.ts', import.meta.url), {
      type: 'module',
    });

    const onAbort = () => {
      worker.postMessage({ type: 'abort' });
      worker.terminate();
      reject(new DOMException('Transfer aborted.', 'AbortError'));
    };

    if (opts.signal.aborted) {
      onAbort();
      return;
    }
    opts.signal.addEventListener('abort', onAbort, { once: true });

    worker.onmessage = (event: MessageEvent) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'progress') {
        opts.onProgress(msg.payload);
      } else if (msg.type === 'vault-upload-done') {
        opts.signal.removeEventListener('abort', onAbort);
        worker.terminate();
        resolve(msg.session as VaultSessionSummary);
      } else if (msg.type === 'error') {
        opts.signal.removeEventListener('abort', onAbort);
        worker.terminate();
        reject(new Error(msg.message || 'Vault upload failed.'));
      }
    };

    worker.onerror = (err) => {
      opts.signal.removeEventListener('abort', onAbort);
      worker.terminate();
      reject(new Error(err.message || 'Background worker error during upload.'));
    };

    const driveSource = getDriveStreamSource(opts.file);

    worker.postMessage({
      type: 'vault-upload',
      sessionId: opts.sessionId,
      file: driveSource ? undefined : opts.file,
      driveSource: driveSource ?? undefined,
      chunkSize: opts.chunkSize,
      parallelLanes: opts.parallelLanes,
      fileHash: opts.fileHash,
      encrypted: opts.encrypted,
      exportedKey: opts.exportedKey ?? null,
      ivBase: opts.ivBase,
      ttlSeconds: opts.ttlSeconds,
      burnAfterDownload: opts.burnAfterDownload,
    });
  });
}

export interface SaveFileWritable {
  write: (data: { type: 'write'; position: number; data: ArrayBuffer | Uint8Array }) => Promise<void>;
  close: () => Promise<void>;
  abort?: () => Promise<void>;
}

export interface SaveFileHandleLike {
  createWritable: () => Promise<SaveFileWritable>;
}

export async function downloadFileFromVault(opts: {
  sessionId: string;
  keyBase64Url: string | null;
  parallelLanes: number;
  saveFileHandle?: SaveFileHandleLike | null;
  signal: AbortSignal;
  onSession: (session: VaultSessionSummary) => void;
  onProgress: (info: {
    completedChunks: number;
    totalChunks: number;
    bytesTransferred: number;
    totalBytes: number;
    throughputMbps: number;
    etaSeconds: number;
    lanes: LaneMetrics[];
  }) => void;
}): Promise<{
  blob: Blob | null;
  session: VaultSessionSummary;
  previewUrl: string | null;
  savedToDisk?: boolean;
}> {
  const writable = opts.saveFileHandle ? await opts.saveFileHandle.createWritable() : null;

  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../workers/transferWorker.ts', import.meta.url), {
      type: 'module',
    });

    let writeChain: Promise<void> = Promise.resolve();

    const onAbort = () => {
      worker.postMessage({ type: 'abort' });
      worker.terminate();
      if (writable?.abort) void writable.abort().catch(() => {});
      reject(new DOMException('Download aborted.', 'AbortError'));
    };

    if (opts.signal.aborted) {
      onAbort();
      return;
    }
    opts.signal.addEventListener('abort', onAbort, { once: true });

    worker.onmessage = (event: MessageEvent) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'vault-session') {
        opts.onSession(msg.session as VaultSessionSummary);
      } else if (msg.type === 'progress') {
        opts.onProgress(msg.payload);
      } else if (msg.type === 'vault-chunk-data' && writable) {
        const chunkIndex = Number(msg.chunkIndex);
        const position = Number(msg.offset);
        const data = msg.data as ArrayBuffer;
        writeChain = writeChain
          .then(() => writable.write({ type: 'write', position, data }))
          .then(() => {
            worker.postMessage({ type: 'vault-chunk-written', chunkIndex });
          });
      } else if (msg.type === 'vault-download-done') {
        void writeChain
          .then(async () => {
            if (writable) {
              await writable.close();
            }
          })
          .then(() => {
            opts.signal.removeEventListener('abort', onAbort);
            worker.terminate();
            const previewBlob = msg.previewBlob as Blob | null;
            resolve({
              blob: (msg.blob as Blob | null) ?? null,
              session: msg.session as VaultSessionSummary,
              previewUrl: previewBlob ? URL.createObjectURL(previewBlob) : null,
              savedToDisk: Boolean(msg.savedToDisk),
            });
          })
          .catch((err) => {
            opts.signal.removeEventListener('abort', onAbort);
            worker.terminate();
            reject(err);
          });
      } else if (msg.type === 'error') {
        opts.signal.removeEventListener('abort', onAbort);
        worker.terminate();
        if (writable?.abort) void writable.abort().catch(() => {});
        reject(new Error(msg.message || 'Vault download failed.'));
      }
    };

    worker.onerror = (err) => {
      opts.signal.removeEventListener('abort', onAbort);
      worker.terminate();
      if (writable?.abort) void writable.abort().catch(() => {});
      reject(new Error(err.message || 'Background worker error during download.'));
    };

    worker.postMessage({
      type: 'vault-download',
      sessionId: opts.sessionId,
      keyBase64Url: opts.keyBase64Url,
      parallelLanes: opts.parallelLanes,
      streamToDisk: Boolean(writable),
    });
  });
}
