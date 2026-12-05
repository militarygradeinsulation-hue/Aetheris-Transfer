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

export const PREFERRED_DRIVE_EMAIL = 'aisystemsarchitect@gmail.com';

const app: FirebaseApp = getApps().length > 0 ? getApps()[0]! : initializeApp(firebaseConfig);
const auth: Auth = getAuth(app);

function buildGoogleProvider(options?: { selectAccount?: boolean; loginHint?: string }): GoogleAuthProvider {
  const nextProvider = new GoogleAuthProvider();
  for (const scope of DRIVE_SCOPES) {
    nextProvider.addScope(scope);
  }
  const params: Record<string, string> = {};
  if (options?.loginHint) {
    params.login_hint = options.loginHint;
  }
  if (options?.selectAccount) {
    params.prompt = 'select_account';
  }
  if (Object.keys(params).length > 0) {
    nextProvider.setCustomParameters(params);
  }
  return nextProvider;
}

export interface DriveAuthAccount {
  email: string | null;
  displayName?: string | null;
  autoAuthorized?: boolean;
}

interface GisTokenResponse {
  access_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

interface GisTokenClient {
  requestAccessToken: (overrideConfig?: { prompt?: string; hint?: string }) => void;
}

interface GoogleIdentityGlobal {
  accounts?: {
    oauth2?: {
      initTokenClient: (config: {
        client_id: string;
        scope: string;
        hint?: string;
        prompt?: string;
        callback: (response: GisTokenResponse) => void;
        error_callback?: (error: { type?: string; message?: string }) => void;
      }) => GisTokenClient;
    };
  };
}

let isSigningIn = false;
let explicitSignedOut = false;
let cachedAccessToken: string | null = null;
let cachedTokenEmail: string | null = null;
let cachedTokenExpiresAt = 0;
let autoRenewTimer: ReturnType<typeof setTimeout> | null = null;
let gisLoadPromise: Promise<void> | null = null;
let activeAuthCallbacks: {
  onSuccess?: (account: DriveAuthAccount, token: string) => void;
  onFailure?: (user: User | null) => void;
} = {};

function clearAutoRenewTimer(): void {
  if (autoRenewTimer !== null) {
    clearTimeout(autoRenewTimer);
    autoRenewTimer = null;
  }
}

function isTokenFresh(): boolean {
  return Boolean(cachedAccessToken && (cachedTokenExpiresAt === 0 || Date.now() < cachedTokenExpiresAt - 60_000));
}

function scheduleSilentRenewal(expiresInSeconds: number, loginHint?: string): void {
  clearAutoRenewTimer();
  const safeSeconds = Math.max(120, expiresInSeconds - 300); // renew 5 min before expiry
  autoRenewTimer = setTimeout(() => {
    if (explicitSignedOut || isSigningIn) return;
    void requestSilentDriveToken(loginHint || getDriveAccountEmail() || PREFERRED_DRIVE_EMAIL)
      .then((res) => {
        activeAuthCallbacks.onSuccess?.(
          {
            email: res.email || auth.currentUser?.email || PREFERRED_DRIVE_EMAIL,
            displayName: auth.currentUser?.displayName ?? null,
            autoAuthorized: true,
          },
          res.accessToken
        );
      })
      .catch(() => {
        // Keep current session until actual 401 occurs
      });
  }, safeSeconds * 1000);
}

async function fetchGoogleUserEmail(accessToken: string): Promise<string | null> {
  try {
    const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { email?: string };
    return typeof data.email === 'string' && data.email.trim() ? data.email.trim() : null;
  } catch {
    return null;
  }
}

function captureOAuthHashToken(): boolean {
  if (typeof window === 'undefined' || !window.location.hash) return false;
  const rawHash = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : window.location.hash;
  if (!rawHash || !rawHash.includes('access_token=')) return false;

  const params = new URLSearchParams(rawHash);
  const accessToken = params.get('access_token')?.trim();
  if (!accessToken) return false;

  const expiresIn = Math.max(60, Number(params.get('expires_in') || 3600));
  cachedAccessToken = accessToken;
  cachedTokenExpiresAt = Date.now() + expiresIn * 1000;
  explicitSignedOut = false;

  // Strip sensitive OAuth parameters from the URL bar cleanly without reloading
  for (const key of ['access_token', 'token_type', 'expires_in', 'scope', 'state', 'authuser', 'prompt']) {
    params.delete(key);
  }
  const remainingHash = params.toString();
  const cleanUrl = `${window.location.pathname}${window.location.search}${remainingHash ? `#${remainingHash}` : ''}`;
  window.history.replaceState(null, '', cleanUrl);

  scheduleSilentRenewal(expiresIn, PREFERRED_DRIVE_EMAIL);
  void fetchGoogleUserEmail(accessToken).then((email) => {
    if (email) cachedTokenEmail = email;
  });
  return true;
}

async function loadGisScript(): Promise<void> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    throw new Error('Google Identity Services requires a browser environment.');
  }
  const g = (window as unknown as { google?: GoogleIdentityGlobal }).google;
  if (g?.accounts?.oauth2) return;

  if (!gisLoadPromise) {
    gisLoadPromise = new Promise<void>((resolve, reject) => {
      const existing = document.querySelector<HTMLScriptElement>('script[src="https://accounts.google.com/gsi/client"]');
      if (existing) {
        existing.addEventListener('load', () => resolve(), { once: true });
        existing.addEventListener('error', () => reject(new Error('Failed to load Google OAuth 2.0 client.')), {
          once: true,
        });
        setTimeout(() => {
          const loaded = (window as unknown as { google?: GoogleIdentityGlobal }).google;
          if (loaded?.accounts?.oauth2) resolve();
        }, 1200);
        return;
      }

      const script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      script.async = true;
      script.defer = true;
      const timer = setTimeout(() => {
        gisLoadPromise = null;
        reject(new Error('Timed out loading Google OAuth 2.0 client.'));
      }, 6000);
      script.onload = () => {
        clearTimeout(timer);
        resolve();
      };
      script.onerror = () => {
        clearTimeout(timer);
        gisLoadPromise = null;
        reject(new Error('Failed to load Google OAuth 2.0 client.'));
      };
      document.head.appendChild(script);
    });
  }
  return gisLoadPromise;
}

