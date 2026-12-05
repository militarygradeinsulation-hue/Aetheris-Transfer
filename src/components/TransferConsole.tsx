import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  File as FileIcon,
  FolderUp,
  HardDrive,
  Lock,
  Pause,
  Play,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Upload,
} from 'lucide-react';
import QRCode from 'qrcode';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  FileManifest,
  LaneMetrics,
  TransferMode,
  TransferStatus,
  VaultSessionSummary,
} from '../types/transfer';
import {
  arrayBufferToBase64Url,
  computeFileFingerprint,
  generateEncryptionKey,
  normalizeKeyString,
} from '../utils/crypto';
import { formatBytes, formatCountdown, formatDuration } from '../utils/format';
import {
  getDriveAccessToken,
  getDriveStreamSource,
  isSafeExternalUrl,
  signInWithGoogleDrive,
  uploadBlobToGoogleDrive,
  type DriveFileItem,
} from '../utils/googleDriveAuth';
import { clearSessionStorage, forgetLibraryEntry, listLibrary, type LibraryEntry } from '../utils/idb';
import {
  createDriveBridgeSession,
  downloadFileFromVault,
  uploadFileToVault,
  type SaveFileHandleLike,
} from '../utils/vaultClient';
import {
  P2PReceiverEngine,
  P2PSenderEngine,
  type ActiveTransport,
  type SaveFileWritable,
} from '../utils/webrtcEngine';
import { GoogleDrivePanel } from './GoogleDrivePanel';

const MAX_FILE_BYTES = 50 * 1024 * 1024 * 1024; // 50 GB

type ConsoleTab = 'send' | 'receive' | 'vault' | 'drive';
type ChunkSetting = number | 'auto';

// Huge files: grow the chunk (power of two, max 16 MB) so the count stays under
// 100k. The server caps a session at 200k chunks.
function capChunkCount(chunk: number, fileSize: number): number {
  let c = chunk;
  while (fileSize / c > 100_000 && c < 16 * 1024 * 1024) c *= 2;
  return c;
}

function resolveChunkSize(setting: ChunkSetting, fileSize: number, mode: TransferMode): number {
  return capChunkCount(baseChunkSize(setting, fileSize, mode), fileSize);
}

function baseChunkSize(setting: ChunkSetting, fileSize: number, mode: TransferMode): number {
  if (typeof setting === 'number') return setting;
  if (mode === 'vault') {
    if (fileSize > 1024 * 1024 * 1024) return 16 * 1024 * 1024;
    if (fileSize > 256 * 1024 * 1024) return 8 * 1024 * 1024;
    if (fileSize > 64 * 1024 * 1024) return 4 * 1024 * 1024;
    return 1048576;
  }
  if (fileSize > 1024 * 1024 * 1024) return 8 * 1024 * 1024;
  if (fileSize > 64 * 1024 * 1024) return 4 * 1024 * 1024;
  return 524288;
}

function generateSessionId(): string {
  const arr = new Uint8Array(4);
  crypto.getRandomValues(arr);
  const hex = Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
  return `aeth-${hex}`;
}

const LOCAL_KEYS_STORAGE = 'aetheris-local-session-keys';

function saveLocalSessionKey(sessionId: string, key: string | null | undefined): void {
  const cleaned = normalizeKeyString(key);
  if (!sessionId || !cleaned || typeof localStorage === 'undefined') return;
  try {
    const raw = localStorage.getItem(LOCAL_KEYS_STORAGE);
    const map: Record<string, string> = raw ? JSON.parse(raw) : {};
    map[sessionId] = cleaned;
    const entries = Object.entries(map);
    const trimmed = entries.length > 30 ? Object.fromEntries(entries.slice(-30)) : map;
    localStorage.setItem(LOCAL_KEYS_STORAGE, JSON.stringify(trimmed));
  } catch {
    // ignore storage errors
  }
}

function getLocalSessionKey(sessionId: string): string | null {
  if (!sessionId || typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(LOCAL_KEYS_STORAGE);
    if (!raw) return null;
    const map = JSON.parse(raw) as Record<string, string>;
    return normalizeKeyString(map[sessionId]);
  } catch {
    return null;
  }
}

function parseReceiveInput(raw: string): { sessionId: string; key: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { sessionId: '', key: null };
  try {
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      const url = new URL(trimmed);
      const sessionId = url.searchParams.get('receive') || '';
      const hash = url.hash.startsWith('#') ? url.hash.slice(1) : url.hash;
      const hashParams = new URLSearchParams(hash);
      return { sessionId, key: normalizeKeyString(hashParams.get('key')) };
    }
  } catch {
    // Fallback to raw ID parsing
  }
  const [idPart, hashPart] = trimmed.split('#');
  const cleanId = idPart.replace(/^.*receive=/, '').trim();
  let key: string | null = null;
  if (hashPart) {
    const hp = new URLSearchParams(hashPart);
    key = normalizeKeyString(hp.get('key') ?? hashPart);
  }
  return { sessionId: cleanId, key };
}

function triggerBrowserDownload(url: string, fileName: string): void {
  if (typeof document === 'undefined') return;
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName || 'aetheris-download';
    link.rel = 'noopener noreferrer';
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    setTimeout(() => link.remove(), 1500);
  } catch {
    // User can still click the visible Download button
  }
}

interface TransferConsoleProps {
  requestedTab?: ConsoleTab;
  onTabChange?: (tab: ConsoleTab) => void;
}

