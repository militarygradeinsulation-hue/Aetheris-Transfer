import { fetchDriveByteRange } from './driveRange';
import {
  buildDriveStreamSource,
  downloadDriveFileAsFile,
  getDriveAccessToken,
  getDriveAccountEmail,
  getDriveFileMetadata,
  isGoogleWorkspaceDoc,
  listDriveFiles,
  parseDriveFileId,
  PREFERRED_DRIVE_EMAIL,
  requestSilentDriveToken,
} from './googleDriveAuth';

export const EXTERNAL_BRIDGE_PROTOCOL = 'aetheris-drive-external-v1';
export const DEFAULT_EXTERNAL_ORIGINS = ['https://theaverbatimstudio.lovable.app'] as const;
const ALLOWED_ORIGINS_STORAGE_KEY = 'aetheris-drive-allowed-origins';
const MAX_BRIDGE_RANGE_BYTES = 8 * 1024 * 1024;

export function normalizeExternalOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const isLocalHttp =
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
    if (parsed.protocol !== 'https:' && !isLocalHttp) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function loadAllowedExternalOrigins(): string[] {
  const set = new Set<string>(DEFAULT_EXTERNAL_ORIGINS);
  if (typeof window !== 'undefined') {
    const own = normalizeExternalOrigin(window.location.origin);
    if (own) set.add(own);
    try {
      const raw = localStorage.getItem(ALLOWED_ORIGINS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (typeof item === 'string') {
              const norm = normalizeExternalOrigin(item);
              if (norm) set.add(norm);
            }
          }
        }
      }
    } catch {
      // ignore storage errors
    }
  }
  return Array.from(set);
}

export function saveAllowedExternalOrigins(origins: string[]): string[] {
  const cleaned = Array.from(
    new Set(
      origins
        .map(normalizeExternalOrigin)
        .filter((item): item is string => Boolean(item))
    )
  );
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(ALLOWED_ORIGINS_STORAGE_KEY, JSON.stringify(cleaned));
    } catch {
      // ignore storage errors
    }
  }
  return cleaned;
}

export interface DriveGatewaySessionInfo {
  bridgeId: string;
  bridgeSecret: string;
  ownerEmail: string;
  allowedOrigins: string[];
  expiresAt: number;
  gatewayBasePath: string;
}

export async function createServerDriveGateway(opts: {
  accessToken: string;
  allowedOrigins: string[];
  ttlSeconds?: number;
}): Promise<DriveGatewaySessionInfo> {
  const res = await fetch('/api/bridge/drive/session', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${opts.accessToken}`,
    },
    body: JSON.stringify({
      allowedOrigins: opts.allowedOrigins,
      ttlSeconds: opts.ttlSeconds ?? 3600,
    }),
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => null);
    throw new Error(errBody?.error || `Failed to create cross-website Drive gateway (${res.status}).`);
  }
  return (await res.json()) as DriveGatewaySessionInfo;
}

export async function refreshServerDriveGatewayToken(opts: {
  bridgeId: string;
  bridgeSecret: string;
  accessToken: string;
}): Promise<void> {
  await fetch(`/api/bridge/drive/${encodeURIComponent(opts.bridgeId)}/token`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${opts.bridgeSecret}`,
    },
    body: JSON.stringify({ accessToken: opts.accessToken }),
  }).catch(() => {});
}