export async function requestSilentDriveToken(
  loginHint: string = PREFERRED_DRIVE_EMAIL
): Promise<{ accessToken: string; email: string | null; expiresIn: number }> {
  const clientId = (firebaseConfig as { oAuthClientId?: string }).oAuthClientId;
  if (!clientId) {
    throw new Error('OAuth 2.0 Client ID is missing in firebase-applet-config.json.');
  }

  await loadGisScript();
  const g = (window as unknown as { google?: GoogleIdentityGlobal }).google;
  const oauth2 = g?.accounts?.oauth2;
  if (!oauth2) {
    throw new Error('Google OAuth 2.0 client did not initialize.');
  }

  const targetHint = loginHint.trim() || PREFERRED_DRIVE_EMAIL;

  return new Promise((resolve, reject) => {
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('Silent OAuth 2.0 authorization timed out.'));
    }, 5500);

    const finishError = (message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(new Error(message));
    };

    try {
      const client = oauth2.initTokenClient({
        client_id: clientId,
        scope: DRIVE_SCOPES.join(' '),
        hint: targetHint,
        prompt: '',
        callback: (resp: GisTokenResponse) => {
          if (settled) return;
          if (resp.error || !resp.access_token) {
            finishError(resp.error_description || resp.error || 'Silent OAuth 2.0 authorization declined.');
            return;
          }
          settled = true;
          clearTimeout(timeout);
          const expiresIn = Math.max(60, Number(resp.expires_in || 3600));
          cachedAccessToken = resp.access_token;
          cachedTokenExpiresAt = Date.now() + expiresIn * 1000;
          explicitSignedOut = false;

          void fetchGoogleUserEmail(resp.access_token).then((resolvedEmail) => {
            const finalEmail = resolvedEmail || auth.currentUser?.email || targetHint;
            cachedTokenEmail = finalEmail;
            scheduleSilentRenewal(expiresIn, finalEmail);
            resolve({ accessToken: resp.access_token!, email: finalEmail, expiresIn });
          });
        },
        error_callback: (err) => {
          finishError(err?.message || err?.type || 'Silent OAuth 2.0 token request blocked.');
        },
      });
      client.requestAccessToken({ prompt: '', hint: targetHint });
    } catch (err) {
      finishError(err instanceof Error ? err.message : 'Unable to request OAuth 2.0 token.');
    }
  });
}

