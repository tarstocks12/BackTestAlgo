import { ArrowDown, ArrowUp, ArrowUpDown, Download, RefreshCw, Square, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import type {
  CandleTf,
  DataProviderId,
  WarehouseCoverageRow,
  WarehouseSummary,
  WatchlistKey,
} from '../types/lab';

interface CandleWarehousePanelProps {
  summary: WarehouseSummary | null;
  activeProvider?: DataProviderId;
  onRefresh: () => void;
}

const ALL_TFS: { id: CandleTf; label: string }[] = [
  { id: '5m', label: '5m' },
  { id: '60m', label: '1H' },
  { id: '1D', label: '1D' },
  { id: '1W', label: '1W' },
];

const TF_ORDER: Record<CandleTf, number> = {
  '5m': 1,
  '60m': 2,
  '1D': 3,
  '1W': 4,
  '1M': 5,
};

type CovSortKey = 'tf' | 'symbolCount' | 'candleCount' | 'earliestTime' | 'latestTime';

function fmtDate(sec: number | null): string {
  if (!sec) return '—';
  const d = new Date(sec * 1000);
  return d.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  });
}

function fmtTfLabel(tf: CandleTf): string {
  return tf === '60m' ? '1H' : tf;
}

export function CandleWarehousePanel({
  summary,
  activeProvider = 'yahoo',
  onRefresh,
}: CandleWarehousePanelProps) {
  const isUpstoxActive = activeProvider === 'upstox_readonly';
  const [watchlist, setWatchlist] = useState<WatchlistKey>('fno');
  const [selectedTfs, setSelectedTfs] = useState<CandleTf[]>(['5m', '60m', '1D', '1W']);
  const [maxSymbols, setMaxSymbols] = useState<number>(50);
  const [busy, setBusy] = useState(false);
  const [purging, setPurging] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [sortKey, setSortKey] = useState<CovSortKey>('tf');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');

  function toggleTf(tf: CandleTf) {
    setSelectedTfs((prev) =>
      prev.includes(tf) ? (prev.length > 1 ? prev.filter((x) => x !== tf) : prev) : [...prev, tf]
    );
  }

  function handleSort(key: CovSortKey) {
    if (sortKey === key) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'tf' ? 'asc' : 'desc');
    }
  }

  async function startBackfill() {
    setError(null);
    setBusy(true);
    try {
      const res = await fetch('/api/backfill/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          watchlist,
          timeframes: selectedTfs,
          maxSymbols: maxSymbols > 0 ? maxSymbols : undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) setError(data.error || 'Could not start backfill');
      else onRefresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Request failed');
    } finally {
      setBusy(false);
    }
  }

  async function stopBackfill() {
    await fetch('/api/backfill/cancel', { method: 'POST' }).catch(() => null);
    onRefresh();
  }

  async function purgeYahooAndBackfill() {
    setError(null);
    setNotice(null);
    setPurging(true);
    try {
      const res = await fetch('/api/warehouse/purge-yahoo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          watchlist,
          timeframes: selectedTfs,
          maxSymbols: maxSymbols > 0 ? maxSymbols : undefined,
          startBackfill: true,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Could not purge Yahoo cache');
      } else {
        setNotice(
          `Purged ${(data.deletedRows ?? 0).toLocaleString()} stale Yahoo Finance candle rows and started Upstox backfill.`
        );
        onRefresh();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Request failed');
    } finally {
      setPurging(false);
    }
  }

  const bf = summary?.backfill;
  const pct =
    bf && bf.totalTasks > 0 ? Math.min(100, Math.round((bf.completedTasks / bf.totalTasks) * 100)) : 0;

  const sortedCoverage = useMemo<WarehouseCoverageRow[]>(() => {
    const rows = [...(summary?.coverageByTf ?? [])];
    rows.sort((a, b) => {
      let cmp = 0;
      if (sortKey === 'tf') {
        cmp = (TF_ORDER[a.tf] ?? 99) - (TF_ORDER[b.tf] ?? 99);
      } else {
        const av = a[sortKey] ?? 0;
        const bv = b[sortKey] ?? 0;
        cmp = av - bv;
      }
      return sortDir === 'asc' ? cmp : -cmp;
    });
    return rows;
  }, [summary?.coverageByTf, sortKey, sortDir]);

  function renderSortIcon(key: CovSortKey) {
    if (sortKey !== key) return <ArrowUpDown className="w-3 h-3 text-slate-600" />;
    return sortDir === 'asc' ? (
      <ArrowUp className="w-3 h-3 text-sky-400" />
    ) : (
      <ArrowDown className="w-3 h-3 text-sky-400" />
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 border-b border-slate-800 pb-5">
        <div>
          <p className="text-xs font-medium uppercase tracking-wider text-slate-400">
            Local SQLite OHLCV Cache
          </p>
          <h2 className="text-xl font-semibold text-slate-100 mt-1">
            Persistent Candle Warehouse
          </h2>
          <p className="text-sm text-slate-400 mt-1">
            Historical NSE candles across all 4 timeframes (5m, 1H, 1D, 1W) are cached locally with incremental updates so repeated backtests and live scans run immediately.
          </p>
        </div>

        <button
          type="button"
          onClick={onRefresh}
          className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-200 border border-slate-700 bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors self-start md:self-auto"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          <span>Refresh Stats</span>
        </button>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-4">
          <div className="text-xs text-slate-400">Stored Candles</div>
          <div className="font-mono-num text-2xl font-semibold text-slate-100 mt-1">
            {(summary?.totalCandles ?? 0).toLocaleString()}
          </div>
        </div>
        <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-4">
          <div className="text-xs text-slate-400">Unique NSE Symbols</div>
          <div className="font-mono-num text-2xl font-semibold text-slate-100 mt-1">
            {(summary?.totalSymbols ?? 0).toLocaleString()}
          </div>
        </div>
        <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-4">
          <div className="text-xs text-slate-400">SQLite Size</div>
          <div className="font-mono-num text-2xl font-semibold text-slate-100 mt-1">
            {summary ? `${(summary.dbSizeKb / 1024).toFixed(2)} MB` : '—'}
          </div>
        </div>
        <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-4">
          <div className="text-xs text-slate-400">Timeframes Cached</div>
          <div className="font-mono-num text-2xl font-semibold text-slate-100 mt-1">
            {(summary?.coverageByTf ?? []).filter((r) => r.candleCount > 0).length} / 4
          </div>
        </div>
      </div>

      {/* Backfill Queue Controls */}
      <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-5 space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">Rate-Limited Historical Backfill Queue</h3>
            <p className="text-xs text-slate-400 mt-0.5">
              2.5 req/sec with automatic exponential backoff. Select a watchlist and any combination of the 4 timeframes.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 self-start">
            {isUpstoxActive && !bf?.running && (
              <button
                type="button"
                disabled={purging || busy}
                onClick={purgeYahooAndBackfill}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-amber-500/50 bg-amber-500/10 hover:bg-amber-500/20 text-amber-200 disabled:opacity-50 transition-colors whitespace-nowrap"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>
                  {purging ? 'Purging & Starting...' : 'Purge Stale Yahoo Cache & Backfill Upstox'}
                </span>
              </button>
            )}
            {bf?.running ? (
              <button
                type="button"
                onClick={stopBackfill}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg bg-rose-600 hover:bg-rose-500 text-white transition-colors"
              >
                <Square className="w-3.5 h-3.5" />
                <span>Stop Queue</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={busy || purging}
                onClick={startBackfill}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50 transition-colors"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{busy ? 'Starting...' : 'Start Backfill'}</span>
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-2 border-t border-slate-800/80">
          <div>
            <label className="block text-xs text-slate-400 mb-1.5">Watchlist</label>
            <select
              value={watchlist}
              onChange={(e) => setWatchlist(e.target.value as WatchlistKey)}
              className="w-full rounded-lg border border-slate-700 bg-[#090d14] px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-sky-500"
            >
              <option value="nifty50">Nifty 50 ({summary?.watchlistCounts.nifty50 ?? 50})</option>
              <option value="personal">Personal 143 ({summary?.watchlistCounts.personal ?? 143})</option>
              <option value="fno">NSE F&amp;O ({summary?.watchlistCounts.fno ?? 225})</option>
              <option value="nifty500">Nifty 500 ({summary?.watchlistCounts.nifty500 ?? 507})</option>
              <option value="all">All NSE ({summary?.watchlistCounts.all ?? 510}+)</option>
            </select>
          </div>

          <div>
            <label className="block text-xs text-slate-400 mb-1.5">Timeframes</label>
            <div className="flex flex-wrap gap-1.5">
              {ALL_TFS.map((tf) => {
                const active = selectedTfs.includes(tf.id);
                return (
                  <button
                    key={tf.id}
                    type="button"
                    onClick={() => toggleTf(tf.id)}
                    className={`px-2.5 py-1.5 rounded-md text-xs font-mono-num font-medium border transition-colors ${
                      active
                        ? 'border-sky-500/60 bg-sky-500/15 text-sky-300'
                        : 'border-slate-700 bg-[#090d14] text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {tf.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <label className="block text-xs text-slate-400 mb-1.5">Symbol Cap (0 = Full Watchlist)</label>
            <input
              type="number"
              min={0}
              max={2500}
              value={maxSymbols}
              onChange={(e) => setMaxSymbols(Math.max(0, Number(e.target.value) || 0))}
              className="w-full rounded-lg border border-slate-700 bg-[#090d14] px-3 py-2 text-xs font-mono-num text-slate-100 focus:outline-none focus:border-sky-500"
            />
          </div>
        </div>

        {notice && (
          <div className="rounded-lg border border-emerald-500/40 bg-emerald-950/30 px-3 py-2 text-xs text-emerald-200">
            {notice}
          </div>
        )}

        {error && (
          <div className="rounded-lg border border-rose-500/40 bg-rose-950/30 px-3 py-2 text-xs text-rose-200">
            {error}
          </div>
        )}

        {bf && (bf.running || bf.completedTasks > 0) && (
          <div className="rounded-lg border border-slate-800 bg-[#090d14] p-3.5 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-slate-200 font-medium">
                {bf.running
                  ? `Downloading ${bf.currentSymbol ?? '...'} (${bf.currentTf ? fmtTfLabel(bf.currentTf) : '...'}) via ${bf.provider}`
                  : `Last job finished · ${bf.completedTasks}/${bf.totalTasks} tasks via ${bf.provider}`}
              </span>
              <span className="font-mono-num text-slate-400">
                {pct}% · {bf.candlesStored.toLocaleString()} bars stored
                {bf.failedTasks > 0 ? ` · ${bf.failedTasks} skipped` : ''}
              </span>
            </div>
            <div className="w-full h-1.5 rounded-full bg-slate-800 overflow-hidden">
              <div
                className={`h-full transition-all ${bf.running ? 'bg-sky-500' : 'bg-emerald-500'}`}
                style={{ width: `${pct}%` }}
              />
            </div>
          </div>
        )}
      </div>

      {/* Sortable Coverage Table */}
      <div className="rounded-xl border border-slate-800 bg-[#0d131f] overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-100">Warehouse Coverage by Timeframe</h3>
          <span className="text-xs text-slate-500">Click any column header to sort</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800 bg-[#0a0f18] text-[11px] uppercase tracking-wider text-slate-400">
                <th className="px-5 py-3 font-medium">
                  <button
                    type="button"
                    onClick={() => handleSort('tf')}
                    className="inline-flex items-center gap-1.5 hover:text-slate-100"
                  >
                    <span>Timeframe</span>
                    {renderSortIcon('tf')}
                  </button>
                </th>
                <th className="px-5 py-3 font-medium text-right">
                  <button
                    type="button"
                    onClick={() => handleSort('symbolCount')}
                    className="inline-flex items-center gap-1.5 hover:text-slate-100 ml-auto"
                  >
                    <span>Symbols</span>
                    {renderSortIcon('symbolCount')}
                  </button>
                </th>
                <th className="px-5 py-3 font-medium text-right">
                  <button
                    type="button"
                    onClick={() => handleSort('candleCount')}
                    className="inline-flex items-center gap-1.5 hover:text-slate-100 ml-auto"
                  >
                    <span>Stored Bars</span>
                    {renderSortIcon('candleCount')}
                  </button>
                </th>
                <th className="px-5 py-3 font-medium text-right">
                  <button
                    type="button"
                    onClick={() => handleSort('earliestTime')}
                    className="inline-flex items-center gap-1.5 hover:text-slate-100 ml-auto"
                  >
                    <span>Earliest Bar</span>
                    {renderSortIcon('earliestTime')}
                  </button>
                </th>
                <th className="px-5 py-3 font-medium text-right">
                  <button
                    type="button"
                    onClick={() => handleSort('latestTime')}
                    className="inline-flex items-center gap-1.5 hover:text-slate-100 ml-auto"
                  >
                    <span>Latest Bar</span>
                    {renderSortIcon('latestTime')}
                  </button>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70 text-xs">
              {sortedCoverage.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-5 py-8 text-center text-slate-500">
                    No candles cached yet. Run a backtest or start a backfill above.
                  </td>
                </tr>
              ) : (
                sortedCoverage.map((row) => (
                  <tr key={row.tf} className="hover:bg-slate-800/30 transition-colors">
                    <td className="px-5 py-3 font-mono-num font-semibold text-slate-100">
                      {fmtTfLabel(row.tf)}
                    </td>
                    <td className="px-5 py-3 font-mono-num text-right text-slate-200">
                      {row.symbolCount.toLocaleString()}
                    </td>
                    <td className="px-5 py-3 font-mono-num text-right text-slate-200">
                      {row.candleCount.toLocaleString()}
                    </td>
                    <td className="px-5 py-3 font-mono-num text-right text-slate-400">
                      {fmtDate(row.earliestTime)}
                    </td>
                    <td className="px-5 py-3 font-mono-num text-right text-slate-300">
                      {fmtDate(row.latestTime)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
