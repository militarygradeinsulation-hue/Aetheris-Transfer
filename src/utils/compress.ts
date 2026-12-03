// Adaptive per-chunk compression (native CompressionStream, deflate-raw).
// Runs before encryption: encrypted bytes do not compress.
// Media, archives and other pre-compressed formats skip it, so no CPU is wasted.

const SKIP_EXT = new Set([
  'zip', '7z', 'rar', 'gz', 'tgz', 'bz2', 'xz', 'zst', 'lz4', 'br', 'cab', 'dmg', 'apk', 'ipa', 'jar',
  'jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'heic', 'heif', 'jxl',
  'mp4', 'mov', 'm4v', 'mkv', 'webm', 'avi', 'wmv', 'flv', 'mxf', 'r3d', 'braw',
  'mp3', 'm4a', 'aac', 'ogg', 'opus', 'flac', 'wma',
  'pdf', 'docx', 'xlsx', 'pptx', 'odt', 'ods', 'epub', 'woff', 'woff2',
]);

const SKIP_MIME = /^(image|video|audio)\/|zip|compressed|x-7z|x-rar|gzip|zstd|octet-stream-compressed/i;

// Send compressed only if it saves at least 5%.
const MIN_GAIN_RATIO = 0.95;
// After this many chunks in a row with no real gain, stop trying for this file.
const MAX_POOR_STREAK = 3;

export const supportsCompression =
  typeof CompressionStream !== 'undefined' && typeof DecompressionStream !== 'undefined';

export function shouldTryCompress(fileName: string, mimeType: string): boolean {
  if (!supportsCompression) return false;
  const ext = fileName.toLowerCase().split('.').pop() || '';
  if (SKIP_EXT.has(ext)) return false;
  if (mimeType && SKIP_MIME.test(mimeType) && !/svg|image\/bmp|image\/tiff|audio\/wav|x-wav/i.test(mimeType)) {
    return false;
  }
  return true;
}

async function runStream(
  input: ArrayBuffer,
  stream: CompressionStream | DecompressionStream
): Promise<ArrayBuffer> {
  const out = new Blob([input]).stream().pipeThrough(stream);
  return new Response(out).arrayBuffer();
}

export function deflateChunk(buf: ArrayBuffer): Promise<ArrayBuffer> {
  return runStream(buf, new CompressionStream('deflate-raw'));
}

export function inflateChunk(buf: ArrayBuffer): Promise<ArrayBuffer> {
  return runStream(buf, new DecompressionStream('deflate-raw'));
}

/** Per-file adaptive compressor. Turns itself off when the data does not compress. */
export class AdaptiveCompressor {
  private enabled: boolean;
  private poorStreak = 0;
  public bytesIn = 0;
  public bytesOut = 0;

  constructor(fileName: string, mimeType: string) {
    this.enabled = shouldTryCompress(fileName, mimeType);
  }

  get active(): boolean {
    return this.enabled;
  }

  /** Returns the compressed buffer, or null when the raw chunk should be sent. */
  async maybeCompress(plain: ArrayBuffer): Promise<ArrayBuffer | null> {
    if (!this.enabled || plain.byteLength < 4096) return null;
    let packed: ArrayBuffer;
    try {
      packed = await deflateChunk(plain);
    } catch {
      this.enabled = false;
      return null;
    }
    if (packed.byteLength >= plain.byteLength * MIN_GAIN_RATIO) {
      this.poorStreak += 1;
      if (this.poorStreak >= MAX_POOR_STREAK) this.enabled = false;
      return null;
    }
    this.poorStreak = 0;
    this.bytesIn += plain.byteLength;
    this.bytesOut += packed.byteLength;
    return packed;
  }
}
