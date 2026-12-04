import { Check, Copy, Play } from 'lucide-react';
import { useState } from 'react';
import type { EcosystemAppSpec } from '../types/transfer';

const ECOSYSTEM_APPS: EcosystemAppSpec[] = [
  {
    id: 'verbatim-studio',
    name: 'The Verbatim Studio',
    domain: '4K & ProRes Video Stems',
    primaryPayload: 'master_edit_4k_prores.mov',
    typicalFileRange: '8 GB – 48 GB per session',
    preferredTransport: 'Direct WebRTC 4-lane parallel stream',
    webhookEvent: 'transfer.verified.verbatim',
  },
  {
    id: 'clearcast-studio',
    name: 'Clearcast Studio',
    domain: 'Broadcast Audio & Masters',
    primaryPayload: 'episode_142_multitrack_master.zip',
    typicalFileRange: '2 GB – 18 GB per episode',
    preferredTransport: 'WebRTC P2P with 24h Ephemeral Vault fallback',
    webhookEvent: 'transfer.verified.clearcast',
  },
  {
    id: 'aetheris-tech',
    name: 'Aetheris Technology',
    domain: 'Firmware & CAD Bundles',
    primaryPayload: 'aetheris_node_v4_firmware_image.bin',
    typicalFileRange: '500 MB – 12 GB per release',
    preferredTransport: 'E2EE AES-GCM-256 + SHA-256 verified vault',
    webhookEvent: 'transfer.verified.hardware',
  },
  {
    id: 'ask-intros',
    name: 'Ask Intros',
    domain: 'Intro Reels & Press Kits',
    primaryPayload: 'executive_intro_reel_hdr.mp4',
    typicalFileRange: '1.2 GB – 14 GB per package',
    preferredTransport: 'Progressive playback stream',
    webhookEvent: 'transfer.verified.intros',
  },
];

export function EcosystemSection() {
  const [selectedId, setSelectedId] = useState<EcosystemAppSpec['id']>('verbatim-studio');
  const [copiedCode, setCopiedCode] = useState(false);
  const [handshakeLoading, setHandshakeLoading] = useState(false);
  const [handshakeResult, setHandshakeResult] = useState<{
    sessionId: string;
    receivePath: string;
    recommendedChunkBytes: number;
  } | null>(null);
  const [handshakeError, setHandshakeError] = useState<string | null>(null);

  const selected = ECOSYSTEM_APPS.find((a) => a.id === selectedId) || ECOSYSTEM_APPS[0];

  const sdkSnippet = `const res = await fetch('/api/v1/transfers/handshake', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    appId: '${selected.id}',
    fileName: '${selected.primaryPayload}',
    fileSize: 12884901888, // 12 GB
    mimeType: 'application/octet-stream',
    ttlSeconds: 3600
  })
});

const { sessionId, signalingPath, receivePath } = await res.json();`;

  const copySnippet = async () => {
    await navigator.clipboard.writeText(sdkSnippet);
    setCopiedCode(true);
    setTimeout(() => setCopiedCode(false), 1800);
  };

  const runLiveHandshake = async () => {
    setHandshakeLoading(true);
    setHandshakeError(null);
    try {
      const res = await fetch('/api/v1/transfers/handshake', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          appId: selected.id,
          fileName: selected.primaryPayload,
          fileSize: 12884901888,
          mimeType: 'application/octet-stream',
          ttlSeconds: 3600,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Handshake failed');
      }
      setHandshakeResult({
        sessionId: data.sessionId,
        receivePath: data.receivePath,
        recommendedChunkBytes: data.recommendedChunkBytes,
      });
    } catch (err) {
      setHandshakeError(err instanceof Error ? err.message : 'Handshake request failed');
    } finally {
      setHandshakeLoading(false);
    }
  };

  return (
    <section id="ecosystem" className="border-t border-slate-200 bg-white py-20 dark:border-slate-800 dark:bg-[#0B1120]">
      <div className="mx-auto max-w-6xl px-6">
        <div className="max-w-2xl">
          <p className="text-xs font-medium tracking-wide text-blue-700 dark:text-blue-400">
            Unified Transfer API
          </p>
          <h2 className="mt-2 text-3xl font-bold tracking-tight text-slate-900 text-balance dark:text-white">
            Shared transport infrastructure across every Aetheris system.
          </h2>
          <p className="mt-3 text-base leading-relaxed text-slate-600 dark:text-slate-400">
            Instead of maintaining separate upload pipelines for each studio or product, every application connects through one WebRTC signaling and ephemeral vault API.
          </p>
        </div>

        <div className="mt-10 grid grid-cols-1 gap-8 lg:grid-cols-12">
          {/* Left: Studio Selector List */}
          <div className="divide-y divide-slate-200 rounded-xl border border-slate-200 bg-[#F8FAFC] lg:col-span-5 dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-900">
            {ECOSYSTEM_APPS.map((app) => {
              const active = app.id === selectedId;
              return (
                <button
                  key={app.id}
                  type="button"
                  onClick={() => {
                    setSelectedId(app.id);
                    setHandshakeResult(null);
                    setHandshakeError(null);
                  }}
                  className={`flex w-full flex-col px-5 py-4 text-left transition-colors cursor-pointer ${
                    active
                      ? 'bg-white dark:bg-slate-800/80'
                      : 'hover:bg-white/60 dark:hover:bg-slate-800/40'
                  }`}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className={`text-sm font-semibold ${active ? 'text-blue-700 dark:text-blue-400' : 'text-slate-900 dark:text-slate-100'}`}>
                      {app.name}
                    </span>
                    <span className="font-mono text-xs text-slate-500 tabular-nums dark:text-slate-400">
                      {app.typicalFileRange}
                    </span>
                  </div>
                  <span className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                    {app.domain} · {app.preferredTransport}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Right: Live API Handshake & SDK Snippet */}
          <div className="rounded-xl border border-slate-200 bg-[#0F172A] p-6 text-slate-100 lg:col-span-7 dark:border-slate-800 dark:bg-slate-950">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-4">
              <div>
                <p className="text-sm font-semibold text-white">{selected.name}</p>
                <p className="font-mono text-xs text-slate-400">
                  POST /api/v1/transfers/handshake · Event: {selected.webhookEvent}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void copySnippet()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {copiedCode ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  <span>{copiedCode ? 'Copied' : 'Copy SDK'}</span>
                </button>
                <button
                  type="button"
                  disabled={handshakeLoading}
                  onClick={() => void runLiveHandshake()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Play className="h-3.5 w-3.5" />
                  <span>{handshakeLoading ? 'Testing…' : 'Test API Handshake'}</span>
                </button>
              </div>
            </div>

            <pre className="mt-4 overflow-x-auto font-mono text-xs leading-relaxed text-slate-200">
              <code>{sdkSnippet}</code>
            </pre>

            {handshakeResult && (
              <div className="mt-5 rounded-lg border border-slate-700 bg-slate-900/90 p-4 font-mono text-xs text-slate-200">
                <div className="text-emerald-400">201 Created — Live API Response</div>
                <div className="mt-1.5 grid grid-cols-1 gap-1 text-slate-300 sm:grid-cols-2">
                  <span>sessionId: {handshakeResult.sessionId}</span>
                  <span>chunkBytes: {handshakeResult.recommendedChunkBytes.toLocaleString()} B</span>
                </div>
                <div className="mt-1 text-slate-400">receivePath: {handshakeResult.receivePath}</div>
              </div>
            )}

            {handshakeError && (
              <div className="mt-5 rounded-lg border border-red-800 bg-red-950/60 p-3 text-xs text-red-200">
                {handshakeError}
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
