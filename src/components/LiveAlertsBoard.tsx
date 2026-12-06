import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Layers,
  RefreshCw,
  Search,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type {
  HtfSetupFilter,
  HtfSetupType,
  LiveAlertsPayload,
  LiveAlertSource,
  LiveReversalAlert,
  ScanTf,
  SignalDirection,
  WatchlistKey,
} from '../types/lab';
import { LiveAlertsAuditSection } from './LiveAlertsAuditSection';
import { MtfStackStrip } from './MtfStackStrip';
import { TvLink } from './TvLink';

interface LiveAlertsBoardProps {
  onOpenChart: (symbol: string, tf: ScanTf) => void;
}

const ALL_TFS: { id: ScanTf; label: string }[] = [
  { id: '5m', label: '5m' },
  { id: '60m', label: '1H' },
  { id: '1D', label: '1D' },
  { id: '1W', label: '1W' },
];

type AlertSortKey =
  | 'setupScore'
  | 'mtfScore'
  | 'setupType'
  | 'oosWinRate'
  | 'oosAvgMovePct'
  | 'totalSamples'
  | 'ctfWtBars'
  | 'htfWtBars'
  | 'triggerTime';

const TIER_ORDER: Record<HtfSetupType, number> = {
  PULLBACK: 1,
  EARLY_TURN_1H: 2,
  INFLECTION: 3,
};

function fmtTierLabel(t: HtfSetupType): string {
  return t === 'EARLY_TURN_1H' ? '1H EARLY TURN' : t;
}

function tierColor(t: HtfSetupType): string {
  if (t === 'PULLBACK') return 'text-sky-400';
  if (t === 'EARLY_TURN_1H') return 'text-violet-400';
  return 'text-amber-300';
}

function fmtTf(tf: ScanTf): string {
  return tf === '60m' ? '1H' : tf;
}

function fmtSigned(n: number, digits = 1): string {
  const s = n > 0 ? '+' : '';
  return `${s}${n.toFixed(digits)}`;
}

function scoreColor(score: number): string {
  if (score >= 70) return 'text-emerald-400';
  if (score >= 52) return 'text-sky-400';
  if (score >= 38) return 'text-amber-300';
  return 'text-slate-400';
}

function getSortValue(a: LiveReversalAlert, key: AlertSortKey): number {
  switch (key) {
    case 'setupScore':
      return a.setupScore;
    case 'mtfScore':
      return a.mtfScore ?? 0;
    case 'setupType':
      return a.setupType ? TIER_ORDER[a.setupType] : 99;
    case 'oosWinRate':
      return a.proof.oosWinRate;
    case 'oosAvgMovePct':
      return a.proof.oosAvgMovePct;
    case 'totalSamples':
      return a.proof.totalSamples;
    case 'ctfWtBars':
      return a.ctfWtBars;
    case 'htfWtBars':
      return a.htfWtBars;
    case 'triggerTime':
      return a.triggerTime;
  }
}

