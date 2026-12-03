const CAPABILITIES = [
  {
    index: '01',
    title: '50 GB Single-File Streaming',
    detail:
      'Slices video masters, raw audio stems, ZIP archives, and disk images directly from storage without buffering entire payloads in RAM.',
  },
  {
    index: '02',
    title: 'Direct Device-to-Device First',
    detail:
      'Connects peers directly over WebRTC DataChannels via a single link or QR code, keeping relay servers out of the data path whenever NATs allow.',
  },
  {
    index: '03',
    title: 'Parallel Multi-Lane Segments',
    detail:
      'Splits transfers across up to 8 simultaneous channels with backpressure flow control to saturate high-bandwidth fiber links.',
  },
  {
    index: '04',
    title: 'Automatic Resume & Lossless Verification',
    detail:
      'Tracks verified chunks in persistent IndexedDB bitmaps and hashes every segment with SHA-256/BLAKE3 so interrupted links recover mid-file.',
  },
  {
    index: '05',
    title: 'Offline Ephemeral Vault & Auto-Deletion',
    detail:
      'Falls back to private temporary storage when recipients are offline, enforcing automatic TTL expiration or single-download purge.',
  },
  {
    index: '06',
    title: 'Cross-Platform & Progressive Playback',
    detail:
      'Works across Windows, macOS, iOS, and Android browsers while allowing contiguous video and audio segments to preview before transfer completion.',
  },
];

const ARCHITECTURE_STACK = [
  {
    component: 'Transfer engine',
    proposed: 'Rust',
    runtimeNote: 'Chunked streaming slicer + parallel lane scheduler running live in browser; Rust core targeted for native CLI/daemon',
  },
  {
    component: 'Direct transfers',
    proposed: 'WebRTC',
    runtimeNote: 'Active live via multi-lane RTCDataChannel + WebSocket signaling + Google STUN',
  },
  {
    component: 'High-speed native transfers',
    proposed: 'QUIC',
    runtimeNote: 'Proposed native transport for multi-Gbps WAN beyond browser SCTP ceilings',
  },
  {
    component: 'Private storage',
    proposed: 'Self-hosted object storage',
    runtimeNote: 'Active ephemeral chunked server vault with TTL sweeper and burn-after-download',
  },
  {
    component: 'File verification',
    proposed: 'BLAKE3',
    runtimeNote: 'Hardware-accelerated SHA-256 per-chunk digest active in browser; BLAKE3 in Rust core',
  },
  {
    component: 'Security',
    proposed: 'End-to-end encryption',
    runtimeNote: 'Active AES-GCM-256 client-side encryption with key isolated in URL fragment',
  },
  {
    component: 'Transfer recovery',
    proposed: 'Persistent chunk tracking',
    runtimeNote: 'Active IndexedDB chunk store + resume-bitmap handshake on peer reconnect',
  },
  {
    component: 'Interface',
    proposed: 'React / TypeScript',
    runtimeNote: 'Active web interface built with React 19, TypeScript, and Tailwind CSS',
  },
  {
    component: 'Desktop application',
    proposed: 'Tauri',
    runtimeNote: 'Proposed native desktop wrapper exposing direct filesystem I/O and QUIC',
  },
];

export function ArchitectureSection() {
  return (
    <section id="architecture" className="border-t border-slate-200 bg-[#F8FAFC] py-20">
      <div className="mx-auto max-w-6xl px-6">
        <div className="max-w-2xl">
          <p className="text-xs font-medium tracking-wide text-blue-700">
            System Capabilities &amp; Architecture
          </p>
          <h2 className="mt-2 text-3xl font-bold tracking-tight text-slate-900 text-balance">
            Direct transfers first. Private storage only when necessary.
          </h2>
          <p className="mt-3 text-base leading-relaxed text-slate-600">
            Built as an independent transfer engine rather than another cloud drive. STUN and TURN negotiation bridges restrictive NATs while preserving end-to-end privacy.
          </p>
        </div>

        {/* Numbered Capabilities Grid */}
        <div className="mt-12 grid grid-cols-1 gap-x-10 gap-y-10 border-t border-slate-200 pt-10 md:grid-cols-2 lg:grid-cols-3">
          {CAPABILITIES.map((cap) => (
            <div key={cap.index}>
              <div className="font-mono text-xs font-medium text-blue-700">{cap.index}.</div>
              <h3 className="mt-2 text-base font-semibold text-slate-900">{cap.title}</h3>
              <p className="mt-2 text-sm leading-relaxed text-slate-600">{cap.detail}</p>
            </div>
          ))}
        </div>

        {/* Technology Architecture Table */}
        <div className="mt-16 rounded-2xl border border-slate-200 bg-white">
          <div className="border-b border-slate-200 px-6 py-5">
            <h3 className="text-lg font-semibold text-slate-900">
              Technology Architecture
            </h3>
            <p className="mt-1 text-sm text-slate-600">
              WebRTC and AES-GCM-256 run directly in this browser engine; Rust, QUIC, and Tauri represent the native high-throughput roadmap.
            </p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-[#F8FAFC] text-xs font-medium text-slate-500">
                  <th className="px-6 py-3.5">Component</th>
                  <th className="px-6 py-3.5">Technology</th>
                  <th className="px-6 py-3.5">Implementation Notes</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {ARCHITECTURE_STACK.map((row) => (
                  <tr key={row.component} className="hover:bg-slate-50/70">
                    <td className="px-6 py-3.5 font-medium text-slate-900 whitespace-nowrap">
                      {row.component}
                    </td>
                    <td className="px-6 py-3.5 font-mono text-xs font-medium text-blue-700 whitespace-nowrap">
                      {row.proposed}
                    </td>
                    <td className="px-6 py-3.5 text-slate-600">
                      {row.runtimeNote}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </section>
  );
}