export function initDriveAuth(
  onAuthSuccess?: (account: DriveAuthAccount, token: string) => void,
  onAuthFailure?: (user: User | null) => void
): () => void {
  activeAuthCallbacks = { onSuccess: onAuthSuccess, onFailure: onAuthFailure };
  captureOAuthHashToken();

  return onAuthStateChanged(auth, (user: User | null) => {
    if (isTokenFresh() && cachedAccessToken) {
      if (user?.email) cachedTokenEmail = user.email;
      onAuthSuccess?.(
        {
          email: user?.email || cachedTokenEmail || PREFERRED_DRIVE_EMAIL,
          displayName: user?.displayName ?? null,
          autoAuthorized: !user,
        },
        cachedAccessToken
      );
      return;
    }

    if (isSigningIn) return;

    if (explicitSignedOut) {
      cachedAccessToken = null;
      cachedTokenExpiresAt = 0;
      onAuthFailure?.(user);
      return;
    }

    const hint = user?.email || cachedTokenEmail || PREFERRED_DRIVE_EMAIL;
    void requestSilentDriveToken(hint)
      .then((res) => {
        if (explicitSignedOut) return;
        onAuthSuccess?.(
          {
            email: res.email || user?.email || hint,
            displayName: user?.displayName ?? null,
            autoAuthorized: true,
          },
          res.accessToken
        );
      })
      .catch(() => {
        if (!isTokenFresh()) {
          cachedAccessToken = null;
          cachedTokenExpiresAt = 0;
          onAuthFailure?.(user);
        }
      });
  });
}

export async function signInWithGoogleDrive(options?: {
  selectAccount?: boolean;
  loginHint?: string;
}): Promise<{ user: User; accessToken: string }> {
  try {
    isSigningIn = true;
    explicitSignedOut = false;
    const hint = options?.selectAccount
      ? undefined
      : options?.loginHint || auth.currentUser?.email || cachedTokenEmail || PREFERRED_DRIVE_EMAIL;
    const activeProvider = buildGoogleProvider({
      selectAccount: options?.selectAccount,
      loginHint: hint,
    });
    const result = await signInWithPopup(auth, activeProvider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('Google sign-in did not return an access token. Please try again.');
    }
    cachedAccessToken = credential.accessToken;
    cachedTokenEmail = result.user.email || hint || PREFERRED_DRIVE_EMAIL;
    cachedTokenExpiresAt = Date.now() + 3600 * 1000;
    scheduleSilentRenewal(3600, cachedTokenEmail);
    return { user: result.user, accessToken: cachedAccessToken };
  } finally {
    isSigningIn = false;
  }
}

export function getDriveAccessToken(): string | null {
  return isTokenFresh() ? cachedAccessToken : null;
}

export function getDriveAccountEmail(): string | null {
  return auth.currentUser?.email || cachedTokenEmail || null;
}

export function clearDriveAccessToken(): void {
  clearAutoRenewTimer();
  cachedAccessToken = null;
  cachedTokenExpiresAt = 0;
}