export function LiveAlertsBoard({ onOpenChart }: LiveAlertsBoardProps) {
  const [source, setSource] = useState<LiveAlertSource>('explorer');
  const [watchlist, setWatchlist] = useState<WatchlistKey>('fno');
  const [timeframes, setTimeframes] = useState<ScanTf[]>(['5m', '60m', '1D', '1W']);
  const [dirFilter, setDirFilter] = useState<'ALL' | SignalDirection>('ALL');
  const [setupTypeFilter, setSetupTypeFilter] = useState<HtfSetupFilter>('ALL');
  const [symbolQuery, setSymbolQuery] = useState('');
  const [sortKey, setSortKey] = useState<AlertSortKey>('setupScore');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [autoRefresh, setAutoRefresh] = useState(false);

  const [payload, setPayload] = useState<LiveAlertsPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function toggleTf(tf: ScanTf) {
    setTimeframes((prev) =>
      prev.includes(tf) ? (prev.length > 1 ? prev.filter((x) => x !== tf) : prev) : [...prev, tf]
    );
  }

  function handleSort(key: AlertSortKey) {
    if (sortKey === key) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'ctfWtBars' || key === 'htfWtBars' ? 'asc' : 'desc');
    }
  }

  async function scanNow(force = false, overrideSource?: LiveAlertSource) {
    const activeSource = overrideSource ?? source;
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({
        source: activeSource,
        watchlist,
        timeframes: timeframes.join(','),
        force: force ? '1' : '0',
      });
      const res = await fetch(`/api/alerts/live?${qs.toString()}`);
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Failed to scan live alerts');
      } else {
        setPayload(data as LiveAlertsPayload);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Network error');
    } finally {
      setLoading(false);
    }
  }

  function handleSourceChange(next: LiveAlertSource) {
    if (next === source) return;
    setSource(next);
    setSetupTypeFilter('ALL');
    scanNow(false, next);
  }

  useEffect(() => {
    scanNow(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!autoRefresh) return;
    const id = window.setInterval(() => {
      scanNow(true);
    }, 60000);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoRefresh, source, watchlist, timeframes]);

  const query = symbolQuery.trim().toUpperCase();
  const isHtfMode = source === 'htf';

  function filterAndSort(list: LiveReversalAlert[]): LiveReversalAlert[] {
    let out = list;
    if (isHtfMode && setupTypeFilter !== 'ALL') {
      out = out.filter((a) => a.setupType === setupTypeFilter);
    }
    if (query) {
      out = out.filter((a) => a.symbol.toUpperCase().includes(query));
    }
    return [...out].sort((a, b) => {
      const cmp = getSortValue(a, sortKey) - getSortValue(b, sortKey);
      return sortDir === 'asc' ? cmp : -cmp;
    });
  }

  const bullAlerts = useMemo(
    () => filterAndSort(payload?.bullAlerts ?? []),
    [payload, isHtfMode, setupTypeFilter, query, sortKey, sortDir]
  );

  const bearAlerts = useMemo(
    () => filterAndSort(payload?.bearAlerts ?? []),
    [payload, isHtfMode, setupTypeFilter, query, sortKey, sortDir]
  );

  function renderSortIcon(key: AlertSortKey) {
    if (sortKey !== key) return <ArrowUpDown className="w-3 h-3 text-slate-600" />;
    return sortDir === 'asc' ? (
      <ArrowUp className="w-3 h-3 text-sky-400" />
    ) : (
      <ArrowDown className="w-3 h-3 text-sky-400" />
    );
  }

  function renderBoard(title: string, direction: SignalDirection, alerts: LiveReversalAlert[]) {
    const isBull = direction === 'BULL';
    return (
      <div className="rounded-xl border border-slate-800 bg-[#0d131f] overflow-hidden flex flex-col">
        <div className="px-4 py-3 border-b border-slate-800 bg-[#0a0f18] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {isBull ? (
              <TrendingUp className="w-4 h-4 text-emerald-400" />
            ) : (
              <TrendingDown className="w-4 h-4 text-rose-400" />
            )}
            <h3 className="text-sm font-semibold text-slate-100">{title}</h3>
          </div>
          <span className="font-mono-num text-xs text-slate-400">{alerts.length} active</span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800/80 text-[11px] uppercase tracking-wider text-slate-400 bg-[#0b111b]">
                <th className="px-3 py-2.5 font-medium">
                  <button
                    type="button"
                    onClick={() => handleSort('setupScore')}
                    className="inline-flex items-center gap-1 hover:text-slate-100"
                  >
                    <span>{isHtfMode ? 'Total / MTF' : 'Score'}</span>
                    {renderSortIcon('setupScore')}
                  </button>
                </th>
                <th className="px-3 py-2.5 font-medium">Symbol / TF</th>
                <th className="px-3 py-2.5 font-medium">
                  <button
                    type="button"
                    onClick={() => handleSort('ctfWtBars')}
                    className="inline-flex items-center gap-1 hover:text-slate-100"
                  >
                    <span>{isHtfMode ? 'MTF Stack & CTF' : 'CTF WT & TSI'}</span>
                    {renderSortIcon('ctfWtBars')}
                  </button>
                </th>
                <th className="px-3 py-2.5 font-medium">
                  <button
                    type="button"
                    onClick={() => handleSort('htfWtBars')}
                    className="inline-flex items-center gap-1 hover:text-slate-100"
                  >
                    <span>HTF1 WT &amp; TSI</span>
                    {renderSortIcon('htfWtBars')}
                  </button>
                </th>
                <th className="px-3 py-2.5 font-medium text-right">
                  <button
                    type="button"
                    onClick={() => handleSort('oosWinRate')}
                    className="inline-flex items-center gap-1 hover:text-slate-100 ml-auto"
                  >
                    <span>OOS Proof</span>
                    {renderSortIcon('oosWinRate')}
                  </button>
                </th>
                <th className="px-3 py-2.5 font-medium text-right">
                  <button
                    type="button"
                    onClick={() => handleSort('triggerTime')}
                    className="inline-flex items-center gap-1 hover:text-slate-100 ml-auto"
                  >
                    <span>Time (IST)</span>
                    {renderSortIcon('triggerTime')}
                  </button>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70 text-xs">
              {alerts.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                    {loading
                      ? 'Scanning latest market candles...'
                      : payload?.hasProvenBlueprints === false
                        ? `No proven historical rules (N ≥ 20 & OOS ≥ 6) persisted yet for ${isHtfMode ? 'HTF Backtest' : 'Backtest Explorer'}. Run a backtest once to establish proven rules.`
                        : `0 ${isBull ? 'bullish' : 'bearish'} stocks currently pass strict latest-bar reversal (1–3b fresh WT turn from ${isBull ? '≤ -15' : '≥ +15'}) + ±35 exhaustion rules. Never padded with stale stocks.`}
                  </td>
                </tr>
              ) : (
                alerts.map((a, idx) => (
                  <tr
                    key={a.id}
                    onClick={() => onOpenChart(a.symbol, a.timeframe)}
                    className="hover:bg-slate-800/35 cursor-pointer transition-colors align-top"
                  >
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <div className="flex items-baseline gap-1.5">
                        <span className="font-mono-num text-[11px] text-slate-500">
                          #{a.setupRank > 0 ? a.setupRank : idx + 1}
                        </span>
                        <span className={`font-mono-num text-sm font-semibold ${scoreColor(a.setupScore)}`}>
                          {a.setupScore}
                        </span>
                      </div>
                      {isHtfMode && (a.setupType || a.mtfScore !== undefined) && (
                        <div className="font-mono-num text-[10px] mt-0.5 flex items-center gap-1">
                          {a.setupType && (
                            <span className={`${tierColor(a.setupType)} font-medium`}>
                              {fmtTierLabel(a.setupType)}
                            </span>
                          )}
                          {a.mtfScore !== undefined && (
                            <>
                              <span className="text-slate-600">·</span>
                              <span className="text-slate-400">MTF {a.mtfScore}</span>
                            </>
                          )}
                        </div>
                      )}
                    </td>

                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        <span className="font-mono-num font-semibold text-slate-100">
                          {a.symbol}
                        </span>
                        <TvLink symbol={a.symbol} compact />
                      </div>
                      <div className="font-mono-num text-[11px] text-slate-400 mt-0.5">
                        {fmtTf(a.timeframe)} · ₹{a.ltp.toFixed(2)}
                      </div>
                    </td>

                    <td className="px-3 py-2.5 font-mono-num">
                      {a.mtfStack && a.mtfStack.length > 0 && (
                        <div className="mb-1">
                          <MtfStackStrip stack={a.mtfStack} />
                        </div>
                      )}
                      <div className="text-slate-200 whitespace-nowrap">
                        WT {fmtSigned(a.ctfWt1, 1)} ·{' '}
                        <span className="text-sky-300 font-semibold">{a.ctfWtBars}b</span>{' '}
                        <span className={a.ctfWtRegime === 'BULL' ? 'text-emerald-400' : 'text-rose-400'}>
                          {a.ctfWtRegime}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-400 mt-0.5 whitespace-nowrap">
                        TSI {fmtSigned(a.ctfTsi, 1)} · {a.ctfTsiBars}b {a.ctfTsiRegime}
                      </div>
                    </td>

                    <td className="px-3 py-2.5 whitespace-nowrap font-mono-num">
                      <div className="text-slate-200">
                        WT {fmtSigned(a.htfWt1, 1)} · {a.htfWtBars}b{' '}
                        <span className={a.htfWtRegime === 'BULL' ? 'text-emerald-400' : 'text-rose-400'}>
                          {a.htfWtRegime}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-400 mt-0.5">
                        TSI {fmtSigned(a.htfTsi, 1)} · {a.htfTsiBars}b {a.htfTsiRegime}
                      </div>
                    </td>

                    <td className="px-3 py-2.5 whitespace-nowrap text-right font-mono-num">
                      {a.proof.totalSamples > 0 ? (
                        <>
                          <div
                            className={`font-semibold ${
                              a.proof.oosWinRate >= 55 ? 'text-emerald-400' : 'text-slate-200'
                            }`}
                          >
                            {a.proof.oosWinRate.toFixed(1)}% · n={a.proof.totalSamples}
                          </div>
                          <div
                            className={`text-[11px] mt-0.5 ${
                              a.proof.oosAvgMovePct >= 0 ? 'text-emerald-400/90' : 'text-rose-400/90'
                            }`}
                          >
                            {fmtSigned(a.proof.oosAvgMovePct, 2)}% avg
                          </div>
                        </>
                      ) : (
                        <span className="text-slate-500">
                          {isHtfMode ? 'Run HTF test' : 'Run backtest'}
                        </span>
                      )}
                    </td>

                    <td className="px-3 py-2.5 whitespace-nowrap text-right font-mono-num text-[11px] text-slate-400">
                      {a.triggerTimeIst}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Prominent Source Toggle Banner: Backtest Explorer | HTF Backtest */}
      <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-4 space-y-4">
        <div className="flex items-center gap-3 pb-3 border-b border-slate-800/80">
          <Layers className="w-4 h-4 text-sky-400 shrink-0" />
          <div>
            <div className="text-xs font-medium text-slate-400">Alert Blueprint Source</div>
            <div className="text-xs text-slate-300 mt-0.5">
              {isHtfMode
                ? 'Evaluating latest market candles (1–3b fresh WT turn + hard ±35 1D/1W exhaustion guard) against strictly proven HTF Backtest rules (N ≥ 20 & OOS ≥ 6).'
                : 'Evaluating latest market candles (1–3b fresh WT turn + hard ±35 1D/1W exhaustion guard) against strictly proven Backtest Explorer rules (N ≥ 20 & OOS ≥ 6).'}
            </div>
          </div>
        </div>

        {/* Watchlist, Scan Timeframes, Prominent Center Source Toggle & Scan Controls */}
        <div className="flex flex-wrap lg:flex-nowrap items-end gap-4">
          <div className="flex flex-wrap items-end gap-4 shrink-0">
            <div>
              <label className="block text-[11px] uppercase tracking-wider text-slate-400 mb-1.5">
                Watchlist
              </label>
              <select
                value={watchlist}
                onChange={(e) => setWatchlist(e.target.value as WatchlistKey)}
                className="rounded-lg border border-slate-700 bg-[#090d14] px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-sky-500"
              >
                <option value="nifty50">Nifty 50 (50)</option>
                <option value="personal">Personal 143 (143)</option>
                <option value="fno">NSE F&amp;O (225)</option>
                <option value="nifty500">Nifty 500 (507)</option>
                <option value="all">All NSE</option>
              </select>
            </div>

            <div>
              <label className="block text-[11px] uppercase tracking-wider text-slate-400 mb-1.5">
                Scan Timeframes
              </label>
              <div className="flex flex-wrap gap-1.5">
                {ALL_TFS.map((tf) => {
                  const active = timeframes.includes(tf.id);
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
          </div>

          {/* Large, Prominent Mode Toggle Occupying Full Center Space */}
          <div className="flex-1 min-w-[280px] w-full lg:w-auto">
            <div
              role="tablist"
              aria-label="Alert Engine Mode"
              className="grid grid-cols-2 gap-1.5 w-full rounded-xl border border-slate-700/90 bg-[#090d14] p-1.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={source === 'explorer'}
                onClick={() => handleSourceChange('explorer')}
                className={`w-full px-4 py-2.5 rounded-lg text-sm sm:text-base font-display font-bold tracking-tight whitespace-nowrap transition-colors border ${
                  source === 'explorer'
                    ? 'bg-sky-500/20 border-sky-400/70 text-sky-200 shadow-sm'
                    : 'border-transparent text-slate-400 hover:text-slate-100 hover:bg-slate-800/60'
                }`}
              >
                Backtest Explorer
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={source === 'htf'}
                onClick={() => handleSourceChange('htf')}
                className={`w-full px-4 py-2.5 rounded-lg text-sm sm:text-base font-display font-bold tracking-tight whitespace-nowrap transition-colors border ${
                  source === 'htf'
                    ? 'bg-emerald-500/20 border-emerald-400/70 text-emerald-200 shadow-sm'
                    : 'border-transparent text-slate-400 hover:text-slate-100 hover:bg-slate-800/60'
                }`}
              >
                HTF Backtest
              </button>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none whitespace-nowrap">
              <input
                type="checkbox"
                checked={autoRefresh}
                onChange={(e) => setAutoRefresh(e.target.checked)}
                className="rounded border-slate-600 bg-slate-900 accent-sky-500"
              />
              <span>Auto 60s</span>
            </label>

            <button
              type="button"
              disabled={loading}
              onClick={() => scanNow(true)}
              className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>{loading ? 'Scanning Latest Bars...' : 'Scan Latest Market Bars Now'}</span>
            </button>
          </div>
        </div>

        {/* Filter & Sort Row */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-slate-800/80">
          <div className="text-xs text-slate-400 font-mono-num flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>
              {payload
                ? `${payload.source === 'htf' ? 'HTF Mode' : 'Explorer Mode'} · Scanned ${payload.scannedSymbols} symbols · ${payload.provenRuleCount ?? 0} proven rules · Updated ${new Date(payload.updatedAt).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })} IST`
                : 'Ready to scan'}
            </span>
            {payload?.exhaustionBlockedCount !== undefined && (
              <span className="text-amber-300/90">
                ±35 Exhaustion Guard Blocked: {payload.exhaustionBlockedCount}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-lg border border-slate-700 bg-[#090d14] p-0.5">
              {(['ALL', 'BULL', 'BEAR'] as const).map((d) => (
                <button
                  key={d}
                  type="button"
                  onClick={() => setDirFilter(d)}
                  className={`px-2.5 py-1 rounded-md text-xs font-medium ${
                    dirFilter === d
                      ? 'bg-slate-700 text-slate-100'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {d === 'ALL' ? 'All' : d === 'BULL' ? 'Bull' : 'Bear'}
                </button>
              ))}
            </div>

            {isHtfMode && (
              <div className="inline-flex rounded-lg border border-slate-700 bg-[#090d14] p-0.5">
                {(
                  [
                    { id: 'ALL', label: 'All Tiers' },
                    { id: 'PULLBACK', label: 'Pullback' },
                    { id: 'EARLY_TURN_1H', label: '1H Early Turn' },
                    { id: 'INFLECTION', label: 'Inflection' },
                  ] as const
                ).map((st) => (
                  <button
                    key={st.id}
                    type="button"
                    onClick={() => setSetupTypeFilter(st.id)}
                    className={`px-2.5 py-1 rounded-md text-xs font-medium whitespace-nowrap ${
                      setupTypeFilter === st.id
                        ? 'bg-slate-700 text-slate-100'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {st.label}
                  </button>
                ))}
              </div>
            )}

            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={symbolQuery}
                onChange={(e) => setSymbolQuery(e.target.value)}
                placeholder="Symbol..."
                className="w-32 rounded-lg border border-slate-700 bg-[#090d14] pl-8 pr-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-500"
              />
            </div>

            <select
              value={sortKey}
              onChange={(e) => setSortKey(e.target.value as AlertSortKey)}
              className="rounded-lg border border-slate-700 bg-[#090d14] px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-sky-500"
            >
              <option value="setupScore">Sort: {isHtfMode ? 'Total Score' : 'Score'}</option>
              {isHtfMode && <option value="mtfScore">Sort: MTF Score</option>}
              {isHtfMode && <option value="setupType">Sort: Tier</option>}
              <option value="oosWinRate">Sort: Win %</option>
              <option value="oosAvgMovePct">Sort: Avg Move %</option>
              <option value="totalSamples">Sort: Samples (N)</option>
              <option value="ctfWtBars">Sort: CTF Bars</option>
              <option value="htfWtBars">Sort: HTF Bars</option>
              <option value="triggerTime">Sort: Timestamp</option>
            </select>

            <button
              type="button"
              onClick={() => setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-700 bg-[#090d14] text-xs font-mono-num text-slate-200 hover:border-slate-500"
            >
              {sortDir === 'asc' ? (
                <ArrowUp className="w-3.5 h-3.5 text-sky-400" />
              ) : (
                <ArrowDown className="w-3.5 h-3.5 text-sky-400" />
              )}
              <span>{sortDir === 'asc' ? 'Asc' : 'Desc'}</span>
            </button>
          </div>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-950/30 px-4 py-3 text-sm text-rose-200">
          {error}
        </div>
      )}

      {/* Side-by-Side Bull & Bear Alert Boards */}
      <div
        className={
          dirFilter === 'ALL'
            ? 'grid grid-cols-1 xl:grid-cols-2 gap-5'
            : 'grid grid-cols-1 gap-5'
        }
      >
        {(dirFilter === 'ALL' || dirFilter === 'BULL') &&
          renderBoard(
            isHtfMode ? 'Top 20 Bullish HTF Live Alerts' : 'Live Bullish Reversal Alerts',
            'BULL',
            bullAlerts
          )}
        {(dirFilter === 'ALL' || dirFilter === 'BEAR') &&
          renderBoard(
            isHtfMode ? 'Top 20 Bearish HTF Live Alerts' : 'Live Bearish Reversal Alerts',
            'BEAR',
            bearAlerts
          )}
      </div>

      {/* Independent Per-Mode Previous 30 Days Performance & Prediction Disconnect Streaks */}
      <LiveAlertsAuditSection
        source={source}
        watchlist={watchlist}
        setupFilter={isHtfMode ? setupTypeFilter : 'ALL'}
        onOpenChart={onOpenChart}
      />
    </div>
  );
}
