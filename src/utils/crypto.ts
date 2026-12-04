export function arrayBufferToBase64Url(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlToUint8Array(base64Url: string): Uint8Array {
  const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function generateEncryptionKey(): Promise<{ key: CryptoKey; exported: string }> {
  const key = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt']
  );
  const raw = await crypto.subtle.exportKey('raw', key);
  return {
    key,
    exported: arrayBufferToBase64Url(raw),
  };
}

export function normalizeKeyString(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let cleaned = raw.trim();
  if (cleaned.includes('#')) {
    const hashPart = cleaned.split('#').pop() || '';
    const params = new URLSearchParams(hashPart);
    const k = params.get('key');
    if (k) cleaned = k;
  }
  cleaned = cleaned.replace(/^#?key=/i, '').trim();
  if (cleaned.includes('%')) {
    try {
      cleaned = decodeURIComponent(cleaned);
    } catch {
      // keep original if not valid percent encoding
    }
  }
  cleaned = cleaned.replace(/\s+/g, '');
  return cleaned.length > 0 ? cleaned : null;
}

export async function importEncryptionKey(exported: string): Promise<CryptoKey> {
  const normalized = normalizeKeyString(exported);
  if (!normalized) {
    throw new Error('Decryption key is empty.');
  }
  const raw = base64UrlToUint8Array(normalized);
  const rawCopy = new Uint8Array(raw.byteLength);
  rawCopy.set(raw);
  return crypto.subtle.importKey(
    'raw',
    rawCopy.buffer,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Derive a deterministic 12-byte IV per chunk from a random 8-byte session prefix + 4-byte chunk index.
 * Safe for AES-GCM because (sessionPrefix, chunkIndex) is unique for every chunk in a session.
 */
export function makeChunkIv(ivPrefix: Uint8Array, chunkIndex: number): Uint8Array {
  const iv = new Uint8Array(12);
  iv.set(ivPrefix.subarray(0, 8), 0);
  const view = new DataView(iv.buffer);
  view.setUint32(8, chunkIndex, false);
  return iv;
}

export async function encryptChunk(
  key: CryptoKey,
  ivPrefix: Uint8Array,
  chunkIndex: number,
  plaintext: ArrayBuffer
): Promise<ArrayBuffer> {
  const iv = makeChunkIv(ivPrefix, chunkIndex);
  const ivCopy = new Uint8Array(iv.byteLength);
  ivCopy.set(iv);
  return crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: ivCopy.buffer },
    key,
    plaintext
  );
}

export async function decryptChunk(
  key: CryptoKey,
  ivPrefix: Uint8Array,
  chunkIndex: number,
  ciphertext: ArrayBuffer
): Promise<ArrayBuffer> {
  const iv = makeChunkIv(ivPrefix, chunkIndex);
  const ivCopy = new Uint8Array(iv.byteLength);
  ivCopy.set(iv);
  return crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: ivCopy.buffer },
    key,
    ciphertext
  );
}

export async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Computes a fast, streaming-friendly file fingerprint without loading a 50 GB file into RAM:
 * Hashes sampled boundary blocks + total byte length + file name/type for ultra-fast pre-flight manifest ID,
 * OR full SHA-256 for files up to 256 MB.
 */
export async function computeFileFingerprint(file: File): Promise<{ digest: string; mode: 'full-sha256' | 'merkle-sample' }> {
  const FULL_HASH_LIMIT = 16 * 1024 * 1024;
  if (file.size <= FULL_HASH_LIMIT) {
    const buf = await file.arrayBuffer();
    const digest = await sha256Hex(buf);
    return { digest, mode: 'full-sha256' };
  }

  // For massive multi-GB files, hash 4 strategic 1 MB windows + metadata so UI stays instant & RAM stays tiny
  const sampleSize = 1024 * 1024;
  const offsets = [
    0,
    Math.floor(file.size * 0.25),
    Math.floor(file.size * 0.66),
    Math.max(0, file.size - sampleSize),
  ];
  const parts: Uint8Array[] = [];
  for (const offset of offsets) {
    const slice = await file.slice(offset, Math.min(file.size, offset + sampleSize)).arrayBuffer();
    const h = await crypto.subtle.digest('SHA-256', slice);
    parts.push(new Uint8Array(h));
  }
  const metaBytes = new TextEncoder().encode(`${file.name}:${file.size}:${file.lastModified}`);
  const combined = new Uint8Array(parts.length * 32 + metaBytes.length);
  parts.forEach((p, idx) => combined.set(p, idx * 32));
  combined.set(metaBytes, parts.length * 32);
  const digest = await sha256Hex(combined.buffer);
  return { digest, mode: 'merkle-sample' };
}
