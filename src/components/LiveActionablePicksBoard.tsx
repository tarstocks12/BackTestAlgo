import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  FilterX,
  RefreshCw,
  Search,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import type {
  HtfSetupFilter,
  HtfSetupType,
  LiveReversalAlert,
  OscZone,
  ScanTf,
  SignalDirection,
} from '../types/lab';
import { MtfStackStrip } from './MtfStackStrip';
import { TvLink } from './TvLink';

interface LiveActionablePicksBoardProps {
  mode: 'htf' | 'explorer';
  timeframe: ScanTf;
  bullPicks: LiveReversalAlert[];
  bearPicks: LiveReversalAlert[];
  scannedAt?: string | null;
  exhaustionBlockedCount?: number;
  provenRuleCount: number;
  scanningLive: boolean;
  scanError?: string | null;
  selectedZoneCell?: {
    htfWtZone: OscZone;
    htfTsiZone: OscZone;
    direction: SignalDirection;
  } | null;
  onScanLatestBars: () => void;
  onOpenChart: (symbol: string, tf: ScanTf) => void;
}

type LiveSortKey =
  | 'setupScore'
  | 'oosWinRate'
  | 'oosAvgMovePct'
  | 'ctfWtBars'
  | 'totalSamples'
  | 'triggerTime';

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