export async function signOutGoogleDrive(): Promise<void> {
  explicitSignedOut = true;
  clearAutoRenewTimer();
  cachedAccessToken = null;
  cachedTokenEmail = null;
  cachedTokenExpiresAt = 0;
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

const DRIVE_ID_RE = /^[a-zA-Z0-9_-]{10,128}$/;

export function parseDriveFileId(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (DRIVE_ID_RE.test(trimmed)) return trimmed;

  try {
    const parsed = new URL(trimmed);
    const idParam = parsed.searchParams.get('id');
    if (idParam && DRIVE_ID_RE.test(idParam)) return idParam;

    const match = parsed.pathname.match(/\/d\/([a-zA-Z0-9_-]{10,128})/);
    if (match?.[1]) return match[1];
  } catch {
    const rawMatch = trimmed.match(/\/d\/([a-zA-Z0-9_-]{10,128})|[?&]id=([a-zA-Z0-9_-]{10,128})/);
    const candidate = rawMatch?.[1] || rawMatch?.[2];
    if (candidate && DRIVE_ID_RE.test(candidate)) return candidate;
  }

  return null;
}

export async function getDriveFileMetadata(accessToken: string, fileId: string): Promise<DriveFileItem> {
  if (!DRIVE_ID_RE.test(fileId)) {
    throw new Error('Invalid Google Drive file ID.');
  }
  const res = await driveFetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,size,modifiedTime,webViewLink&supportsAllDrives=true`,
    accessToken
  );
  if (!res.ok) {
    const errBody = await res.json().catch(() => null);
    throw new Error(errBody?.error?.message || `Unable to inspect Google Drive file (${res.status}).`);
  }
  return (await res.json()) as DriveFileItem;
}

export function buildDriveStreamSource(accessToken: string, item: DriveFileItem): DriveStreamSource {
  const fileSize = Number(item.size || 0);
  if (!Number.isFinite(fileSize) || fileSize <= 0) {
    throw new Error(`"${item.name}" has an unknown or empty byte size.`);
  }
  const parsedTime = item.modifiedTime ? Date.parse(item.modifiedTime) : NaN;
  return {
    fileId: item.id,
    accessToken,
    fileName: item.name,
    fileSize,
    mimeType: item.mimeType || 'application/octet-stream',
    lastModified: Number.isFinite(parsedTime) ? parsedTime : Date.now(),
  };
}

export interface SaveWritableStreamLike {
  write: (data: ArrayBuffer | Uint8Array | { type: 'write'; position: number; data: ArrayBuffer | Uint8Array }) => Promise<void>;
  close: () => Promise<void>;
  abort?: () => Promise<void>;
}

export type ExtractDriveResult =
  | { kind: 'disk'; fileName: string; totalBytes: number }
  | { kind: 'file'; file: File }
  | { kind: 'bridge-url'; downloadUrl: string; fileName: string; sessionId: string };

const MAX_BROWSER_EXTRACT_BYTES = 512 * 1024 * 1024;

export async function extractDriveFileToDevice(
  accessToken: string,
  item: DriveFileItem,
  writable?: SaveWritableStreamLike | null,
  onProgress?: (loaded: number, total: number) => void,
  signal?: AbortSignal
): Promise<ExtractDriveResult> {
  const sizeBytes = Number(item.size || 0);
  const isWorkspace = isGoogleWorkspaceDoc(item.mimeType);

  if (writable && sizeBytes > 0 && !isWorkspace) {
    const source = buildDriveStreamSource(accessToken, item);
    const SLICE_BYTES = 8 * 1024 * 1024;
    let offset = 0;
    try {
      while (offset < sizeBytes) {
        if (signal?.aborted) {
          throw new DOMException('Extraction cancelled.', 'AbortError');
        }
        const nextEnd = Math.min(sizeBytes, offset + SLICE_BYTES);
        const buf = await fetchDriveRangeChecked(source, offset, nextEnd, signal);
        await writable.write({ type: 'write', position: offset, data: buf });
        offset = nextEnd;
        onProgress?.(offset, sizeBytes);
      }
      await writable.close();
      return { kind: 'disk', fileName: item.name, totalBytes: sizeBytes };
    } catch (err) {
      if (writable.abort) await writable.abort().catch(() => {});
      throw err;
    }
  }

  if (!isWorkspace && sizeBytes > MAX_BROWSER_EXTRACT_BYTES) {
    let canFitInOpfs = false;
    if ((await storageKind()) === 'opfs' && typeof navigator !== 'undefined' && navigator.storage?.estimate) {
      const { quota = 0, usage = 0 } = await navigator.storage.estimate();
      if (quota === 0 || quota - usage >= sizeBytes + 32 * 1024 * 1024) {
        canFitInOpfs = true;
      }
    }

    if (!canFitInOpfs) {
      const arr = new Uint8Array(4);
      crypto.getRandomValues(arr);
      const sessionId = `aeth-${Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('')}`;
      const res = await fetch('/api/vault/drive-bridge', {
        method: 'POST',
        signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          id: sessionId,
          fileId: item.id,
          fileName: item.name,
          fileSize: sizeBytes,
          mimeType: item.mimeType || 'application/octet-stream',
          chunkSize: 16 * 1024 * 1024,
          ttlSeconds: 3600,
          burnAfterDownload: false,
        }),
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => null);
        throw new Error(errBody?.error || 'Failed to prepare Drive extraction stream.');
      }
      onProgress?.(sizeBytes, sizeBytes);
      return {
        kind: 'bridge-url',
        downloadUrl: `/api/vault/sessions/${encodeURIComponent(sessionId)}/download`,
        fileName: item.name,
        sessionId,
      };
    }
  }

  const file = await downloadDriveFileAsFile(accessToken, item, onProgress, signal);
  return { kind: 'file', file };
}
