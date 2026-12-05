import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  File as FileIcon,
  FileArchive,
  Globe,
  Link2,
  LogOut,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  extractDriveZipEntry,
  readDriveZipDirectory,
  type DriveZipEntry,
} from '../utils/driveZipExtractor';
import {
  createServerDriveGateway,
  initExternalDriveBridgeHost,
  loadAllowedExternalOrigins,
  normalizeExternalOrigin,
  refreshServerDriveGatewayToken,
  revokeServerDriveGateway,
  saveAllowedExternalOrigins,
  type DriveGatewaySessionInfo,
} from '../utils/externalDriveBridge';
import { formatBytes } from '../utils/format';
import {
  buildDriveStreamSource,
  deleteDriveFile,
  extractDriveFileToDevice,
  getDriveAccessToken,
  getDriveFileMetadata,
  initDriveAuth,
  isGoogleWorkspaceDoc,
  isSafeExternalUrl,
  listDriveFiles,
  parseDriveFileId,
  PREFERRED_DRIVE_EMAIL,
  prepareDriveFileForTransfer,
  renameDriveFile,
  requestSilentDriveToken,
  signInWithGoogleDrive,
  signOutGoogleDrive,
  uploadBlobToGoogleDrive,
  type DriveAuthAccount,
  type DriveFileItem,
  type SaveWritableStreamLike,
} from '../utils/googleDriveAuth';
import { isStudioMedia, sendDriveToVerbatim } from '../utils/verbatimBridge';
import { GoogleSignInButton } from './GoogleSignInButton';

interface GoogleDrivePanelProps {
  onSendFileFromDrive: (file: File) => void;
}

type PendingMutation =
  | { type: 'delete'; file: DriveFileItem }
  | { type: 'rename'; file: DriveFileItem; nextName: string };

function isZipDriveItem(item: DriveFileItem): boolean {
  const name = item.name.toLowerCase();
  const mime = (item.mimeType || '').toLowerCase();
  return (
    name.endsWith('.zip') ||
    mime === 'application/zip' ||
    mime === 'application/x-zip-compressed'
  );
}

function triggerFileDownload(url: string, fileName: string): void {
  if (typeof document === 'undefined') return;
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName || 'extracted-file';
  link.rel = 'noopener noreferrer';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  setTimeout(() => link.remove(), 1500);
}

