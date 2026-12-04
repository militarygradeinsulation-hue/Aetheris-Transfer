import { initializeApp, getApps, type FirebaseApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  type Auth,
  type User,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';
import { clearSession, ensureCapacity, getCompletedFile, saveChunk, storageKind } from './chunkStore';
import { fetchDriveByteRange, type DriveStreamSource } from './driveRange';
import { getOpfsDir } from './idb';

export { fetchDriveByteRange, type DriveStreamSource };

export const DRIVE_SCOPES = [
  'https://www.googleapis.com/auth/drive',
  'https://www.googleapis.com/auth/drive.activity',
  'https://www.googleapis.com/auth/drive.activity.readonly',
  'https://www.googleapis.com/auth/drive.appdata',
  'https://www.googleapis.com/auth/drive.apps.readonly',
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/drive.install',
  'https://www.googleapis.com/auth/drive.meet.readonly',
  'https://www.googleapis.com/auth/drive.metadata',
  'https://www.googleapis.com/auth/drive.metadata.readonly',
  'https://www.googleapis.com/auth/drive.photos.readonly',
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/drive.scripts',
] as const;

const app: FirebaseApp = getApps().length > 0 ? getApps()[0]! : initializeApp(firebaseConfig);
const auth: Auth = getAuth(app);

const provider = new GoogleAuthProvider();
for (const scope of DRIVE_SCOPES) {
  provider.addScope(scope);
}
provider.setCustomParameters({
  prompt: 'select_account',
});

let isSigningIn = false;
let cachedAccessToken: string | null = null;

export function initDriveAuth(
  onAuthSuccess?: (user: User, token: string) => void,
  onAuthFailure?: (user: User | null) => void
): () => void {
  return onAuthStateChanged(auth, (user: User | null) => {
    if (user && cachedAccessToken) {
      onAuthSuccess?.(user, cachedAccessToken);
    } else if (!isSigningIn) {
      cachedAccessToken = null;
      onAuthFailure?.(user);
    }
  });
}

export async function signInWithGoogleDrive(): Promise<{ user: User; accessToken: string }> {
  try {
    isSigningIn = true;
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('Google sign-in did not return an access token. Please try again.');
    }
    cachedAccessToken = credential.accessToken;
    return { user: result.user, accessToken: cachedAccessToken };
  } finally {
    isSigningIn = false;
  }
}

export function getDriveAccessToken(): string | null {
  return cachedAccessToken;
}

export function clearDriveAccessToken(): void {
  cachedAccessToken = null;
}

export async function signOutGoogleDrive(): Promise<void> {
  cachedAccessToken = null;
  await auth.signOut();
}

export interface DriveFileItem {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
  webViewLink?: string;
  iconLink?: string;
}

const GOOGLE_WORKSPACE_EXPORT_MAP: Record<string, { mimeType: string; ext: string }> = {
  'application/vnd.google-apps.document': {
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ext: '.docx',
  },
  'application/vnd.google-apps.spreadsheet': {
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ext: '.xlsx',
  },
  'application/vnd.google-apps.presentation': {
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    ext: '.pptx',
  },
  'application/vnd.google-apps.drawing': {
    mimeType: 'image/png',
    ext: '.png',
  },
};

export function isFolderMime(mimeType: string): boolean {
  return mimeType === 'application/vnd.google-apps.folder';
}

export function isGoogleWorkspaceDoc(mimeType: string): boolean {
  return mimeType.startsWith('application/vnd.google-apps.');
}

export function isSafeExternalUrl(url: string | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

async function driveFetch(url: string, accessToken: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init?.headers ?? {}),
      Authorization: `Bearer ${accessToken}`,
    },
  });
  if (res.status === 401) {
    cachedAccessToken = null;
    throw new Error('Google Drive session expired. Please sign in with Google again.');
  }
  return res;
}

