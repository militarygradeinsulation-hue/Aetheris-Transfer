import type { User } from 'firebase/auth';
import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  File as FileIcon,
  LogOut,
  Pencil,
  RefreshCw,
  Search,
  Send,
  Trash2,
  Upload,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { formatBytes } from '../utils/format';
import {
  deleteDriveFile,
  getDriveAccessToken,
  initDriveAuth,
  isGoogleWorkspaceDoc,
  isSafeExternalUrl,
  listDriveFiles,
  prepareDriveFileForTransfer,
  renameDriveFile,
  signInWithGoogleDrive,
  signOutGoogleDrive,
  uploadBlobToGoogleDrive,
  type DriveFileItem,
} from '../utils/googleDriveAuth';
import { isStudioMedia, sendDriveToVerbatim } from '../utils/verbatimBridge';
import { GoogleSignInButton } from './GoogleSignInButton';

interface GoogleDrivePanelProps {
  onSendFileFromDrive: (file: File) => void;
}

type PendingMutation =
  | { type: 'delete'; file: DriveFileItem }
  | { type: 'rename'; file: DriveFileItem; nextName: string };

export function GoogleDrivePanel({ onSendFileFromDrive }: GoogleDrivePanelProps) {
  const [needsAuth, setNeedsAuth] = useState<boolean>(true);
  const [user, setUser] = useState<User | null>(null);
  const [isLoggingIn, setIsLoggingIn] = useState<boolean>(false);

  const [files, setFiles] = useState<DriveFileItem[]>([]);
  const [nextPageToken, setNextPageToken] = useState<string | undefined>(undefined);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [loadingList, setLoadingList] = useState<boolean>(false);
  const [driveError, setDriveError] = useState<string | null>(null);
  const [driveSuccess, setDriveSuccess] = useState<string | null>(null);

  const [activeTransferLabel, setActiveTransferLabel] = useState<string | null>(null);
  const [transferProgress, setTransferProgress] = useState<{ loaded: number; total: number } | null>(
    null
  );

  const [pendingMutation, setPendingMutation] = useState<PendingMutation | null>(null);
  const [mutating, setMutating] = useState<boolean>(false);

  const studioStop = useRef<(() => void) | null>(null);
  const [studioBusy, setStudioBusy] = useState(false);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const transferAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      transferAbortRef.current?.abort();
      studioStop.current?.();
    };
  }, []);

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

  useEffect(() => {
    const unsub = initDriveAuth(
      (authedUser) => {
        setUser(authedUser);
        setNeedsAuth(false);
        void loadFiles('');
      },
      (firebaseUser) => {
        setUser(firebaseUser);
        setNeedsAuth(true);
      }
    );
    return unsub;
  }, [loadFiles]);

  const handleLogin = async () => {
    setIsLoggingIn(true);
    setDriveError(null);
    setDriveSuccess(null);
    try {
      const result = await signInWithGoogleDrive();
      setUser(result.user);
      setNeedsAuth(false);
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
    studioStop.current?.(); studioStop.current = null; setStudioBusy(false);
    await signOutGoogleDrive();
    setUser(null);
    setFiles([]);
    setNextPageToken(undefined);
    setNeedsAuth(true);
    setDriveSuccess(null);
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void loadFiles(searchQuery);
  };

  const handleSendToStudio = (item: DriveFileItem) => {
    const accessToken = getDriveAccessToken();
    if (!accessToken) { setNeedsAuth(true); return; }
    studioStop.current?.();
    setDriveError(null); setDriveSuccess(null); setStudioBusy(true);
    try {
      studioStop.current = sendDriveToVerbatim({
        fileId: item.id, accessToken, fileName: item.name, fileSize: Number(item.size),
        mimeType: item.mimeType, lastModified: Date.parse(item.modifiedTime || '') || 0,
      }, message => {
        setDriveSuccess(message);
        if (/saved in|cancelled|closed|expired/i.test(message)) setStudioBusy(false);
      });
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

  const pct =
    transferProgress && transferProgress.total > 0
      ? Math.min(100, Math.round((transferProgress.loaded / transferProgress.total) * 100))
      : 0;

  return (
    <div className="p-6 sm:p-8">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h3 className="text-lg font-semibold text-slate-900 dark:text-white">Google Drive Workspace Bridge</h3>
          <p className="mt-0.5 text-sm text-slate-600 dark:text-slate-400">
            Stream binary Drive files up to 50 GB directly over P2P with zero browser storage, or upload local files to your Drive.
          </p>
        </div>

        {!needsAuth && user && (
          <div className="flex flex-wrap items-center gap-3">
            <span className="font-mono text-xs text-slate-600 dark:text-slate-400">
              {user.email || user.displayName || 'Connected account'}
            </span>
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
            Connect your Google account to access Google Drive
          </p>
          <p className="mx-auto mt-1.5 max-w-lg text-xs leading-relaxed text-slate-600 dark:text-slate-400">
            Tokens stay strictly in browser memory during this session and authorize direct transfers between your Google Drive and Aetheris peer sessions.
          </p>
          <div className="mt-5 flex justify-center">
            <GoogleSignInButton
              onClick={() => void handleLogin()}
              disabled={isLoggingIn}
              label={isLoggingIn ? 'Connecting…' : 'Sign in with Google'}
            />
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

            {studioBusy && <button type="button" onClick={() => { studioStop.current?.(); studioStop.current = null; setStudioBusy(false); setDriveSuccess('Studio transfer stopped.'); }} className="rounded-md border px-3 py-2 text-xs">Cancel Studio transfer</button>}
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
              <p className="text-sm font-medium text-slate-900 dark:text-white">No matching files found in Google Drive</p>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Upload a file directly to Google Drive or clear your search filter.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto border-t border-slate-200 dark:border-slate-800">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-200 text-xs font-medium text-slate-500 dark:border-slate-800 dark:text-slate-400">
                    <th className="py-3 pr-4">File</th>
                    <th className="px-4 py-3 text-right">Size</th>
                    <th className="px-4 py-3 text-right">Modified</th>
                    <th className="py-3 pl-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                  {files.map((item) => {
                    const sizeBytes = Number(item.size || 0);
                    const modifiedLabel = item.modifiedTime
                      ? new Date(item.modifiedTime).toLocaleDateString()
                      : '—';
                    return (
                      <tr key={item.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                        <td className="py-3 pr-4">
                          <div className="flex items-center gap-2.5">
                            <FileIcon className="h-4 w-4 shrink-0 text-slate-400 dark:text-slate-500" />
                            <div className="min-w-0">
                              <div className="max-w-xs truncate font-medium text-slate-900 sm:max-w-md dark:text-slate-100">
                                {item.name}
                              </div>
                              <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                                {isGoogleWorkspaceDoc(item.mimeType)
                                  ? 'Google Workspace (exports on send)'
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
                              onClick={() => void handlePullForTransfer(item)}
                              className="inline-flex items-center gap-1.5 rounded-md bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white"
                            >
                              <Send className="h-3 w-3" />
                              <span>Send with Aetheris</span>
                            </button>
                            {isStudioMedia(item.name, item.mimeType, sizeBytes) && <button type="button" disabled={studioBusy} onClick={() => handleSendToStudio(item)} className="inline-flex items-center gap-1 rounded-md bg-blue-700 px-2.5 py-1.5 text-xs font-medium text-white disabled:opacity-50 whitespace-nowrap"><Send className="h-3 w-3" />Send to Verbatim Studio</button>}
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
