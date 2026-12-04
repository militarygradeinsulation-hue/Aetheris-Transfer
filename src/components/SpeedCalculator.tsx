import { useMemo, useState } from 'react';
import { formatDuration } from '../utils/format';

const FILE_SIZE_PRESETS_GB = [1, 5, 10, 25, 50];
const SPEED_PRESETS_MBPS = [
  { label: '100 Mbps', mbps: 100 },
  { label: '500 Mbps', mbps: 500 },
  { label: '1 Gbps', mbps: 1000 },
  { label: '2.5 Gbps', mbps: 2500 },
  { label: '10 Gbps', mbps: 10000 },
];

export function SpeedCalculator() {
  const [fileSizeGb, setFileSizeGb] = useState<number>(50);
  const [speedMbps, setSpeedMbps] = useState<number>(1000);
  const [lanes, setLanes] = useState<number>(4);

  const metrics = useMemo(() => {
    // Decimal GB (50 GB = 50 * 10^9 bytes = 400 * 10^9 bits -> 400 sec @ 1 Gbps = 6 min 40 sec)
    const totalBytes = fileSizeGb * 1_000_000_000;
    const totalBits = totalBytes * 8;
    const theoreticalSec = totalBits / (speedMbps * 1_000_000);
    // Account for ~8% WebRTC/SCTP/DTLS framing overhead in real-world P2P
    const realisticSec = theoreticalSec * 1.08;
    const megabytesPerSec = (speedMbps / 8);
    const totalChunks1Mb = Math.ceil(totalBytes / (1024 * 1024));
    // Progressive playback buffer readiness (first 32 MB contiguous prefix)
    const playbackReadySec = (32 * 8) / speedMbps;

    return {
      theoreticalSec,
      realisticSec,
      megabytesPerSec,
      totalChunks1Mb,
      playbackReadySec,
    };
  }, [fileSizeGb, speedMbps]);

  return (
    <section id="calculator" className="border-t border-slate-200 bg-white py-20 dark:border-slate-800 dark:bg-[#0B1120]">
      <div className="mx-auto max-w-6xl px-6">
        <div className="grid grid-cols-1 gap-12 lg:grid-cols-12 lg:items-start">
          {/* Left: Interactive Controls */}
          <div className="lg:col-span-7">
            <p className="text-xs font-medium tracking-wide text-blue-700 dark:text-blue-400">
              Throughput Estimator
            </p>
            <h2 className="mt-2 text-3xl font-bold tracking-tight text-slate-900 text-balance dark:text-white">
              What speeds can direct transfers achieve?
            </h2>
            <p className="mt-3 max-w-xl text-base leading-relaxed text-slate-600 dark:text-slate-400">
              Actual 50 GB transfers cannot be instantaneous, but parallel lanes saturate gigabit links while progressive playback unlocks media before the final segment lands.
            </p>

            {/* File Size Control */}
            <div className="mt-8 space-y-3">
              <div className="flex items-baseline justify-between">
                <label htmlFor="calc-file-size" className="text-sm font-medium text-slate-900 dark:text-slate-100">
                  File size
                </label>
                <span className="font-mono text-lg font-semibold text-slate-900 tabular-nums dark:text-white">
                  {fileSizeGb} GB
                </span>
              </div>
              <input
                id="calc-file-size"
                type="range"
                min={0.5}
                max={50}
                step={0.5}
                value={fileSizeGb}
                onChange={(e) => setFileSizeGb(Number(e.target.value))}
                className="h-2 w-full cursor-pointer appearance-none rounded-lg bg-slate-200 accent-blue-700 dark:bg-slate-800 dark:accent-blue-500"
              />
              <div className="flex flex-wrap gap-2 pt-1">
                {FILE_SIZE_PRESETS_GB.map((gb) => (
                  <button
                    key={gb}
                    type="button"
                    onClick={() => setFileSizeGb(gb)}
                    className={`rounded-lg px-3.5 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      fileSizeGb === gb
                        ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950'
                        : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
                    }`}
                  >
                    {gb} GB
                  </button>
                ))}
              </div>
            </div>

            {/* Effective Connection Speed Control */}
            <div className="mt-8 space-y-3">
              <div className="flex items-baseline justify-between">
                <span className="text-sm font-medium text-slate-900 dark:text-slate-100">
                  Effective connection speed
                </span>
                <span className="font-mono text-sm font-medium text-slate-600 tabular-nums dark:text-slate-400">
                  {metrics.megabytesPerSec >= 100
                    ? `${metrics.megabytesPerSec.toFixed(0)} MB/s`
                    : `${metrics.megabytesPerSec.toFixed(1)} MB/s`}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
                {SPEED_PRESETS_MBPS.map((preset) => (
                  <button
                    key={preset.mbps}
                    type="button"
                    onClick={() => setSpeedMbps(preset.mbps)}
                    className={`rounded-lg px-3 py-2.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      speedMbps === preset.mbps
                        ? 'bg-blue-700 text-white dark:bg-blue-600'
                        : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                    }`}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Parallel Channels */}
            <div className="mt-7 flex flex-wrap items-center justify-between gap-4 border-t border-slate-200 pt-6 dark:border-slate-800">
              <div>
                <p className="text-sm font-medium text-slate-900 dark:text-slate-100">Parallel DataChannel lanes</p>
                <p className="text-xs text-slate-500 dark:text-slate-400">Simultaneous segment streams per peer session</p>
              </div>
              <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
                {[1, 2, 4, 8].map((count) => (
                  <button
                    key={count}
                    type="button"
                    onClick={() => setLanes(count)}
                    className={`rounded-md px-3 py-1.5 font-mono text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      lanes === count
                        ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-950 dark:text-white'
                        : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                    }`}
                  >
                    {count}x
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Right: Live Result Readout */}
          <div className="rounded-xl border border-slate-200 bg-[#F8FAFC] p-8 lg:col-span-5 dark:border-slate-800 dark:bg-slate-900">
            <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Theoretical transfer time
            </p>
            <div className="mt-2 font-mono text-4xl font-semibold tracking-tight text-slate-900 tabular-nums sm:text-5xl dark:text-white">
              {formatDuration(metrics.theoreticalSec)}
            </div>
            <p className="mt-2 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
              Excludes disk I/O ceilings and network interruptions. With typical WebRTC DTLS/SCTP framing (~8% overhead), expect{' '}
              <span className="font-mono font-medium text-slate-700 tabular-nums dark:text-slate-200">
                {formatDuration(metrics.realisticSec)}
              </span>
              .
            </p>

            <dl className="mt-8 divide-y divide-slate-200 border-t border-slate-200 text-sm dark:divide-slate-800 dark:border-slate-800">
              <div className="flex items-center justify-between py-3.5">
                <dt className="text-slate-600 dark:text-slate-400">Sustained wire rate</dt>
                <dd className="font-mono font-medium text-slate-900 tabular-nums dark:text-slate-100">
                  {metrics.megabytesPerSec.toFixed(1)} MB/s
                </dd>
              </div>
              <div className="flex items-center justify-between py-3.5">
                <dt className="text-slate-600 dark:text-slate-400">1 MB verifiable chunks</dt>
                <dd className="font-mono font-medium text-slate-900 tabular-nums dark:text-slate-100">
                  {metrics.totalChunks1Mb.toLocaleString()}
                </dd>
              </div>
              <div className="flex items-center justify-between py-3.5">
                <dt className="text-slate-600 dark:text-slate-400">Per-lane share ({lanes} lanes)</dt>
                <dd className="font-mono font-medium text-slate-900 tabular-nums dark:text-slate-100">
                  {(speedMbps / lanes).toFixed(0)} Mbps
                </dd>
              </div>
              <div className="flex items-center justify-between py-3.5">
                <dt className="text-slate-600 dark:text-slate-400">Progressive playback start</dt>
                <dd className="font-mono font-medium text-blue-700 tabular-nums dark:text-blue-400">
                  {metrics.playbackReadySec < 1
                    ? `${Math.round(metrics.playbackReadySec * 1000)} ms`
                    : formatDuration(metrics.playbackReadySec)}
                </dd>
              </div>
            </dl>
          </div>
        </div>
      </div>
    </section>
  );
}
