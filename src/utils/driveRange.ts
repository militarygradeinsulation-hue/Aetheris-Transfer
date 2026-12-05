export interface DriveStreamSource {
  fileId: string;
  accessToken: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  lastModified: number;
}

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const MAX_RANGE_ATTEMPTS = 4;

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Transfer aborted.', 'AbortError'));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Transfer aborted.', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Fetches an exact byte slice [start, end) directly from Google Drive API v3
 * using HTTP Range requests, keeping browser RAM and OPFS disk usage near zero.
 */
export async function fetchDriveByteRange(
  source: DriveStreamSource,
  start: number,
  end: number,
  signal?: AbortSignal
): Promise<ArrayBuffer> {
  const clampedStart = Math.max(0, Math.min(source.fileSize, Math.floor(start)));
  const clampedEnd = Math.max(clampedStart, Math.min(source.fileSize, Math.floor(end)));
  const expectedLength = clampedEnd - clampedStart;

  if (expectedLength === 0) {
    return new ArrayBuffer(0);
  }

  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
    source.fileId
  )}?alt=media&supportsAllDrives=true`;

  let lastError: Error | null = null;

  for (let attempt = 0; attempt < MAX_RANGE_ATTEMPTS; attempt++) {
    if (signal?.aborted) {
      throw new DOMException('Transfer aborted.', 'AbortError');
    }

    try {
      const res = await fetch(url, {
        signal,
        headers: {
          Authorization: `Bearer ${source.accessToken}`,
          Range: `bytes=${clampedStart}-${clampedEnd - 1}`,
        },
      });

      if (res.status === 401) {
        const err = new Error('Google Drive session expired. Please sign in with Google again.');
        err.name = 'DriveAuthExpiredError';
        throw err;
      }

      if (!res.ok) {
        if (RETRYABLE_STATUSES.has(res.status) && attempt < MAX_RANGE_ATTEMPTS - 1) {
          const retryAfterSec = Number(res.headers.get('retry-after') || '0');
          const delayMs =
            retryAfterSec > 0
              ? Math.min(5000, retryAfterSec * 1000)
              : 300 * Math.pow(2, attempt);
          await sleepWithAbort(delayMs, signal);
          continue;
        }
        const errBody = await res.json().catch(() => null);
        throw new Error(
          errBody?.error?.message ||
            `Google Drive range read failed (${res.status}) at byte ${clampedStart}.`
        );
      }

      // Reject a server that ignores Range before consuming a large response.
      if (res.status !== 206 && !(res.status === 200 && clampedStart === 0 && clampedEnd === source.fileSize)) {
        await res.body?.cancel();
        throw new Error('Google Drive did not honor the requested byte range.');
      }
      const slice = await res.arrayBuffer();

      if (slice.byteLength !== expectedLength) {
        throw new Error(
          `Google Drive returned ${slice.byteLength} bytes for range ${clampedStart}-${
            clampedEnd - 1
          } (expected ${expectedLength}).`
        );
      }

      return slice;
    } catch (err) {
      if ((err as Error).name === 'AbortError' || (err as Error).name === 'DriveAuthExpiredError') {
        throw err;
      }
      lastError = err instanceof Error ? err : new Error('Google Drive stream read failed.');
      if (attempt < MAX_RANGE_ATTEMPTS - 1) {
        await sleepWithAbort(300 * Math.pow(2, attempt), signal);
        continue;
      }
    }
  }

  throw lastError ?? new Error('Google Drive stream read failed.');
}