export async function listDriveFiles(
  accessToken: string,
  searchQuery = '',
  pageToken?: string
): Promise<{ files: DriveFileItem[]; nextPageToken?: string }> {
  const qParts = ['trashed = false', "mimeType != 'application/vnd.google-apps.folder'"];
  const trimmed = searchQuery.trim();
  if (trimmed) {
    const escaped = trimmed.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    qParts.push(`name contains '${escaped}'`);
  }

  const params = new URLSearchParams({
    pageSize: '25',
    orderBy: 'modifiedTime desc',
    fields: 'nextPageToken, files(id, name, mimeType, size, modifiedTime, webViewLink)',
    q: qParts.join(' and '),
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });
  if (pageToken) {
    params.set('pageToken', pageToken);
  }

  const res = await driveFetch(
    `https://www.googleapis.com/drive/v3/files?${params.toString()}`,
    accessToken
  );
  if (!res.ok) {
    const errBody = await res.json().catch(() => null);
    throw new Error(errBody?.error?.message || `Failed to list Google Drive files (${res.status}).`);
  }
  const data = (await res.json()) as { files?: DriveFileItem[]; nextPageToken?: string };
  return {
    files: Array.isArray(data.files) ? data.files : [],
    nextPageToken: data.nextPageToken,
  };
}

let staleDriveCleanupStarted = false;

async function cleanupStaleDriveTempFiles(): Promise<void> {
  if (staleDriveCleanupStarted) return;
  staleDriveCleanupStarted = true;
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return;
  try {
    const dir = await getOpfsDir();
    const keysFn = (dir as unknown as { keys?: () => AsyncIterable<string> }).keys;
    if (!keysFn) return;
    for await (const name of keysFn.call(dir)) {
      if (name.startsWith('gdrive-')) {
        const sessionId = name.replace(/\.bin$/, '');
        await clearSession(sessionId).catch(() => {});
        await dir.removeEntry(name).catch(() => {});
      }
    }
  } catch {
    // ignore cleanup failures
  }
}

const driveSourceRegistry = new WeakMap<object, DriveStreamSource>();

export function getDriveStreamSource(file: unknown): DriveStreamSource | null {
  if (!file || typeof file !== 'object') return null;
  return driveSourceRegistry.get(file) ?? null;
}

async function fetchDriveRangeChecked(
  source: DriveStreamSource,
  start: number,
  end: number,
  signal?: AbortSignal
): Promise<ArrayBuffer> {
  try {
    return await fetchDriveByteRange(source, start, end, signal);
  } catch (err) {
    if (err instanceof Error && err.name === 'DriveAuthExpiredError') {
      cachedAccessToken = null;
    }
    throw err;
  }
}

/**
 * Creates a lightweight, Blob/File-compatible handle backed by Google Drive HTTP Range requests.
 * Binary files up to 50 GB stream chunk-by-chunk directly into P2P/Relay/Vault lanes with 0 bytes
 * buffered in browser RAM or OPFS storage.
 */
export function createDriveStreamFile(accessToken: string, item: DriveFileItem): File {
  const fileSize = Number(item.size || 0);
  if (!Number.isFinite(fileSize) || fileSize <= 0) {
    throw new Error(`"${item.name}" has an unknown or empty byte size and cannot be range-streamed.`);
  }

  const mimeType = item.mimeType || 'application/octet-stream';
  const parsedTime = item.modifiedTime ? Date.parse(item.modifiedTime) : NaN;
  const lastModified = Number.isFinite(parsedTime) ? parsedTime : Date.now();

  const source: DriveStreamSource = {
    fileId: item.id,
    accessToken,
    fileName: item.name,
    fileSize,
    mimeType,
    lastModified,
  };

  const makeRangeBlob = (baseStart: number, baseEnd: number, type: string): Blob => {
    const length = Math.max(0, baseEnd - baseStart);
    const blobLike: Blob = {
      size: length,
      type,
      slice(start = 0, end = length, contentType = ''): Blob {
        const s = Number.isFinite(start) ? start : 0;
        const e = Number.isFinite(end) ? end : length;
        const normStart = s < 0 ? Math.max(0, length + s) : Math.min(length, s);
        const normEnd = e < 0 ? Math.max(0, length + e) : Math.min(length, e);
        const clampedEnd = Math.max(normStart, normEnd);
        return makeRangeBlob(baseStart + normStart, baseStart + clampedEnd, contentType || '');
      },
      async arrayBuffer(): Promise<ArrayBuffer> {
        return fetchDriveRangeChecked(source, baseStart, baseEnd);
      },
      async bytes(): Promise<Uint8Array<ArrayBuffer>> {
        const buf = await fetchDriveRangeChecked(source, baseStart, baseEnd);
        return new Uint8Array(buf);
      },
      async text(): Promise<string> {
        const buf = await fetchDriveRangeChecked(source, baseStart, baseEnd);
        return new TextDecoder().decode(buf);
      },
      stream(): ReadableStream<Uint8Array<ArrayBuffer>> {
        let cursor = baseStart;
        const STREAM_SLICE_BYTES = 4 * 1024 * 1024;
        const abortController = new AbortController();
        return new ReadableStream<Uint8Array<ArrayBuffer>>({
          async pull(controller) {
            if (cursor >= baseEnd) {
              controller.close();
              return;
            }
            const nextEnd = Math.min(baseEnd, cursor + STREAM_SLICE_BYTES);
            const buf = await fetchDriveRangeChecked(source, cursor, nextEnd, abortController.signal);
            cursor = nextEnd;
            controller.enqueue(new Uint8Array(buf));
            if (cursor >= baseEnd) {
              controller.close();
            }
          },
          cancel() {
            abortController.abort();
          },
        });
      },
    };
    return blobLike;
  };

  const rootBlob = makeRangeBlob(0, fileSize, mimeType);
  const fileLike = Object.assign(rootBlob, {
    name: item.name,
    lastModified,
    webkitRelativePath: '',
  }) as unknown as File;

  driveSourceRegistry.set(fileLike, source);
  return fileLike;
}