function fmtHtf(tf: ScanTf): string {
  switch (tf) {
    case '5m':
      return '1H';
    case '60m':
      return '1D';
    case '1D':
      return '1W';
    case '1W':
      return '1M';
  }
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

function getSortValue(a: LiveReversalAlert, key: LiveSortKey): number {
  switch (key) {
    case 'setupScore':
      return a.setupScore;
    case 'oosWinRate':
      return a.proof.oosWinRate;
    case 'oosAvgMovePct':
      return a.proof.oosAvgMovePct;
    case 'ctfWtBars':
      return a.ctfWtBars;
    case 'totalSamples':
      return a.proof.totalSamples;
    case 'triggerTime':
      return a.triggerTime;
  }
}

export function LiveActionablePicksBoard({
  mode,
  timeframe,
  bullPicks,
  bearPicks,
  scannedAt,
  exhaustionBlockedCount,
  provenRuleCount,
  scanningLive,
  scanError,
  selectedZoneCell,
  onScanLatestBars,
  onOpenChart,
}: LiveActionablePicksBoardProps) {
  const [dirFilter, setDirFilter] = useState<'ALL' | SignalDirection>('ALL');
  const [tierFilter, setTierFilter] = useState<HtfSetupFilter>('ALL');
  const [symbolQuery, setSymbolQuery] = useState('');
  const [sortKey, setSortKey] = useState<LiveSortKey>('setupScore');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');

  const isHtf = mode === 'htf';
  const normalizedQuery = symbolQuery.trim().toUpperCase();

  function handleSort(key: LiveSortKey) {
    if (sortKey === key) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'ctfWtBars' ? 'asc' : 'desc');
    }
  }

  function renderSortIcon(key: LiveSortKey) {
    if (sortKey !== key) return <ArrowUpDown className="w-3 h-3 text-slate-600" />;
    return sortDir === 'asc' ? (
      <ArrowUp className="w-3 h-3 text-sky-400" />
    ) : (
      <ArrowDown className="w-3 h-3 text-sky-400" />
    );
  }

  function filterAndSort(list: LiveReversalAlert[]): LiveReversalAlert[] {
    let out = list;
    if (isHtf && tierFilter !== 'ALL') {
      out = out.filter((p) => p.setupType === tierFilter);
    }
    if (selectedZoneCell) {
      out = out.filter(
        (p) =>
          p.direction === selectedZoneCell.direction &&
          p.htfWtZone === selectedZoneCell.htfWtZone &&
          p.htfTsiZone === selectedZoneCell.htfTsiZone
      );
    }
    if (normalizedQuery) {
      out = out.filter((p) => p.symbol.toUpperCase().includes(normalizedQuery));
    }
    return [...out].sort((a, b) => {
      const cmp = getSortValue(a, sortKey) - getSortValue(b, sortKey);
      return sortDir === 'asc' ? cmp : -cmp;
    });
  }

  const filteredBull = useMemo(
    () => filterAndSort(bullPicks),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [bullPicks, isHtf, tierFilter, selectedZoneCell, normalizedQuery, sortKey, sortDir]
  );

  const filteredBear = useMemo(
    () => filterAndSort(bearPicks),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [bearPicks, isHtf, tierFilter, selectedZoneCell, normalizedQuery, sortKey, sortDir]
  );

  function renderColumn(title: string, direction: SignalDirection, picks: LiveReversalAlert[]) {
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
            <h4 className="text-sm font-semibold text-slate-100">{title}</h4>
          </div>
          <span className="font-mono-num text-xs text-slate-400">
            {picks.length} live {picks.length === 1 ? 'stock' : 'stocks'}
          </span>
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
                    <span>Rank / Score</span>
                    {renderSortIcon('setupScore')}
                  </button>
                </th>
                <th className="px-3 py-2.5 font-medium">
                  <button
                    type="button"
                    onClick={() => handleSort('triggerTime')}
                    className="inline-flex items-center gap-1 hover:text-slate-100"
                  >
                    <span>Symbol &amp; Latest Bar</span>
                    {renderSortIcon('triggerTime')}
                  </button>
                </th>
                <th className="px-3 py-2.5 font-medium">
                  <button
                    type="button"
                    onClick={() => handleSort('ctfWtBars')}
                    className="inline-flex items-center gap-1 hover:text-slate-100"
                  >
                    <span>Live MTF Stack &amp; {fmtTf(timeframe)} / {fmtHtf(timeframe)}</span>
                    {renderSortIcon('ctfWtBars')}
                  </button>
                </th>
                <th className="px-3 py-2.5 font-medium text-right">
                  <button
                    type="button"
                    onClick={() => handleSort('oosWinRate')}
                    className="inline-flex items-center gap-1 hover:text-slate-100 ml-auto"
                  >
                    <span>Rule Win %</span>
                    {renderSortIcon('oosWinRate')}
                  </button>
                </th>
                <th className="px-3 py-2.5 font-medium text-right">
                  <button
                    type="button"
                    onClick={() => handleSort('oosAvgMovePct')}
                    className="inline-flex items-center gap-1 hover:text-slate-100 ml-auto"
                  >
                    <span>Avg Move</span>
                    {renderSortIcon('oosAvgMovePct')}
                  </button>
                </th>
                <th className="px-3 py-2.5 font-medium text-right">
                  <button
                    type="button"
                    onClick={() => handleSort('totalSamples')}
                    className="inline-flex items-center gap-1 hover:text-slate-100 ml-auto"
                  >
                    <span>Rule N</span>
                    {renderSortIcon('totalSamples')}
                  </button>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70 text-xs">
              {picks.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-9 text-center text-slate-500">
                    {scanningLive ? (
                      'Scanning latest market candles...'
                    ) : provenRuleCount === 0 ? (
                      'No proven historical rules (N >= 20 & OOS >= 6) exist yet for this timeframe/filter. Run the backtest above with broader lookback or All Tiers.'
                    ) : (
                      <>
                        0 {isBull ? 'bullish' : 'bearish'} stocks currently pass strict latest-bar reversal (1–3b fresh WT turn from {isBull ? '≤ -15' : '≥ +15'}) + ±35 exhaustion rules. Never padded with stale stocks.
                      </>
                    )}
                  </td>
                </tr>
              ) : (
                picks.map((p, idx) => (
                  <tr
                    key={p.id}
                    onClick={() => onOpenChart(p.symbol, p.timeframe)}
                    className="hover:bg-slate-800/35 cursor-pointer transition-colors align-top"
                  >
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <div className="flex items-baseline gap-1.5">
                        <span className="font-mono-num text-[11px] text-slate-500">
                          #{p.setupRank > 0 ? p.setupRank : idx + 1}
                        </span>
                        <span className={`font-mono-num text-sm font-semibold ${scoreColor(p.setupScore)}`}>
                          {p.setupScore}
                        </span>
                      </div>
                      {isHtf && (p.setupType || p.mtfScore !== undefined) && (
                        <div className="font-mono-num text-[10px] mt-0.5 flex items-center gap-1">
                          {p.setupType && (
                            <span className={`${tierColor(p.setupType)} font-medium`}>
                              {fmtTierLabel(p.setupType)}
                            </span>
                          )}
                          {p.mtfScore !== undefined && (
                            <>
                              <span className="text-slate-600">·</span>
                              <span className="text-slate-400">MTF {p.mtfScore}</span>
                            </>
                          )}
                        </div>
                      )}
                    </td>

                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        <span className="font-mono-num font-semibold text-slate-100">
                          {p.symbol}
                        </span>
                        <TvLink symbol={p.symbol} compact />
                      </div>
                      <div className="font-mono-num text-[11px] text-slate-400 mt-0.5">
                        {p.triggerTimeIst}
                      </div>
                      <div className="font-mono-num text-[10px] text-slate-500 mt-0.5">
                        ₹{p.ltp.toFixed(2)} · {fmtTf(p.timeframe)}
                      </div>
                    </td>

                    <td className="px-3 py-2.5 font-mono-num">
                      {p.mtfStack && p.mtfStack.length > 0 && (
                        <div className="mb-1">
                          <MtfStackStrip stack={p.mtfStack} />
                        </div>
                      )}
                      <div className="text-slate-200 whitespace-nowrap">
                        CTF WT {fmtSigned(p.ctfWt1, 1)}{' '}
                        <span className={p.ctfWtRegime === 'BULL' ? 'text-emerald-400' : 'text-rose-400'}>
                          {p.ctfWtRegime}
                        </span>{' '}
                        <span className="text-sky-300 font-semibold">{p.ctfWtBars}b</span> · TSI{' '}
                        {fmtSigned(p.ctfTsi, 1)}
                      </div>
                      <div className="text-[11px] text-slate-400 mt-0.5 whitespace-nowrap">
                        HTF WT {fmtSigned(p.htfWt1, 1)}{' '}
                        <span className={p.htfWtRegime === 'BULL' ? 'text-emerald-400' : 'text-rose-400'}>
                          {p.htfWtRegime}
                        </span>{' '}
                        ({p.htfWtBars}b) · TSI {fmtSigned(p.htfTsi, 1)}
                      </div>
                    </td>

                    <td className="px-3 py-2.5 whitespace-nowrap text-right font-mono-num">
                      <div
                        className={`font-semibold ${
                          p.proof.oosWinRate >= 55
                            ? 'text-emerald-400'
                            : p.proof.oosWinRate < 45
                              ? 'text-rose-400'
                              : 'text-slate-200'
                        }`}
                        title={p.matchedRuleSummary}
                      >
                        {p.proof.oosWinRate.toFixed(1)}%
                      </div>
                      <div className="text-[10px] text-slate-500 mt-0.5">
                        PF {p.proof.oosProfitFactor.toFixed(2)}
                      </div>
                    </td>

                    <td className="px-3 py-2.5 whitespace-nowrap text-right font-mono-num">
                      <div
                        className={`font-medium ${
                          p.proof.oosAvgMovePct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                        }`}
                      >
                        {fmtSigned(p.proof.oosAvgMovePct, 2)}%
                      </div>
                      <div className="text-[10px] text-slate-500 mt-0.5">
                        MFE +{p.proof.oosAvgMfePct.toFixed(2)}%
                      </div>
                    </td>

                    <td className="px-3 py-2.5 whitespace-nowrap text-right font-mono-num">
                      <div className="text-slate-200 font-medium">{p.proof.totalSamples}</div>
                      <div className="text-[10px] text-slate-500 mt-0.5">
                        {p.proof.oosSamples ? `OOS ${p.proof.oosSamples}` : 'N≥20'}
                      </div>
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
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h3 className="text-base font-semibold text-slate-100">
              Top 20 Live Bullish &amp; Bearish Setups (Current / Next Session)
            </h3>
            <span className="font-mono-num text-xs text-emerald-400">
              {bullPicks.length} Bull · {bearPicks.length} Bear Active Now
            </span>
          </div>
          <p className="text-xs text-slate-400 mt-0.5">
            Evaluated strictly on each stock&apos;s latest candle (1–3b fresh WT turn from ≤ -15 / ≥ +15, hard ±35 1D/1W exhaustion guard, matched only to proven N ≥ 20 rules).
            {scannedAt && (
              <span className="font-mono-num text-slate-500 ml-2">
                Scanned {new Date(scannedAt).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })} IST
              </span>
            )}
            {exhaustionBlockedCount !== undefined && exhaustionBlockedCount > 0 && (
              <span className="font-mono-num text-amber-300/90 ml-2">
                · ±35 Guard Blocked: {exhaustionBlockedCount}
              </span>
            )}
          </p>
        </div>

        <button
          type="button"
          disabled={scanningLive}
          onClick={onScanLatestBars}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold bg-sky-600 hover:bg-sky-500 text-white disabled:opacity-50 transition-colors shrink-0"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${scanningLive ? 'animate-spin' : ''}`} />
          <span>{scanningLive ? 'Scanning Latest Bars...' : 'Scan Latest Market Bars Now'}</span>
        </button>
      </div>

      {scanError && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-950/30 px-4 py-2.5 text-xs text-rose-200">
          {scanError}
        </div>
      )}

      {/* Filter & Sort Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-slate-700 bg-[#090d14] p-0.5">
            {(['ALL', 'BULL', 'BEAR'] as const).map((d) => (
              <button
                key={d}
                type="button"
                onClick={() => setDirFilter(d)}
                className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
                  dirFilter === d
                    ? 'bg-slate-700 text-slate-100'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {d === 'ALL' ? 'All' : d === 'BULL' ? 'Bull' : 'Bear'}
              </button>
            ))}
          </div>

          {isHtf && (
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
                  onClick={() => setTierFilter(st.id)}
                  className={`px-2.5 py-1 rounded-md text-xs font-medium whitespace-nowrap transition-colors ${
                    tierFilter === st.id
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
              placeholder="Search symbol..."
              className="w-36 rounded-lg border border-slate-700 bg-[#090d14] pl-8 pr-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-500"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={sortKey}
            onChange={(e) => setSortKey(e.target.value as LiveSortKey)}
            className="rounded-lg border border-slate-700 bg-[#090d14] px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-sky-500"
          >
            <option value="setupScore">Sort: Live Score</option>
            <option value="oosWinRate">Sort: Rule Win %</option>
            <option value="oosAvgMovePct">Sort: Avg Move %</option>
            <option value="ctfWtBars">Sort: Bar Freshness</option>
            <option value="totalSamples">Sort: Historical N</option>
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

          {(normalizedQuery || tierFilter !== 'ALL' || dirFilter !== 'ALL') && (
            <button
              type="button"
              onClick={() => {
                setSymbolQuery('');
                setTierFilter('ALL');
                setDirFilter('ALL');
              }}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs text-slate-300 border border-slate-700 hover:border-slate-500"
            >
              <FilterX className="w-3.5 h-3.5" />
              <span>Reset</span>
            </button>
          )}
        </div>
      </div>

      {/* Side-by-Side Live Bullish & Bearish Stock Picks */}
      <div
        className={
          dirFilter === 'ALL'
            ? 'grid grid-cols-1 xl:grid-cols-2 gap-5'
            : 'grid grid-cols-1 gap-5'
        }
      >
        {(dirFilter === 'ALL' || dirFilter === 'BULL') &&
          renderColumn('Top 20 Live Bullish Setups', 'BULL', filteredBull)}
        {(dirFilter === 'ALL' || dirFilter === 'BEAR') &&
          renderColumn('Top 20 Live Bearish Setups', 'BEAR', filteredBear)}
      </div>
    </div>
  );
}
