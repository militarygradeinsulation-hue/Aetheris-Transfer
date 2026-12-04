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
  downloadDriveFileAsFile,
  getDriveAccessToken,
  initDriveAuth,
  isGoogleWorkspaceDoc,
  isSafeExternalUrl,
  listDriveFiles,
  renameDriveFile,
  signInWithGoogleDrive,
  signOutGoogleDrive,
  uploadBlobToGoogleDrive,
  type DriveFileItem,
} from '../utils/googleDriveAuth';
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

  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const transferAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      transferAbortRef.current?.abort();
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

  const handlePullForTransfer = async (item: DriveFileItem) => {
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
    setActiveTransferLabel(`Fetching "${item.name}" from Google Drive…`);
    setTransferProgress({ loaded: 0, total: Number(item.size || 0) });

    try {
      const downloadedFile = await downloadDriveFileAsFile(
        token,
        item,
        (loaded, total) => {
          setTransferProgress({ loaded, total });
        },
        controller.signal
      );
      transferAbortRef.current = null;
      setActiveTransferLabel(null);
      setTransferProgress(null);
      onSendFileFromDrive(downloadedFile);
    } catch (err) {
      transferAbortRef.current = null;
      setActiveTransferLabel(null);
      setTransferProgress(null);
      if ((err as Error).name === 'AbortError') return;
      setDriveError(err instanceof Error ? err.message : 'Failed to fetch file from Google Drive.');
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
          <h3 className="text-lg font-semibold text-slate-900">Google Drive Workspace Bridge</h3>
          <p className="mt-0.5 text-sm text-slate-600">
            Pull files directly from Google Drive to beam over P2P or upload local files to your Drive.
          </p>
        </div>

        {!needsAuth && user && (
          <div className="flex flex-wrap items-center gap-3">
            <span className="font-mono text-xs text-slate-600">
              {user.email || user.displayName || 'Connected account'}
            </span>
            <button
              type="button"
              onClick={() => void handleLogout()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <LogOut className="h-3.5 w-3.5" />
              <span>Sign out</span>
            </button>
          </div>
        )}
      </div>

      {driveError && (
        <div className="mt-4 flex items-start gap-2.5 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{driveError}</span>
        </div>
      )}

      {driveSuccess && (
        <div className="mt-4 flex items-start gap-2.5 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{driveSuccess}</span>
        </div>
      )}

      {needsAuth ? (
        <div className="mt-6 rounded-xl border border-slate-200 bg-[#F8FAFC] px-6 py-10 text-center">
          <p className="text-sm font-semibold text-slate-900">
            Connect your Google account to access Google Drive
          </p>
          <p className="mx-auto mt-1.5 max-w-lg text-xs leading-relaxed text-slate-600">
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
                <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search Google Drive files by name…"
                  className="w-full rounded-lg border border-slate-200 bg-white py-2 pr-3 pl-9 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
                />
              </div>
              <button
                type="submit"
                disabled={loadingList}
                className="rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                Search
              </button>
              <button
                type="button"
                onClick={() => void loadFiles(searchQuery)}
                disabled={loadingList}
                aria-label="Refresh Google Drive list"
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loadingList ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
            </form>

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
                className="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-4 py-2 text-xs font-medium text-white hover:bg-blue-800 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Upload className="h-3.5 w-3.5" />
                <span>Upload File to Drive</span>
              </button>
            </div>
          </div>

          {/* Active Drive transfer bar */}
          {activeTransferLabel && transferProgress && (
            <div className="rounded-xl border border-blue-200 bg-blue-50/60 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-medium text-slate-900">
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
                    className="rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              </div>
              <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-blue-100">
                <div
                  className="h-full bg-blue-700 transition-all duration-150"
                  style={{ width: `${transferProgress.total > 0 ? pct : 35}%` }}
                />
              </div>
            </div>
          )}

          {/* File list */}
          {loadingList && files.length === 0 ? (
            <div className="space-y-2.5">
              <div className="h-12 rounded-lg bg-slate-100" />
              <div className="h-12 rounded-lg bg-slate-100" />
              <div className="h-12 rounded-lg bg-slate-100" />
            </div>
          ) : files.length === 0 ? (
            <div className="rounded-xl border border-slate-200 bg-[#F8FAFC] px-6 py-10 text-center">
              <p className="text-sm font-medium text-slate-900">No matching files found in Google Drive</p>
              <p className="mt-1 text-xs text-slate-500">
                Upload a file directly to Google Drive or clear your search filter.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto border-t border-slate-200">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-200 text-xs font-medium text-slate-500">
                    <th className="py-3 pr-4">File</th>
                    <th className="px-4 py-3 text-right">Size</th>
                    <th className="px-4 py-3 text-right">Modified</th>
                    <th className="py-3 pl-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {files.map((item) => {
                    const sizeBytes = Number(item.size || 0);
                    const modifiedLabel = item.modifiedTime
                      ? new Date(item.modifiedTime).toLocaleDateString()
                      : '—';
                    return (
                      <tr key={item.id} className="hover:bg-slate-50/70">
                        <td className="py-3 pr-4">
                          <div className="flex items-center gap-2.5">
                            <FileIcon className="h-4 w-4 shrink-0 text-slate-400" />
                            <div className="min-w-0">
                              <div className="max-w-xs truncate font-medium text-slate-900 sm:max-w-md">
                                {item.name}
                              </div>
                              <div className="font-mono text-[11px] text-slate-500">
                                {isGoogleWorkspaceDoc(item.mimeType)
                                  ? 'Google Workspace (exports on send)'
                                  : item.mimeType}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap">
                          {sizeBytes > 0 ? formatBytes(sizeBytes) : 'Doc'}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-xs text-slate-500 tabular-nums whitespace-nowrap">
                          {modifiedLabel}
                        </td>
                        <td className="py-3 pl-4 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={Boolean(activeTransferLabel)}
                              onClick={() => void handlePullForTransfer(item)}
                              className="inline-flex items-center gap-1.5 rounded-md bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              <Send className="h-3 w-3" />
                              <span>Send with Aetheris</span>
                            </button>
                            {isSafeExternalUrl(item.webViewLink) && (
                              <a
                                href={item.webViewLink}
                                target="_blank"
                                rel="noopener noreferrer"
                                aria-label={`Open ${item.name} in Google Drive`}
                                className="rounded-md border border-slate-200 bg-white p-1.5 text-slate-500 hover:bg-slate-50 hover:text-slate-900"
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
                              className="rounded-md border border-slate-200 bg-white p-1.5 text-slate-500 hover:bg-slate-50 hover:text-slate-900 cursor-pointer"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setPendingMutation({ type: 'delete', file: item })}
                              aria-label={`Delete ${item.name}`}
                              className="rounded-md border border-slate-200 bg-white p-1.5 text-slate-500 hover:border-red-200 hover:text-red-700 cursor-pointer"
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
                    className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap cursor-pointer"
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
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 px-4"
        >
          <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-lg">
            <h4 className="text-base font-semibold text-slate-900">
              {pendingMutation.type === 'delete'
                ? 'Delete file from Google Drive?'
                : 'Rename file in Google Drive?'}
            </h4>
            <p className="mt-2 text-sm leading-relaxed text-slate-600">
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
                className="mt-3 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
              />
            )}

            <div className="mt-5 flex items-center justify-end gap-2.5">
              <button
                type="button"
                disabled={mutating}
                onClick={() => setPendingMutation(null)}
                className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={mutating}
                onClick={() => void executeConfirmedMutation()}
                className={`rounded-lg px-4 py-2 text-xs font-medium text-white whitespace-nowrap cursor-pointer disabled:opacity-60 ${
                  pendingMutation.type === 'delete'
                    ? 'bg-red-700 hover:bg-red-800'
                    : 'bg-blue-700 hover:bg-blue-800'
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
