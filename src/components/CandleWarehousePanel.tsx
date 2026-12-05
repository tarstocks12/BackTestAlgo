import { useEffect, useState } from 'react';
import { Database, Download, Square, RefreshCw } from 'lucide-react';
import type { CandleTf, WarehouseSummary, WatchlistKey } from '../types/lab';

interface CandleWarehousePanelProps {
  onWarehouseUpdated: () => void;
}

const WATCHLISTS: { key: WatchlistKey; label: string }[] = [
  { key: 'nifty50', label: 'Nifty 50' },
  { key: 'personal', label: 'Personal 143' },
  { key: 'fno', label: 'NSE F&O' },
  { key: 'nifty500', label: 'Nifty 500' },
  { key: 'all', label: 'All NSE' },
];

const ALL_TFS: { key: CandleTf; label: string }[] = [
  { key: '1m', label: '1m' },
  { key: '5m', label: '5m' },
  { key: '15m', label: '15m' },
  { key: '60m', label: '1H (60m)' },
  { key: '1D', label: '1D' },
  { key: '1W', label: '1W' },
];

function fmtDate(sec: number | null): string {
  if (!sec) return '—';
  return new Date(sec * 1000).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export default function CandleWarehousePanel({ onWarehouseUpdated }: CandleWarehousePanelProps) {
  const [summary, setSummary] = useState<WarehouseSummary | null>(null);
  const [watchlist, setWatchlist] = useState<WatchlistKey>('nifty50');
  const [selectedTfs, setSelectedTfs] = useState<CandleTf[]>(['5m', '15m', '60m', '1D']);
  const [maxSymbols, setMaxSymbols] = useState<number>(50);
  const [forceRefresh, setForceRefresh] = useState(false);
  const [loading, setLoading] = useState(false);

  async function fetchSummary() {
    try {
      const res = await fetch('/api/warehouse/summary');
      if (res.ok) {
        const json = (await res.json()) as WarehouseSummary;
        setSummary(json);
      }
    } catch {
      // ignore transient
    }
  }

  useEffect(() => {
    fetchSummary();
  }, []);

  useEffect(() => {
    if (!summary?.backfill.running) return;
    const id = setInterval(() => {
      fetchSummary();
      onWarehouseUpdated();
    }, 1200);
    return () => clearInterval(id);
  }, [summary?.backfill.running, onWarehouseUpdated]);

  function toggleTf(tf: CandleTf) {
    setSelectedTfs((prev) =>
      prev.includes(tf) ? (prev.length > 1 ? prev.filter((x) => x !== tf) : prev) : [...prev, tf]
    );
  }

  async function startBackfill() {
    setLoading(true);
    try {
      await fetch('/api/backfill/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          watchlist,
          timeframes: selectedTfs,
          forceRefresh,
          maxSymbols,
        }),
      });
      await fetchSummary();
    } finally {
      setLoading(false);
    }
  }

  async function cancelBackfill() {
    await fetch('/api/backfill/cancel', { method: 'POST' });
    await fetchSummary();
  }

  const bf = summary?.backfill;
  const pct =
    bf && bf.totalTasks > 0 ? Math.min(100, Math.round((bf.completedTasks / bf.totalTasks) * 100)) : 0;

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-800 pb-5">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-50">
            Persistent SQLite Candle Warehouse
          </h1>
          <p className="mt-1 text-sm text-slate-400 max-w-2xl">
            Rate-limited backfill queue (2.5 req/sec with exponential backoff) persisting NSE session-aligned OHLCV bars locally
            so repeated backtests and live scans reuse stored history without re-downloading.
          </p>
        </div>
        <button
          type="button"
          onClick={fetchSummary}
          className="flex items-center gap-2 rounded-lg border border-slate-700 bg-[#111827] px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Refresh Stats
        </button>
      </div>

      {/* Top KPI Strip */}
      <div className="grid grid-cols-2 gap-4 md:grid-cols-4 border-b border-slate-800 pb-6">
        <div>
          <div className="text-xs text-slate-400">Stored OHLCV Bars</div>
          <div className="mt-1 text-2xl font-semibold text-slate-50 font-mono-num">
            {(summary?.totalCandles ?? 0).toLocaleString('en-IN')}
          </div>
        </div>
        <div>
          <div className="text-xs text-slate-400">Unique NSE Symbols</div>
          <div className="mt-1 text-2xl font-semibold text-slate-50 font-mono-num">
            {summary?.totalSymbols ?? 0}
          </div>
        </div>
        <div>
          <div className="text-xs text-slate-400">SQLite Store Size</div>
          <div className="mt-1 text-2xl font-semibold text-slate-50 font-mono-num">
            {summary ? `${(summary.dbSizeKb / 1024).toFixed(2)} MB` : '0.00 MB'}
          </div>
        </div>
        <div>
          <div className="text-xs text-slate-400">Queue State</div>
          <div className="mt-1 text-2xl font-semibold font-mono-num text-sky-400">
            {bf?.running ? `${pct}% Running` : 'Idle'}
          </div>
        </div>
      </div>

      {/* Backfill Queue Launcher */}
      <div className="rounded-xl border border-slate-800 bg-[#111827] p-5 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <Database className="h-4 w-4 text-sky-400" />
            <h2 className="font-display text-base font-semibold text-slate-100">
              Rate-Limited Watchlist Backfill Queue
            </h2>
          </div>
          <div className="text-xs text-slate-400 font-mono-num">
            Incremental append · Backoff retries on HTTP 429
          </div>
        </div>

        <div className="grid grid-cols-1 gap-5 md:grid-cols-3">
          {/* Watchlist */}
          <div>
            <label className="block text-xs font-medium text-slate-400 mb-2">Watchlist</label>
            <div className="flex flex-wrap gap-1.5">
              {WATCHLISTS.map((w) => {
                const count = summary?.watchlistCounts?.[w.key];
                return (
                  <button
                    key={w.key}
                    type="button"
                    onClick={() => {
                      setWatchlist(w.key);
                      if (count) setMaxSymbols(Math.min(count, w.key === 'nifty50' ? 50 : 143));
                    }}
                    className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      watchlist === w.key
                        ? 'bg-sky-500 text-slate-950'
                        : 'bg-[#0B0F17] text-slate-300 border border-slate-800 hover:border-slate-700'
                    }`}
                  >
                    {w.label} {count != null ? `(${count})` : ''}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Timeframes */}
          <div>
            <label className="block text-xs font-medium text-slate-400 mb-2">Timeframes to Persist</label>
            <div className="flex flex-wrap gap-1.5">
              {ALL_TFS.map((t) => {
                const active = selectedTfs.includes(t.key);
                return (
                  <button
                    key={t.key}
                    type="button"
                    onClick={() => toggleTf(t.key)}
                    className={`rounded-md px-2.5 py-1.5 text-xs font-medium font-mono-num transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      active
                        ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                        : 'bg-[#0B0F17] text-slate-400 border border-slate-800 hover:text-slate-200'
                    }`}
                  >
                    {t.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Batch Cap + Action */}
          <div className="flex flex-col justify-between gap-3">
            <div className="flex items-center gap-4">
              <div className="flex-1">
                <label className="block text-xs font-medium text-slate-400 mb-1.5">
                  Symbol Batch Limit
                </label>
                <input
                  type="number"
                  min={5}
                  max={2500}
                  value={maxSymbols}
                  onChange={(e) => setMaxSymbols(Math.max(5, Number(e.target.value) || 50))}
                  className="w-full rounded-lg border border-slate-700 bg-[#0B0F17] px-3 py-1.5 text-xs font-mono-num text-slate-100 focus:border-sky-500 focus:outline-none"
                />
              </div>
              <label className="mt-5 flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={forceRefresh}
                  onChange={(e) => setForceRefresh(e.target.checked)}
                  className="rounded border-slate-600 bg-[#0B0F17] text-sky-500 focus:ring-sky-500"
                />
                Force re-fetch
              </label>
            </div>

            <div className="flex items-center gap-2">
              {!bf?.running ? (
                <button
                  type="button"
                  disabled={loading}
                  onClick={startBackfill}
                  className="flex flex-1 items-center justify-center gap-2 rounded-lg bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 transition-colors whitespace-nowrap cursor-pointer"
                >
                  <Download className="h-3.5 w-3.5" />
                  Start Backfill Queue
                </button>
              ) : (
                <button
                  type="button"
                  onClick={cancelBackfill}
                  className="flex flex-1 items-center justify-center gap-2 rounded-lg bg-rose-500/20 border border-rose-500/40 px-4 py-2 text-xs font-semibold text-rose-300 hover:bg-rose-500/30 transition-colors whitespace-nowrap cursor-pointer"
                >
                  <Square className="h-3.5 w-3.5" />
                  Stop Queue
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Progress Bar */}
        {bf && (bf.running || bf.completedTasks > 0) && (
          <div className="space-y-2 border-t border-slate-800 pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono-num">
              <span className="text-slate-200">
                {bf.running
                  ? `Fetching ${bf.currentSymbol ?? '…'} (${bf.currentTf ?? '—'}) via ${bf.broker}`
                  : `Last run finished · ${bf.candlesStored.toLocaleString('en-IN')} candles written`}
              </span>
              <span className="text-slate-400">
                {bf.completedTasks}/{bf.totalTasks} tasks · {bf.failedTasks} failed · {bf.rateBackoffCount} rate backoffs
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
              <div
                className="h-full bg-sky-400 transition-all duration-300"
                style={{ width: `${pct}%` }}
              />
            </div>
            {bf.lastError && (
              <div className="text-[11px] text-amber-400 font-mono-num">
                Last warning: {bf.lastError}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Coverage Table by Timeframe */}
      <div className="overflow-x-auto rounded-xl border border-slate-800 bg-[#111827]">
        <table className="w-full text-left text-xs">
          <thead>
            <tr className="border-b border-slate-800 text-slate-400">
              <th className="px-4 py-3 font-medium">Timeframe</th>
              <th className="px-4 py-3 font-medium text-right">Stored Symbols</th>
              <th className="px-4 py-3 font-medium text-right">Total Candles</th>
              <th className="px-4 py-3 font-medium text-right">Earliest Bar (IST)</th>
              <th className="px-4 py-3 font-medium text-right">Latest Bar (IST)</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/70 font-mono-num">
            {(summary?.coverageByTf ?? []).map((row) => (
              <tr key={row.tf} className="hover:bg-slate-800/30 transition-colors">
                <td className="px-4 py-3 font-semibold text-slate-100">
                  {row.tf === '60m' ? '1H (60m)' : row.tf}
                </td>
                <td className="px-4 py-3 text-right text-slate-200">{row.symbolCount}</td>
                <td className="px-4 py-3 text-right text-slate-200">
                  {row.candleCount.toLocaleString('en-IN')}
                </td>
                <td className="px-4 py-3 text-right text-slate-400">{fmtDate(row.earliestTime)}</td>
                <td className="px-4 py-3 text-right text-slate-300">{fmtDate(row.latestTime)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