export function TransferConsole({ requestedTab, onTabChange }: TransferConsoleProps) {
  const [activeTab, setActiveTab] = useState<ConsoleTab>('send');

  // --- Send State ---
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [mode, setMode] = useState<TransferMode>('p2p');
  const [parallelLanes, setParallelLanes] = useState<number>(8);
  const [chunkSetting, setChunkSetting] = useState<ChunkSetting>('auto');
  const [e2eeEnabled, setE2eeEnabled] = useState<boolean>(true);
  const [ttlSeconds, setTtlSeconds] = useState<number>(3600);
  const [burnAfterDownload, setBurnAfterDownload] = useState<boolean>(false);
  const [vaultCapacity, setVaultCapacity] = useState<{
    freeBytes: number;
    totalBytes: number;
    usableBytes: number;
  } | null>(null);

  const [sendStatus, setSendStatus] = useState<TransferStatus>('idle');
  const [sendDetail, setSendDetail] = useState<string>('');
  const [sendError, setSendError] = useState<string | null>(null);
  const [sendManifest, setSendManifest] = useState<FileManifest | null>(null);
  const [shareUrl, setShareUrl] = useState<string>('');
  const [shareKey, setShareKey] = useState<string | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedKey, setCopiedKey] = useState(false);
  const [sendTransport, setSendTransport] = useState<ActiveTransport>('webrtc');
  const [sendSignaling, setSendSignaling] = useState<'websocket' | 'https-sse' | null>(null);

  const [sendProgress, setSendProgress] = useState({
    completedChunks: 0,
    totalChunks: 0,
    bytesTransferred: 0,
    totalBytes: 0,
    throughputMbps: 0,
    etaSeconds: 0,
    lanes: [] as LaneMetrics[],
    verifiedChunks: 0,
    retriedChunks: 0,
  });

  const senderEngineRef = useRef<P2PSenderEngine | null>(null);
  const vaultUploadAbortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // --- Receive State ---
  const [receiveInput, setReceiveInput] = useState<string>('');
  const [baseVersionFile, setBaseVersionFile] = useState<File | null>(null);
  const [savedCopies, setSavedCopies] = useState<LibraryEntry[]>([]);
  const refreshSavedCopies = useCallback(() => {
    listLibrary().then(setSavedCopies).catch(() => setSavedCopies([]));
  }, []);
  useEffect(() => {
    refreshSavedCopies();
  }, [refreshSavedCopies]);
  const forgetSavedCopy = async (fileName: string) => {
    await forgetLibraryEntry(fileName).catch(() => {});
    refreshSavedCopies();
  };
  const [receiveKey, setReceiveKey] = useState<string | null>(null);
  const [needsKeyUnlock, setNeedsKeyUnlock] = useState<boolean>(false);
  const [receiveMode, setReceiveMode] = useState<TransferMode>('p2p');
  const [receiveStatus, setReceiveStatus] = useState<TransferStatus>('idle');
  const [receiveDetail, setReceiveDetail] = useState<string>('');
  const [receiveError, setReceiveError] = useState<string | null>(null);
  const [receiveManifest, setReceiveManifest] = useState<FileManifest | null>(null);
  const [receivedBlobUrl, setReceivedBlobUrl] = useState<string | null>(null);
  const [receivedBlob, setReceivedBlob] = useState<Blob | null>(null);
  const [confirmSaveToDrive, setConfirmSaveToDrive] = useState<boolean>(false);
  const [driveSaving, setDriveSaving] = useState<boolean>(false);
  const [driveSaveProgress, setDriveSaveProgress] = useState<{ uploaded: number; total: number } | null>(
    null
  );
  const [driveSaveError, setDriveSaveError] = useState<string | null>(null);
  const [driveSavedItem, setDriveSavedItem] = useState<DriveFileItem | null>(null);
  const [savedToDisk, setSavedToDisk] = useState<boolean>(false);
  const [directDownloadUrl, setDirectDownloadUrl] = useState<string | null>(null);
  const [streamDirectToDisk, setStreamDirectToDisk] = useState<boolean>(false);
  const [previewMediaUrl, setPreviewMediaUrl] = useState<string | null>(null);
  const [previewChunkCount, setPreviewChunkCount] = useState<number>(0);
  const [receiveTransport, setReceiveTransport] = useState<ActiveTransport>('webrtc');
  const [receiveSignaling, setReceiveSignaling] = useState<'websocket' | 'https-sse' | null>(null);

  const [receiveProgress, setReceiveProgress] = useState({
    completedChunks: 0,
    totalChunks: 0,
    bytesTransferred: 0,
    totalBytes: 0,
    throughputMbps: 0,
    etaSeconds: 0,
    lanes: [] as LaneMetrics[],
    verifiedChunks: 0,
    retriedChunks: 0,
  });

  const receiverEngineRef = useRef<P2PReceiverEngine | null>(null);
  const vaultDownloadAbortRef = useRef<AbortController | null>(null);
  const latestReceiveNameRef = useRef<string>('aetheris-download');

  // --- Vault Listing State ---
  const [vaultSessions, setVaultSessions] = useState<VaultSessionSummary[]>([]);
  const [vaultLoading, setVaultLoading] = useState<boolean>(false);
  const [nowTick, setNowTick] = useState<number>(() => Date.now());

  useEffect(() => {
    if (requestedTab) {
      setActiveTab(requestedTab);
    }
  }, [requestedTab]);

  const switchTab = (tab: ConsoleTab) => {
    setActiveTab(tab);
    onTabChange?.(tab);
  };

  // Detect ?receive=... or ?driveBridge=1 on initial page load and automatically connect
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (
      params.get('driveBridge') === '1' ||
      params.get('externalBridge') === '1' ||
      params.get('tab') === 'drive'
    ) {
      setActiveTab('drive');
      onTabChange?.('drive');
    }
    const rxId = params.get('receive');
    if (rxId) {
      const hash = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : window.location.hash;
      const hashParams = new URLSearchParams(hash);
      const fragmentKey = normalizeKeyString(hashParams.get('key'));
      const key = fragmentKey || getLocalSessionKey(rxId);
      if (fragmentKey) {
        saveLocalSessionKey(rxId, fragmentKey);
      }
      setReceiveInput(key ? `${rxId}#key=${key}` : rxId);
      setReceiveKey(key);
      setActiveTab('receive');

      fetch(`/api/vault/sessions/${encodeURIComponent(rxId)}`)
        .then((res) => {
          const detectedMode: TransferMode = res.ok ? 'vault' : 'p2p';
          setReceiveMode(detectedMode);
          void startReceiving(detectedMode, rxId, key, false, true);
        })
        .catch(() => {
          setReceiveMode('p2p');
          void startReceiving('p2p', rxId, key, false, true);
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const fetchVaultSessions = useCallback(async () => {
    setVaultLoading(true);
    try {
      const res = await fetch('/api/vault/sessions');
      if (res.ok) {
        const data = await res.json();
        setVaultSessions(Array.isArray(data.sessions) ? data.sessions : []);
      }
    } catch {
      // ignore transient error
    } finally {
      setVaultLoading(false);
    }
  }, []);

  const fetchVaultCapacity = useCallback(async () => {
    try {
      const res = await fetch('/api/vault/capacity');
      if (res.ok) {
        const cap = await res.json();
        if (typeof cap.freeBytes === 'number') {
          setVaultCapacity({
            freeBytes: cap.freeBytes,
            totalBytes: Number(cap.totalBytes || 0),
            usableBytes: Number(cap.usableBytes || 0),
          });
        }
      }
    } catch {
      // ignore transient error
    }
  }, []);

  useEffect(() => {
    void fetchVaultCapacity();
  }, [fetchVaultCapacity]);

  useEffect(() => {
    if (activeTab !== 'vault') return;
    void fetchVaultSessions();
    void fetchVaultCapacity();
    const timer = setInterval(() => setNowTick(Date.now()), 1000);
    const poller = setInterval(() => void fetchVaultSessions(), 10000);
    return () => {
      clearInterval(timer);
      clearInterval(poller);
    };
  }, [activeTab, fetchVaultSessions, fetchVaultCapacity]);

  // Cleanup engines on unmount
  useEffect(() => {
    return () => {
      senderEngineRef.current?.destroy();
      receiverEngineRef.current?.destroy();
      vaultUploadAbortRef.current?.abort();
      vaultDownloadAbortRef.current?.abort();
    };
  }, []);

  const handleSelectFile = (file: File | null) => {
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) {
      setSendError('File exceeds the 50 GB single-file specification limit.');
      return;
    }
    if (file.size === 0) {
      setSendError('Empty 0-byte files cannot be chunked.');
      return;
    }
    setSendError(null);
    setSelectedFile(file);
  };

  const resetSender = () => {
    senderEngineRef.current?.destroy();
    senderEngineRef.current = null;
    vaultUploadAbortRef.current?.abort();
    vaultUploadAbortRef.current = null;
    setSendStatus('idle');
    setSendDetail('');
    setSendError(null);
    setSendManifest(null);
    setShareUrl('');
    setShareKey(null);
    setQrDataUrl('');
    setSendProgress({
      completedChunks: 0,
      totalChunks: 0,
      bytesTransferred: 0,
      totalBytes: 0,
      throughputMbps: 0,
      etaSeconds: 0,
      lanes: [],
      verifiedChunks: 0,
      retriedChunks: 0,
    });
  };

  const activeChunkSize = useMemo(
    () => resolveChunkSize(chunkSetting, selectedFile?.size ?? 0, mode),
    [chunkSetting, selectedFile, mode]
  );

  const selectedDriveSource = useMemo(
    () => getDriveStreamSource(selectedFile),
    [selectedFile]
  );

  const vaultExceedsCapacity = Boolean(
    mode === 'vault' &&
      selectedFile &&
      !selectedDriveSource &&
      vaultCapacity &&
      vaultCapacity.freeBytes > 0 &&
      selectedFile.size > vaultCapacity.usableBytes
  );

  const startSending = async () => {
    if (!selectedFile) return;
    resetSender();
    setSendStatus('preparing');
    setSendDetail(
      mode === 'vault' && selectedDriveSource
        ? 'Creating instant Google Drive Cloud Bridge link'
        : 'Computing file fingerprint and preparing segments'
    );

    try {
      const sessionId = generateSessionId();
      const effectiveChunkSize = resolveChunkSize(chunkSetting, selectedFile.size, mode);
      const { digest } = await computeFileFingerprint(selectedFile);
      const totalChunks = Math.max(1, Math.ceil(selectedFile.size / effectiveChunkSize));
      const isDriveBridge = mode === 'vault' && Boolean(selectedDriveSource);
      const useEncrypted = isDriveBridge ? false : e2eeEnabled;

      let encKey: CryptoKey | null = null;
      let exportedKey: string | null = null;
      let ivPrefix: Uint8Array | null = null;
      let ivBase: string | undefined;

      if (useEncrypted) {
        const generated = await generateEncryptionKey();
        encKey = generated.key;
        exportedKey = generated.exported;
        ivPrefix = crypto.getRandomValues(new Uint8Array(8));
        ivBase = arrayBufferToBase64Url(ivPrefix);
      }

      const manifest: FileManifest = {
        sessionId,
        fileName: selectedFile.name,
        fileSize: selectedFile.size,
        mimeType: selectedFile.type || 'application/octet-stream',
        chunkSize: effectiveChunkSize,
        totalChunks,
        fileHash: digest,
        encrypted: useEncrypted,
        ivBase,
        parallelLanes,
        createdAt: Date.now(),
      };

      setSendManifest(manifest);
      setShareKey(exportedKey);
      if (exportedKey) {
        saveLocalSessionKey(sessionId, exportedKey);
      }
      const link = `${window.location.origin}/?receive=${sessionId}${exportedKey ? `#key=${exportedKey}` : ''}`;
      setShareUrl(link);

      const qr = await QRCode.toDataURL(link, {
        margin: 1,
        width: 220,
        color: { dark: '#0F172A', light: '#FFFFFF' },
      });
      setQrDataUrl(qr);

      setSendProgress({
        completedChunks: 0,
        totalChunks,
        bytesTransferred: 0,
        totalBytes: selectedFile.size,
        throughputMbps: 0,
        etaSeconds: 0,
        lanes: Array.from({ length: parallelLanes }, (_, i) => ({
          laneId: i,
          bytesTransferred: 0,
          activeChunk: null,
          throughputMbps: 0,
        })),
        verifiedChunks: 0,
        retriedChunks: 0,
      });

      if (mode === 'p2p') {
        setSendTransport('webrtc');
        setSendSignaling(null);
        const engine = new P2PSenderEngine(
          selectedFile,
          manifest,
          encKey,
          ivPrefix,
          {
            onStatus: (status, detail) => {
              setSendStatus(status);
              if (detail) setSendDetail(detail);
            },
            onTransportChange: (t) => setSendTransport(t),
            onSignalingChange: (ch) => setSendSignaling(ch),
            onProgress: (info) => setSendProgress(info),
            onError: (msg) => {
              setSendError(msg);
              setSendStatus('error');
            },
          },
          exportedKey
        );
        senderEngineRef.current = engine;
        engine.start();
      } else if (selectedDriveSource) {
        const token = getDriveAccessToken() || selectedDriveSource.accessToken;
        if (!token) {
          throw new Error('Google Drive session expired. Please reconnect in the Google Drive tab.');
        }
        await createDriveBridgeSession({
          sessionId,
          fileId: selectedDriveSource.fileId,
          accessToken: token,
          fileName: selectedFile.name,
          fileSize: selectedFile.size,
          mimeType: selectedFile.type || 'application/octet-stream',
          chunkSize: effectiveChunkSize,
          fileHash: digest,
          ttlSeconds,
          burnAfterDownload,
        });

        setSendProgress((prev) => ({
          ...prev,
          completedChunks: totalChunks,
          bytesTransferred: selectedFile.size,
          verifiedChunks: totalChunks,
          etaSeconds: 0,
        }));
        setSendStatus('completed');
        setSendDetail(
          'Instant Drive Cloud Bridge ready (0s upload, 0 GB server disk) — share link works immediately'
        );
        void fetchVaultSessions();
      } else {
        const controller = new AbortController();
        vaultUploadAbortRef.current = controller;
        setSendStatus('transferring');
        setSendDetail(
          `Streaming ${parallelLanes} parallel lanes — recipient can start downloading immediately`
        );

        await uploadFileToVault({
          sessionId,
          file: selectedFile,
          chunkSize: effectiveChunkSize,
          parallelLanes,
          fileHash: digest,
          encrypted: useEncrypted,
          encryptionKey: encKey,
          exportedKey,
          ivPrefix,
          ivBase,
          ttlSeconds,
          burnAfterDownload,
          signal: controller.signal,
          onProgress: (info) => {
            setSendProgress({
              ...info,
              verifiedChunks: info.completedChunks,
              retriedChunks: 0,
            });
          },
        });

        setSendStatus('completed');
        setSendDetail('Stored in temporary vault — link ready for offline recipient');
        void fetchVaultSessions();
      }
    } catch (err) {
      if ((err as Error).name === 'AbortError') return;
      setSendError(err instanceof Error ? err.message : 'Failed to start transfer.');
      setSendStatus('error');
    }
  };

  const resetReceiver = () => {
    receiverEngineRef.current?.destroy();
    receiverEngineRef.current = null;
    vaultDownloadAbortRef.current?.abort();
    vaultDownloadAbortRef.current = null;
    if (receivedBlobUrl && receivedBlobUrl.startsWith('blob:')) URL.revokeObjectURL(receivedBlobUrl);
    if (previewMediaUrl && previewMediaUrl.startsWith('blob:')) URL.revokeObjectURL(previewMediaUrl);
    setReceivedBlobUrl(null);
    setReceivedBlob(null);
    setDirectDownloadUrl(null);
    setConfirmSaveToDrive(false);
    setDriveSaving(false);
    setDriveSaveProgress(null);
    setDriveSaveError(null);
    setDriveSavedItem(null);
    setSavedToDisk(false);
    setPreviewMediaUrl(null);
    setPreviewChunkCount(0);
    setReceiveStatus('idle');
    setReceiveDetail('');
    setReceiveError(null);
    setNeedsKeyUnlock(false);
    setReceiveManifest(null);
    setReceiveProgress({
      completedChunks: 0,
      totalChunks: 0,
      bytesTransferred: 0,
      totalBytes: 0,
      throughputMbps: 0,
      etaSeconds: 0,
      lanes: [],
      verifiedChunks: 0,
      retriedChunks: 0,
    });
  };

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

  const startReceiving = async (
    overrideMode?: TransferMode,
    overrideSid?: string,
    overrideKey?: string | null,
    promptForDiskSave = false,
    autoDownload = false
  ) => {
    const parsed = parseReceiveInput(overrideSid ?? receiveInput);
    const sid = parsed.sessionId;
    const key =
      overrideKey !== undefined
        ? normalizeKeyString(overrideKey)
        : parsed.key || normalizeKeyString(receiveKey) || getLocalSessionKey(sid);

    if (!sid || !/^[a-zA-Z0-9_-]{6,48}$/.test(sid)) {
      setReceiveError('Enter a valid Aetheris transfer ID or share link.');
      return;
    }

    if (key) {
      saveLocalSessionKey(sid, key);
    }

    let pickedHandle: SaveFileHandleLike | null = null;
    let p2pWritable: SaveFileWritable | null = null;

    const targetMode = overrideMode || receiveMode;

    if (promptForDiskSave && supportsFileSystemAccess) {
      try {
        const showPicker = (
          window as unknown as {
            showSaveFilePicker: (opts?: { suggestedName?: string }) => Promise<SaveFileHandleLike>;
          }
        ).showSaveFilePicker;
        pickedHandle = await showPicker({ suggestedName: `${sid}.bin` });
        if (targetMode === 'p2p') {
          p2pWritable = await pickedHandle.createWritable();
        }
      } catch (err) {
        if ((err as Error).name === 'AbortError') return;
        pickedHandle = null;
        p2pWritable = null;
      }
    }

    resetReceiver();
    if (key) setReceiveKey(key);
    setReceiveMode(targetMode);
    latestReceiveNameRef.current = `${sid}.bin`;

    if (targetMode === 'p2p') {
      setReceiveTransport('webrtc');
      setReceiveSignaling(null);
      const engine = new P2PReceiverEngine(
        sid,
        key,
        {
          onStatus: (status, detail) => {
            setReceiveStatus(status);
            if (detail) setReceiveDetail(detail);
          },
          onTransportChange: (t) => setReceiveTransport(t),
          onSignalingChange: (ch) => setReceiveSignaling(ch),
          onManifest: (manifest) => {
            latestReceiveNameRef.current = manifest.fileName;
            setReceiveManifest(manifest);
          },
          onMissingKey: () => setNeedsKeyUnlock(true),
          onProgress: (info) => setReceiveProgress(info),
          onComplete: ({ blob, savedToDisk: wroteDirect }) => {
            setTimeout(refreshSavedCopies, 500);
            if (wroteDirect) {
              setSavedToDisk(true);
            } else if (blob) {
              setReceivedBlob(blob);
              const url = URL.createObjectURL(blob);
              setReceivedBlobUrl(url);
              if (
                blob.type.startsWith('video/') ||
                blob.type.startsWith('audio/') ||
                blob.type.startsWith('image/')
              ) {
                setPreviewMediaUrl(url);
              }
              if (autoDownload) {
                triggerBrowserDownload(url, latestReceiveNameRef.current);
              }
            }
          },
          onError: (msg) => {
            if (/decryption key|fragment/i.test(msg)) {
              setNeedsKeyUnlock(true);
            }
            setReceiveError(msg);
            setReceiveStatus('error');
          },
        },
        p2pWritable
      );
      engine.setBaseFile(baseVersionFile);
      receiverEngineRef.current = engine;
      await engine.start();
    } else {
      const controller = new AbortController();
      vaultDownloadAbortRef.current = controller;
      setReceiveStatus('connecting');
      setReceiveDetail('Fetching ephemeral vault manifest');

      try {
        const result = await downloadFileFromVault({
          sessionId: sid,
          keyBase64Url: key,
          parallelLanes: 8,
          saveFileHandle: pickedHandle,
          signal: controller.signal,
          onSession: (s) => {
            latestReceiveNameRef.current = s.fileName;
            setReceiveManifest({
              sessionId: s.id,
              fileName: s.fileName,
              fileSize: s.fileSize,
              mimeType: s.mimeType,
              chunkSize: s.chunkSize,
              totalChunks: s.totalChunks,
              fileHash: s.fileHash,
              encrypted: s.encrypted,
              parallelLanes: 8,
              createdAt: s.createdAt,
            });
            setReceiveStatus('transferring');
            setReceiveDetail(
              s.sourceType === 'drive-bridge' && !pickedHandle
                ? 'Preparing instant Google Drive stream'
                : pickedHandle
                  ? 'Streaming & decrypting verified segments directly to disk'
                  : s.completed
                    ? 'Downloading verified chunks in parallel'
                    : 'Live streaming chunks in real time while sender uploads'
            );
          },
          onProgress: (info) =>
            setReceiveProgress({
              ...info,
              verifiedChunks: info.completedChunks,
              retriedChunks: 0,
            }),
        });

        if (result.directDownloadUrl) {
          setDirectDownloadUrl(result.directDownloadUrl);
          if (
            result.session.mimeType.startsWith('video/') ||
            result.session.mimeType.startsWith('audio/') ||
            result.session.mimeType.startsWith('image/')
          ) {
            setPreviewMediaUrl(`${result.directDownloadUrl}?inline=1`);
          }
          setReceiveProgress({
            completedChunks: result.session.totalChunks,
            totalChunks: result.session.totalChunks,
            bytesTransferred: result.session.fileSize,
            totalBytes: result.session.fileSize,
            throughputMbps: 0,
            etaSeconds: 0,
            lanes: [],
            verifiedChunks: result.session.totalChunks,
            retriedChunks: 0,
          });
          setReceiveStatus('completed');
          setReceiveDetail(
            result.session.sourceType === 'drive-bridge'
              ? 'Instant Google Drive Cloud Bridge ready — stream or download directly to your device'
              : 'Direct server stream ready — downloading directly to your device'
          );
          if (autoDownload) {
            triggerBrowserDownload(result.directDownloadUrl, result.session.fileName);
          }
        } else if (result.savedToDisk) {
          setSavedToDisk(true);
          setReceiveStatus('completed');
          setReceiveDetail('Verified file streamed directly to disk');
        } else if (result.blob) {
          setReceivedBlob(result.blob);
          const url = URL.createObjectURL(result.blob);
          setReceivedBlobUrl(url);
          if (result.previewUrl) setPreviewMediaUrl(result.previewUrl);
          setReceiveStatus('completed');
          setReceiveDetail('File decrypted, verified, and assembled locally');
          if (autoDownload) {
            triggerBrowserDownload(url, result.session.fileName);
          }
        }
      } catch (err) {
        if ((err as Error).name === 'AbortError') return;
        const msg = err instanceof Error ? err.message : 'Vault download failed.';
        if (/decryption key|fragment/i.test(msg)) {
          setNeedsKeyUnlock(true);
        }
        setReceiveError(msg);
        setReceiveStatus('error');
      }
    }
  };

  const handleUnlockWithKey = async () => {
    const cleanKey = normalizeKeyString(receiveKey);
    if (!cleanKey) {
      setReceiveError('Paste the decryption key from the sending device first.');
      return;
    }
    const parsed = parseReceiveInput(receiveInput);
    if (parsed.sessionId) {
      saveLocalSessionKey(parsed.sessionId, cleanKey);
    }
    setReceiveError(null);
    setNeedsKeyUnlock(false);

    if (receiveMode === 'p2p' && receiverEngineRef.current) {
      try {
        await receiverEngineRef.current.supplyDecryptionKey(cleanKey);
        return;
      } catch (err) {
        setReceiveError(err instanceof Error ? err.message : 'Invalid decryption key.');
        setNeedsKeyUnlock(true);
        return;
      }
    }

    await startReceiving(receiveMode, undefined, cleanKey, streamDirectToDisk, true);
  };

  const handleLoadProgressivePreview = async () => {
    if (!receiverEngineRef.current) return;
    const res = await receiverEngineRef.current.getProgressivePreviewUrl();
    if (res) {
      if (previewMediaUrl) URL.revokeObjectURL(previewMediaUrl);
      setPreviewMediaUrl(res.url);
      setPreviewChunkCount(res.contiguousChunks);
    }
  };

  const copyShareUrl = async () => {
    if (!shareUrl) return;
    await navigator.clipboard.writeText(shareUrl);
    setCopiedLink(true);
    setTimeout(() => setCopiedLink(false), 1800);
  };

  const copyShareKey = async () => {
    if (!shareKey) return;
    await navigator.clipboard.writeText(shareKey);
    setCopiedKey(true);
    setTimeout(() => setCopiedKey(false), 1800);
  };

  const deleteVaultSession = async (id: string) => {
    await fetch(`/api/vault/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await clearSessionStorage(id).catch(() => {});
    await fetchVaultSessions();
  };

  const handleConfirmedSaveToDrive = async () => {
    if (!receivedBlob || !receiveManifest) return;
    setDriveSaving(true);
    setDriveSaveError(null);
    setDriveSaveProgress({ uploaded: 0, total: receivedBlob.size });
    try {
      let token = getDriveAccessToken();
      if (!token) {
        const authResult = await signInWithGoogleDrive();
        token = authResult.accessToken;
      }
      const saved = await uploadBlobToGoogleDrive(
        token,
        receiveManifest.fileName,
        receiveManifest.mimeType || receivedBlob.type || 'application/octet-stream',
        receivedBlob,
        (uploaded, total) => setDriveSaveProgress({ uploaded, total })
      );
      setDriveSavedItem(saved);
      setConfirmSaveToDrive(false);
    } catch (err) {
      setDriveSaveError(
        err instanceof Error ? err.message : 'Failed to upload file to Google Drive.'
      );
    } finally {
      setDriveSaving(false);
    }
  };

  const sendPct = useMemo(() => {
    if (sendProgress.totalBytes <= 0) return 0;
    return Math.min(100, Math.round((sendProgress.bytesTransferred / sendProgress.totalBytes) * 100));
  }, [sendProgress]);

  const receivePct = useMemo(() => {
    if (receiveProgress.totalBytes <= 0) return 0;
    return Math.min(100, Math.round((receiveProgress.bytesTransferred / receiveProgress.totalBytes) * 100));
  }, [receiveProgress]);

  // Keep tab title updated with live background progress
  useEffect(() => {
    const baseTitle = 'Aetheris Transfer — Direct 50 GB File Transfer Engine';
    if (sendStatus === 'transferring' || sendStatus === 'verifying') {
      document.title = `[Sending ${sendPct}%] Aetheris Transfer`;
    } else if (receiveStatus === 'transferring' || receiveStatus === 'verifying') {
      document.title = `[Receiving ${receivePct}%] Aetheris Transfer`;
    } else {
      document.title = baseTitle;
    }
    return () => {
      document.title = baseTitle;
    };
  }, [sendStatus, sendPct, receiveStatus, receivePct]);

  const isPreviewableMedia = Boolean(
    receiveManifest &&
      (receiveManifest.mimeType.startsWith('video/') ||
        receiveManifest.mimeType.startsWith('audio/') ||
        receiveManifest.mimeType.startsWith('image/'))
  );

  return (
    <div className="rounded-2xl border border-slate-200 bg-white shadow-xs dark:border-slate-800 dark:bg-slate-900">
      {/* Workspace Segmented Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 px-6 py-4 dark:border-slate-800">
        <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
          <button
            type="button"
            onClick={() => switchTab('send')}
            className={`rounded-md px-4 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              activeTab === 'send'
                ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-950 dark:text-white'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
            }`}
          >
            Send Files
          </button>
          <button
            type="button"
            onClick={() => switchTab('receive')}
            className={`rounded-md px-4 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              activeTab === 'receive'
                ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-950 dark:text-white'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
            }`}
          >
            Receive File
          </button>
          <button
            type="button"
            onClick={() => switchTab('vault')}
            className={`rounded-md px-4 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              activeTab === 'vault'
                ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-950 dark:text-white'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
            }`}
          >
            Active Vault
          </button>
          <button
            type="button"
            onClick={() => switchTab('drive')}
            className={`rounded-md px-4 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              activeTab === 'drive'
                ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-950 dark:text-white'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
            }`}
          >
            Google Drive
          </button>
        </div>

        <div className="flex items-center gap-3 text-xs text-slate-500 dark:text-slate-400">
          <span>Max 50 GB per file</span>
          <span aria-hidden="true">·</span>
          <span>Lossless SHA-256 chunks</span>
          <span aria-hidden="true">·</span>
          <span>WebRTC P2P + Ephemeral Vault</span>
        </div>
      </div>

      {/* TAB 1: SEND FILES */}
      {activeTab === 'send' && (
        <div className="grid grid-cols-1 divide-y divide-slate-200 lg:grid-cols-12 lg:divide-x lg:divide-y-0 dark:divide-slate-800">
          {/* Left Column: File Drop & Transfer Options */}
          <div className="p-6 sm:p-8 lg:col-span-7">
            {/* Dropzone */}
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragActive(true);
              }}
              onDragLeave={() => setDragActive(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragActive(false);
                const f = e.dataTransfer.files?.[0] || null;
                handleSelectFile(f);
              }}
              onClick={() => fileInputRef.current?.click()}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') fileInputRef.current?.click();
              }}
              className={`flex cursor-pointer flex-col items-center justify-center rounded-xl border border-dashed px-6 py-10 text-center transition-colors ${
                dragActive
                  ? 'border-blue-600 bg-blue-50/50 dark:border-blue-500 dark:bg-blue-950/30'
                  : 'border-slate-300 bg-[#F8FAFC] hover:border-slate-400 dark:border-slate-700 dark:bg-slate-950/60 dark:hover:border-slate-600'
              }`}
            >
              <input
                ref={fileInputRef}
                type="file"
                className="hidden"
                onChange={(e) => handleSelectFile(e.target.files?.[0] || null)}
              />
              {selectedFile ? (
                <div className="flex flex-col items-center">
                  <div className="flex h-11 w-11 items-center justify-center rounded-lg bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950">
                    <FileIcon className="h-5 w-5" />
                  </div>
                  <p className="mt-3 max-w-md truncate text-sm font-semibold text-slate-900 dark:text-white">
                    {selectedFile.name}
                  </p>
                  <p className="mt-1 font-mono text-xs text-slate-500 tabular-nums dark:text-slate-400">
                    {formatBytes(selectedFile.size)} · {selectedFile.type || 'application/octet-stream'}
                  </p>
                  <span className="mt-3 text-xs font-medium text-blue-700 hover:underline dark:text-blue-400">
                    Choose a different file
                  </span>
                </div>
              ) : (
                <div className="flex flex-col items-center">
                  <div className="flex h-11 w-11 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300">
                    <FolderUp className="h-5 w-5" />
                  </div>
                  <p className="mt-3 text-sm font-semibold text-slate-900 dark:text-white">
                    Drop any video, audio master, ZIP archive, or document here
                  </p>
                  <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                    Streams directly from disk in slices up to 50 GB without loading into memory
                  </p>
                </div>
              )}
            </div>

            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
              <span>Need a file stored in Google Drive?</span>
              <button
                type="button"
                disabled={sendStatus !== 'idle' && sendStatus !== 'error'}
                onClick={() => switchTab('drive')}
                className="inline-flex items-center gap-1.5 font-medium text-blue-700 hover:text-blue-800 hover:underline disabled:opacity-50 cursor-pointer dark:text-blue-400 dark:hover:text-blue-300"
              >
                <HardDrive className="h-3.5 w-3.5" />
                <span>Import a file from Google Drive</span>
              </button>
            </div>

            {/* Transfer Configuration */}
            <div className="mt-6 space-y-5">
              {/* Transport Strategy */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p className="text-sm font-medium text-slate-900 dark:text-slate-100">Delivery route</p>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Direct device-to-device first, or temporary storage when recipient is offline
                  </p>
                </div>
                <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
                  <button
                    type="button"
                    disabled={sendStatus !== 'idle' && sendStatus !== 'error'}
                    onClick={() => {
                      setMode('p2p');
                      if (parallelLanes === 6) setParallelLanes(4);
                    }}
                    className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60 ${
                      mode === 'p2p'
                        ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-950 dark:text-white'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    Direct P2P (WebRTC)
                  </button>
                  <button
                    type="button"
                    disabled={sendStatus !== 'idle' && sendStatus !== 'error'}
                    onClick={() => {
                      setMode('vault');
                      if (parallelLanes === 4) setParallelLanes(6);
                    }}
                    className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60 ${
                      mode === 'vault'
                        ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-950 dark:text-white'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    Temporary Vault
                  </button>
                </div>
              </div>

              {/* Parallelism & Chunk Size */}
              <div className="grid grid-cols-1 gap-4 border-t border-slate-200 pt-5 sm:grid-cols-2 dark:border-slate-800">
                <div>
                  <label htmlFor="send-lanes" className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Parallel transfer lanes
                  </label>
                  <select
                    id="send-lanes"
                    value={parallelLanes}
                    disabled={sendStatus !== 'idle' && sendStatus !== 'error'}
                    onChange={(e) => setParallelLanes(Number(e.target.value))}
                    className="mt-1.5 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:focus:border-blue-500"
                  >
                    <option value={1}>1 lane (Sequential)</option>
                    <option value={2}>2 parallel lanes</option>
                    <option value={4}>4 parallel lanes</option>
                    <option value={6}>6 parallel lanes</option>
                    <option value={8}>8 parallel lanes (Recommended)</option>
                    <option value={12}>12 parallel lanes (Max throughput)</option>
                  </select>
                </div>

                <div>
                  <label htmlFor="send-chunk" className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Segment size
                  </label>
                  <select
                    id="send-chunk"
                    value={chunkSetting}
                    disabled={sendStatus !== 'idle' && sendStatus !== 'error'}
                    onChange={(e) =>
                      setChunkSetting(e.target.value === 'auto' ? 'auto' : Number(e.target.value))
                    }
                    className="mt-1.5 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:focus:border-blue-500"
                  >
                    <option value="auto">
                      Auto ({formatBytes(activeChunkSize)} for this route)
                    </option>
                    <option value={524288}>512 KB segments</option>
                    <option value={1048576}>1 MB segments</option>
                    <option value={4194304}>4 MB segments (Fast P2P)</option>
                    <option value={8388608}>8 MB segments (Multi-GB)</option>
                    <option value={16777216}>16 MB segments (Max Vault speed)</option>
                  </select>
                </div>
              </div>

              {selectedDriveSource && (
                <div className="rounded-lg border border-blue-200 bg-blue-50/70 px-4 py-3 text-xs leading-relaxed text-blue-900 dark:border-blue-900/70 dark:bg-blue-950/40 dark:text-blue-200">
                  Google Drive file detected:{' '}
                  <span className="font-semibold">Temporary Vault</span> issues an{' '}
                  <span className="font-semibold">Instant Drive Cloud Bridge</span> link in under a second with zero local upload and zero server disk usage; switch to{' '}
                  <span className="font-semibold">Direct P2P</span> if you need browser-to-browser AES-GCM encryption.
                </div>
              )}

              {/* Security & Retention */}
              {!(mode === 'vault' && selectedDriveSource) && (
                <div className="flex flex-wrap items-center justify-between gap-4 border-t border-slate-200 pt-5 dark:border-slate-800">
                  <label className="flex cursor-pointer items-center gap-2.5 text-sm text-slate-700 dark:text-slate-300">
                    <input
                      type="checkbox"
                      checked={e2eeEnabled}
                      disabled={sendStatus !== 'idle' && sendStatus !== 'error'}
                      onChange={(e) => setE2eeEnabled(e.target.checked)}
                      className="h-4 w-4 rounded border-slate-300 accent-blue-700 dark:border-slate-600 dark:accent-blue-500"
                    />
                    <span>End-to-end encrypt chunks (AES-GCM-256, key stays in URL fragment)</span>
                  </label>
                </div>
              )}

              {mode === 'vault' && (
                <div className="grid grid-cols-1 gap-4 border-t border-slate-200 pt-5 sm:grid-cols-2 dark:border-slate-800">
                  <div>
                    <label htmlFor="vault-ttl" className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      Automatic deletion window
                    </label>
                    <select
                      id="vault-ttl"
                      value={ttlSeconds}
                      disabled={sendStatus !== 'idle' && sendStatus !== 'error'}
                      onChange={(e) => setTtlSeconds(Number(e.target.value))}
                      className="mt-1.5 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:focus:border-blue-500"
                    >
                      <option value={900}>Delete after 15 minutes</option>
                      <option value={3600}>Delete after 1 hour</option>
                      <option value={21600}>Delete after 6 hours</option>
                      <option value={86400}>Delete after 24 hours</option>
                    </select>
                  </div>
                  <div className="flex items-end pb-2">
                    <label className="flex cursor-pointer items-center gap-2.5 text-sm text-slate-700 dark:text-slate-300">
                      <input
                        type="checkbox"
                        checked={burnAfterDownload}
                        disabled={sendStatus !== 'idle' && sendStatus !== 'error'}
                        onChange={(e) => setBurnAfterDownload(e.target.checked)}
                        className="h-4 w-4 rounded border-slate-300 accent-blue-700 dark:border-slate-600 dark:accent-blue-500"
                      />
                      <span>Purge immediately after 1st download</span>
                    </label>
                  </div>
                </div>
              )}

              {vaultExceedsCapacity && vaultCapacity && selectedFile && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/40 dark:text-amber-200">
                  <div className="flex items-start gap-2.5">
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700 dark:text-amber-400" />
                    <span>
                      {formatBytes(selectedFile.size)} exceeds this server&apos;s temporary vault free disk ({formatBytes(vaultCapacity.usableBytes)} available). Use Direct P2P (WebRTC) to stream up to 50 GB directly with zero server storage.
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setMode('p2p');
                      setParallelLanes(4);
                    }}
                    className="rounded-md bg-amber-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-950 whitespace-nowrap shrink-0 cursor-pointer dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400"
                  >
                    Switch to Direct P2P
                  </button>
                </div>
              )}

              {sendError && (
                <div className="flex items-start gap-2.5 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900/70 dark:bg-red-950/50 dark:text-red-200">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{sendError}</span>
                </div>
              )}

              {/* Primary Action Controls */}
              <div className="flex flex-wrap items-center gap-3 pt-2">
                {(sendStatus === 'idle' || sendStatus === 'error') && (
                  <button
                    type="button"
                    disabled={!selectedFile || vaultExceedsCapacity}
                    onClick={() => void startSending()}
                    className="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-5 py-2.5 text-sm font-medium text-white transition-colors hover:bg-blue-800 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-500 whitespace-nowrap shrink-0 cursor-pointer dark:bg-blue-600 dark:hover:bg-blue-500 dark:disabled:bg-slate-800 dark:disabled:text-slate-500"
                  >
                    <Upload className="h-4 w-4" />
                    <span>
                      {mode === 'p2p'
                        ? 'Create Instant P2P Link'
                        : selectedDriveSource
                          ? 'Create Instant Cloud Link (0s upload)'
                          : 'Upload & Stream to Vault'}
                    </span>
                  </button>
                )}

                {sendStatus === 'transferring' && mode === 'p2p' && (
                  <button
                    type="button"
                    onClick={() => senderEngineRef.current?.pause()}
                    className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
                  >
                    <Pause className="h-4 w-4" />
                    <span>Pause Transfer</span>
                  </button>
                )}

                {sendStatus === 'paused' && mode === 'p2p' && (
                  <button
                    type="button"
                    onClick={() => senderEngineRef.current?.resume()}
                    className="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-4 py-2.5 text-sm font-medium text-white hover:bg-blue-800 whitespace-nowrap shrink-0 cursor-pointer dark:bg-blue-600 dark:hover:bg-blue-500"
                  >
                    <Play className="h-4 w-4" />
                    <span>Resume Transfer</span>
                  </button>
                )}

                {sendStatus === 'connecting' && mode === 'p2p' && sendTransport === 'webrtc' && (
                  <button
                    type="button"
                    onClick={() => senderEngineRef.current?.forceRelayFallback()}
                    className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
                  >
                    <ShieldCheck className="h-4 w-4" />
                    <span>Use Encrypted Relay Now</span>
                  </button>
                )}

                {sendStatus !== 'idle' && (
                  <button
                    type="button"
                    onClick={resetSender}
                    className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    <RefreshCw className="h-4 w-4" />
                    <span>Reset Session</span>
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Right Column: Live Link, QR Code & Parallel Lane Telemetry */}
          <div className="bg-[#F8FAFC] p-6 sm:p-8 lg:col-span-5 dark:bg-slate-950/60">
            {sendManifest ? (
              <div className="space-y-6">
                <div>
                  <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                    <span className="font-mono">
                      {sendManifest.sessionId} ·{' '}
                      {mode === 'vault'
                        ? 'Temporary Vault'
                        : sendTransport === 'webrtc'
                          ? 'WebRTC P2P'
                          : sendTransport === 'ws-relay'
                            ? 'Encrypted WS Relay'
                            : 'Encrypted HTTPS Relay'}
                      {sendSignaling ? ` · ${sendSignaling === 'websocket' ? 'WS' : 'SSE'}` : ''}
                    </span>
                    <span className="inline-flex items-center gap-1 font-medium text-slate-800 dark:text-slate-200">
                      {sendManifest.encrypted && <Lock className="h-3.5 w-3.5 text-blue-700 dark:text-blue-400" />}
                      {sendStatus === 'completed' ? 'Verified' : sendStatus.replace('-', ' ')}
                    </span>
                  </div>
                  <p className="mt-1.5 text-sm font-medium text-slate-900 dark:text-white">
                    {sendDetail || 'Session active'}
                  </p>
                </div>

                {/* QR + Link */}
                {shareUrl && (
                  <div className="flex flex-col items-center gap-4 border-t border-slate-200 pt-5 sm:flex-row sm:items-start dark:border-slate-800">
                    {qrDataUrl && (
                      <div className="shrink-0 rounded-lg border border-slate-200 bg-white p-2 dark:border-slate-700">
                        <img
                          src={qrDataUrl}
                          alt={`QR code for transfer ${sendManifest.sessionId}`}
                          className="h-28 w-28"
                          referrerPolicy="no-referrer"
                        />
                      </div>
                    )}
                    <div className="min-w-0 flex-1 space-y-2.5">
                      <p className="text-xs font-medium text-slate-700 dark:text-slate-300">
                        Scan QR or open link on receiving device
                      </p>
                      <div className="truncate rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300">
                        {shareUrl}
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={() => void copyShareUrl()}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap shrink-0 cursor-pointer dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white"
                        >
                          {copiedLink ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                          <span>{copiedLink ? 'Copied' : 'Copy Link'}</span>
                        </button>
                        {shareKey && (
                          <button
                            type="button"
                            onClick={() => void copyShareKey()}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                          >
                            {copiedKey ? <Check className="h-3.5 w-3.5" /> : <Lock className="h-3.5 w-3.5" />}
                            <span>{copiedKey ? 'Key Copied' : 'Copy Key'}</span>
                          </button>
                        )}
                        <a
                          href={shareUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                          <span>Open Receiver Tab</span>
                        </a>
                      </div>
                      {shareKey && (
                        <p className="text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                          Key stays strictly in <span className="font-mono">#key=</span>. If a messaging preview or browser redirect strips the fragment, paste the copied key on the receiver.
                        </p>
                      )}
                      {typeof window !== 'undefined' && window.location.hostname.startsWith('ais-dev-') && (
                        <p className="text-[11px] leading-relaxed text-amber-700 dark:text-amber-400">
                          You are on the private developer preview host; for separate phones or external devices, open the Shared App URL on both devices.
                        </p>
                      )}
                    </div>
                  </div>
                )}

                {/* Progress Bar & Metrics */}
                <div className="space-y-3 border-t border-slate-200 pt-5 dark:border-slate-800">
                  <div className="flex items-baseline justify-between">
                    <span className="font-mono text-2xl font-semibold text-slate-900 tabular-nums dark:text-white">
                      {sendPct}%
                    </span>
                    <span className="font-mono text-xs text-slate-600 tabular-nums dark:text-slate-400">
                      {formatBytes(sendProgress.bytesTransferred)} / {formatBytes(sendManifest.fileSize)}
                    </span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                    <div
                      className="h-full bg-blue-700 transition-all duration-150 dark:bg-blue-500"
                      style={{ width: `${sendPct}%` }}
                    />
                  </div>
                  <div className="grid grid-cols-3 gap-2 pt-1 font-mono text-xs tabular-nums">
                    <div>
                      <span className="block text-slate-500 dark:text-slate-400">Speed</span>
                      <span className="font-medium text-slate-900 dark:text-slate-100">
                        {sendProgress.throughputMbps.toFixed(1)} Mbps
                      </span>
                    </div>
                    <div>
                      <span className="block text-slate-500 dark:text-slate-400">Segments</span>
                      <span className="font-medium text-slate-900 dark:text-slate-100">
                        {sendProgress.completedChunks} / {sendProgress.totalChunks}
                      </span>
                    </div>
                    <div>
                      <span className="block text-slate-500 dark:text-slate-400">Remaining</span>
                      <span className="font-medium text-slate-900 dark:text-slate-100">
                        {sendStatus === 'completed' ? '0 sec' : formatDuration(sendProgress.etaSeconds)}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Parallel Lanes Breakdown */}
                {sendProgress.lanes.length > 0 && (
                  <div className="space-y-2 border-t border-slate-200 pt-5 dark:border-slate-800">
                    <p className="text-xs font-medium text-slate-700 dark:text-slate-300">
                      Parallel lane throughput
                    </p>
                    <div className="space-y-1.5">
                      {sendProgress.lanes.map((lane) => (
                        <div key={lane.laneId} className="flex items-center justify-between font-mono text-xs tabular-nums">
                          <span className="text-slate-500 dark:text-slate-400">Lane {lane.laneId + 1}</span>
                          <span className="text-slate-700 dark:text-slate-300">
                            {formatBytes(lane.bytesTransferred)} · {lane.throughputMbps.toFixed(1)} Mbps
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <div className="border-t border-slate-200 pt-4 font-mono text-[11px] text-slate-500 dark:border-slate-800 dark:text-slate-400">
                  Fingerprint: {sendManifest.fileHash.slice(0, 24)}…
                </div>
              </div>
            ) : (
              <div className="flex h-full flex-col justify-center py-8 text-left">
                <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300">
                  <QrCode className="h-5 w-5" />
                </div>
                <h3 className="mt-4 text-base font-semibold text-slate-900 dark:text-white">
                  Instant link &amp; QR pairing
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-400">
                  Select a file to generate a peer-to-peer WebRTC tunnel or an auto-expiring vault drop. Share the link or scan the QR code from Windows, Mac, iOS, or Android.
                </p>
                <ul className="mt-5 space-y-2 border-t border-slate-200 pt-4 text-xs text-slate-600 dark:border-slate-800 dark:text-slate-400">
                  <li>Direct WebRTC routes bytes directly between browsers over STUN</li>
                  <li>AES-GCM-256 keys stay exclusively in the URL hash fragment</li>
                  <li>IndexedDB tracks verified chunks so dropped links resume mid-file</li>
                </ul>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 2: RECEIVE FILE */}
      {activeTab === 'receive' && (
        <div className="grid grid-cols-1 divide-y divide-slate-200 lg:grid-cols-12 lg:divide-x lg:divide-y-0 dark:divide-slate-800">
          <div className="p-6 sm:p-8 lg:col-span-7">
            <h3 className="text-lg font-semibold text-slate-900 dark:text-white">
              Connect to incoming transfer
            </h3>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
              Paste a transfer link or session identifier from the sending device.
            </p>

            <div className="mt-5 space-y-4">
              <div>
                <label htmlFor="rx-session" className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Transfer link or session ID
                </label>
                <input
                  id="rx-session"
                  type="text"
                  value={receiveInput}
                  onChange={(e) => {
                    const val = e.target.value;
                    setReceiveInput(val);
                    const p = parseReceiveInput(val);
                    if (p.key) {
                      setReceiveKey(p.key);
                      if (p.sessionId) saveLocalSessionKey(p.sessionId, p.key);
                    } else if (p.sessionId) {
                      setReceiveKey(getLocalSessionKey(p.sessionId));
                    } else {
                      setReceiveKey(null);
                    }
                  }}
                  placeholder="https://…/?receive=aeth-4a91c2#key=… or aeth-4a91c2"
                  className="mt-1.5 w-full rounded-lg border border-slate-200 bg-white px-3.5 py-2.5 font-mono text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500 dark:focus:border-blue-500"
                />
              </div>

              <div>
                <label htmlFor="rx-key" className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Decryption key (auto-filled from #key= fragment, or paste if stripped)
                </label>
                <div className="mt-1.5 flex flex-wrap items-center gap-2">
                  <input
                    id="rx-key"
                    type="text"
                    value={receiveKey ?? ''}
                    onChange={(e) => {
                      const val = e.target.value;
                      const normalized = normalizeKeyString(val);
                      setReceiveKey(val.trim() ? normalized ?? val : null);
                    }}
                    placeholder="Paste decryption key from sender if missing from URL"
                    className={`min-w-0 flex-1 rounded-lg border bg-white px-3.5 py-2 font-mono text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500 ${
                      needsKeyUnlock
                        ? 'border-amber-500 ring-1 ring-amber-500/30'
                        : 'border-slate-200 focus:border-blue-600 dark:border-slate-700 dark:focus:border-blue-500'
                    }`}
                  />
                  {needsKeyUnlock && (
                    <button
                      type="button"
                      onClick={() => void handleUnlockWithKey()}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap shrink-0 cursor-pointer dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white"
                    >
                      <Lock className="h-3.5 w-3.5" />
                      <span>Unlock &amp; Continue</span>
                    </button>
                  )}
                </div>
              </div>

              <div>
                <label htmlFor="rx-base" className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  Previous version (optional): download only what changed
                </label>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                  Files you received before in this browser are reused automatically. Pick a file only if
                  your previous version came from somewhere else.
                </p>
                <div className="mt-1.5 flex flex-wrap items-center gap-3">
                  <input
                    id="rx-base"
                    type="file"
                    disabled={receiveStatus !== 'idle' && receiveStatus !== 'error'}
                    onChange={(e) => setBaseVersionFile(e.target.files?.[0] ?? null)}
                    className="block text-sm text-slate-700 file:mr-3 file:rounded-lg file:border file:border-slate-300 file:bg-white file:px-3 file:py-2 file:text-sm file:font-medium file:text-slate-800 hover:file:bg-slate-50 dark:text-slate-300 dark:file:border-slate-700 dark:file:bg-slate-800 dark:file:text-slate-200 dark:hover:file:bg-slate-700"
                  />
                  {baseVersionFile && (
                    <span className="text-xs text-slate-500 dark:text-slate-400">
                      Reusing matching data from {baseVersionFile.name}
                    </span>
                  )}
                </div>
                {savedCopies.length > 0 && (
                  <details className="mt-2 text-xs text-slate-600 dark:text-slate-400">
                    <summary className="cursor-pointer select-none">
                      Saved copies in this browser ({savedCopies.length},{' '}
                      {formatBytes(savedCopies.reduce((n, c) => n + c.fileSize, 0))})
                    </summary>
                    <ul className="mt-1.5 space-y-1">
                      {savedCopies.map((c) => (
                        <li key={c.fileName} className="flex items-center justify-between gap-3">
                          <span className="truncate font-mono">
                            {c.fileName} · {formatBytes(c.fileSize)}
                          </span>
                          <button
                            type="button"
                            onClick={() => void forgetSavedCopy(c.fileName)}
                            className="shrink-0 rounded border border-slate-200 px-2 py-0.5 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:hover:bg-slate-800"
                          >
                            Forget
                          </button>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
              {supportsFileSystemAccess && (
                <label className="flex cursor-pointer items-center gap-2.5 text-xs text-slate-700 dark:text-slate-300">
                  <input
                    type="checkbox"
                    checked={streamDirectToDisk}
                    onChange={(e) => setStreamDirectToDisk(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-300 accent-blue-700 dark:border-slate-600 dark:accent-blue-500"
                  />
                  <span>
                    Stream verified segments directly to disk file (recommended for files &gt;2 GB)
                  </span>
                </label>
              )}

              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={() => void startReceiving('p2p', undefined, undefined, streamDirectToDisk, true)}
                  className="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-4 py-2.5 text-sm font-medium text-white hover:bg-blue-800 whitespace-nowrap shrink-0 cursor-pointer dark:bg-blue-600 dark:hover:bg-blue-500"
                >
                  <Download className="h-4 w-4" />
                  <span>Connect Direct WebRTC</span>
                </button>
                <button
                  type="button"
                  onClick={() => void startReceiving('vault', undefined, undefined, streamDirectToDisk, true)}
                  className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
                >
                  <ShieldCheck className="h-4 w-4" />
                  <span>Fetch from Temporary Vault</span>
                </button>
                {receiveStatus !== 'idle' && (
                  <button
                    type="button"
                    onClick={resetReceiver}
                    className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3.5 py-2.5 text-sm font-medium text-slate-600 hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                  >
                    <span>Clear</span>
                  </button>
                )}
              </div>

              {receiveError && (
                <div className="flex items-start gap-2.5 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900/70 dark:bg-red-950/50 dark:text-red-200">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{receiveError}</span>
                </div>
              )}

              {/* Progressive Playback / Preview */}
              {isPreviewableMedia && (receiveProgress.completedChunks > 0 || previewMediaUrl) && (
                <div className="space-y-3 border-t border-slate-200 pt-5 dark:border-slate-800">
                  <div className="flex items-center justify-between">
                    <div>
                      <p className="text-sm font-medium text-slate-900 dark:text-white">Progressive media preview</p>
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        Inspect received contiguous segments before or upon completion
                      </p>
                    </div>
                    {receiveMode === 'p2p' && receiveStatus !== 'completed' && (
                      <button
                        type="button"
                        onClick={() => void handleLoadProgressivePreview()}
                        className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                      >
                        Refresh Buffer ({receiveProgress.completedChunks} chunks)
                      </button>
                    )}
                  </div>

                  {previewMediaUrl && receiveManifest?.mimeType.startsWith('video/') && (
                    <video
                      src={previewMediaUrl}
                      controls
                      className="max-h-72 w-full rounded-lg border border-slate-200 bg-black dark:border-slate-800"
                    />
                  )}
                  {previewMediaUrl && receiveManifest?.mimeType.startsWith('audio/') && (
                    <audio src={previewMediaUrl} controls className="w-full" />
                  )}
                  {previewMediaUrl && receiveManifest?.mimeType.startsWith('image/') && (
                    <img
                      src={previewMediaUrl}
                      alt={receiveManifest.fileName}
                      className="max-h-72 rounded-lg border border-slate-200 object-contain dark:border-slate-800"
                      referrerPolicy="no-referrer"
                    />
                  )}
                  {previewChunkCount > 0 && (
                    <p className="font-mono text-xs text-slate-500 tabular-nums dark:text-slate-400">
                      Buffered {previewChunkCount} contiguous leading chunks
                    </p>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="bg-[#F8FAFC] p-6 sm:p-8 lg:col-span-5 dark:bg-slate-950/60">
            {receiveManifest ? (
              <div className="space-y-6">
                <div>
                  <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                    <span className="font-mono">
                      {receiveManifest.sessionId} ·{' '}
                      {receiveMode === 'vault'
                        ? 'Temporary Vault'
                        : receiveTransport === 'webrtc'
                          ? 'WebRTC P2P'
                          : receiveTransport === 'ws-relay'
                            ? 'Encrypted WS Relay'
                            : 'Encrypted HTTPS Relay'}
                      {receiveSignaling ? ` · ${receiveSignaling === 'websocket' ? 'WS' : 'SSE'}` : ''}
                    </span>
                    <span className="font-medium text-slate-800 dark:text-slate-200">{receiveStatus}</span>
                  </div>
                  <p className="mt-1.5 truncate text-base font-semibold text-slate-900 dark:text-white">
                    {receiveManifest.fileName}
                  </p>
                  <p className="mt-0.5 font-mono text-xs text-slate-500 tabular-nums dark:text-slate-400">
                    {formatBytes(receiveManifest.fileSize)} · {receiveManifest.mimeType}
                  </p>
                  <p className="mt-2 text-xs text-slate-600 dark:text-slate-400">{receiveDetail}</p>
                </div>

                <div className="space-y-3 border-t border-slate-200 pt-5 dark:border-slate-800">
                  <div className="flex items-baseline justify-between">
                    <span className="font-mono text-2xl font-semibold text-slate-900 tabular-nums dark:text-white">
                      {receivePct}%
                    </span>
                    <span className="font-mono text-xs text-slate-600 tabular-nums dark:text-slate-400">
                      {formatBytes(receiveProgress.bytesTransferred)} / {formatBytes(receiveManifest.fileSize)}
                    </span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                    <div
                      className="h-full bg-blue-700 transition-all duration-150 dark:bg-blue-500"
                      style={{ width: `${receivePct}%` }}
                    />
                  </div>
                  <div className="grid grid-cols-3 gap-2 pt-1 font-mono text-xs tabular-nums">
                    <div>
                      <span className="block text-slate-500 dark:text-slate-400">Rate</span>
                      <span className="font-medium text-slate-900 dark:text-slate-100">
                        {receiveProgress.throughputMbps.toFixed(1)} Mbps
                      </span>
                    </div>
                    <div>
                      <span className="block text-slate-500 dark:text-slate-400">Verified</span>
                      <span className="font-medium text-slate-900 dark:text-slate-100">
                        {receiveProgress.verifiedChunks} / {receiveManifest.totalChunks}
                      </span>
                    </div>
                    <div>
                      <span className="block text-slate-500 dark:text-slate-400">Retried</span>
                      <span className="font-medium text-slate-900 dark:text-slate-100">
                        {receiveProgress.retriedChunks}
                      </span>
                    </div>
                  </div>
                </div>

                {(receivedBlobUrl || savedToDisk || directDownloadUrl) && (
                  <div className="border-t border-slate-200 pt-5 dark:border-slate-800">
                    <div className="mb-3 flex items-center gap-2 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                      <CheckCircle2 className="h-4 w-4" />
                      <span>
                        {directDownloadUrl
                          ? 'Direct stream ready — click below if download did not start automatically'
                          : savedToDisk
                            ? 'All segments verified lossless and written directly to disk'
                            : 'All segments verified lossless'}
                      </span>
                    </div>
                    {directDownloadUrl && (
                      <div className="space-y-2">
                        <a
                          href={directDownloadUrl}
                          download={receiveManifest.fileName}
                          className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-medium text-white hover:bg-slate-800 whitespace-nowrap dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white"
                        >
                          <Download className="h-4 w-4" />
                          <span>Download Directly ({formatBytes(receiveManifest.fileSize)})</span>
                        </a>
                        {!supportsFileSystemAccess && (
                          <a
                            href={`${window.location.origin}/?receive=${encodeURIComponent(receiveManifest.sessionId)}${receiveKey ? `#key=${encodeURIComponent(receiveKey)}` : ''}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                          >
                            <ExternalLink className="h-3.5 w-3.5" />
                            <span>Open in Full Browser Tab to Save Directly to Disk</span>
                          </a>
                        )}
                      </div>
                    )}
                    {receivedBlobUrl && (
                      <div className="space-y-2.5">
                        <a
                          href={receivedBlobUrl}
                          download={receiveManifest.fileName}
                          className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-medium text-white hover:bg-slate-800 whitespace-nowrap dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white"
                        >
                          <Download className="h-4 w-4" />
                          <span>Save Verified File ({formatBytes(receiveManifest.fileSize)})</span>
                        </a>
                        {receivedBlob && !driveSavedItem && (
                          <button
                            type="button"
                            onClick={() => {
                              setDriveSaveError(null);
                              setConfirmSaveToDrive(true);
                            }}
                            className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
                          >
                            <HardDrive className="h-4 w-4 text-blue-700 dark:text-blue-400" />
                            <span>Save to Google Drive</span>
                          </button>
                        )}
                        {driveSavedItem && (
                          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-xs text-emerald-800 dark:border-emerald-900/70 dark:bg-emerald-950/40 dark:text-emerald-200">
                            <span className="font-medium">Saved &ldquo;{driveSavedItem.name}&rdquo; to Google Drive</span>
                            {isSafeExternalUrl(driveSavedItem.webViewLink) && (
                              <a
                                href={driveSavedItem.webViewLink}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1 font-medium text-emerald-900 underline dark:text-emerald-300"
                              >
                                <span>Open in Drive</span>
                                <ExternalLink className="h-3 w-3" />
                              </a>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            ) : receiveStatus !== 'idle' ? (
              <div className="flex h-full flex-col justify-center py-8">
                <div className="text-xs font-medium text-blue-700 dark:text-blue-400">
                  {receiveMode === 'vault'
                    ? 'Temporary Vault'
                    : receiveTransport === 'webrtc'
                      ? 'WebRTC P2P'
                      : receiveTransport === 'ws-relay'
                        ? 'Encrypted WS Relay'
                        : 'Encrypted HTTPS Relay'}
                  {receiveSignaling ? ` · ${receiveSignaling === 'websocket' ? 'WS' : 'SSE'}` : ''}
                </div>
                <h4 className="mt-1.5 text-base font-semibold text-slate-900 dark:text-white">
                  {receiveStatus === 'error' ? 'Connection issue' : 'Establishing transfer session'}
                </h4>
                <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-400">
                  {receiveStatus === 'error'
                    ? receiveError || receiveDetail || 'Unable to connect to transfer session.'
                    : receiveDetail || 'Connecting to signaling server and awaiting sender manifest…'}
                </p>
              </div>
            ) : (
              <div className="flex h-full flex-col justify-center py-8">
                <h4 className="text-base font-semibold text-slate-900 dark:text-white">
                  Automatic resume &amp; integrity check
                </h4>
                <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-400">
                  Every incoming chunk is decrypted locally in browser memory, hashed with SHA-256, and persisted to IndexedDB. If your connection drops, reconnecting resumes strictly from missing segments.
                </p>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: ACTIVE VAULT */}
      {activeTab === 'vault' && (
        <div className="p-6 sm:p-8">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h3 className="text-lg font-semibold text-slate-900 dark:text-white">
                Ephemeral Vault Storage
              </h3>
              <p className="mt-0.5 text-sm text-slate-600 dark:text-slate-400">
                Temporary private drops awaiting offline recipients. Expired drops are automatically purged from disk.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void fetchVaultSessions()}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>Refresh</span>
            </button>
          </div>

          {vaultLoading && vaultSessions.length === 0 ? (
            <div className="mt-6 space-y-3">
              <div className="h-11 rounded-lg bg-slate-100 dark:bg-slate-800" />
              <div className="h-11 rounded-lg bg-slate-100 dark:bg-slate-800" />
            </div>
          ) : vaultSessions.length === 0 ? (
            <div className="mt-6 rounded-xl border border-slate-200 bg-[#F8FAFC] px-6 py-10 text-center dark:border-slate-800 dark:bg-slate-950/60">
              <p className="text-sm font-medium text-slate-900 dark:text-white">No temporary vault drops active</p>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Switch to Send Files and choose Temporary Vault when a recipient is offline.
              </p>
              <button
                type="button"
                onClick={() => {
                  setMode('vault');
                  switchTab('send');
                }}
                className="mt-4 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap cursor-pointer dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white"
              >
                Create Temporary Drop
              </button>
            </div>
          ) : (
            <div className="mt-6 overflow-x-auto border-t border-slate-200 dark:border-slate-800">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-200 text-xs font-medium text-slate-500 dark:border-slate-800 dark:text-slate-400">
                    <th className="py-3 pr-4">File</th>
                    <th className="px-4 py-3 text-right">Size</th>
                    <th className="px-4 py-3 text-right">Chunks</th>
                    <th className="px-4 py-3 text-right">Auto-delete in</th>
                    <th className="px-4 py-3 text-right">Downloads</th>
                    <th className="py-3 pl-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                  {vaultSessions.map((s) => (
                    <tr key={s.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                      <td className="py-3.5 pr-4">
                        <div className="font-medium text-slate-900 dark:text-slate-100">{s.fileName}</div>
                        <div className="font-mono text-xs text-slate-500 dark:text-slate-400">
                          {s.id} · {s.encrypted ? 'E2EE' : 'Plaintext'}
                          {s.burnAfterDownload ? ' · Burn on 1st download' : ''}
                        </div>
                      </td>
                      <td className="px-4 py-3.5 text-right font-mono text-xs text-slate-700 tabular-nums dark:text-slate-300">
                        {formatBytes(s.fileSize)}
                      </td>
                      <td className="px-4 py-3.5 text-right font-mono text-xs text-slate-700 tabular-nums dark:text-slate-300">
                        {s.uploadedChunks} / {s.totalChunks}
                      </td>
                      <td className="px-4 py-3.5 text-right font-mono text-xs text-slate-700 tabular-nums dark:text-slate-300">
                        {formatCountdown(s.expiresAt, nowTick)}
                      </td>
                      <td className="px-4 py-3.5 text-right font-mono text-xs text-slate-700 tabular-nums dark:text-slate-300">
                        {s.downloadCount}
                      </td>
                      <td className="py-3.5 pl-4 text-right">
                        <div className="inline-flex items-center gap-2">
                          {!s.encrypted && (
                            <button
                              type="button"
                              onClick={() => {
                                setReceiveInput(s.id);
                                setReceiveKey(null);
                                setReceiveMode('vault');
                                switchTab('receive');
                                void startReceiving('vault', s.id, null, supportsFileSystemAccess, true);
                              }}
                              className="inline-flex items-center gap-1 rounded-md bg-blue-700 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-800 whitespace-nowrap cursor-pointer dark:bg-blue-600 dark:hover:bg-blue-500"
                            >
                              <Download className="h-3 w-3" />
                              <span>Download</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              const cachedKey = getLocalSessionKey(s.id);
                              setReceiveInput(cachedKey ? `${s.id}#key=${cachedKey}` : s.id);
                              setReceiveKey(cachedKey);
                              setReceiveMode('vault');
                              switchTab('receive');
                              void startReceiving('vault', s.id, cachedKey, streamDirectToDisk, true);
                            }}
                            className="rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                          >
                            Receive
                          </button>
                          <button
                            type="button"
                            onClick={() => void deleteVaultSession(s.id)}
                            aria-label={`Delete ${s.fileName}`}
                            className="rounded-md border border-slate-200 bg-white p-1.5 text-slate-500 hover:border-red-200 hover:text-red-700 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-400 dark:hover:border-red-800 dark:hover:text-red-400"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* TAB 4: GOOGLE DRIVE */}
      {activeTab === 'drive' && (
        <GoogleDrivePanel
          onSendFileFromDrive={(file) => {
            resetSender();
            handleSelectFile(file);
            if (getDriveStreamSource(file)) {
              setMode('vault');
            }
            switchTab('send');
          }}
        />
      )}

      {/* Confirmation dialog before saving a received file to Google Drive */}
      {confirmSaveToDrive && receiveManifest && receivedBlob && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 px-4 dark:bg-slate-950/75"
        >
          <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-lg dark:border-slate-800 dark:bg-slate-900">
            <h4 className="text-base font-semibold text-slate-900 dark:text-white">
              Save received file to Google Drive?
            </h4>
            <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
              Confirm uploading <span className="font-medium text-slate-900 dark:text-white">{receiveManifest.fileName}</span> (
              {formatBytes(receivedBlob.size)}) to your connected Google Drive account.
            </p>

            {driveSaving && driveSaveProgress && (
              <div className="mt-4 rounded-lg border border-blue-200 bg-blue-50/60 p-3 dark:border-blue-900/70 dark:bg-blue-950/40">
                <div className="flex items-center justify-between text-xs font-medium text-slate-800 dark:text-slate-200">
                  <span>Uploading to Google Drive…</span>
                  <span className="font-mono tabular-nums">
                    {driveSaveProgress.total > 0
                      ? `${Math.min(100, Math.round((driveSaveProgress.uploaded / driveSaveProgress.total) * 100))}%`
                      : formatBytes(driveSaveProgress.uploaded)}
                  </span>
                </div>
                <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-blue-100 dark:bg-slate-800">
                  <div
                    className="h-full bg-blue-700 transition-all duration-150 dark:bg-blue-500"
                    style={{
                      width: `${
                        driveSaveProgress.total > 0
                          ? Math.min(100, Math.round((driveSaveProgress.uploaded / driveSaveProgress.total) * 100))
                          : 35
                      }%`,
                    }}
                  />
                </div>
              </div>
            )}

            {driveSaveError && (
              <div className="mt-3 flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 dark:border-red-900/70 dark:bg-red-950/50 dark:text-red-200">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{driveSaveError}</span>
              </div>
            )}

            <div className="mt-5 flex items-center justify-end gap-2.5">
              <button
                type="button"
                disabled={driveSaving}
                onClick={() => setConfirmSaveToDrive(false)}
                className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={driveSaving}
                onClick={() => void handleConfirmedSaveToDrive()}
                className="rounded-lg bg-blue-700 px-4 py-2 text-xs font-medium text-white hover:bg-blue-800 disabled:opacity-60 whitespace-nowrap cursor-pointer dark:bg-blue-600 dark:hover:bg-blue-500"
              >
                {driveSaving ? 'Uploading…' : 'Confirm Upload to Drive'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