export async function prepareDriveFileForTransfer(
  accessToken: string,
  item: DriveFileItem,
  onProgress?: (loaded: number, total: number) => void,
  signal?: AbortSignal
): Promise<File> {
  const sizeBytes = Number(item.size || 0);
  if (sizeBytes > 0 && !isGoogleWorkspaceDoc(item.mimeType)) {
    return createDriveStreamFile(accessToken, item);
  }
  return downloadDriveFileAsFile(accessToken, item, onProgress, signal);
}

export async function downloadDriveFileAsFile(
  accessToken: string,
  item: DriveFileItem,
  onProgress?: (loaded: number, total: number) => void,
  signal?: AbortSignal
): Promise<File> {
  void cleanupStaleDriveTempFiles();

  const exportTarget = GOOGLE_WORKSPACE_EXPORT_MAP[item.mimeType];
  let url: string;
  let outName = item.name;
  let outMime = item.mimeType || 'application/octet-stream';

  if (exportTarget) {
    const params = new URLSearchParams({ mimeType: exportTarget.mimeType });
    url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(item.id)}/export?${params.toString()}`;
    if (!outName.toLowerCase().endsWith(exportTarget.ext)) {
      outName = `${outName}${exportTarget.ext}`;
    }
    outMime = exportTarget.mimeType;
  } else {
    url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(item.id)}?alt=media&supportsAllDrives=true`;
  }

  const expectedFromMeta = Number(item.size || 0);
  if (expectedFromMeta > 0) {
    await ensureCapacity(expectedFromMeta);
  }

  const res = await driveFetch(url, accessToken, { signal });
  if (!res.ok) {
    const errBody = await res.json().catch(() => null);
    throw new Error(errBody?.error?.message || `Failed to download "${item.name}" (${res.status}).`);
  }

  const expectedTotal = Number(item.size || res.headers.get('content-length') || 0);
  if (expectedTotal > 0 && expectedFromMeta <= 0) {
    await ensureCapacity(expectedTotal);
  }

  if (!res.body || typeof res.body.getReader !== 'function') {
    const blob = await res.blob();
    return new File([blob], outName, { type: blob.type || outMime });
  }

  const STREAM_BATCH_BYTES = 4 * 1024 * 1024; // 4 MB staging buffer prevents ArrayBuffer heap exhaustion
  const kind = await storageKind();
  const tempSessionId = `gdrive-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const blobBatches: Blob[] = [];

  const flushBatch = async (chunkIndex: number, buffer: ArrayBuffer): Promise<void> => {
    if (kind === 'opfs') {
      await saveChunk(tempSessionId, chunkIndex, STREAM_BATCH_BYTES, buffer);
    } else {
      // Convert to Blob immediately and drop the ArrayBuffer reference
      blobBatches.push(new Blob([buffer]));
    }
  };

  const reader = res.body.getReader();
  let staging = new Uint8Array(STREAM_BATCH_BYTES);
  let stagingOffset = 0;
  let chunkIndex = 0;
  let loaded = 0;

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        throw new DOMException('Download cancelled.', 'AbortError');
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      loaded += value.byteLength;
      let srcOffset = 0;
      while (srcOffset < value.byteLength) {
        const space = STREAM_BATCH_BYTES - stagingOffset;
        const take = Math.min(space, value.byteLength - srcOffset);
        staging.set(value.subarray(srcOffset, srcOffset + take), stagingOffset);
        stagingOffset += take;
        srcOffset += take;

        if (stagingOffset === STREAM_BATCH_BYTES) {
          const fullBuffer = staging.buffer;
          staging = new Uint8Array(STREAM_BATCH_BYTES);
          stagingOffset = 0;
          await flushBatch(chunkIndex++, fullBuffer);
        }
      }
      onProgress?.(loaded, expectedTotal || loaded);
    }

    if (stagingOffset > 0) {
      const tail = staging.slice(0, stagingOffset);
      await flushBatch(chunkIndex++, tail.buffer);
    }
  } catch (err) {
    if (kind === 'opfs') {
      await clearSession(tempSessionId).catch(() => {});
    }
    throw err;
  }

  if (loaded === 0) {
    if (kind === 'opfs') {
      await clearSession(tempSessionId).catch(() => {});
    }
    return new File([], outName, { type: outMime });
  }

  if (kind === 'opfs') {
    const completed = await getCompletedFile(tempSessionId, chunkIndex, loaded, outMime, outName);
    return completed instanceof File ? completed : new File([completed], outName, { type: outMime });
  }

  return new File(blobBatches, outName, { type: outMime });
}

export async function uploadBlobToGoogleDrive(
  accessToken: string,
  fileName: string,
  mimeType: string,
  blob: Blob,
  onProgress?: (uploaded: number, total: number) => void,
  signal?: AbortSignal
): Promise<DriveFileItem> {
  const metadata = {
    name: fileName || 'aetheris-transfer.bin',
    mimeType: mimeType || 'application/octet-stream',
  };

  const initRes = await driveFetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,mimeType,size,modifiedTime,webViewLink',
    accessToken,
    {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': metadata.mimeType,
        'X-Upload-Content-Length': String(blob.size),
      },
      body: JSON.stringify(metadata),
    }
  );

  if (!initRes.ok) {
    const errBody = await initRes.json().catch(() => null);
    throw new Error(errBody?.error?.message || `Failed to initialize Drive upload (${initRes.status}).`);
  }

  const uploadUrl = initRes.headers.get('location');
  if (!uploadUrl) {
    throw new Error('Google Drive did not return a resumable upload session URL.');
  }

  const chunkBytes = 8 * 1024 * 1024; // 8 MB chunks (must be multiple of 256 KB for Drive resumable)
  const total = blob.size;
  if (total === 0) {
    throw new Error('Cannot upload an empty 0-byte file.');
  }

  let offset = 0;
  let finalItem: DriveFileItem | null = null;

  while (offset < total) {
    const end = Math.min(total, offset + chunkBytes);
    const slice = blob.slice(offset, end);

    const putRes = await fetch(uploadUrl, {
      method: 'PUT',
      signal,
      headers: {
        'Content-Type': metadata.mimeType,
        'Content-Range': `bytes ${offset}-${end - 1}/${total}`,
      },
      body: slice,
    });

    if (putRes.status === 308) {
      offset = end;
      onProgress?.(offset, total);
      continue;
    }

    if (!putRes.ok) {
      const errBody = await putRes.json().catch(() => null);
      throw new Error(errBody?.error?.message || `Drive upload chunk failed (${putRes.status}).`);
    }

    finalItem = (await putRes.json()) as DriveFileItem;
    offset = end;
    onProgress?.(total, total);
  }

  if (!finalItem) {
    throw new Error('Drive upload did not finalize.');
  }
  return finalItem;
}

export async function renameDriveFile(
  accessToken: string,
  fileId: string,
  newName: string
): Promise<DriveFileItem> {
  const trimmed = newName.trim();
  if (!trimmed) {
    throw new Error('File name cannot be empty.');
  }
  const res = await driveFetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,size,modifiedTime,webViewLink&supportsAllDrives=true`,
    accessToken,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: trimmed }),
    }
  );
  if (!res.ok) {
    const errBody = await res.json().catch(() => null);
    throw new Error(errBody?.error?.message || `Failed to rename file (${res.status}).`);
  }
  return (await res.json()) as DriveFileItem;
}

export async function deleteDriveFile(accessToken: string, fileId: string): Promise<void> {
  const res = await driveFetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`,
    accessToken,
    { method: 'DELETE' }
  );
  if (!res.ok) {
    const errBody = await res.json().catch(() => null);
    throw new Error(errBody?.error?.message || `Failed to delete file (${res.status}).`);
  }
}