export function GoogleDrivePanel({ onSendFileFromDrive }: GoogleDrivePanelProps) {
  const [needsAuth, setNeedsAuth] = useState<boolean>(true);
  const [account, setAccount] = useState<DriveAuthAccount | null>(null);
  const [isLoggingIn, setIsLoggingIn] = useState<boolean>(false);
  const [authStatusHint, setAuthStatusHint] = useState<string | null>(null);

  const [files, setFiles] = useState<DriveFileItem[]>([]);
  const [nextPageToken, setNextPageToken] = useState<string | undefined>(undefined);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [loadingList, setLoadingList] = useState<boolean>(false);
  const [driveError, setDriveError] = useState<string | null>(null);
  const [driveSuccess, setDriveSuccess] = useState<string | null>(null);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [activeTransferLabel, setActiveTransferLabel] = useState<string | null>(null);
  const [transferProgress, setTransferProgress] = useState<{ loaded: number; total: number } | null>(
    null
  );

  const [pendingMutation, setPendingMutation] = useState<PendingMutation | null>(null);
  const [mutating, setMutating] = useState<boolean>(false);

  // Extract-from-Drive modal (for Drive URL/ID paste & ZIP inspection)
  const [extractModalOpen, setExtractModalOpen] = useState<boolean>(false);
  const [extractLinkInput, setExtractLinkInput] = useState<string>('');
  const [extractZipItem, setExtractZipItem] = useState<DriveFileItem | null>(null);
  const [zipEntries, setZipEntries] = useState<DriveZipEntry[]>([]);
  const [zipLoading, setZipLoading] = useState<boolean>(false);
  const [zipError, setZipError] = useState<string | null>(null);
  const [zipBusyEntry, setZipBusyEntry] = useState<string | null>(null);

  // External website cross-origin access controls
  const [externalAccessOpen, setExternalAccessOpen] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    const params = new URLSearchParams(window.location.search);
    return params.get('driveBridge') === '1' || params.get('externalBridge') === '1';
  });
  const [allowedOrigins, setAllowedOrigins] = useState<string[]>(() => loadAllowedExternalOrigins());
  const [newOriginInput, setNewOriginInput] = useState<string>('');
  const [pendingOriginRequest, setPendingOriginRequest] = useState<string | null>(null);
  const [gatewaySession, setGatewaySession] = useState<DriveGatewaySessionInfo | null>(null);
  const [gatewayBusy, setGatewayBusy] = useState<boolean>(false);
  const [showGatewaySecret, setShowGatewaySecret] = useState<boolean>(false);
  const [copiedGatewayField, setCopiedGatewayField] = useState<'url' | 'secret' | 'bridge' | 'snippet' | null>(null);

  const studioStop = useRef<(() => void) | null>(null);
  const [studioBusy, setStudioBusy] = useState(false);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const transferAbortRef = useRef<AbortController | null>(null);
  const allowedOriginsRef = useRef<string[]>(allowedOrigins);
  const gatewayRef = useRef<DriveGatewaySessionInfo | null>(gatewaySession);

  useEffect(() => {
    allowedOriginsRef.current = allowedOrigins;
  }, [allowedOrigins]);

  useEffect(() => {
    gatewayRef.current = gatewaySession;
  }, [gatewaySession]);

  useEffect(() => {
    return () => {
      transferAbortRef.current?.abort();
      studioStop.current?.();
      if (gatewayRef.current) {
        void revokeServerDriveGateway(gatewayRef.current.bridgeId, gatewayRef.current.bridgeSecret);
      }
    };
  }, []);

  const supportsFileSystemAccess =
    typeof window !== 'undefined' &&
    'showSaveFilePicker' in window &&
    (() => {
      try {
        return window.self === window.top;
      } catch {
        return false;
      }
    })();

  const loadFiles = useCallback(
    async (query: string, appendPageToken?: string) => {
      const token = getDriveAccessToken();
      if (!token) {
        setNeedsAuth(true);
        return;
      }

      setLoadingList(true);
      setDriveError(null);
      try {
        const res = await listDriveFiles(token, query, appendPageToken);
        setFiles((prev) => (appendPageToken ? [...prev, ...res.files] : res.files));
        setNextPageToken(res.nextPageToken);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to fetch Google Drive files.';
        setDriveError(msg);
        if (!getDriveAccessToken()) {
          setNeedsAuth(true);
        }
      } finally {
        setLoadingList(false);
      }
    },
    []
  );

  // Automatic OAuth 2.0 initialization + silent background renewal sync
  useEffect(() => {
    const unsub = initDriveAuth(
      (authedAccount, freshToken) => {
        setAccount(authedAccount);
        setNeedsAuth(false);
        setAuthStatusHint(
          authedAccount.autoAuthorized
            ? `OAuth 2.0 auto-authorized for ${authedAccount.email || PREFERRED_DRIVE_EMAIL}`
            : null
        );
        if (gatewayRef.current) {
          void refreshServerDriveGatewayToken({
            bridgeId: gatewayRef.current.bridgeId,
            bridgeSecret: gatewayRef.current.bridgeSecret,
            accessToken: freshToken,
          });
        }
        void loadFiles('');
      },
      (firebaseUser) => {
        setAccount(
          firebaseUser
            ? { email: firebaseUser.email, displayName: firebaseUser.displayName }
            : null
        );
        setNeedsAuth(true);
      }
    );
    return unsub;
  }, [loadFiles]);

  // Cross-website postMessage / MessageChannel Drive bridge listener
  useEffect(() => {
    const stopHost = initExternalDriveBridgeHost({
      getAllowedOrigins: () => allowedOriginsRef.current,
      onBridgeActivity: (msg) => setDriveSuccess(msg),
      onUnauthorizedOrigin: (origin) => {
        setPendingOriginRequest(origin);
        setExternalAccessOpen(true);
      },
    });
    return stopHost;
  }, []);

  const handleLogin = async (options?: { selectAccount?: boolean; loginHint?: string }) => {
    setIsLoggingIn(true);
    setDriveError(null);
    setDriveSuccess(null);
    try {
      if (!options?.selectAccount) {
        try {
          const silent = await requestSilentDriveToken(options?.loginHint || PREFERRED_DRIVE_EMAIL);
          setAccount({ email: silent.email || PREFERRED_DRIVE_EMAIL, autoAuthorized: true });
          setNeedsAuth(false);
          setAuthStatusHint(`OAuth 2.0 auto-authorized for ${silent.email || PREFERRED_DRIVE_EMAIL}`);
          await loadFiles(searchQuery);
          return;
        } catch {
          // Fall back to interactive OAuth 2.0 popup once so consent can be granted
        }
      }
      const result = await signInWithGoogleDrive(options);
      setAccount({
        email: result.user.email || PREFERRED_DRIVE_EMAIL,
        displayName: result.user.displayName,
      });
      setNeedsAuth(false);
      setAuthStatusHint(null);
      await loadFiles(searchQuery);
    } catch (err) {
      setDriveError(
        err instanceof Error ? err.message : 'Google Sign-In was cancelled or failed.'
      );
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleLogout = async () => {
    studioStop.current?.();
    studioStop.current = null;
    setStudioBusy(false);
    if (gatewaySession) {
      await revokeServerDriveGateway(gatewaySession.bridgeId, gatewaySession.bridgeSecret);
      setGatewaySession(null);
    }
    await signOutGoogleDrive();
    setAccount(null);
    setFiles([]);
    setSelectedIds(new Set());
    setNextPageToken(undefined);
    setNeedsAuth(true);
    setAuthStatusHint(null);
    setDriveSuccess(null);
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void loadFiles(searchQuery);
  };

  const handleSendToStudio = (item: DriveFileItem) => {
    const accessToken = getDriveAccessToken();
    if (!accessToken) {
      setNeedsAuth(true);
      return;
    }
    studioStop.current?.();
    setDriveError(null);
    setDriveSuccess(null);
    setStudioBusy(true);
    try {
      studioStop.current = sendDriveToVerbatim(
        {
          fileId: item.id,
          accessToken,
          fileName: item.name,
          fileSize: Number(item.size),
          mimeType: item.mimeType,
          lastModified: Date.parse(item.modifiedTime || '') || 0,
        },
        (message) => {
          setDriveSuccess(message);
          if (/saved in|cancelled|closed|expired/i.test(message)) setStudioBusy(false);
        }
      );
    } catch (err) {
      setStudioBusy(false);
      setDriveError(err instanceof Error ? err.message : 'Studio connection failed.');
    }
  };

  const handlePullForTransfer = async (item: DriveFileItem) => {
    const token = getDriveAccessToken();
    if (!token) {
      setNeedsAuth(true);
      return;
    }

    transferAbortRef.current?.abort();
    const controller = new AbortController();
    transferAbortRef.current = controller;

    const isExport = isGoogleWorkspaceDoc(item.mimeType) || !Number(item.size || 0);
    setDriveError(null);
    setDriveSuccess(null);
    if (isExport) {
      setActiveTransferLabel(`Exporting "${item.name}" from Google Drive…`);
      setTransferProgress({ loaded: 0, total: Number(item.size || 0) });
    }

    try {
      const transferFile = await prepareDriveFileForTransfer(
        token,
        item,
        (loaded, total) => {
          if (isExport) {
            setTransferProgress({ loaded, total });
          }
        },
        controller.signal
      );
      transferAbortRef.current = null;
      setActiveTransferLabel(null);
      setTransferProgress(null);
      onSendFileFromDrive(transferFile);
    } catch (err) {
      transferAbortRef.current = null;
      setActiveTransferLabel(null);
      setTransferProgress(null);
      if ((err as Error).name === 'AbortError') return;
      setDriveError(err instanceof Error ? err.message : 'Failed to prepare file from Google Drive.');
      if (!getDriveAccessToken()) setNeedsAuth(true);
    }
  };

  const openZipExtractorModal = async (item: DriveFileItem) => {
    const token = getDriveAccessToken();
    if (!token) {
      setNeedsAuth(true);
      return;
    }
    setExtractZipItem(item);
    setZipEntries([]);
    setZipError(null);
    setZipLoading(true);
    setExtractModalOpen(true);

    try {
      const source = buildDriveStreamSource(token, item);
      const entries = await readDriveZipDirectory(source);
      setZipEntries(entries);
    } catch (err) {
      setZipError(err instanceof Error ? err.message : 'Unable to read ZIP directory from Google Drive.');
    } finally {
      setZipLoading(false);
    }
  };

  const handleExtractZipSingleEntry = async (
    entry: DriveZipEntry,
    action: 'download' | 'transfer'
  ) => {
    if (!extractZipItem) return;
    const token = getDriveAccessToken();
    if (!token) {
      setNeedsAuth(true);
      return;
    }
    setZipBusyEntry(entry.name);
    setZipError(null);
    try {
      const source = buildDriveStreamSource(token, extractZipItem);
      const extracted = await extractDriveZipEntry(source, entry);
      if (action === 'transfer') {
        setExtractModalOpen(false);
        onSendFileFromDrive(extracted);
      } else {
        const blobUrl = URL.createObjectURL(extracted);
        triggerFileDownload(blobUrl, extracted.name);
        setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
        setDriveSuccess(`Extracted "${extracted.name}" from "${extractZipItem.name}".`);
      }
    } catch (err) {
      setZipError(err instanceof Error ? err.message : 'Failed to extract ZIP entry.');
    } finally {
      setZipBusyEntry(null);
    }
  };

  const runDirectExtract = async (item: DriveFileItem): Promise<boolean> => {
    const token = getDriveAccessToken();
    if (!token) {
      setNeedsAuth(true);
      return false;
    }

    const sizeBytes = Number(item.size || 0);
    const isBinary = !isGoogleWorkspaceDoc(item.mimeType) && sizeBytes > 0;
    let writable: SaveWritableStreamLike | null = null;

    if (supportsFileSystemAccess && isBinary) {
      try {
        const picker = (
          window as unknown as {
            showSaveFilePicker: (opts?: { suggestedName?: string }) => Promise<{
              createWritable: () => Promise<SaveWritableStreamLike>;
            }>;
          }
        ).showSaveFilePicker;
        const handle = await picker({ suggestedName: item.name });
        writable = await handle.createWritable();
      } catch (err) {
        if ((err as Error).name === 'AbortError') {
          return false;
        }
        writable = null;
      }
    }

    transferAbortRef.current?.abort();
    const controller = new AbortController();
    transferAbortRef.current = controller;

    setDriveError(null);
    setDriveSuccess(null);
    setActiveTransferLabel(`Extracting "${item.name}" from Google Drive…`);
    setTransferProgress({ loaded: 0, total: sizeBytes });

    try {
      const outcome = await extractDriveFileToDevice(
        token,
        item,
        writable,
        (loaded, total) => setTransferProgress({ loaded, total }),
        controller.signal
      );

      transferAbortRef.current = null;
      setActiveTransferLabel(null);
      setTransferProgress(null);

      if (outcome.kind === 'disk') {
        setDriveSuccess(`Extracted "${outcome.fileName}" directly to your device.`);
      } else if (outcome.kind === 'bridge-url') {
        triggerFileDownload(outcome.downloadUrl, outcome.fileName);
        setDriveSuccess(
          supportsFileSystemAccess
            ? `Started streaming extraction of "${outcome.fileName}" from Google Drive.`
            : `Started streaming "${outcome.fileName}" — for multi-GB files inside preview iframes, open Aetheris in a full browser tab to stream straight to disk.`
        );
      } else {
        const blobUrl = URL.createObjectURL(outcome.file);
        triggerFileDownload(blobUrl, outcome.file.name);
        setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
        setDriveSuccess(`Extracted "${outcome.file.name}" from Google Drive.`);
      }
      return true;
    } catch (err) {
      transferAbortRef.current = null;
      setActiveTransferLabel(null);
      setTransferProgress(null);
      if ((err as Error).name === 'AbortError') return false;
      setDriveError(err instanceof Error ? err.message : 'Failed to extract file from Google Drive.');
      if (!getDriveAccessToken()) setNeedsAuth(true);
      return false;
    }
  };

  const handleExtractRow = async (item: DriveFileItem) => {
    if (isZipDriveItem(item) && Number(item.size || 0) > 0) {
      await openZipExtractorModal(item);
      return;
    }
    await runDirectExtract(item);
  };

  const handleToolbarExtract = async () => {
    const selectedItems = files.filter((f) => selectedIds.has(f.id));
    if (selectedItems.length === 1) {
      await handleExtractRow(selectedItems[0]!);
      return;
    }
    if (selectedItems.length > 1) {
      for (const item of selectedItems) {
        const ok = await runDirectExtract(item);
        if (!ok) break;
      }
      return;
    }
    setExtractZipItem(null);
    setZipEntries([]);
    setZipError(null);
    setExtractModalOpen(true);
  };

  const handleExtractByLinkSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const token = getDriveAccessToken();
    if (!token) {
      setNeedsAuth(true);
      return;
    }
    const fileId = parseDriveFileId(extractLinkInput);
    if (!fileId) {
      setZipError('Paste a valid Google Drive share link or File ID.');
      return;
    }
    setZipError(null);
    setZipLoading(true);
    try {
      const meta = await getDriveFileMetadata(token, fileId);
      setZipLoading(false);
      if (isZipDriveItem(meta) && Number(meta.size || 0) > 0) {
        await openZipExtractorModal(meta);
      } else {
        setExtractModalOpen(false);
        setExtractLinkInput('');
        await runDirectExtract(meta);
      }
    } catch (err) {
      setZipLoading(false);
      setZipError(err instanceof Error ? err.message : 'Unable to locate that file in Google Drive.');
    }
  };

  const handleUploadToDrive = async (file: File | null) => {
    if (!file) return;
    const token = getDriveAccessToken();
    if (!token) {
      setNeedsAuth(true);
      return;
    }

    transferAbortRef.current?.abort();
    const controller = new AbortController();
    transferAbortRef.current = controller;

    setDriveError(null);
    setDriveSuccess(null);
    setActiveTransferLabel(`Uploading "${file.name}" to Google Drive…`);
    setTransferProgress({ loaded: 0, total: file.size });

    try {
      const created = await uploadBlobToGoogleDrive(
        token,
        file.name,
        file.type || 'application/octet-stream',
        file,
        (uploaded, total) => setTransferProgress({ loaded: uploaded, total }),
        controller.signal
      );
      transferAbortRef.current = null;
      setActiveTransferLabel(null);
      setTransferProgress(null);
      setDriveSuccess(`Uploaded "${created.name}" to Google Drive.`);
      await loadFiles(searchQuery);
    } catch (err) {
      transferAbortRef.current = null;
      setActiveTransferLabel(null);
      setTransferProgress(null);
      if ((err as Error).name === 'AbortError') return;
      setDriveError(err instanceof Error ? err.message : 'Failed to upload file to Google Drive.');
      if (!getDriveAccessToken()) setNeedsAuth(true);
    }
  };

  const executeConfirmedMutation = async () => {
    if (!pendingMutation) return;
    const token = getDriveAccessToken();
    if (!token) {
      setPendingMutation(null);
      setNeedsAuth(true);
      return;
    }

    setMutating(true);
    setDriveError(null);
    setDriveSuccess(null);

    try {
      if (pendingMutation.type === 'delete') {
        await deleteDriveFile(token, pendingMutation.file.id);
        setDriveSuccess(`Deleted "${pendingMutation.file.name}" from Google Drive.`);
      } else {
        const updated = await renameDriveFile(
          token,
          pendingMutation.file.id,
          pendingMutation.nextName
        );
        setDriveSuccess(`Renamed to "${updated.name}" in Google Drive.`);
      }
      setPendingMutation(null);
      await loadFiles(searchQuery);
    } catch (err) {
      setDriveError(err instanceof Error ? err.message : 'Google Drive action failed.');
      if (!getDriveAccessToken()) setNeedsAuth(true);
    } finally {
      setMutating(false);
    }
  };

  const handleAddAllowedOrigin = (e: React.FormEvent) => {
    e.preventDefault();
    const norm = normalizeExternalOrigin(newOriginInput);
    if (!norm) {
      setDriveError('Enter a valid external website URL (https://example.com).');
      return;
    }
    setDriveError(null);
    const updated = saveAllowedExternalOrigins([...allowedOrigins, norm]);
    setAllowedOrigins(updated);
    setNewOriginInput('');
    setDriveSuccess(`Authorized external website origin: ${norm}`);
  };

  const handleRemoveAllowedOrigin = (originToRemove: string) => {
    const updated = saveAllowedExternalOrigins(
      allowedOrigins.filter((item) => item !== originToRemove)
    );
    setAllowedOrigins(updated);
  };

  const handleEnableGateway = async () => {
    const token = getDriveAccessToken();
    if (!token) {
      setNeedsAuth(true);
      return;
    }
    setGatewayBusy(true);
    setDriveError(null);
    try {
      if (gatewaySession) {
        await revokeServerDriveGateway(gatewaySession.bridgeId, gatewaySession.bridgeSecret);
      }
      const info = await createServerDriveGateway({
        accessToken: token,
        allowedOrigins,
        ttlSeconds: 3600,
      });
      setGatewaySession(info);
      setShowGatewaySecret(false);
      setDriveSuccess(
        `Cross-website Drive gateway enabled for ${info.ownerEmail}.`
      );
    } catch (err) {
      setDriveError(
        err instanceof Error ? err.message : 'Failed to create cross-website Drive gateway.'
      );
    } finally {
      setGatewayBusy(false);
    }
  };

  const handleRevokeGateway = async () => {
    if (!gatewaySession) return;
    setGatewayBusy(true);
    await revokeServerDriveGateway(gatewaySession.bridgeId, gatewaySession.bridgeSecret);
    setGatewaySession(null);
    setGatewayBusy(false);
    setDriveSuccess('Revoked external website Drive gateway access.');
  };

  const copyGatewayValue = async (
    kind: 'url' | 'secret' | 'bridge' | 'snippet',
    value: string
  ) => {
    await navigator.clipboard.writeText(value);
    setCopiedGatewayField(kind);
    setTimeout(() => setCopiedGatewayField(null), 1800);
  };

  const toggleSelectRow = (fileId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(fileId)) next.delete(fileId);
      else next.add(fileId);
      return next;
    });
  };

  const allSelected = files.length > 0 && files.every((f) => selectedIds.has(f.id));
  const toggleSelectAll = () => {
    if (allSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(files.map((f) => f.id)));
    }
  };

  const pct =
    transferProgress && transferProgress.total > 0
      ? Math.min(100, Math.round((transferProgress.loaded / transferProgress.total) * 100))
      : 0;

  const gatewayFullUrl = useMemo(() => {
    if (!gatewaySession || typeof window === 'undefined') return '';
    return `${window.location.origin}${gatewaySession.gatewayBasePath}`;
  }, [gatewaySession]);

  const bridgePopupUrl = useMemo(() => {
    if (typeof window === 'undefined') return '';
    const primaryOrigin =
      allowedOrigins.find((o) => o !== window.location.origin) || allowedOrigins[0] || '';
    const params = new URLSearchParams({ driveBridge: '1' });
    if (primaryOrigin) params.set('bridgeOrigin', primaryOrigin);
    return `${window.location.origin}/?${params.toString()}`;
  }, [allowedOrigins]);

  const gatewaySnippet = useMemo(() => {
    if (!gatewaySession) return '';
    return `// List & extract files from ${gatewaySession.ownerEmail}'s Google Drive
const res = await fetch('${gatewayFullUrl}/files', {
  headers: { Authorization: 'Bearer ${gatewaySession.bridgeSecret}' }
});
const { files } = await res.json();
// Stream or extract any file by ID (supports HTTP Range & Docs export):
// fetch('${gatewayFullUrl}/files/' + files[0].id + '/extract', { headers: { Authorization: 'Bearer ...' } })`;
  }, [gatewaySession, gatewayFullUrl]);

  return (
    <div className="p-6 sm:p-8">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h3 className="text-lg font-semibold text-slate-900 dark:text-white">
            Google Drive Workspace Bridge
          </h3>
          <p className="mt-0.5 text-sm text-slate-600 dark:text-slate-400">
            Stream files up to 50 GB over P2P, extract files &amp; ZIP contents from Drive, or share Drive access with authorized websites.
          </p>
        </div>

        {!needsAuth && account && (
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="font-mono text-xs text-slate-700 dark:text-slate-300">
              {account.email || account.displayName || PREFERRED_DRIVE_EMAIL}
            </span>
            {authStatusHint && (
              <span className="inline-flex items-center gap-1 rounded-md border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:border-emerald-900/70 dark:bg-emerald-950/50 dark:text-emerald-300">
                <ShieldCheck className="h-3 w-3" />
                <span>OAuth 2.0 auto</span>
              </span>
            )}
            <button
              type="button"
              onClick={() => void handleLogin({ selectAccount: true })}
              disabled={isLoggingIn}
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
            >
              Switch account
            </button>
            <button
              type="button"
              onClick={() => void handleLogout()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
            >
              <LogOut className="h-3.5 w-3.5" />
              <span>Sign out</span>
            </button>
          </div>
        )}
      </div>

      {driveError && (
        <div className="mt-4 flex items-start gap-2.5 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900/70 dark:bg-red-950/50 dark:text-red-200">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{driveError}</span>
        </div>
      )}

      {driveSuccess && (
        <div className="mt-4 flex items-start gap-2.5 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800 dark:border-emerald-900/70 dark:bg-emerald-950/40 dark:text-emerald-200">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{driveSuccess}</span>
        </div>
      )}

      {needsAuth ? (
        <div className="mt-6 rounded-xl border border-slate-200 bg-[#F8FAFC] px-6 py-10 text-center dark:border-slate-800 dark:bg-slate-950/60">
          <p className="text-sm font-semibold text-slate-900 dark:text-white">
            Connect {account?.email || PREFERRED_DRIVE_EMAIL} to Google Drive
          </p>
          <p className="mx-auto mt-1.5 max-w-lg text-xs leading-relaxed text-slate-600 dark:text-slate-400">
            Once connected, OAuth 2.0 refreshes automatically on reload without extra sign-in prompts. Credentials stay strictly in active session memory.
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
            <GoogleSignInButton
              onClick={() => void handleLogin({ loginHint: PREFERRED_DRIVE_EMAIL })}
              disabled={isLoggingIn}
              label={
                isLoggingIn
                  ? 'Connecting…'
                  : `Authorize ${account?.email || PREFERRED_DRIVE_EMAIL}`
              }
            />
            <button
              type="button"
              disabled={isLoggingIn}
              onClick={() => void handleLogin({ selectAccount: true })}
              className="rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
            >
              Use another Google account
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-6 space-y-5">
          {/* Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <form onSubmit={handleSearchSubmit} className="flex min-w-0 flex-1 items-center gap-2">
              <div className="relative min-w-0 flex-1 max-w-md">
                <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400 dark:text-slate-500" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search Google Drive files by name…"
                  className="w-full rounded-lg border border-slate-200 bg-white py-2 pr-3 pl-9 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500 dark:focus:border-blue-500"
                />
              </div>
              <button
                type="submit"
                disabled={loadingList}
                className="rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                Search
              </button>
              <button
                type="button"
                onClick={() => void loadFiles(searchQuery)}
                disabled={loadingList}
                aria-label="Refresh Google Drive list"
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loadingList ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
            </form>

            <div className="flex flex-wrap items-center gap-2">
              {studioBusy && (
                <button
                  type="button"
                  onClick={() => {
                    studioStop.current?.();
                    studioStop.current = null;
                    setStudioBusy(false);
                    setDriveSuccess('Studio transfer stopped.');
                  }}
                  className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                >
                  Cancel Studio transfer
                </button>
              )}
              <button
                type="button"
                disabled={Boolean(activeTransferLabel)}
                onClick={() => void handleToolbarExtract()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
              >
                <Download className="h-3.5 w-3.5" />
                <span>
                  {selectedIds.size > 0
                    ? `Extract Selected (${selectedIds.size})`
                    : 'Extract from Drive'}
                </span>
              </button>
              <div>
                <input
                  ref={uploadInputRef}
                  type="file"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0] ?? null;
                    e.target.value = '';
                    void handleUploadToDrive(file);
                  }}
                />
                <button
                  type="button"
                  disabled={Boolean(activeTransferLabel)}
                  onClick={() => uploadInputRef.current?.click()}
                  className="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-4 py-2 text-xs font-medium text-white hover:bg-blue-800 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer dark:bg-blue-600 dark:hover:bg-blue-500"
                >
                  <Upload className="h-3.5 w-3.5" />
                  <span>Upload File to Drive</span>
                </button>
              </div>
            </div>
          </div>

          {/* Pending external website access prompt */}
          {pendingOriginRequest && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-950 dark:border-amber-900/70 dark:bg-amber-950/40 dark:text-amber-200">
              <span>
                External website <strong className="font-mono">{pendingOriginRequest}</strong> is requesting access to{' '}
                <strong className="font-mono">{account?.email || PREFERRED_DRIVE_EMAIL}</strong>&apos;s Google Drive.
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    const updated = saveAllowedExternalOrigins([...allowedOrigins, pendingOriginRequest]);
                    setAllowedOrigins(updated);
                    setDriveSuccess(`Authorized ${pendingOriginRequest} for Google Drive access.`);
                    setPendingOriginRequest(null);
                  }}
                  className="rounded-md bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 cursor-pointer dark:bg-blue-600 dark:hover:bg-blue-500"
                >
                  Allow Website
                </button>
                <button
                  type="button"
                  onClick={() => setPendingOriginRequest(null)}
                  className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                >
                  Deny
                </button>
              </div>
            </div>
          )}

          {/* Active Drive transfer bar */}
          {activeTransferLabel && transferProgress && (
            <div className="rounded-xl border border-blue-200 bg-blue-50/60 p-4 dark:border-blue-900/70 dark:bg-blue-950/40">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-medium text-slate-900 dark:text-slate-100">
                <span>{activeTransferLabel}</span>
                <div className="flex items-center gap-3">
                  <span className="font-mono tabular-nums">
                    {transferProgress.total > 0
                      ? `${pct}% · ${formatBytes(transferProgress.loaded)} / ${formatBytes(transferProgress.total)}`
                      : formatBytes(transferProgress.loaded)}
                  </span>
                  <button
                    type="button"
                    onClick={() => transferAbortRef.current?.abort()}
                    className="rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    Cancel
                  </button>
                </div>
              </div>
              <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-blue-100 dark:bg-slate-800">
                <div
                  className="h-full bg-blue-700 transition-all duration-150 dark:bg-blue-500"
                  style={{ width: `${transferProgress.total > 0 ? pct : 35}%` }}
                />
              </div>
            </div>
          )}

          {/* File list */}
          {loadingList && files.length === 0 ? (
            <div className="space-y-2.5">
              <div className="h-12 rounded-lg bg-slate-100 dark:bg-slate-800" />
              <div className="h-12 rounded-lg bg-slate-100 dark:bg-slate-800" />
              <div className="h-12 rounded-lg bg-slate-100 dark:bg-slate-800" />
            </div>
          ) : files.length === 0 ? (
            <div className="rounded-xl border border-slate-200 bg-[#F8FAFC] px-6 py-10 text-center dark:border-slate-800 dark:bg-slate-950/60">
              <p className="text-sm font-medium text-slate-900 dark:text-white">
                No matching files found in Google Drive
              </p>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Upload a file directly to Google Drive, clear your search filter, or click Extract from Drive to paste a Drive link.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto border-t border-slate-200 dark:border-slate-800">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-200 text-xs font-medium text-slate-500 dark:border-slate-800 dark:text-slate-400">
                    <th className="w-8 py-3 pr-2">
                      <input
                        type="checkbox"
                        checked={allSelected}
                        onChange={toggleSelectAll}
                        aria-label="Select all Drive files"
                        className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600 focus:ring-blue-500 dark:border-slate-700 dark:bg-slate-900"
                      />
                    </th>
                    <th className="py-3 pr-4">File</th>
                    <th className="px-4 py-3 text-right">Size</th>
                    <th className="px-4 py-3 text-right">Modified</th>
                    <th className="py-3 pl-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                  {files.map((item) => {
                    const sizeBytes = Number(item.size || 0);
                    const isZip = isZipDriveItem(item);
                    const modifiedLabel = item.modifiedTime
                      ? new Date(item.modifiedTime).toLocaleDateString()
                      : '—';
                    return (
                      <tr key={item.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                        <td className="py-3 pr-2">
                          <input
                            type="checkbox"
                            checked={selectedIds.has(item.id)}
                            onChange={() => toggleSelectRow(item.id)}
                            aria-label={`Select ${item.name}`}
                            className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600 focus:ring-blue-500 dark:border-slate-700 dark:bg-slate-900"
                          />
                        </td>
                        <td className="py-3 pr-4">
                          <div className="flex items-center gap-2.5">
                            {isZip ? (
                              <FileArchive className="h-4 w-4 shrink-0 text-blue-600 dark:text-blue-400" />
                            ) : (
                              <FileIcon className="h-4 w-4 shrink-0 text-slate-400 dark:text-slate-500" />
                            )}
                            <div className="min-w-0">
                              <div className="max-w-xs truncate font-medium text-slate-900 sm:max-w-md dark:text-slate-100">
                                {item.name}
                              </div>
                              <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                                {isGoogleWorkspaceDoc(item.mimeType)
                                  ? 'Google Workspace (exports on extract/send)'
                                  : item.mimeType}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap dark:text-slate-300">
                          {sizeBytes > 0 ? formatBytes(sizeBytes) : 'Doc'}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-xs text-slate-500 tabular-nums whitespace-nowrap dark:text-slate-400">
                          {modifiedLabel}
                        </td>
                        <td className="py-3 pl-4 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={Boolean(activeTransferLabel)}
                              onClick={() => void handleExtractRow(item)}
                              className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
                            >
                              {isZip ? (
                                <FileArchive className="h-3 w-3" />
                              ) : (
                                <Download className="h-3 w-3" />
                              )}
                              <span>{isZip ? 'Extract ZIP' : 'Extract'}</span>
                            </button>
                            <button
                              type="button"
                              disabled={Boolean(activeTransferLabel)}
                              onClick={() => void handlePullForTransfer(item)}
                              className="inline-flex items-center gap-1.5 rounded-md bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white"
                            >
                              <Send className="h-3 w-3" />
                              <span>Send with Aetheris</span>
                            </button>
                            {isStudioMedia(item.name, item.mimeType, sizeBytes) && (
                              <button
                                type="button"
                                disabled={studioBusy}
                                onClick={() => handleSendToStudio(item)}
                                className="inline-flex items-center gap-1 rounded-md bg-blue-700 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-blue-800 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer dark:bg-blue-600 dark:hover:bg-blue-500"
                              >
                                <Send className="h-3 w-3" />
                                <span>Send to Verbatim Studio</span>
                              </button>
                            )}
                            {isSafeExternalUrl(item.webViewLink) && (
                              <a
                                href={item.webViewLink}
                                target="_blank"
                                rel="noopener noreferrer"
                                aria-label={`Open ${item.name} in Google Drive`}
                                className="rounded-md border border-slate-200 bg-white p-1.5 text-slate-500 hover:bg-slate-50 hover:text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-400 dark:hover:bg-slate-700 dark:hover:text-white"
                              >
                                <ExternalLink className="h-3.5 w-3.5" />
                              </a>
                            )}
                            <button
                              type="button"
                              onClick={() =>
                                setPendingMutation({
                                  type: 'rename',
                                  file: item,
                                  nextName: item.name,
                                })
                              }
                              aria-label={`Rename ${item.name}`}
                              className="rounded-md border border-slate-200 bg-white p-1.5 text-slate-500 hover:bg-slate-50 hover:text-slate-900 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-400 dark:hover:bg-slate-700 dark:hover:text-white"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setPendingMutation({ type: 'delete', file: item })}
                              aria-label={`Delete ${item.name}`}
                              className="rounded-md border border-slate-200 bg-white p-1.5 text-slate-500 hover:border-red-200 hover:text-red-700 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-400 dark:hover:border-red-800 dark:hover:text-red-400"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>

              {nextPageToken && (
                <div className="pt-4 text-center">
                  <button
                    type="button"
                    disabled={loadingList}
                    onClick={() => void loadFiles(searchQuery, nextPageToken)}
                    className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    {loadingList ? 'Loading…' : 'Load more files'}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Cross-Website Access Controls */}
          <div className="rounded-xl border border-slate-200 bg-[#F8FAFC] dark:border-slate-800 dark:bg-slate-950/60">
            <button
              type="button"
              onClick={() => setExternalAccessOpen((prev) => !prev)}
              className="flex w-full items-center justify-between gap-4 px-5 py-3.5 text-left cursor-pointer"
            >
              <div className="flex items-center gap-2.5">
                <Globe className="h-4 w-4 text-blue-700 dark:text-blue-400" />
                <div>
                  <div className="text-xs font-semibold text-slate-900 dark:text-white">
                    Cross-Website Drive Access ({account?.email || PREFERRED_DRIVE_EMAIL})
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    Authorize external websites to list, stream, and extract files from this Google Drive via CORS Gateway or postMessage Bridge.
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-2">
                {gatewaySession && (
                  <span className="font-mono text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                    Gateway Active
                  </span>
                )}
                {externalAccessOpen ? (
                  <ChevronUp className="h-4 w-4 text-slate-500" />
                ) : (
                  <ChevronDown className="h-4 w-4 text-slate-500" />
                )}
              </div>
            </button>

            {externalAccessOpen && (
              <div className="space-y-4 border-t border-slate-200 px-5 py-4 dark:border-slate-800">
                <div>
                  <p className="text-xs font-medium text-slate-800 dark:text-slate-200">
                    Authorized external website origins
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {allowedOrigins.map((origin) => {
                      const isOwn = typeof window !== 'undefined' && origin === window.location.origin;
                      return (
                        <div
                          key={origin}
                          className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1 font-mono text-[11px] text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                        >
                          <span>{origin}</span>
                          {!isOwn && (
                            <button
                              type="button"
                              aria-label={`Remove ${origin}`}
                              onClick={() => handleRemoveAllowedOrigin(origin)}
                              className="text-slate-400 hover:text-red-600 cursor-pointer dark:hover:text-red-400"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  <form onSubmit={handleAddAllowedOrigin} className="mt-3 flex flex-wrap items-center gap-2">
                    <input
                      type="url"
                      value={newOriginInput}
                      onChange={(e) => setNewOriginInput(e.target.value)}
                      placeholder="https://another-website.com"
                      className="min-w-0 flex-1 max-w-sm rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:placeholder:text-slate-500"
                    />
                    <button
                      type="submit"
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>Add Website</span>
                    </button>
                  </form>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-4 dark:border-slate-800">
                  <div>
                    <p className="text-xs font-medium text-slate-900 dark:text-white">
                      Scoped HTTP Gateway &amp; PostMessage Bridge
                    </p>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      External sites can call the HTTP Gateway directly using a scoped bearer key, or open the Bridge URL over window.postMessage without ever seeing Google OAuth credentials.
                    </p>
                  </div>

                  <div className="flex items-center gap-2">
                    {!gatewaySession ? (
                      <button
                        type="button"
                        disabled={gatewayBusy}
                        onClick={() => void handleEnableGateway()}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-60 cursor-pointer dark:bg-blue-600 dark:hover:bg-blue-500"
                      >
                        <Link2 className="h-3.5 w-3.5" />
                        <span>{gatewayBusy ? 'Provisioning…' : 'Enable Cross-Website Gateway'}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={gatewayBusy}
                        onClick={() => void handleRevokeGateway()}
                        className="rounded-lg border border-red-200 bg-white px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 cursor-pointer dark:border-red-900/70 dark:bg-slate-900 dark:text-red-400 dark:hover:bg-red-950/40"
                      >
                        Revoke Gateway
                      </button>
                    )}
                  </div>
                </div>

                {bridgePopupUrl && (
                  <div className="rounded-lg border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-900">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[11px] font-medium text-slate-700 dark:text-slate-300">
                        Cross-Website Window Bridge URL (zero-credential MessagePort)
                      </span>
                      <button
                        type="button"
                        onClick={() => void copyGatewayValue('bridge', bridgePopupUrl)}
                        className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                      >
                        {copiedGatewayField === 'bridge' ? (
                          <Check className="h-3 w-3 text-emerald-600" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        <span>{copiedGatewayField === 'bridge' ? 'Copied' : 'Copy Bridge URL'}</span>
                      </button>
                    </div>
                    <p className="mt-1.5 truncate font-mono text-[11px] text-slate-600 dark:text-slate-400">
                      {bridgePopupUrl}
                    </p>
                  </div>
                )}

                {gatewaySession && (
                  <div className="space-y-3 rounded-lg border border-emerald-200 bg-white p-4 dark:border-emerald-900/60 dark:bg-slate-900">
                    {typeof window !== 'undefined' && window.location.hostname.startsWith('ais-dev-') && (
                      <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
                        You are on a private development preview URL. External websites calling the HTTP Gateway directly should point to your Shared/published App URL, or use the Window Bridge URL above.
                      </p>
                    )}
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div>
                        <span className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
                          HTTP Gateway Endpoint
                        </span>
                        <div className="mt-1 flex items-center gap-1.5">
                          <input
                            type="text"
                            readOnly
                            value={gatewayFullUrl}
                            className="w-full rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-mono text-[11px] text-slate-800 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
                          />
                          <button
                            type="button"
                            onClick={() => void copyGatewayValue('url', gatewayFullUrl)}
                            className="rounded-md border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                            aria-label="Copy Gateway URL"
                          >
                            {copiedGatewayField === 'url' ? (
                              <Check className="h-3.5 w-3.5 text-emerald-600" />
                            ) : (
                              <Copy className="h-3.5 w-3.5" />
                            )}
                          </button>
                        </div>
                      </div>

                      <div>
                        <span className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
                          Scoped Bearer Key (1 hr RAM-only)
                        </span>
                        <div className="mt-1 flex items-center gap-1.5">
                          <input
                            type={showGatewaySecret ? 'text' : 'password'}
                            readOnly
                            value={gatewaySession.bridgeSecret}
                            className="w-full rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-mono text-[11px] text-slate-800 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
                          />
                          <button
                            type="button"
                            onClick={() => setShowGatewaySecret((prev) => !prev)}
                            className="rounded-md border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                            aria-label={showGatewaySecret ? 'Hide bearer key' : 'Show bearer key'}
                          >
                            {showGatewaySecret ? (
                              <EyeOff className="h-3.5 w-3.5" />
                            ) : (
                              <Eye className="h-3.5 w-3.5" />
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              void copyGatewayValue('secret', gatewaySession.bridgeSecret)
                            }
                            className="rounded-md border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                            aria-label="Copy Bearer Key"
                          >
                            {copiedGatewayField === 'secret' ? (
                              <Check className="h-3.5 w-3.5 text-emerald-600" />
                            ) : (
                              <Copy className="h-3.5 w-3.5" />
                            )}
                          </button>
                        </div>
                      </div>
                    </div>

                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
                          External Website Fetch Snippet
                        </span>
                        <button
                          type="button"
                          onClick={() => void copyGatewayValue('snippet', gatewaySnippet)}
                          className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-700 hover:underline cursor-pointer dark:text-blue-400"
                        >
                          {copiedGatewayField === 'snippet' ? (
                            <Check className="h-3 w-3" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                          <span>{copiedGatewayField === 'snippet' ? 'Copied' : 'Copy snippet'}</span>
                        </button>
                      </div>
                      <pre className="mt-1 overflow-x-auto rounded-md border border-slate-200 bg-slate-50 p-2.5 font-mono text-[11px] leading-relaxed text-slate-700 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-300">
                        {gatewaySnippet}
                      </pre>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Extract FROM Google Drive & Selective ZIP Archive Extractor Modal */}
      {extractModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 px-4 py-6 dark:bg-slate-950/80"
        >
          <div className="flex max-h-[85vh] w-full max-w-2xl flex-col rounded-xl border border-slate-200 bg-white shadow-xl dark:border-slate-800 dark:bg-slate-900">
            <div className="flex items-center justify-between gap-4 border-b border-slate-200 px-6 py-4 dark:border-slate-800">
              <div>
                <h4 className="text-base font-semibold text-slate-900 dark:text-white">
                  {extractZipItem
                    ? `Extract from ZIP: ${extractZipItem.name}`
                    : 'Extract from Google Drive'}
                </h4>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                  {extractZipItem
                    ? 'Reads only the archive index via HTTP Range requests — download or send individual files instantly.'
                    : 'Paste a Google Drive link or File ID to extract directly to your device or inspect ZIP contents.'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setExtractModalOpen(false)}
                aria-label="Close extract dialog"
                className="rounded-lg border border-slate-200 bg-white p-1.5 text-slate-500 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto px-6 py-5 space-y-4">
              {!extractZipItem && (
                <form onSubmit={(e) => void handleExtractByLinkSubmit(e)} className="space-y-3">
                  <label
                    htmlFor="drive-extract-input"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300"
                  >
                    Google Drive share URL or File ID
                  </label>
                  <div className="flex flex-wrap gap-2">
                    <input
                      id="drive-extract-input"
                      type="text"
                      value={extractLinkInput}
                      onChange={(e) => setExtractLinkInput(e.target.value)}
                      placeholder="https://drive.google.com/file/d/... or File ID"
                      className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500"
                    />
                    <button
                      type="submit"
                      disabled={zipLoading}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-blue-700 px-4 py-2 text-xs font-medium text-white hover:bg-blue-800 disabled:opacity-60 cursor-pointer dark:bg-blue-600 dark:hover:bg-blue-500"
                    >
                      <Download className="h-3.5 w-3.5" />
                      <span>{zipLoading ? 'Inspecting…' : 'Extract'}</span>
                    </button>
                  </div>
                </form>
              )}

              {zipError && (
                <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800 dark:border-red-900/70 dark:bg-red-950/50 dark:text-red-200">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{zipError}</span>
                </div>
              )}

              {zipLoading && (
                <div className="space-y-2 py-4">
                  <div className="h-10 rounded-lg bg-slate-100 dark:bg-slate-800" />
                  <div className="h-10 rounded-lg bg-slate-100 dark:bg-slate-800" />
                  <div className="h-10 rounded-lg bg-slate-100 dark:bg-slate-800" />
                </div>
              )}

              {extractZipItem &&
                !zipLoading &&
                !zipError &&
                zipEntries.filter((e) => !e.isDirectory).length === 0 && (
                  <div className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-6 text-center dark:border-slate-800 dark:bg-slate-950/60">
                    <p className="text-xs text-slate-600 dark:text-slate-400">
                      No extractable file entries found in this archive index.
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        const target = extractZipItem;
                        setExtractModalOpen(false);
                        void runDirectExtract(target);
                      }}
                      className="mt-3 inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                    >
                      <Download className="h-3.5 w-3.5" />
                      <span>Extract Full Archive (.zip)</span>
                    </button>
                  </div>
                )}

              {extractZipItem && !zipLoading && zipEntries.length > 0 && (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono text-xs text-slate-600 dark:text-slate-400">
                      {zipEntries.filter((e) => !e.isDirectory).length} files inside archive ·{' '}
                      {formatBytes(Number(extractZipItem.size || 0))}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        const target = extractZipItem;
                        setExtractModalOpen(false);
                        void runDirectExtract(target);
                      }}
                      className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                    >
                      <Download className="h-3.5 w-3.5" />
                      <span>Extract Full Archive (.zip)</span>
                    </button>
                  </div>

                  <div className="divide-y divide-slate-200 rounded-lg border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
                    {zipEntries
                      .filter((entry) => !entry.isDirectory)
                      .map((entry) => {
                        const busy = zipBusyEntry === entry.name;
                        return (
                          <div
                            key={`${entry.localHeaderOffset}-${entry.name}`}
                            className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-xs"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="truncate font-medium text-slate-900 dark:text-slate-100">
                                {entry.name}
                              </div>
                              <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                                {formatBytes(entry.uncompressedSize)} ·{' '}
                                {entry.compressionMethod === 0 ? 'Stored' : `Method ${entry.compressionMethod}`}
                              </div>
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              <button
                                type="button"
                                disabled={Boolean(zipBusyEntry)}
                                onClick={() => void handleExtractZipSingleEntry(entry, 'download')}
                                className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
                              >
                                <Download className="h-3 w-3" />
                                <span>{busy ? 'Extracting…' : 'Extract'}</span>
                              </button>
                              <button
                                type="button"
                                disabled={Boolean(zipBusyEntry)}
                                onClick={() => void handleExtractZipSingleEntry(entry, 'transfer')}
                                className="inline-flex items-center gap-1 rounded-md bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white"
                              >
                                <Send className="h-3 w-3" />
                                <span>Send</span>
                              </button>
                            </div>
                          </div>
                        );
                      })}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Mandatory User Confirmation Dialog for Drive Mutations / Deletions */}
      {pendingMutation && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 px-4 dark:bg-slate-950/75"
        >
          <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-lg dark:border-slate-800 dark:bg-slate-900">
            <h4 className="text-base font-semibold text-slate-900 dark:text-white">
              {pendingMutation.type === 'delete'
                ? 'Delete file from Google Drive?'
                : 'Rename file in Google Drive?'}
            </h4>
            <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
              {pendingMutation.type === 'delete'
                ? `Are you sure you want to delete "${pendingMutation.file.name}" from your Google Drive? This action cannot be undone.`
                : `Confirm updating the file name of "${pendingMutation.file.name}" in your Google Drive:`}
            </p>

            {pendingMutation.type === 'rename' && (
              <input
                type="text"
                value={pendingMutation.nextName}
                onChange={(e) =>
                  setPendingMutation({ ...pendingMutation, nextName: e.target.value })
                }
                className="mt-3 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:focus:border-blue-500"
              />
            )}

            <div className="mt-5 flex items-center justify-end gap-2.5">
              <button
                type="button"
                disabled={mutating}
                onClick={() => setPendingMutation(null)}
                className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={mutating}
                onClick={() => void executeConfirmedMutation()}
                className={`rounded-lg px-4 py-2 text-xs font-medium text-white whitespace-nowrap cursor-pointer disabled:opacity-60 ${
                  pendingMutation.type === 'delete'
                    ? 'bg-red-700 hover:bg-red-800 dark:bg-red-600 dark:hover:bg-red-500'
                    : 'bg-blue-700 hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500'
                }`}
              >
                {mutating
                  ? 'Applying…'
                  : pendingMutation.type === 'delete'
                    ? 'Confirm Delete'
                    : 'Confirm Rename'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
