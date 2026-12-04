import { Moon, Sun } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ArchitectureSection } from './components/ArchitectureSection';
import { EcosystemSection } from './components/EcosystemSection';
import { SpeedCalculator } from './components/SpeedCalculator';
import { TransferConsole } from './components/TransferConsole';

export default function App() {
  const [requestedTab, setRequestedTab] = useState<'send' | 'receive' | 'vault' | 'drive'>('send');
  const [darkMode, setDarkMode] = useState<boolean>(() => {
    if (typeof document === 'undefined') return false;
    return document.documentElement.classList.contains('dark');
  });

  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
    try {
      localStorage.setItem('aetheris-theme', darkMode ? 'dark' : 'light');
    } catch {
      // ignore storage errors
    }
  }, [darkMode]);

  const jumpToSend = () => {
    setRequestedTab('send');
    document.getElementById('transfer')?.scrollIntoView({ behavior: 'smooth' });
  };

  return (
    <div id="top" className="min-h-screen bg-[#F8FAFC] text-[#0F172A] transition-colors dark:bg-[#090D16] dark:text-slate-100">
      {/* Strict 3-Zone Top Navigation Bar */}
      <header className="border-b border-slate-200 bg-white/95 backdrop-blur-xs dark:border-slate-800 dark:bg-[#0B1120]/95">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-8 px-6 py-4">
          {/* Zone 1: Single-line brand wordmark */}
          <a
            href="#top"
            className="text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 dark:text-white"
          >
            Aetheris Transfer
          </a>

          {/* Zone 2: Clean single-line navigation links */}
          <nav className="hidden items-center gap-7 text-sm font-medium text-slate-600 md:flex dark:text-slate-400">
            <a
              href="#transfer"
              className="transition-colors hover:text-slate-900 hover:underline underline-offset-4 whitespace-nowrap shrink-0 dark:hover:text-white"
            >
              Transfer
            </a>
            <a
              href="#calculator"
              className="transition-colors hover:text-slate-900 hover:underline underline-offset-4 whitespace-nowrap shrink-0 dark:hover:text-white"
            >
              Calculator
            </a>
            <a
              href="#architecture"
              className="transition-colors hover:text-slate-900 hover:underline underline-offset-4 whitespace-nowrap shrink-0 dark:hover:text-white"
            >
              Architecture
            </a>
            <a
              href="#ecosystem"
              className="transition-colors hover:text-slate-900 hover:underline underline-offset-4 whitespace-nowrap shrink-0 dark:hover:text-white"
            >
              Ecosystem
            </a>
          </nav>

          {/* Zone 3: Theme Toggle + Primary Action */}
          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() => setDarkMode((prev) => !prev)}
              aria-label={darkMode ? 'Switch to light mode' : 'Switch to dark mode'}
              title={darkMode ? 'Switch to light mode' : 'Switch to dark mode'}
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-700 transition-colors hover:bg-slate-50 hover:text-slate-900 cursor-pointer dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
            >
              {darkMode ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
            <button
              type="button"
              onClick={jumpToSend}
              className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 whitespace-nowrap shrink-0 cursor-pointer dark:bg-blue-600 dark:hover:bg-blue-500"
            >
              Send Files
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main>
        {/* Hero & Live Transfer Engine */}
        <section id="transfer" className="py-14 sm:py-16">
          <div className="mx-auto max-w-6xl px-6">
            <div className="max-w-3xl">
              <p className="text-xs font-medium tracking-wide text-blue-700 dark:text-blue-400">
                Independent P2P &amp; Ephemeral Transfer Engine
              </p>
              <h1 className="mt-2.5 text-4xl font-bold tracking-tight text-slate-900 text-balance sm:text-5xl dark:text-white">
                Direct 50 GB file transfers between devices.
              </h1>
              <p className="mt-4 max-w-2xl text-base leading-relaxed text-slate-600 dark:text-slate-400">
                Move raw video, audio masters, archives, and documents straight from sender to recipient over parallel WebRTC channels—without cloud storage lock-in.
              </p>
            </div>

            <div className="mt-10">
              <TransferConsole
                requestedTab={requestedTab}
                onTabChange={(tab) => setRequestedTab(tab)}
              />
            </div>
          </div>
        </section>

        {/* Interactive Speed Calculator */}
        <SpeedCalculator />

        {/* Capabilities & Architecture Matrix */}
        <ArchitectureSection />

        {/* Ecosystem API Integration */}
        <EcosystemSection />
      </main>

      {/* Quiet Footer */}
      <footer className="border-t border-slate-200 bg-[#F8FAFC] py-10 dark:border-slate-800 dark:bg-[#090D16]">
        <div className="mx-auto flex max-w-6xl flex-col items-start justify-between gap-4 px-6 text-xs text-slate-500 sm:flex-row sm:items-center dark:text-slate-400">
          <div className="font-medium text-slate-700 dark:text-slate-300">
            Aetheris Transfer · Direct WebRTC &amp; Ephemeral Vault Engine
          </div>
          <div className="flex items-center gap-6">
            <a href="#transfer" className="hover:text-slate-900 dark:hover:text-white">
              Transfer
            </a>
            <a href="#calculator" className="hover:text-slate-900 dark:hover:text-white">
              Calculator
            </a>
            <a href="#architecture" className="hover:text-slate-900 dark:hover:text-white">
              Architecture
            </a>
            <a href="#ecosystem" className="hover:text-slate-900 dark:hover:text-white">
              Ecosystem
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}
