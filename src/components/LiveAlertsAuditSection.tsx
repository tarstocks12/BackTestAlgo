import {
  Activity,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Calendar,
  Flame,
  History,
  RefreshCw,
  Search,
  TrendingDown,
  TrendingUp,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type {
  AuditTf,
  DataProviderId,
  HtfSetupFilter,
  LiveAlertsAuditPayload,
  LiveAlertSource,
  LiveAuditDayEntry,
  LiveAuditPickRecord,
  ScanTf,
  WatchlistKey,
} from '../types/lab';
import {
  computeDisconnectStreaksAtOffset,
  extractClosedAuditLogs,
  type DisconnectStreakItem,
} from '../utils/disconnectStreaks';
import { TvLink } from './TvLink';

interface LiveAlertsAuditSectionProps {
  source: LiveAlertSource;
  watchlist: WatchlistKey;
  setupFilter: HtfSetupFilter;
  providerUsed?: DataProviderId;
  onOpenChart: (symbol: string, tf: ScanTf) => void;
  externalAuditCache?: Record<string, LiveAlertsAuditPayload>;
  onAuditLoaded?: (cacheKey: string, payload: LiveAlertsAuditPayload) => void;
  onRequestAudit?: (
    source: LiveAlertSource,
    watchlist: WatchlistKey,
    setupFilter: HtfSetupFilter,
    force: boolean,
    auditTf?: AuditTf
  ) => Promise<LiveAlertsAuditPayload | null>;
}

type PickSortKey = 'rank' | 'symbol' | 'signalScore' | 'actualOutcome' | 'pnlPercent';
type StreakSortKey = 'symbol' | 'type' | 'streak' | 'pnlSum';
type HistorySortKey = 'date' | 'symbol' | 'signalScore' | 'actualOutcome' | 'pnlPercent' | 'directionalPnl';

interface SymbolHistoryRow {
  date: string;
  signalDate: string;
  pick: LiveAuditPickRecord;
}

function fmtSigned(n: number, digits = 2): string {
  const s = n > 0 ? '+' : '';
  return `${s}${n.toFixed(digits)}`;
}

function fmtShortDate(isoDate: string): string {
  const parts = isoDate.split('-');
  if (parts.length !== 3) return isoDate;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const mIdx = Number(parts[1]) - 1;
  const day = parts[2];
  return `${day} ${months[mIdx] ?? parts[1]}`;
}

function fmtTierText(tier?: LiveAuditPickRecord['setupTier']): string | null {
  if (!tier || tier === 'ALIGNED') return null;
  if (tier === 'EARLY_TURN_1H') return '1H EARLY TURN';
  return tier;
}

function tierColor(tier?: LiveAuditPickRecord['setupTier']): string {
  if (tier === 'PULLBACK') return 'text-sky-400';
  if (tier === 'EARLY_TURN_1H') return 'text-violet-400';
  if (tier === 'INFLECTION') return 'text-amber-300';
  return 'text-slate-400';
}

function sortPicks(
  picks: LiveAuditPickRecord[],
  key: PickSortKey,
  dir: 'asc' | 'desc'
): LiveAuditPickRecord[] {
  return [...picks].sort((a, b) => {
    let cmp = 0;
    switch (key) {
      case 'rank':
        cmp = a.rank - b.rank;
        break;
      case 'symbol':
        cmp = a.symbol.localeCompare(b.symbol);
        break;
      case 'signalScore':
        cmp = a.signalScore - b.signalScore;
        break;
      case 'actualOutcome':
        cmp = Number(a.actualOutcome) - Number(b.actualOutcome);
        break;
      case 'pnlPercent':
        cmp = a.pnlPercent - b.pnlPercent;
        break;
    }
    return dir === 'asc' ? cmp : -cmp;
  });
}

function sortStreaks(
  items: DisconnectStreakItem[],
  key: StreakSortKey,
  dir: 'asc' | 'desc'
): DisconnectStreakItem[] {
  return [...items].sort((a, b) => {
    let cmp = 0;
    switch (key) {
      case 'symbol':
        cmp = a.symbol.localeCompare(b.symbol);
        break;
      case 'type':
        cmp = a.type.localeCompare(b.type);
        break;
      case 'streak':
        cmp = a.streak - b.streak || b.pnlSum - a.pnlSum;
        break;
      case 'pnlSum':
        cmp = a.pnlSum - b.pnlSum;
        break;
    }
    return dir === 'asc' ? cmp : -cmp;
  });
}

export function LiveAlertsAuditSection({
  source,
  watchlist,
  setupFilter,
  providerUsed = 'yahoo',
  onOpenChart,
  externalAuditCache,
  onAuditLoaded,
  onRequestAudit,
}: LiveAlertsAuditSectionProps) {
  const isUpstoxMode = providerUsed === 'upstox_readonly';
  const [auditTfBySource, setAuditTfBySource] = useState<Record<LiveAlertSource, AuditTf>>({
    intraday: '1D',
    explorer: '1D',
    htf: '1D',
    laya: '1D',
  });
  const effectiveAuditTf: AuditTf = isUpstoxMode ? auditTfBySource[source] : '1D';

  const isIntradayMode = source === 'intraday';
  const isHtfMode = source === 'htf';
  const isLayaMode = source === 'laya';
  const effectiveFilter: HtfSetupFilter = isHtfMode ? setupFilter : 'ALL';
  const cacheKey =
    effectiveAuditTf === '1D'
      ? `${source}|${watchlist}|${effectiveFilter}`
      : `${source}|${watchlist}|${effectiveFilter}|${effectiveAuditTf}`;
  const engineLabel = isIntradayMode
    ? 'Intraday Backtest'
    : isLayaMode
      ? 'Laya Intel'
      : isHtfMode
        ? 'HTF Backtest'
        : 'Backtest Explorer';
  const engineAccentText = isIntradayMode
    ? 'text-amber-300 font-medium'
    : isLayaMode
      ? 'text-violet-300 font-medium'
      : isHtfMode
        ? 'text-emerald-300 font-medium'
        : 'text-sky-300 font-medium';

  // Strict per-engine cache and UI state so Intraday, Explorer, HTF, and Laya Intel never bleed into each other
  const [auditCache, setAuditCache] = useState<Record<string, LiveAlertsAuditPayload>>({});
  const [loadingKey, setLoadingKey] = useState<string | null>(null);
  const [errorByKey, setErrorByKey] = useState<Record<string, string | null>>({});

  const [selectedDateByKey, setSelectedDateByKey] = useState<Record<string, string>>({});
  const [symbolSearchBySource, setSymbolSearchBySource] = useState<Record<LiveAlertSource, string>>({
    intraday: '',
    explorer: '',
    htf: '',
    laya: '',
  });
  const [minStreakBySource, setMinStreakBySource] = useState<Record<LiveAlertSource, number>>({
    intraday: 2,
    explorer: 2,
    htf: 2,
    laya: 2,
  });
  const [histOffsetBySource, setHistOffsetBySource] = useState<Record<LiveAlertSource, number>>({
    intraday: 1,
    explorer: 1,
    htf: 1,
    laya: 1,
  });

  // Table sort states
  const [pickSortKey, setPickSortKey] = useState<PickSortKey>('rank');
  const [pickSortDir, setPickSortDir] = useState<'asc' | 'desc'>('asc');

  const [historySortKey, setHistorySortKey] = useState<HistorySortKey>('date');
  const [historySortDir, setHistorySortDir] = useState<'asc' | 'desc'>('desc');

  const [activeStreakSortKey, setActiveStreakSortKey] = useState<StreakSortKey>('streak');
  const [activeStreakSortDir, setActiveStreakSortDir] = useState<'asc' | 'desc'>('desc');

  const [histStreakSortKey, setHistStreakSortKey] = useState<StreakSortKey>('streak');
  const [histStreakSortDir, setHistStreakSortDir] = useState<'asc' | 'desc'>('desc');

  const payload = externalAuditCache?.[cacheKey] ?? auditCache[cacheKey] ?? null;
  const loading = loadingKey === cacheKey;
  const error = errorByKey[cacheKey] ?? null;
  const symbolSearch = symbolSearchBySource[source];
  const minStreak = minStreakBySource[source];
  const histOffset = histOffsetBySource[source];

  async function fetchAudit(force = false, signal?: AbortSignal) {
    setLoadingKey(cacheKey);
    setErrorByKey((prev) => ({ ...prev, [cacheKey]: null }));
    try {
      let parsed: LiveAlertsAuditPayload | null = null;
      if (onRequestAudit) {
        parsed = await onRequestAudit(source, watchlist, effectiveFilter, force, effectiveAuditTf);
        if (signal?.aborted) return;
        if (!parsed) {
          setErrorByKey((prev) => ({
            ...prev,
            [cacheKey]: `Failed to run 30-day audit for ${engineLabel}`,
          }));
          return;
        }
      } else {
        const qs = new URLSearchParams({
          source,
          watchlist,
          setupFilter: effectiveFilter,
          auditTf: effectiveAuditTf,
          force: force ? '1' : '0',
        });
        const res = await fetch(`/api/alerts/audit?${qs.toString()}`, { signal });
        const data = await res.json();
        if (!res.ok) {
          setErrorByKey((prev) => ({
            ...prev,
            [cacheKey]: data?.error || `Failed to run 30-day audit for ${engineLabel}`,
          }));
          return;
        }
        parsed = data as LiveAlertsAuditPayload;
      }
      setAuditCache((prev) => ({ ...prev, [cacheKey]: parsed }));
      onAuditLoaded?.(cacheKey, parsed);
      if (parsed.entries.length > 0) {
        setSelectedDateByKey((prev) => {
          const cur = prev[cacheKey];
          if (cur && parsed.entries.some((e) => e.date === cur)) return prev;
          return { ...prev, [cacheKey]: parsed.entries[0].date };
        });
      }
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') return;
      setErrorByKey((prev) => ({
        ...prev,
        [cacheKey]: err instanceof Error ? err.message : 'Network error loading 30-day audit',
      }));
    } finally {
      setLoadingKey((cur) => (cur === cacheKey ? null : cur));
    }
  }

  useEffect(() => {
    if (payload) {
      if (payload.entries.length > 0) {
        setSelectedDateByKey((prev) => {
          const cur = prev[cacheKey];
          if (cur && payload.entries.some((e) => e.date === cur)) return prev;
          return { ...prev, [cacheKey]: payload.entries[0].date };
        });
      }
      return;
    }
    const ctrl = new AbortController();
    fetchAudit(false, ctrl.signal);
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cacheKey, payload]);

  const entries: LiveAuditDayEntry[] = useMemo(() => payload?.entries ?? [], [payload]);

  const selectedDate = selectedDateByKey[cacheKey] ?? entries[0]?.date ?? '';
  const selectedEntry = useMemo(
    () => entries.find((e) => e.date === selectedDate) ?? entries[0] ?? null,
    [entries, selectedDate]
  );

  // 30-Day Aggregate Metrics (strictly for the active engine)
  const metrics = useMemo(() => {
    let totalPicks = 0;
    let totalWins = 0;
    let totalDirPnl = 0;
    let bullTotal = 0;
    let bullWins = 0;
    let bullPnl = 0;
    let bearTotal = 0;
    let bearWins = 0;
    let bearPnl = 0;

    for (const day of entries) {
      for (const p of day.bullishPicks) {
        totalPicks++;
        bullTotal++;
        if (p.actualOutcome) {
          totalWins++;
          bullWins++;
        }
        totalDirPnl += p.directionalPnl;
        bullPnl += p.directionalPnl;
      }
      for (const p of day.bearishPicks) {
        totalPicks++;
        bearTotal++;
        if (p.actualOutcome) {
          totalWins++;
          bearWins++;
        }
        totalDirPnl += p.directionalPnl;
        bearPnl += p.directionalPnl;
      }
    }

    const dayBull = selectedEntry?.bullishPicks ?? [];
    const dayBear = selectedEntry?.bearishPicks ?? [];
    const dayTotal = dayBull.length + dayBear.length;
    const dayWins =
      dayBull.filter((p) => p.actualOutcome).length +
      dayBear.filter((p) => p.actualOutcome).length;
    const dayDirPnl =
      dayBull.reduce((s, p) => s + p.directionalPnl, 0) +
      dayBear.reduce((s, p) => s + p.directionalPnl, 0);

    return {
      totalPicks,
      totalWins,
      winRate: totalPicks > 0 ? (totalWins / totalPicks) * 100 : 0,
      avgDirPnl: totalPicks > 0 ? totalDirPnl / totalPicks : 0,
      bullTotal,
      bullWins,
      bullWinRate: bullTotal > 0 ? (bullWins / bullTotal) * 100 : 0,
      bullAvgDirPnl: bullTotal > 0 ? bullPnl / bullTotal : 0,
      bearTotal,
      bearWins,
      bearWinRate: bearTotal > 0 ? (bearWins / bearTotal) * 100 : 0,
      bearAvgDirPnl: bearTotal > 0 ? bearPnl / bearTotal : 0,
      dayTotal,
      dayWins,
      dayWinRate: dayTotal > 0 ? (dayWins / dayTotal) * 100 : 0,
      dayAvgDirPnl: dayTotal > 0 ? dayDirPnl / dayTotal : 0,
    };
  }, [entries, selectedEntry]);

  // 30-Day Symbol History Search
  const normalizedSearch = symbolSearch.trim().toUpperCase();
  const symbolHistoryRows = useMemo<SymbolHistoryRow[]>(() => {
    if (!normalizedSearch) return [];
    const rows: SymbolHistoryRow[] = [];
    for (const day of entries) {
      for (const p of day.bullishPicks) {
        if (p.symbol.toUpperCase().includes(normalizedSearch)) {
          rows.push({ date: day.date, signalDate: day.signalDate, pick: p });
        }
      }
      for (const p of day.bearishPicks) {
        if (p.symbol.toUpperCase().includes(normalizedSearch)) {
          rows.push({ date: day.date, signalDate: day.signalDate, pick: p });
        }
      }
    }
    return rows.sort((a, b) => {
      let cmp = 0;
      switch (historySortKey) {
        case 'date':
          cmp = a.date.localeCompare(b.date);
          break;
        case 'symbol':
          cmp = a.pick.symbol.localeCompare(b.pick.symbol);
          break;
        case 'signalScore':
          cmp = a.pick.signalScore - b.pick.signalScore;
          break;
        case 'actualOutcome':
          cmp = Number(a.pick.actualOutcome) - Number(b.pick.actualOutcome);
          break;
        case 'pnlPercent':
          cmp = a.pick.pnlPercent - b.pick.pnlPercent;
          break;
        case 'directionalPnl':
          cmp = a.pick.directionalPnl - b.pick.directionalPnl;
          break;
      }
      return historySortDir === 'asc' ? cmp : -cmp;
    });
  }, [entries, normalizedSearch, historySortKey, historySortDir]);

  const symbolHistorySummary = useMemo(() => {
    const total = symbolHistoryRows.length;
    const wins = symbolHistoryRows.filter((r) => r.pick.actualOutcome).length;
    const avgDir =
      total > 0
        ? symbolHistoryRows.reduce((s, r) => s + r.pick.directionalPnl, 0) / total
        : 0;
    return {
      total,
      wins,
      winRate: total > 0 ? (wins / total) * 100 : 0,
      avgDir,
    };
  }, [symbolHistoryRows]);

  // Sorted selected-day verified picks
  const sortedBullPicks = useMemo(
    () => sortPicks(selectedEntry?.bullishPicks ?? [], pickSortKey, pickSortDir),
    [selectedEntry, pickSortKey, pickSortDir]
  );
  const sortedBearPicks = useMemo(
    () => sortPicks(selectedEntry?.bearishPicks ?? [], pickSortKey, pickSortDir),
    [selectedEntry, pickSortKey, pickSortDir]
  );

  // Independent Active & Historical Prediction Disconnect Streaks (exact Nifty_Pulse algorithm)
  const closedLogs = useMemo(() => extractClosedAuditLogs(entries), [entries]);
  const emptyUniverse = useMemo(() => new Set<string>(), []);

  const maxHistOffset = Math.max(1, Math.min(10, Math.max(1, closedLogs.length - 2)));
  const clampedHistOffset = Math.min(Math.max(1, histOffset), maxHistOffset);

  const activeDisconnectResult = useMemo(
    () =>
      computeDisconnectStreaksAtOffset(
        closedLogs,
        0,
        minStreak,
        emptyUniverse,
        'BULL vs DOWN',
        'BEAR vs UP'
      ),
    [closedLogs, minStreak, emptyUniverse]
  );

  const historicalDisconnectResult = useMemo(
    () =>
      computeDisconnectStreaksAtOffset(
        closedLogs,
        clampedHistOffset,
        minStreak,
        emptyUniverse,
        'BULL vs DOWN',
        'BEAR vs UP'
      ),
    [closedLogs, clampedHistOffset, minStreak, emptyUniverse]
  );

  const sortedActiveStreaks = useMemo(
    () => sortStreaks(activeDisconnectResult.streaks, activeStreakSortKey, activeStreakSortDir),
    [activeDisconnectResult.streaks, activeStreakSortKey, activeStreakSortDir]
  );

  const sortedHistoricalStreaks = useMemo(
    () => sortStreaks(historicalDisconnectResult.streaks, histStreakSortKey, histStreakSortDir),
    [historicalDisconnectResult.streaks, histStreakSortKey, histStreakSortDir]
  );

  function togglePickSort(key: PickSortKey) {
    if (pickSortKey === key) {
      setPickSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setPickSortKey(key);
      setPickSortDir(key === 'rank' || key === 'symbol' ? 'asc' : 'desc');
    }
  }

  function toggleHistorySort(key: HistorySortKey) {
    if (historySortKey === key) {
      setHistorySortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setHistorySortKey(key);
      setHistorySortDir(key === 'symbol' ? 'asc' : 'desc');
    }
  }

  function toggleActiveStreakSort(key: StreakSortKey) {
    if (activeStreakSortKey === key) {
      setActiveStreakSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setActiveStreakSortKey(key);
      setActiveStreakSortDir(key === 'symbol' || key === 'pnlSum' ? 'asc' : 'desc');
    }
  }

  function toggleHistStreakSort(key: StreakSortKey) {
    if (histStreakSortKey === key) {
      setHistStreakSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setHistStreakSortKey(key);
      setHistStreakSortDir(key === 'symbol' || key === 'pnlSum' ? 'asc' : 'desc');
    }
  }

  function renderSortIcon(active: boolean, dir: 'asc' | 'desc') {
    if (!active) return <ArrowUpDown className="w-3 h-3 text-slate-600" />;
    return dir === 'asc' ? (
      <ArrowUp className="w-3 h-3 text-sky-400" />
    ) : (
      <ArrowDown className="w-3 h-3 text-sky-400" />
    );
  }

  function renderVerifiedPickTable(
    title: string,
    direction: 'BULL' | 'BEAR',
    picks: LiveAuditPickRecord[]
  ) {
    const isBull = direction === 'BULL';
    const hits = picks.filter((p) => p.actualOutcome).length;
    const hitRate = picks.length > 0 ? ((hits / picks.length) * 100).toFixed(1) : '0.0';

    return (
      <div className="rounded-xl border border-slate-800 bg-[#0d131f] overflow-hidden flex flex-col">
        <div className="px-4 py-3 border-b border-slate-800 bg-[#0a0f18] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            {isBull ? (
              <TrendingUp className="w-4 h-4 text-emerald-400 shrink-0" />
            ) : (
              <TrendingDown className="w-4 h-4 text-rose-400 shrink-0" />
            )}
            <h4 className="text-sm font-semibold text-slate-100 truncate">{title}</h4>
          </div>
          <span className="font-mono-num text-xs text-slate-400 whitespace-nowrap">
            {hits}/{picks.length} hit · {hitRate}%
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800/80 text-[11px] uppercase tracking-wider text-slate-400 bg-[#0b111b]">
                <th className="px-3 py-2.5 font-medium w-12">
                  <button
                    type="button"
                    onClick={() => togglePickSort('rank')}
                    className="inline-flex items-center gap-1 hover:text-slate-100"
                  >
                    <span>#</span>
                    {renderSortIcon(pickSortKey === 'rank', pickSortDir)}
                  </button>
                </th>
                <th className="px-3 py-2.5 font-medium">
                  <button
                    type="button"
                    onClick={() => togglePickSort('symbol')}
                    className="inline-flex items-center gap-1 hover:text-slate-100"
                  >
                    <span>Symbol & Snapshot</span>
                    {renderSortIcon(pickSortKey === 'symbol', pickSortDir)}
                  </button>
                </th>
                <th className="px-3 py-2.5 font-medium text-right">
                  <button
                    type="button"
                    onClick={() => togglePickSort('signalScore')}
                    className="inline-flex items-center gap-1 hover:text-slate-100 ml-auto"
                  >
                    <span>Score</span>
                    {renderSortIcon(pickSortKey === 'signalScore', pickSortDir)}
                  </button>
                </th>
                <th className="px-3 py-2.5 font-medium text-right">
                  <button
                    type="button"
                    onClick={() => togglePickSort('actualOutcome')}
                    className="inline-flex items-center gap-1 hover:text-slate-100 ml-auto"
                  >
                    <span>Outcome</span>
                    {renderSortIcon(pickSortKey === 'actualOutcome', pickSortDir)}
                  </button>
                </th>
                <th className="px-3 py-2.5 font-medium text-right">
                  <button
                    type="button"
                    onClick={() => togglePickSort('pnlPercent')}
                    className="inline-flex items-center gap-1 hover:text-slate-100 ml-auto"
                  >
                    <span>Actual %</span>
                    {renderSortIcon(pickSortKey === 'pnlPercent', pickSortDir)}
                  </button>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60 text-xs">
              {picks.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-slate-500">
                    {loading
                      ? `Auditing ${engineLabel} setups...`
                      : `No verified ${isBull ? 'bullish' : 'bearish'} picks on this session.`}
                  </td>
                </tr>
              ) : (
                picks.map((pick) => {
                  const tierLabel = isHtfMode ? fmtTierText(pick.setupTier) : null;
                  const movePositive = pick.pnlPercent > 0;
                  const moveNegative = pick.pnlPercent < 0;
                  return (
                    <tr
                      key={`${direction}-${pick.symbol}`}
                      className="hover:bg-slate-800/35 transition-colors"
                    >
                      <td className="px-3 py-2.5 font-mono-num text-slate-500">
                        {pick.rank}
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => onOpenChart(pick.symbol, effectiveAuditTf)}
                            className="font-semibold text-slate-100 hover:text-sky-400 transition-colors text-left"
                          >
                            {pick.symbol}
                          </button>
                          <TvLink symbol={pick.symbol} compact />
                          {tierLabel && (
                            <span
                              className={`text-[10px] font-semibold tracking-wide uppercase ${tierColor(
                                pick.setupTier
                              )}`}
                            >
                              · {tierLabel}
                            </span>
                          )}
                          {isLayaMode && pick.layaRegimeLabel && (
                            <span className="text-[10px] font-semibold tracking-wide text-violet-300">
                              · {pick.layaRegimeLabel}
                            </span>
                          )}
                        </div>
                        <div className="font-mono-num text-[11px] text-slate-400 mt-0.5">
                          WT {fmtSigned(pick.ctfWt1, 1)} ({pick.ctfWtBars}b) · TSI{' '}
                          {fmtSigned(pick.ctfTsi, 1)} · 1W {fmtSigned(pick.htfWt1, 1)}
                          {isLayaMode && pick.layaConfidence != null && (
                            <>
                              {' · '}
                              <span className="text-slate-300">
                                Conf {(pick.layaConfidence * 100).toFixed(0)}%
                              </span>
                              {' · '}
                              <span className="text-sky-300">FT {pick.layaFollowThrough ?? 0}%</span>
                              {' / '}
                              <span className="text-amber-300">Trap {pick.layaTrapRisk ?? 0}%</span>
                            </>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono-num">
                        <div className="font-semibold text-slate-200">
                          {pick.signalScore.toFixed(1)}
                        </div>
                        {isLayaMode && pick.layaRoute && (
                          <div className="text-[10px] text-emerald-400 uppercase">
                            {pick.layaRoute}
                          </div>
                        )}
                        {isHtfMode && pick.mtfScore != null && (
                          <div className="text-[10px] text-slate-500">
                            MTF {pick.mtfScore.toFixed(0)}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono-num">
                        <span
                          className={`font-semibold tracking-wide ${
                            pick.actualOutcome ? 'text-emerald-400' : 'text-rose-400'
                          }`}
                        >
                          {pick.actualOutcome ? 'HIT' : 'MISS'}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono-num">
                        <div
                          className={`font-semibold ${
                            movePositive
                              ? 'text-emerald-400'
                              : moveNegative
                                ? 'text-rose-400'
                                : 'text-slate-400'
                          }`}
                        >
                          {fmtSigned(pick.pnlPercent, 2)}%
                        </div>
                        <div className="text-[10px] text-slate-500">
                          {pick.entryClose.toFixed(1)} → {pick.outcomeClose.toFixed(1)}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  function renderDisconnectTable(
    items: DisconnectStreakItem[],
    sortKey: StreakSortKey,
    sortDir: 'asc' | 'desc',
    onSort: (k: StreakSortKey) => void,
    emptyText: string
  ) {
    return (
      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-slate-800/80 text-[11px] uppercase tracking-wider text-slate-400 bg-[#0b111b]">
              <th className="px-3 py-2.5 font-medium">
                <button
                  type="button"
                  onClick={() => onSort('symbol')}
                  className="inline-flex items-center gap-1 hover:text-slate-100"
                >
                  <span>Symbol & Day Trail</span>
                  {renderSortIcon(sortKey === 'symbol', sortDir)}
                </button>
              </th>
              <th className="px-3 py-2.5 font-medium">
                <button
                  type="button"
                  onClick={() => onSort('type')}
                  className="inline-flex items-center gap-1 hover:text-slate-100"
                >
                  <span>Disconnect</span>
                  {renderSortIcon(sortKey === 'type', sortDir)}
                </button>
              </th>
              <th className="px-3 py-2.5 font-medium text-right">
                <button
                  type="button"
                  onClick={() => onSort('streak')}
                  className="inline-flex items-center gap-1 hover:text-slate-100 ml-auto"
                >
                  <span>Streak</span>
                  {renderSortIcon(sortKey === 'streak', sortDir)}
                </button>
              </th>
              <th className="px-3 py-2.5 font-medium text-right">
                <button
                  type="button"
                  onClick={() => onSort('pnlSum')}
                  className="inline-flex items-center gap-1 hover:text-slate-100 ml-auto"
                >
                  <span>Cum. PnL</span>
                  {renderSortIcon(sortKey === 'pnlSum', sortDir)}
                </button>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/60 text-xs">
            {items.length === 0 ? (
              <tr>
                <td colSpan={4} className="px-4 py-8 text-center text-slate-500">
                  {loading ? `Scanning ${engineLabel} disconnect streaks...` : emptyText}
                </td>
              </tr>
            ) : (
              items.map((item) => {
                const isBullDown = item.type === 'BULL vs DOWN';
                return (
                  <tr
                    key={`${item.symbol}-${item.type}`}
                    className="hover:bg-slate-800/35 transition-colors"
                  >
                    <td className="px-3 py-2.5">
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => onOpenChart(item.symbol, '1D')}
                          className="font-semibold text-slate-100 hover:text-sky-400 transition-colors"
                        >
                          {item.symbol}
                        </button>
                        <TvLink symbol={item.symbol} compact />
                      </div>
                      <div className="font-mono-num text-[11px] text-slate-400 mt-0.5 leading-relaxed">
                        {item.days
                          .map((d) => `${fmtShortDate(d.date)} (${fmtSigned(d.movePct, 1)}%)`)
                          .join(' · ')}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <span
                        className={`font-semibold text-[11px] tracking-wide ${
                          isBullDown ? 'text-amber-300' : 'text-violet-300'
                        }`}
                      >
                        {item.type}
                      </span>
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono-num whitespace-nowrap">
                      <span className="font-semibold text-slate-100">{item.streak}d</span>
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono-num whitespace-nowrap">
                      <span className="font-semibold text-rose-400">
                        {fmtSigned(item.pnlSum, 2)}%
                      </span>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <div className="space-y-6 pt-2">
      {/* =====================================================================
          SECTION 1: Previous 30 Days Performance · Walk-Forward Audit Log
      ====================================================================== */}
      <section className="rounded-xl border border-slate-800 bg-[#0d131f] overflow-hidden">
        {/* Header Bar */}
        <div className="px-4 py-3.5 border-b border-slate-800 bg-[#0a0f18] flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <Activity
                className={`w-4 h-4 shrink-0 ${
                  isLayaMode ? 'text-violet-400' : isHtfMode ? 'text-emerald-400' : 'text-sky-400'
                }`}
              />
              <h3 className="text-sm font-semibold text-slate-100">
                Previous 30 Days Performance · Walk-Forward Audit Log & Backtesting
              </h3>
            </div>
            <p className="text-xs text-slate-400 mt-0.5 font-mono-num">
              <span className={engineAccentText}>{engineLabel} Engine</span>
              {payload ? (
                <>
                  {' · '}
                  {payload.daysAudited} sessions audited · {payload.symbolsAudited} symbols
                  {isLayaMode && payload.abstainedCount !== undefined
                    ? ` · ${payload.abstainedCount} abstained`
                    : payload.provenRuleCount > 0
                      ? ` · ${payload.provenRuleCount} proven rules`
                      : ''}
                  {isHtfMode && effectiveFilter !== 'ALL' ? ` · Tier: ${effectiveFilter}` : ''}
                </>
              ) : (
                ' · Causal EOD signal → Next-session actual outcome verification'
              )}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Upstox-Only Audit Timeframe Selector: 1D | 1H | 5m (hidden in Yahoo default mode) */}
            {isUpstoxMode && (
              <div
                role="group"
                aria-label="Audit Timeframe"
                className="inline-flex items-center rounded-lg border border-slate-700 bg-[#090d14] p-0.5"
              >
                <span className="px-2 text-[10px] uppercase tracking-wider text-slate-500">
                  Audit TF
                </span>
                {(
                  [
                    { id: '1D' as const, label: '1D' },
                    { id: '60m' as const, label: '1H' },
                    { id: '5m' as const, label: '5m' },
                  ]
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() =>
                      setAuditTfBySource((prev) => ({ ...prev, [source]: item.id }))
                    }
                    className={`px-2 py-1 rounded-md text-xs font-mono-num font-medium transition-colors ${
                      effectiveAuditTf === item.id
                        ? 'bg-sky-500/20 text-sky-300'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            )}

            {/* Session Date Selector */}
            <div className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#090d14] px-2.5 py-1.5">
              <Calendar className="w-3.5 h-3.5 text-slate-400 shrink-0" />
              <select
                value={selectedDate}
                onChange={(e) =>
                  setSelectedDateByKey((prev) => ({ ...prev, [cacheKey]: e.target.value }))
                }
                disabled={entries.length === 0}
                aria-label="Select audited session date"
                className="bg-transparent text-xs font-mono-num text-slate-200 focus:outline-none cursor-pointer"
              >
                {entries.length === 0 ? (
                  <option value="">Loading sessions...</option>
                ) : (
                  entries.map((entry) => (
                    <option key={entry.date} value={entry.date} className="bg-[#090d14] text-slate-200">
                      Signal {entry.signalDate} → Outcome {entry.date}
                    </option>
                  ))
                )}
              </select>
            </div>

            {/* 30-Day Symbol History Search */}
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={symbolSearch}
                onChange={(e) =>
                  setSymbolSearchBySource((prev) => ({ ...prev, [source]: e.target.value }))
                }
                placeholder="30D symbol history..."
                className="w-44 rounded-lg border border-slate-700 bg-[#090d14] pl-8 pr-7 py-1.5 text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-sky-500"
              />
              {symbolSearch && (
                <button
                  type="button"
                  onClick={() =>
                    setSymbolSearchBySource((prev) => ({ ...prev, [source]: '' }))
                  }
                  aria-label="Clear 30-day symbol search"
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-200"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            {/* Re-Audit 30D Button */}
            <button
              type="button"
              onClick={() => fetchAudit(true)}
              disabled={loading}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition-colors ${
                isLayaMode
                  ? 'bg-violet-600 hover:bg-violet-500 text-white disabled:opacity-50'
                  : isHtfMode
                    ? 'bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50'
                    : 'bg-sky-600 hover:bg-sky-500 text-white disabled:opacity-50'
              }`}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>{loading ? 'Auditing...' : 'Re-Audit 30D'}</span>
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="p-4 space-y-4">
          {error && (
            <div className="rounded-lg border border-rose-500/40 bg-rose-950/30 px-4 py-3 text-xs text-rose-200">
              {error}
            </div>
          )}

          {/* 4 Summary KPI Cards */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="rounded-lg border border-slate-800 bg-[#090d14] p-3.5">
              <div className="text-[11px] uppercase tracking-wider text-slate-400">
                30-Day Cumulative Win Rate
              </div>
              <div className="mt-1.5 font-mono-num text-2xl font-semibold text-slate-100">
                {metrics.totalPicks > 0 ? `${metrics.winRate.toFixed(1)}%` : '—'}
              </div>
              <div className="mt-1 font-mono-num text-[11px] text-slate-400">
                {metrics.totalWins}/{metrics.totalPicks} hits · Avg Dir{' '}
                <span className={metrics.avgDirPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                  {fmtSigned(metrics.avgDirPnl, 2)}%
                </span>
              </div>
            </div>

            <div className="rounded-lg border border-slate-800 bg-[#090d14] p-3.5">
              <div className="text-[11px] uppercase tracking-wider text-slate-400">
                Selected Day Accuracy
              </div>
              <div className="mt-1.5 font-mono-num text-2xl font-semibold text-sky-300">
                {metrics.dayTotal > 0 ? `${metrics.dayWinRate.toFixed(1)}%` : '—'}
              </div>
              <div className="mt-1 font-mono-num text-[11px] text-slate-400">
                {metrics.dayWins}/{metrics.dayTotal} hits · Avg Dir{' '}
                <span className={metrics.dayAvgDirPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                  {fmtSigned(metrics.dayAvgDirPnl, 2)}%
                </span>
              </div>
            </div>

            <div className="rounded-lg border border-slate-800 bg-[#090d14] p-3.5">
              <div className="text-[11px] uppercase tracking-wider text-slate-400">
                Bullish Picks Hit Rate
              </div>
              <div className="mt-1.5 font-mono-num text-2xl font-semibold text-emerald-400">
                {metrics.bullTotal > 0 ? `${metrics.bullWinRate.toFixed(1)}%` : '—'}
              </div>
              <div className="mt-1 font-mono-num text-[11px] text-slate-400">
                {metrics.bullWins}/{metrics.bullTotal} hits · Avg{' '}
                <span className={metrics.bullAvgDirPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                  {fmtSigned(metrics.bullAvgDirPnl, 2)}%
                </span>
              </div>
            </div>

            <div className="rounded-lg border border-slate-800 bg-[#090d14] p-3.5">
              <div className="text-[11px] uppercase tracking-wider text-slate-400">
                Bearish Picks Hit Rate
              </div>
              <div className="mt-1.5 font-mono-num text-2xl font-semibold text-rose-400">
                {metrics.bearTotal > 0 ? `${metrics.bearWinRate.toFixed(1)}%` : '—'}
              </div>
              <div className="mt-1 font-mono-num text-[11px] text-slate-400">
                {metrics.bearWins}/{metrics.bearTotal} hits · Avg{' '}
                <span className={metrics.bearAvgDirPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                  {fmtSigned(metrics.bearAvgDirPnl, 2)}%
                </span>
              </div>
            </div>
          </div>

          {/* Conditional View: 30-Day Symbol Search Results OR Selected Day Side-by-Side Verified Picks */}
          {normalizedSearch ? (
            <div className="rounded-xl border border-slate-800 bg-[#090d14] overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-800 bg-[#0a0f18] flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs text-slate-200 font-medium">
                  30-Day Signal History for{' '}
                  <span className="font-mono-num text-sky-300 font-semibold">{normalizedSearch}</span>
                  <span className="text-slate-500"> · {engineLabel}</span>
                </div>
                <div className="font-mono-num text-xs text-slate-400">
                  {symbolHistorySummary.total} signals · {symbolHistorySummary.wins} hits (
                  {symbolHistorySummary.winRate.toFixed(1)}%) · Avg Dir{' '}
                  <span
                    className={
                      symbolHistorySummary.avgDir >= 0 ? 'text-emerald-400' : 'text-rose-400'
                    }
                  >
                    {fmtSigned(symbolHistorySummary.avgDir, 2)}%
                  </span>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-800/80 text-[11px] uppercase tracking-wider text-slate-400 bg-[#0b111b]">
                      <th className="px-3 py-2.5 font-medium">
                        <button
                          type="button"
                          onClick={() => toggleHistorySort('date')}
                          className="inline-flex items-center gap-1 hover:text-slate-100"
                        >
                          <span>Signal → Outcome</span>
                          {renderSortIcon(historySortKey === 'date', historySortDir)}
                        </button>
                      </th>
                      <th className="px-3 py-2.5 font-medium">
                        <button
                          type="button"
                          onClick={() => toggleHistorySort('symbol')}
                          className="inline-flex items-center gap-1 hover:text-slate-100"
                        >
                          <span>Symbol</span>
                          {renderSortIcon(historySortKey === 'symbol', historySortDir)}
                        </button>
                      </th>
                      <th className="px-3 py-2.5 font-medium">Direction & Snapshot</th>
                      <th className="px-3 py-2.5 font-medium text-right">
                        <button
                          type="button"
                          onClick={() => toggleHistorySort('signalScore')}
                          className="inline-flex items-center gap-1 hover:text-slate-100 ml-auto"
                        >
                          <span>Score</span>
                          {renderSortIcon(historySortKey === 'signalScore', historySortDir)}
                        </button>
                      </th>
                      <th className="px-3 py-2.5 font-medium text-right">
                        <button
                          type="button"
                          onClick={() => toggleHistorySort('actualOutcome')}
                          className="inline-flex items-center gap-1 hover:text-slate-100 ml-auto"
                        >
                          <span>Result</span>
                          {renderSortIcon(historySortKey === 'actualOutcome', historySortDir)}
                        </button>
                      </th>
                      <th className="px-3 py-2.5 font-medium text-right">
                        <button
                          type="button"
                          onClick={() => toggleHistorySort('pnlPercent')}
                          className="inline-flex items-center gap-1 hover:text-slate-100 ml-auto"
                        >
                          <span>Actual %</span>
                          {renderSortIcon(historySortKey === 'pnlPercent', historySortDir)}
                        </button>
                      </th>
                      <th className="px-3 py-2.5 font-medium text-right">
                        <button
                          type="button"
                          onClick={() => toggleHistorySort('directionalPnl')}
                          className="inline-flex items-center gap-1 hover:text-slate-100 ml-auto"
                        >
                          <span>Dir PnL</span>
                          {renderSortIcon(historySortKey === 'directionalPnl', historySortDir)}
                        </button>
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60 text-xs">
                    {symbolHistoryRows.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="px-4 py-8 text-center text-slate-500">
                          No {engineLabel} audit signals found for &ldquo;{normalizedSearch}&rdquo; across the last 30 sessions.
                        </td>
                      </tr>
                    ) : (
                      symbolHistoryRows.map(({ date, signalDate, pick }) => {
                        const isBull = pick.prediction === 'BULL';
                        const tierLabel = isHtfMode ? fmtTierText(pick.setupTier) : null;
                        return (
                          <tr
                            key={`${date}-${pick.symbol}-${pick.prediction}`}
                            className="hover:bg-slate-800/35 transition-colors"
                          >
                            <td className="px-3 py-2.5 font-mono-num text-slate-300 whitespace-nowrap">
                              {signalDate} → {date}
                            </td>
                            <td className="px-3 py-2.5 whitespace-nowrap">
                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => onOpenChart(pick.symbol, '1D')}
                                  className="font-semibold text-slate-100 hover:text-sky-400 transition-colors"
                                >
                                  {pick.symbol}
                                </button>
                                <TvLink symbol={pick.symbol} compact />
                              </div>
                            </td>
                            <td className="px-3 py-2.5">
                              <div className="flex items-center gap-1.5">
                                <span
                                  className={`font-semibold text-[11px] uppercase ${
                                    isBull ? 'text-emerald-400' : 'text-rose-400'
                                  }`}
                                >
                                  {pick.prediction}
                                </span>
                                {tierLabel && (
                                  <span
                                    className={`text-[10px] font-semibold uppercase ${tierColor(
                                      pick.setupTier
                                    )}`}
                                  >
                                    · {tierLabel}
                                  </span>
                                )}
                              </div>
                              <div className="font-mono-num text-[11px] text-slate-400 mt-0.5">
                                WT {fmtSigned(pick.ctfWt1, 1)} ({pick.ctfWtBars}b) · TSI{' '}
                                {fmtSigned(pick.ctfTsi, 1)} · 1W {fmtSigned(pick.htfWt1, 1)}
                              </div>
                            </td>
                            <td className="px-3 py-2.5 text-right font-mono-num font-semibold text-slate-200">
                              {pick.signalScore.toFixed(1)}
                            </td>
                            <td className="px-3 py-2.5 text-right font-mono-num">
                              <span
                                className={`font-semibold ${
                                  pick.actualOutcome ? 'text-emerald-400' : 'text-rose-400'
                                }`}
                              >
                                {pick.actualOutcome ? 'HIT' : 'MISS'}
                              </span>
                            </td>
                            <td className="px-3 py-2.5 text-right font-mono-num">
                              <span
                                className={
                                  pick.pnlPercent >= 0 ? 'text-emerald-400' : 'text-rose-400'
                                }
                              >
                                {fmtSigned(pick.pnlPercent, 2)}%
                              </span>
                            </td>
                            <td className="px-3 py-2.5 text-right font-mono-num font-semibold">
                              <span
                                className={
                                  pick.directionalPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
                                }
                              >
                                {fmtSigned(pick.directionalPnl, 2)}%
                              </span>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
              {renderVerifiedPickTable(
                `Verified Bullish Picks · ${engineLabel}`,
                'BULL',
                sortedBullPicks
              )}
              {renderVerifiedPickTable(
                `Verified Bearish Picks · ${engineLabel}`,
                'BEAR',
                sortedBearPicks
              )}
            </div>
          )}
        </div>
      </section>

      {/* =====================================================================
          SECTION 2: Active & Historical Prediction Disconnect Streaks
      ====================================================================== */}
      <section className="grid grid-cols-1 xl:grid-cols-2 gap-5">
        {/* Left: Active Prediction Disconnect Streaks (offset = 0) */}
        <div className="rounded-xl border border-slate-800 bg-[#0d131f] overflow-hidden flex flex-col">
          <div className="px-4 py-3.5 border-b border-slate-800 bg-[#0a0f18] flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <Flame className="w-4 h-4 text-amber-400 shrink-0" />
                <h3 className="text-sm font-semibold text-slate-100">
                  Active Prediction Disconnect Streaks
                </h3>
              </div>
              <p className="text-[11px] text-slate-400 mt-0.5 font-mono-num">
                <span className={engineAccentText}>{engineLabel}</span>
                {' · '}
                {activeDisconnectResult.anchorDate
                  ? `Latest Closed: ${activeDisconnectResult.anchorDate} · ${sortedActiveStreaks.length} active`
                  : 'Consecutive sessions moving strictly opposite to signal'}
              </p>
            </div>

            <div className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#090d14] px-2.5 py-1.5">
              <span className="text-[11px] text-slate-400">Min Streak</span>
              <select
                value={minStreak}
                onChange={(e) =>
                  setMinStreakBySource((prev) => ({
                    ...prev,
                    [source]: Number(e.target.value),
                  }))
                }
                aria-label="Minimum disconnect streak days"
                className="bg-transparent text-xs font-mono-num text-slate-100 focus:outline-none cursor-pointer"
              >
                <option value={2} className="bg-[#090d14]">≥ 2d</option>
                <option value={3} className="bg-[#090d14]">≥ 3d</option>
                <option value={4} className="bg-[#090d14]">≥ 4d</option>
                <option value={5} className="bg-[#090d14]">≥ 5d</option>
              </select>
            </div>
          </div>

          {renderDisconnectTable(
            sortedActiveStreaks,
            activeStreakSortKey,
            activeStreakSortDir,
            toggleActiveStreakSort,
            `No active ${engineLabel} disconnect streaks of ≥ ${minStreak} consecutive sessions.`
          )}
        </div>

        {/* Right: Historical Prediction Disconnect Streaks (offset = 1..10) */}
        <div className="rounded-xl border border-slate-800 bg-[#0d131f] overflow-hidden flex flex-col">
          <div className="px-4 py-3.5 border-b border-slate-800 bg-[#0a0f18] flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <History className="w-4 h-4 text-sky-400 shrink-0" />
                <h3 className="text-sm font-semibold text-slate-100">
                  Historical Prediction Disconnect Streaks
                </h3>
              </div>
              <p className="text-[11px] text-slate-400 mt-0.5 font-mono-num">
                <span className={engineAccentText}>{engineLabel}</span>
                {' · '}
                {historicalDisconnectResult.anchorDate
                  ? `Anchored: ${historicalDisconnectResult.anchorDate} · ${sortedHistoricalStreaks.length} streaks`
                  : 'Inspect prior 1–10 trading sessions'}
              </p>
            </div>

            <div className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#090d14] px-2.5 py-1.5">
              <select
                value={clampedHistOffset}
                onChange={(e) =>
                  setHistOffsetBySource((prev) => ({
                    ...prev,
                    [source]: Number(e.target.value),
                  }))
                }
                disabled={closedLogs.length <= 2}
                aria-label="Historical disconnect streak anchor day"
                className="bg-transparent text-xs font-mono-num text-slate-100 focus:outline-none cursor-pointer"
              >
                {Array.from({ length: maxHistOffset }, (_, idx) => {
                  const off = idx + 1;
                  const dt = closedLogs[off]?.date ?? '';
                  const label =
                    off === 1
                      ? `Previous Day (1d ago${dt ? ` · ${dt}` : ''})`
                      : `${off} Trading Days Ago${dt ? ` · ${dt}` : ''}`;
                  return (
                    <option key={off} value={off} className="bg-[#090d14]">
                      {label}
                    </option>
                  );
                })}
              </select>
            </div>
          </div>

          {renderDisconnectTable(
            sortedHistoricalStreaks,
            histStreakSortKey,
            histStreakSortDir,
            toggleHistStreakSort,
            `No historical ${engineLabel} disconnect streaks of ≥ ${minStreak}d on ${
              historicalDisconnectResult.anchorDate ?? 'this session'
            }.`
          )}
        </div>
      </section>
    </div>
  );
}