export async function revokeServerDriveGateway(bridgeId: string, bridgeSecret: string): Promise<void> {
  await fetch(`/api/bridge/drive/${encodeURIComponent(bridgeId)}`, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${bridgeSecret}`,
    },
  }).catch(() => {});
}

interface BridgeRequestPayload {
  protocol?: string;
  requestId?: string;
  kind?: string;
  action?: string;
  query?: string;
  pageToken?: string;
  fileId?: string;
  start?: number;
  end?: number;
}

export interface ExternalBridgeHostOptions {
  getAllowedOrigins: () => string[];
  onBridgeActivity?: (message: string) => void;
  onUnauthorizedOrigin?: (origin: string) => void;
}

export function initExternalDriveBridgeHost(options: ExternalBridgeHostOptions): () => void {
  if (typeof window === 'undefined') return () => {};

  const activePorts = new Set<MessagePort>();

  const isOriginPermitted = (origin: string): boolean => {
    const norm = normalizeExternalOrigin(origin);
    if (!norm) return false;
    return options.getAllowedOrigins().includes(norm);
  };

  const handleBridgePayload = async (
    payload: BridgeRequestPayload,
    origin: string,
    sendReply: (msg: Record<string, unknown>, transfer?: Transferable[]) => void
  ): Promise<void> => {
    const requestId = typeof payload.requestId === 'string' ? payload.requestId : undefined;
    const action = (payload.action || payload.kind || '').trim();

    const fail = (message: string) => {
      sendReply({
        protocol: EXTERNAL_BRIDGE_PROTOCOL,
        kind: 'response',
        requestId,
        ok: false,
        error: message,
      });
    };

    const succeed = (data: Record<string, unknown>, transfer?: Transferable[]) => {
      sendReply(
        {
          protocol: EXTERNAL_BRIDGE_PROTOCOL,
          kind: 'response',
          requestId,
          ok: true,
          ...data,
        },
        transfer
      );
    };

    try {
      if (action === 'ping' || action === 'status') {
        const token = getDriveAccessToken();
        succeed({
          authorized: Boolean(token),
          accountEmail: getDriveAccountEmail(),
          preferredEmail: PREFERRED_DRIVE_EMAIL,
        });
        return;
      }

      if (action === 'auto-auth') {
        let token = getDriveAccessToken();
        let email = getDriveAccountEmail();
        if (!token) {
          const authRes = await requestSilentDriveToken(PREFERRED_DRIVE_EMAIL);
          token = authRes.accessToken;
          email = authRes.email;
        }
        options.onBridgeActivity?.(`Authorized OAuth 2.0 session for ${origin}`);
        succeed({
          authorized: Boolean(token),
          accountEmail: email || PREFERRED_DRIVE_EMAIL,
        });
        return;
      }

      let token = getDriveAccessToken();
      if (!token) {
        try {
          const silent = await requestSilentDriveToken(PREFERRED_DRIVE_EMAIL);
          token = silent.accessToken;
        } catch {
          fail('Google Drive is not authorized yet in this tab. Sign in once to enable cross-website access.');
          return;
        }
      }

      if (action === 'list-files') {
        const res = await listDriveFiles(
          token,
          typeof payload.query === 'string' ? payload.query : '',
          typeof payload.pageToken === 'string' ? payload.pageToken : undefined
        );
        options.onBridgeActivity?.(`Served Drive file listing (${res.files.length} items) to ${origin}`);
        succeed({
          accountEmail: getDriveAccountEmail() || PREFERRED_DRIVE_EMAIL,
          files: res.files,
          nextPageToken: res.nextPageToken,
        });
        return;
      }

      if (action === 'get-file-meta') {
        const fid = parseDriveFileId(String(payload.fileId || ''));
        if (!fid) {
          fail('Invalid Google Drive fileId.');
          return;
        }
        const meta = await getDriveFileMetadata(token, fid);
        succeed({ file: meta });
        return;
      }

      if (action === 'read-range') {
        const fid = parseDriveFileId(String(payload.fileId || ''));
        if (!fid) {
          fail('Invalid Google Drive fileId.');
          return;
        }
        const start = Number(payload.start);
        const end = Number(payload.end);
        if (
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) ||
          start < 0 ||
          end <= start ||
          end - start > MAX_BRIDGE_RANGE_BYTES
        ) {
          fail('Invalid byte range requested (max 8 MB slice).');
          return;
        }
        const meta = await getDriveFileMetadata(token, fid);
        const source = buildDriveStreamSource(token, meta);
        const bytes = await fetchDriveByteRange(source, start, end);
        succeed({ fileId: fid, start, end, bytes }, [bytes]);
        return;
      }

      if (action === 'extract-file') {
        const fid = parseDriveFileId(String(payload.fileId || ''));
        if (!fid) {
          fail('Invalid Google Drive fileId.');
          return;
        }
        const meta = await getDriveFileMetadata(token, fid);
        const sizeBytes = Number(meta.size || 0);

        const shouldTransferDirectBytes =
          isGoogleWorkspaceDoc(meta.mimeType) ||
          sizeBytes <= 0 ||
          sizeBytes <= 256 * 1024 * 1024;

        if (shouldTransferDirectBytes) {
          const exported = await downloadDriveFileAsFile(token, meta);
          const buf = await exported.arrayBuffer();
          options.onBridgeActivity?.(`Extracted "${exported.name}" for ${origin}`);
          succeed(
            {
              fileName: exported.name,
              mimeType: exported.type || 'application/octet-stream',
              fileSize: buf.byteLength,
              bytes: buf,
            },
            [buf]
          );
          return;
        }

        const arr = new Uint8Array(4);
        crypto.getRandomValues(arr);
        const sessionId = `aeth-${Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('')}`;
        const bridgeRes = await fetch('/api/vault/drive-bridge', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            id: sessionId,
            fileId: meta.id,
            fileName: meta.name,
            fileSize: sizeBytes,
            mimeType: meta.mimeType || 'application/octet-stream',
            chunkSize: 16 * 1024 * 1024,
            ttlSeconds: 3600,
            burnAfterDownload: false,
          }),
        });
        if (!bridgeRes.ok) {
          const errBody = await bridgeRes.json().catch(() => null);
          fail(errBody?.error || 'Failed to prepare Drive extraction stream.');
          return;
        }
        const downloadUrl = `${window.location.origin}/api/vault/sessions/${encodeURIComponent(sessionId)}/download`;
        options.onBridgeActivity?.(`Issued direct Drive extract stream for "${meta.name}" to ${origin}`);
        succeed({
          sessionId,
          fileName: meta.name,
          mimeType: meta.mimeType || 'application/octet-stream',
          fileSize: sizeBytes,
          downloadUrl,
        });
        return;
      }

      fail(`Unsupported Drive bridge action: ${action}`);
    } catch (err) {
      fail(err instanceof Error ? err.message : 'Google Drive bridge request failed.');
    }
  };

  const onWindowMessage = (event: MessageEvent) => {
    const data = event.data as BridgeRequestPayload | null;
    if (!data || data.protocol !== EXTERNAL_BRIDGE_PROTOCOL) return;

    const replyOrigin = normalizeExternalOrigin(event.origin);
    if (!replyOrigin || !isOriginPermitted(replyOrigin)) {
      if (replyOrigin) {
        options.onUnauthorizedOrigin?.(replyOrigin);
      }
      return;
    }

    if (data.kind === 'connect' && event.ports.length === 1) {
      const port = event.ports[0]!;
      activePorts.add(port);
      port.onmessage = (portEvent: MessageEvent) => {
        const msg = portEvent.data as BridgeRequestPayload | null;
        if (!msg || msg.protocol !== EXTERNAL_BRIDGE_PROTOCOL) return;
        void handleBridgePayload(msg, replyOrigin, (reply, transfer) => {
          port.postMessage(reply, transfer ?? []);
        });
      };
      port.start();
      port.postMessage({
        protocol: EXTERNAL_BRIDGE_PROTOCOL,
        kind: 'ready',
        authorized: Boolean(getDriveAccessToken()),
        accountEmail: getDriveAccountEmail(),
        preferredEmail: PREFERRED_DRIVE_EMAIL,
      });
      options.onBridgeActivity?.(`Connected cross-website bridge port with ${replyOrigin}`);
      return;
    }

    const sourceWin = event.source as WindowProxy | null;
    if (!sourceWin) return;
    void handleBridgePayload(data, replyOrigin, (reply, transfer) => {
      sourceWin.postMessage(reply, replyOrigin, transfer ?? []);
    });
  };

  window.addEventListener('message', onWindowMessage);

  // If opened/embedded as a bridge tab by an already-authorized origin, announce readiness
  const params = new URLSearchParams(window.location.search);
  const requestedOrigin = normalizeExternalOrigin(
    params.get('bridgeOrigin') || params.get('origin') || ''
  );
  if (requestedOrigin && isOriginPermitted(requestedOrigin)) {
    const readyPayload = {
      protocol: EXTERNAL_BRIDGE_PROTOCOL,
      kind: 'ready',
      authorized: Boolean(getDriveAccessToken()),
      accountEmail: getDriveAccountEmail(),
      preferredEmail: PREFERRED_DRIVE_EMAIL,
    };
    if (window.opener && window.opener !== window) {
      try {
        (window.opener as WindowProxy).postMessage(readyPayload, requestedOrigin);
      } catch {
        // ignore postMessage failure
      }
    } else if (window.parent && window.parent !== window) {
      try {
        window.parent.postMessage(readyPayload, requestedOrigin);
      } catch {
        // ignore postMessage failure
      }
    }
  }

  return () => {
    window.removeEventListener('message', onWindowMessage);
    for (const port of activePorts) {
      port.close();
    }
    activePorts.clear();
  };
}
