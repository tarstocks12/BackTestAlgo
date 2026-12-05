import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronDown,
  ChevronUp,
  FilterX,
  Play,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type {
  HeatmapCell,
  HtfBacktestConfig,
  HtfBacktestProgress,
  HtfBacktestRunResult,
  HtfBacktestTrade,
  HtfSetupBlueprint,
  HtfSetupFilter,
  HtfSetupType,
  LiveAlertsPayload,
  LiveReversalAlert,
  OscZone,
  ScanTf,
  SignalDirection,
  WatchlistKey,
} from '../types/lab';
import { LiveActionablePicksBoard } from './LiveActionablePicksBoard';
import { MtfStackStrip } from './MtfStackStrip';
import { TvLink } from './TvLink';

interface HtfBacktestExplorerProps {
  config: HtfBacktestConfig;
  onConfigChange: (next: HtfBacktestConfig) => void;
  result: HtfBacktestRunResult | null;
  progress: HtfBacktestProgress | null;
  onRunBacktest: () => void;
  onOpenChart: (
    symbol: string,
    tf: ScanTf,
    tradeOverlay?: {
      direction: SignalDirection;
      entryTime: number;
      entryPrice: number;
      exitTime: number;
      exitPrice: number;
      netPct: number;
      score?: number;
    } | null
  ) => void;
}

const ALL_TFS: { id: ScanTf; label: string; htfLabel: string; defaultDays: number }[] = [
  { id: '5m', label: '5m', htfLabel: '1H', defaultDays: 180 },
  { id: '60m', label: '1H', htfLabel: '1D', defaultDays: 365 },
  { id: '1D', label: '1D', htfLabel: '1W', defaultDays: 1825 },
  { id: '1W', label: '1W', htfLabel: '1M Gate', defaultDays: 3650 },
];

function fmtCascadeWeights(tf: ScanTf): string {
  switch (tf) {
    case '5m':
      return '1W TSI 35% → 1D TSI/Bridge 25% → 1H WT Bridge 25% → 5m WT 15%';
    case '60m':
      return '1W TSI 40% → 1D TSI/WT Bridge 30% → 1H WT 30%';
    case '1D':
      return '1W TSI 55% → 1D WT/TSI 45%';
    case '1W':
      return '1M Silent Gate/Headroom 50% → 1W WT/TSI 50%';
  }
}

const ZONES: OscZone[] = ['DEEP_OS', 'OS', 'NEUTRAL', 'OB', 'DEEP_OB'];

const ZONE_META: Record<OscZone, { short: string; range: string }> = {
  DEEP_OS: { short: 'Deep OS', range: '< -40' },
  OS: { short: 'Oversold', range: '-40..-15' },
  NEUTRAL: { short: 'Neutral', range: '-15..+15' },
  OB: { short: 'Overbought', range: '+15..+40' },
  DEEP_OB: { short: 'Deep OB', range: '> +40' },
};

type TradeSortKey =
  | 'signalTime'
  | 'setupScore'
  | 'mtfScore'
  | 'netPct'
  | 'mfePct'
  | 'ctfWtBars'
  | 'htfWtBars'
  | 'setupType'
  | 'direction';

const TIER_ORDER: Record<HtfSetupType, number> = {
  PULLBACK: 1,
  EARLY_TURN_1H: 2,
  INFLECTION: 3,
};

function fmtTierLabel(t: HtfSetupType): string {
  if (t === 'EARLY_TURN_1H') return '1H EARLY TURN';
  return t;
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
  return ALL_TFS.find((t) => t.id === tf)?.htfLabel ?? '1D';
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

function heatmapCellBg(cell: HeatmapCell | undefined, selected: boolean): string {
  if (!cell || cell.samples === 0) {
    return 'bg-[#090d14] border-slate-800/70 text-slate-600';
  }
  const ring = selected ? ' ring-2 ring-sky-400 border-sky-400' : '';
  if (cell.lowConfidence) {
    return `bg-[#0c111b] border-slate-800/80 opacity-45 hover:opacity-80${ring}`;
  }
  if (cell.winRate >= 62 && cell.avgMovePct > 0) {
    return `bg-emerald-950/55 border-emerald-500/45 hover:border-emerald-400/80${ring}`;
  }
  if (cell.winRate >= 52 && cell.avgMovePct >= 0) {
    return `bg-emerald-950/30 border-emerald-700/40 hover:border-emerald-500/60${ring}`;
  }
  if (cell.winRate < 42 || cell.avgMovePct < -0.25) {
    return `bg-rose-950/45 border-rose-500/40 hover:border-rose-400/70${ring}`;
  }
  return `bg-[#111927] border-slate-700/80 hover:border-slate-500${ring}`;
}

export function HtfBacktestExplorer({
  config,
  onConfigChange,
  result,
  progress,
  onRunBacktest,
  onOpenChart,
}: HtfBacktestExplorerProps) {
  const [heatmapDir, setHeatmapDir] = useState<SignalDirection>('BULL');
  const [selectedZoneCell, setSelectedZoneCell] = useState<{
    htfWtZone: OscZone;
    htfTsiZone: OscZone;
    direction: SignalDirection;
  } | null>(null);
  const [selectedRuleId, setSelectedRuleId] = useState<string | null>(null);
  const [showRulesSummary, setShowRulesSummary] = useState(true);

  // Live latest-bar picks (initialized from backtest result, refreshable independently in seconds)
  const [liveOverride, setLiveOverride] = useState<{
    runId: string;
    bull: LiveReversalAlert[];
    bear: LiveReversalAlert[];
    scannedAt: string;
    exhaustionBlockedCount: number;
  } | null>(null);
  const [scanningLive, setScanningLive] = useState(false);
  const [liveScanError, setLiveScanError] = useState<string | null>(null);

  // Trade audit controls
  const [tradeDirFilter, setTradeDirFilter] = useState<'ALL' | SignalDirection>('ALL');
  const [tradeTypeFilter, setTradeTypeFilter] = useState<HtfSetupFilter>('ALL');
  const [tradeSplitFilter, setTradeSplitFilter] = useState<'ALL' | 'IS' | 'OOS'>('ALL');
  const [tradeSortKey, setTradeSortKey] = useState<TradeSortKey>('signalTime');
  const [tradeSortDir, setTradeSortDir] = useState<'asc' | 'desc'>('desc');

  const isRunning = Boolean(progress?.running);
  const isSameConfigRunning = Boolean(
    isRunning &&
      progress?.timeframe === config.timeframe &&
      progress?.watchlist === config.watchlist &&
      progress?.setupFilter === config.setupFilter
  );
  const pct =
    progress && progress.totalSymbols > 0
      ? Math.min(100, Math.round((progress.processedSymbols / progress.totalSymbols) * 100))
      : 0;

  useEffect(() => {
    setSelectedZoneCell(null);
    setSelectedRuleId(null);
    setLiveOverride(null);
    setLiveScanError(null);
  }, [result?.runId]);

  function handleTfSelect(tf: ScanTf) {
    const meta = ALL_TFS.find((t) => t.id === tf);
    const isSwing = tf === '1D' || tf === '1W';
    onConfigChange({
      ...config,
      timeframe: tf,
      lookbackDays: meta?.defaultDays ?? 180,
      costBps: isSwing ? 15 : 6.5,
    });
  }

  async function handleScanLatestBars() {
    const activeTf = result?.config.timeframe ?? config.timeframe;
    const activeWl = result?.config.watchlist ?? config.watchlist;
    const activeSf = result?.config.setupFilter ?? config.setupFilter;
    setScanningLive(true);
    setLiveScanError(null);
    try {
      const qs = new URLSearchParams({
        source: 'htf',
        watchlist: activeWl,
        timeframes: activeTf,
        setupFilter: activeSf,
        force: '1',
      });
      const res = await fetch(`/api/alerts/live?${qs.toString()}`);
      const data = await res.json();
      if (!res.ok) {
        setLiveScanError(data.error || 'Failed to scan latest market bars');
      } else {
        const payload = data as LiveAlertsPayload;
        setLiveOverride({
          runId: result?.runId ?? 'live',
          bull: payload.bullAlerts ?? [],
          bear: payload.bearAlerts ?? [],
          scannedAt: payload.updatedAt,
          exhaustionBlockedCount: payload.exhaustionBlockedCount ?? 0,
        });
      }
    } catch (e) {
      setLiveScanError(e instanceof Error ? e.message : 'Network error during live scan');
    } finally {
      setScanningLive(false);
    }
  }

  function handleTradeSort(key: TradeSortKey) {
    if (tradeSortKey === key) {
      setTradeSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setTradeSortKey(key);
      setTradeSortDir(key === 'ctfWtBars' || key === 'htfWtBars' ? 'asc' : 'desc');
    }
  }

  const heatmapMap = useMemo(() => {
    const map = new Map<string, HeatmapCell>();
    const list = heatmapDir === 'BULL' ? (result?.heatmapBull ?? []) : (result?.heatmapBear ?? []);
    for (const c of list) {
      map.set(`${c.htfWtZone}__${c.htfTsiZone}`, c);
    }
    return map;
  }, [result, heatmapDir]);

  // Only strictly proven rules (N >= 20 && OOS >= 6) appear in Historical Discovery summary
  const provenBullRules = useMemo(
    () =>
      (result?.top20Bull ?? []).filter((b) => {
        if (b.totalSamples < 20 || b.oosSamples < 6) return false;
        if (
          selectedZoneCell &&
          selectedZoneCell.direction === 'BULL' &&
          (b.htfWtZone !== selectedZoneCell.htfWtZone || b.htfTsiZone !== selectedZoneCell.htfTsiZone)
        ) {
          return false;
        }
        return true;
      }),
    [result, selectedZoneCell]
  );

  const provenBearRules = useMemo(
    () =>
      (result?.top20Bear ?? []).filter((b) => {
        if (b.totalSamples < 20 || b.oosSamples < 6) return false;
        if (
          selectedZoneCell &&
          selectedZoneCell.direction === 'BEAR' &&
          (b.htfWtZone !== selectedZoneCell.htfWtZone || b.htfTsiZone !== selectedZoneCell.htfTsiZone)
        ) {
          return false;
        }
        return true;
      }),
    [result, selectedZoneCell]
  );

  const activeLiveBull =
    liveOverride && liveOverride.runId === (result?.runId ?? 'live')
      ? liveOverride.bull
      : (result?.liveTop20Bull ?? []);
  const activeLiveBear =
    liveOverride && liveOverride.runId === (result?.runId ?? 'live')
      ? liveOverride.bear
      : (result?.liveTop20Bear ?? []);
  const activeLiveScannedAt =
    liveOverride && liveOverride.runId === (result?.runId ?? 'live')
      ? liveOverride.scannedAt
      : (result?.liveScannedAt ?? result?.createdAt ?? null);
  const activeLiveBlocked =
    liveOverride && liveOverride.runId === (result?.runId ?? 'live')
      ? liveOverride.exhaustionBlockedCount
      : result?.liveExhaustionBlockedCount;

  const filteredTrades = useMemo<HtfBacktestTrade[]>(() => {
    let list = result?.trades ?? [];
    if (tradeDirFilter !== 'ALL') {
      list = list.filter((t) => t.direction === tradeDirFilter);
    }
    if (tradeTypeFilter !== 'ALL') {
      list = list.filter((t) => t.setupType === tradeTypeFilter);
    }
    if (tradeSplitFilter !== 'ALL') {
      list = list.filter((t) => t.split === tradeSplitFilter);
    }
    if (selectedZoneCell) {
      list = list.filter(
        (t) =>
          t.direction === selectedZoneCell.direction &&
          t.htfWtZone === selectedZoneCell.htfWtZone &&
          t.htfTsiZone === selectedZoneCell.htfTsiZone
      );
    }
    if (selectedRuleId) {
      list = list.filter((t) => t.setupId === selectedRuleId);
    }
    return [...list]
      .sort((a, b) => {
        let cmp = 0;
        if (tradeSortKey === 'setupType') {
          cmp = TIER_ORDER[a.setupType] - TIER_ORDER[b.setupType];
        } else if (tradeSortKey === 'direction') {
          cmp = a.direction.localeCompare(b.direction);
        } else {
          cmp = a[tradeSortKey] - b[tradeSortKey];
        }
        return tradeSortDir === 'asc' ? cmp : -cmp;
      })
      .slice(0, 200);
  }, [
    result,
    tradeDirFilter,
    tradeTypeFilter,
    tradeSplitFilter,
    selectedZoneCell,
    selectedRuleId,
    tradeSortKey,
    tradeSortDir,
  ]);

  function renderTradeSortIcon(key: TradeSortKey) {
    if (tradeSortKey !== key) return <ArrowUpDown className="w-3 h-3 text-slate-600" />;
    return tradeSortDir === 'asc' ? (
      <ArrowUp className="w-3 h-3 text-sky-400" />
    ) : (
      <ArrowDown className="w-3 h-3 text-sky-400" />
    );
  }

  function renderProvenRulesColumn(
    title: string,
    direction: SignalDirection,
    rules: HtfSetupBlueprint[]
  ) {
    const isBull = direction === 'BULL';
    return (
      <div className="rounded-xl border border-slate-800 bg-[#0d131f] overflow-hidden">
        <div className="px-4 py-2.5 border-b border-slate-800 bg-[#0a0f18] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {isBull ? (
              <TrendingUp className="w-3.5 h-3.5 text-emerald-400" />
            ) : (
              <TrendingDown className="w-3.5 h-3.5 text-rose-400" />
            )}
            <span className="text-xs font-semibold text-slate-100">{title}</span>
          </div>
          <span className="font-mono-num text-[11px] text-slate-400">
            {rules.length} proven (N ≥ 20)
          </span>
        </div>
        <div className="overflow-x-auto max-h-[300px] overflow-y-auto">
          <table className="w-full text-left border-collapse">
            <thead className="sticky top-0 bg-[#0b111b] z-10">
              <tr className="border-b border-slate-800/80 text-[10px] uppercase tracking-wider text-slate-400">
                <th className="px-3 py-2 font-medium">Rule / Tier</th>
                <th className="px-3 py-2 font-medium">Oscillator Condition</th>
                <th className="px-3 py-2 font-medium text-right">Win %</th>
                <th className="px-3 py-2 font-medium text-right">Avg Move</th>
                <th className="px-3 py-2 font-medium text-right">N (OOS)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70 text-xs">
              {rules.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-6 text-center text-slate-500">
                    No {isBull ? 'bullish' : 'bearish'} rules met strict N ≥ 20 &amp; OOS ≥ 6 sample proof.
                  </td>
                </tr>
              ) : (
                rules.slice(0, 10).map((bp) => {
                  const isSelected = selectedRuleId === bp.id;
                  return (
                    <tr
                      key={bp.id}
                      onClick={() => setSelectedRuleId((cur) => (cur === bp.id ? null : bp.id))}
                      className={`cursor-pointer transition-colors ${
                        isSelected ? 'bg-sky-950/35' : 'hover:bg-slate-800/35'
                      }`}
                    >
                      <td className="px-3 py-2 whitespace-nowrap font-mono-num">
                        <div className="flex items-baseline gap-1.5">
                          <span className="text-[10px] text-slate-500">#{bp.rank}</span>
                          <span className={`font-semibold ${scoreColor(bp.score)}`}>{bp.score}</span>
                        </div>
                        <div className={`text-[10px] font-medium ${tierColor(bp.setupType)}`}>
                          {fmtTierLabel(bp.setupType)}
                        </div>
                      </td>
                      <td className="px-3 py-2 font-mono-num text-[11px]">
                        <div className="text-slate-200 whitespace-nowrap">
                          CTF {ZONE_META[bp.ctfWtZone].short} ({bp.ctfWtFreshness}) · WT{' '}
                          {fmtSigned(bp.avgCtfWt, 0)}
                        </div>
                        <div className="text-slate-400 whitespace-nowrap">
                          HTF WT {ZONE_META[bp.htfWtZone].short}/{bp.htfWtRegime} · TSI{' '}
                          {ZONE_META[bp.htfTsiZone].short}
                        </div>
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap text-right font-mono-num">
                        <span
                          className={`font-semibold ${
                            bp.oosWinRate >= 55 ? 'text-emerald-400' : 'text-slate-200'
                          }`}
                        >
                          {bp.oosWinRate.toFixed(1)}%
                        </span>
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap text-right font-mono-num">
                        <span className={bp.oosAvgMovePct >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                          {fmtSigned(bp.oosAvgMovePct, 2)}%
                        </span>
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap text-right font-mono-num text-slate-300">
                        {bp.totalSamples}{' '}
                        <span className="text-[10px] text-slate-500">({bp.oosSamples})</span>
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

  // Equity Curve SVG
  const equitySvg = useMemo(() => {
    const pts = result?.equityCurve ?? [];
    if (pts.length < 2) return null;
    const width = 920;
    const height = 160;
    const padX = 12;
    const padY = 14;
    const vals = pts.map((p) => p.equityPct);
    const minV = Math.min(0, ...vals);
    const maxV = Math.max(1, ...vals);
    const range = Math.max(0.5, maxV - minV);

    const toX = (idx: number) => padX + (idx / (pts.length - 1)) * (width - padX * 2);
    const toY = (v: number) => height - padY - ((v - minV) / range) * (height - padY * 2);

    const isPts: string[] = [];
    const oosPts: string[] = [];
    let splitX: number | null = null;

    pts.forEach((p, idx) => {
      const x = toX(idx).toFixed(1);
      const y = toY(p.equityPct).toFixed(1);
      if (p.split === 'IS') {
        isPts.push(`${x},${y}`);
      } else {
        if (splitX === null) {
          splitX = Number(x);
          if (idx > 0) {
            oosPts.push(`${toX(idx - 1).toFixed(1)},${toY(pts[idx - 1].equityPct).toFixed(1)}`);
          }
        }
        oosPts.push(`${x},${y}`);
      }
    });

    return {
      width,
      height,
      isPts: isPts.join(' '),
      oosPts: oosPts.join(' '),
      splitX,
      zeroY: toY(0),
      finalVal: pts[pts.length - 1].equityPct,
    };
  }, [result?.equityCurve]);

  const totalProvenCount = provenBullRules.length + provenBearRules.length;
  const rulesTestedCount =
    result?.summary.rulesTested ?? (result ? result.top20Bull.length + result.top20Bear.length : 0);

  return (
    <div className="space-y-6">
      {/* Configuration Toolbar */}
      <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-4 space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="flex flex-wrap items-end gap-4">
            {/* Watchlist */}
            <div>
              <label className="block text-[11px] uppercase tracking-wider text-slate-400 mb-1.5">
                Watchlist
              </label>
              <select
                value={config.watchlist}
                onChange={(e) =>
                  onConfigChange({ ...config, watchlist: e.target.value as WatchlistKey })
                }
                className="rounded-lg border border-slate-700 bg-[#090d14] px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-sky-500"
              >
                <option value="nifty50">Nifty 50 (50)</option>
                <option value="personal">Personal 143 (143)</option>
                <option value="fno">NSE F&amp;O (225)</option>
                <option value="nifty500">Nifty 500 (507)</option>
                <option value="all">All NSE Directory</option>
              </select>
            </div>

            {/* 4 Timeframes: 5m | 1H | 1D | 1W */}
            <div>
              <label className="block text-[11px] uppercase tracking-wider text-slate-400 mb-1.5">
                Entry Timeframe
              </label>
              <div className="inline-flex rounded-lg border border-slate-700 bg-[#090d14] p-0.5">
                {ALL_TFS.map((tf) => {
                  const active = config.timeframe === tf.id;
                  return (
                    <button
                      key={tf.id}
                      type="button"
                      onClick={() => handleTfSelect(tf.id)}
                      className={`px-2.5 py-1.5 rounded-md text-xs font-mono-num font-medium transition-colors ${
                        active
                          ? 'bg-sky-500/20 text-sky-300'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {tf.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Setup Type Filter: All | Pullback | 1H Early Turn | Inflection */}
            <div>
              <label className="block text-[11px] uppercase tracking-wider text-slate-400 mb-1.5">
                Setup Tier
              </label>
              <div className="inline-flex rounded-lg border border-slate-700 bg-[#090d14] p-0.5">
                {(
                  [
                    { id: 'ALL', label: 'All' },
                    { id: 'PULLBACK', label: 'Pullback' },
                    { id: 'EARLY_TURN_1H', label: '1H Early Turn' },
                    { id: 'INFLECTION', label: 'Inflection' },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onConfigChange({ ...config, setupFilter: item.id })}
                    className={`px-2.5 py-1.5 rounded-md text-xs font-medium whitespace-nowrap transition-colors ${
                      config.setupFilter === item.id
                        ? 'bg-emerald-500/20 text-emerald-300'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Lookback Window */}
            <div>
              <label className="block text-[11px] uppercase tracking-wider text-slate-400 mb-1.5">
                Lookback
              </label>
              <select
                value={config.lookbackDays}
                onChange={(e) =>
                  onConfigChange({ ...config, lookbackDays: Number(e.target.value) })
                }
                className="rounded-lg border border-slate-700 bg-[#090d14] px-3 py-2 text-xs font-mono-num text-slate-100 focus:outline-none focus:border-sky-500"
              >
                <option value={15}>15 Days</option>
                <option value={30}>30 Days</option>
                <option value={60}>60 Days</option>
                <option value={180}>6 Months</option>
                <option value={365}>1 Year</option>
                <option value={1095}>3 Years</option>
                <option value={1825}>5 Years (1D)</option>
                <option value={3650}>10 Years (1W)</option>
              </select>
            </div>

            {/* Entry Execution */}
            <div>
              <label className="block text-[11px] uppercase tracking-wider text-slate-400 mb-1.5">
                Entry Fill
              </label>
              <select
                value={config.entryMode}
                onChange={(e) =>
                  onConfigChange({
                    ...config,
                    entryMode: e.target.value as 'next_open' | 'signal_close',
                  })
                }
                className="rounded-lg border border-slate-700 bg-[#090d14] px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-sky-500"
              >
                <option value="next_open">Next Bar Open</option>
                <option value="signal_close">Signal Close</option>
              </select>
            </div>
          </div>

          <button
            type="button"
            disabled={isSameConfigRunning}
            onClick={onRunBacktest}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50 transition-colors"
          >
            <Play className="w-3.5 h-3.5 fill-current" />
            <span>{isSameConfigRunning ? `Scanning ${pct}%...` : 'Run HTF Backtest'}</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800/80 text-xs text-slate-400">
          <span>
            Zero-Lookahead Cascade ({fmtCascadeWeights(config.timeframe)}) · Hard ±35 1D/1W Exhaustion Guard · Proven Rule Gate N ≥ 20 &amp; OOS ≥ 6
          </span>
          <span className="font-mono-num text-slate-400 flex items-center gap-3">
            {result && (
              <span className="text-amber-300/90">
                Historical ±35 Blocked: {(result.exhaustionBlockedCount ?? 0).toLocaleString()}
              </span>
            )}
            <span className="text-slate-500">
              Cost: {config.costBps} bps/side · 70% IS / 30% OOS
            </span>
          </span>
        </div>

        {isRunning && progress && (
          <div className="rounded-lg border border-slate-800 bg-[#090d14] p-3 space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-200">{progress.message}</span>
              <span className="font-mono-num text-sky-400">
                {progress.processedSymbols}/{progress.totalSymbols} · {progress.tradesFound} setups
              </span>
            </div>
            <div className="w-full h-1.5 rounded-full bg-slate-800 overflow-hidden">
              <div className="h-full bg-sky-500 transition-all" style={{ width: `${pct}%` }} />
            </div>
          </div>
        )}
      </div>

      {!result ? (
        <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-12 text-center">
          <h3 className="text-base font-semibold text-slate-100">
            Run a Multi-Timeframe HTF Backtest
          </h3>
          <p className="text-sm text-slate-400 mt-1.5 max-w-xl mx-auto">
            Discover which oscillator rules win reliably (N ≥ 20 &amp; OOS ≥ 6), then inspect stocks actively triggering those proven rules on their latest market candle.
          </p>
        </div>
      ) : (
        <>
          {/* ================================================================= */}
          {/* PART 1: HISTORICAL DISCOVERY (WHAT RULES WORK BEST)               */}
          {/* ================================================================= */}
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-xs uppercase tracking-wider font-semibold text-slate-400">
                Part 1 · Historical Discovery — Proven Setup Rules ({fmtTf(result.config.timeframe)} · {result.symbolsEvaluated} Symbols)
              </h2>
              {selectedRuleId && (
                <button
                  type="button"
                  onClick={() => setSelectedRuleId(null)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs text-sky-300 border border-sky-500/40 bg-sky-500/10 hover:bg-sky-500/20"
                >
                  <FilterX className="w-3.5 h-3.5" />
                  <span>Clear Rule Filter</span>
                </button>
              )}
            </div>

            {/* 4 Summary KPI Cards */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
              <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-4">
                <div className="text-xs text-slate-400">Rules Tested</div>
                <div className="font-mono-num text-2xl font-semibold text-slate-100 mt-1">
                  {rulesTestedCount.toLocaleString()}
                </div>
                <div className="font-mono-num text-[11px] text-slate-500 mt-1">
                  {totalProvenCount} proven (N≥20) · {result.summary.totalSetupsTested.toLocaleString()} trades
                </div>
              </div>

              <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-4">
                <div className="text-xs text-slate-400">Best Bull Rule Win %</div>
                <div className="font-mono-num text-2xl font-semibold text-emerald-400 mt-1">
                  {result.summary.bestBullWinRate.toFixed(1)}%
                </div>
                <div className="font-mono-num text-xs text-slate-500 mt-1">
                  {provenBullRules.length} proven Bull rules · OOS {result.summary.oosWinRate.toFixed(1)}%
                </div>
              </div>

              <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-4">
                <div className="text-xs text-slate-400">Best Bear Rule Win %</div>
                <div className="font-mono-num text-2xl font-semibold text-rose-400 mt-1">
                  {result.summary.bestBearWinRate.toFixed(1)}%
                </div>
                <div className="font-mono-num text-xs text-slate-500 mt-1">
                  {provenBearRules.length} proven Bear rules · PF {result.summary.oosProfitFactor.toFixed(2)}
                </div>
              </div>

              <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-4">
                <div className="text-xs text-slate-400">Avg Reversal Move %</div>
                <div
                  className={`font-mono-num text-2xl font-semibold mt-1 ${
                    result.summary.avgReversalMovePct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                  }`}
                >
                  {fmtSigned(result.summary.avgReversalMovePct, 2)}%
                </div>
                <div className="font-mono-num text-[11px] text-slate-500 mt-1">
                  PB {result.pullbackTradesCount} · 1H Turn {result.earlyTurnTradesCount ?? 0} · Inf{' '}
                  {result.inflectionTradesCount}
                </div>
              </div>
            </div>

            {/* 5x5 Macro Correlation Heatmap */}
            <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-5 space-y-4">
              <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                <div>
                  <h3 className="text-base font-semibold text-slate-100">
                    5×5 HTF1 ({fmtHtf(result.config.timeframe)}) WaveTrend × TSI Correlation Heatmap
                  </h3>
                  <p className="text-xs text-slate-400 mt-1">
                    <strong className="text-slate-300">n</strong> = historical HTF-gated trades in this zone (cells with n &lt; 15 are dimmed as low-sample noise). Click any cell to filter rules, live picks, and trades.
                  </p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <div className="inline-flex rounded-lg border border-slate-700 bg-[#090d14] p-0.5">
                    <button
                      type="button"
                      onClick={() => setHeatmapDir('BULL')}
                      className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${
                        heatmapDir === 'BULL'
                          ? 'bg-emerald-500/20 text-emerald-300'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      Bull Reversals
                    </button>
                    <button
                      type="button"
                      onClick={() => setHeatmapDir('BEAR')}
                      className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${
                        heatmapDir === 'BEAR'
                          ? 'bg-rose-500/20 text-rose-300'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      Bear Reversals
                    </button>
                  </div>

                  {selectedZoneCell && (
                    <button
                      type="button"
                      onClick={() => setSelectedZoneCell(null)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs text-sky-300 border border-sky-500/40 bg-sky-500/10 hover:bg-sky-500/20"
                    >
                      <FilterX className="w-3.5 h-3.5" />
                      <span>Clear Zone</span>
                    </button>
                  )}
                </div>
              </div>

              <div className="overflow-x-auto">
                <div className="min-w-[680px]">
                  <div className="grid grid-cols-6 gap-2 mb-2">
                    <div className="flex items-end pb-1 text-[11px] font-medium text-slate-500">
                      HTF1 WT ↓ / HTF1 TSI →
                    </div>
                    {ZONES.map((z) => (
                      <div key={z} className="text-center pb-1">
                        <div className="text-xs font-medium text-slate-200">{ZONE_META[z].short}</div>
                        <div className="font-mono-num text-[10px] text-slate-500">{ZONE_META[z].range}</div>
                      </div>
                    ))}
                  </div>

                  <div className="space-y-2">
                    {ZONES.map((wtZone) => (
                      <div key={wtZone} className="grid grid-cols-6 gap-2 items-stretch">
                        <div className="flex flex-col justify-center pr-2">
                          <div className="text-xs font-medium text-slate-200">
                            {ZONE_META[wtZone].short}
                          </div>
                          <div className="font-mono-num text-[10px] text-slate-500">
                            {ZONE_META[wtZone].range}
                          </div>
                        </div>

                        {ZONES.map((tsiZone) => {
                          const cell = heatmapMap.get(`${wtZone}__${tsiZone}`);
                          const isSelected =
                            selectedZoneCell?.direction === heatmapDir &&
                            selectedZoneCell?.htfWtZone === wtZone &&
                            selectedZoneCell?.htfTsiZone === tsiZone;

                          return (
                            <button
                              key={`${wtZone}-${tsiZone}`}
                              type="button"
                              disabled={!cell || cell.samples === 0}
                              onClick={() => {
                                if (!cell || cell.samples === 0) return;
                                setSelectedZoneCell((cur) =>
                                  cur &&
                                  cur.direction === heatmapDir &&
                                  cur.htfWtZone === wtZone &&
                                  cur.htfTsiZone === tsiZone
                                    ? null
                                    : { htfWtZone: wtZone, htfTsiZone: tsiZone, direction: heatmapDir }
                                );
                              }}
                              className={`rounded-lg border px-3 py-2.5 text-center transition-all disabled:cursor-default ${heatmapCellBg(
                                cell,
                                isSelected
                              )}`}
                            >
                              {!cell || cell.samples === 0 ? (
                                <div className="font-mono-num text-xs text-slate-600 py-2">—</div>
                              ) : (
                                <>
                                  <div
                                    className={`font-mono-num text-sm font-semibold ${
                                      cell.winRate >= 55
                                        ? 'text-emerald-300'
                                        : cell.winRate < 45
                                          ? 'text-rose-300'
                                          : 'text-slate-100'
                                    }`}
                                  >
                                    {cell.winRate.toFixed(1)}%
                                  </div>
                                  <div
                                    className={`font-mono-num text-[11px] mt-0.5 ${
                                      cell.avgMovePct >= 0 ? 'text-emerald-400/90' : 'text-rose-400/90'
                                    }`}
                                  >
                                    {fmtSigned(cell.avgMovePct, 2)}%
                                  </div>
                                  <div className="font-mono-num text-[10px] text-slate-400 mt-0.5">
                                    n={cell.samples}
                                    {cell.lowConfidence ? ' (low)' : ''}
                                  </div>
                                </>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>

            {/* Compact Proven Setup Rules Summary (NO stale symbol lists) */}
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-slate-100">
                    Proven Setup Rules Summary (Strictly N ≥ 20 &amp; OOS ≥ 6)
                  </h3>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Historically validated oscillator rules used to score live stocks below. Click any rule to inspect its historical trades in the audit log.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowRulesSummary((v) => !v)}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-700 bg-[#090d14] text-xs text-slate-300 hover:text-white"
                >
                  <span>{showRulesSummary ? 'Hide Rules' : 'Show Rules'}</span>
                  {showRulesSummary ? (
                    <ChevronUp className="w-3.5 h-3.5" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5" />
                  )}
                </button>
              </div>

              {showRulesSummary && (
                <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
                  {renderProvenRulesColumn('Proven Bullish Rules', 'BULL', provenBullRules)}
                  {renderProvenRulesColumn('Proven Bearish Rules', 'BEAR', provenBearRules)}
                </div>
              )}
            </div>
          </div>

          {/* ================================================================= */}
          {/* PART 2: MAIN ACTIONABLE SECTION — LIVE TOP 20 STOCK PICKS         */}
          {/* ================================================================= */}
          <div className="pt-2 border-t border-slate-800/80 space-y-3">
            <h2 className="text-xs uppercase tracking-wider font-semibold text-emerald-400">
              Part 2 · Actionable Live / Next-Session Stock Picks ({fmtTf(result.config.timeframe)})
            </h2>
            <LiveActionablePicksBoard
              mode="htf"
              timeframe={result.config.timeframe}
              bullPicks={activeLiveBull}
              bearPicks={activeLiveBear}
              scannedAt={activeLiveScannedAt}
              exhaustionBlockedCount={activeLiveBlocked}
              provenRuleCount={totalProvenCount}
              scanningLive={scanningLive}
              scanError={liveScanError}
              selectedZoneCell={selectedZoneCell}
              onScanLatestBars={handleScanLatestBars}
              onOpenChart={(sym, tf) => onOpenChart(sym, tf)}
            />
          </div>

          {/* Walk-Forward Equity Curve */}
          {equitySvg && (
            <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-slate-100">
                    Walk-Forward Cumulative Net Return Curve (70% IS / 30% OOS)
                  </h3>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Slate = In-Sample (70%) · Emerald = Out-of-Sample (30%) after {result.config.costBps} bps/side cost.
                  </p>
                </div>
                <div
                  className={`font-mono-num text-sm font-semibold ${
                    equitySvg.finalVal >= 0 ? 'text-emerald-400' : 'text-rose-400'
                  }`}
                >
                  Cumulative: {fmtSigned(equitySvg.finalVal, 2)}%
                </div>
              </div>
              <div className="w-full overflow-x-auto">
                <svg
                  viewBox={`0 0 ${equitySvg.width} ${equitySvg.height}`}
                  className="w-full h-40 min-w-[600px]"
                  preserveAspectRatio="none"
                >
                  <line
                    x1="0"
                    y1={equitySvg.zeroY}
                    x2={equitySvg.width}
                    y2={equitySvg.zeroY}
                    stroke="#334155"
                    strokeDasharray="4 4"
                    strokeWidth="1"
                  />
                  {equitySvg.splitX !== null && (
                    <line
                      x1={equitySvg.splitX}
                      y1="0"
                      x2={equitySvg.splitX}
                      y2={equitySvg.height}
                      stroke="#38bdf8"
                      strokeDasharray="4 4"
                      strokeWidth="1"
                      opacity="0.7"
                    />
                  )}
                  {equitySvg.isPts && (
                    <polyline fill="none" stroke="#94a3b8" strokeWidth="2" points={equitySvg.isPts} />
                  )}
                  {equitySvg.oosPts && (
                    <polyline fill="none" stroke="#10b981" strokeWidth="2.2" points={equitySvg.oosPts} />
                  )}
                </svg>
              </div>
            </div>
          )}

          {/* Historical Trade Audit Log */}
          <div className="rounded-xl border border-slate-800 bg-[#0d131f] overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-800 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-100">
                  Historical HTF Trade-by-Trade Audit Log
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Showing {filteredTrades.length} historical trades for verification · Click any row to inspect candlesticks &amp; oscillators.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="inline-flex rounded-lg border border-slate-700 bg-[#090d14] p-0.5">
                  {(['ALL', 'BULL', 'BEAR'] as const).map((d) => (
                    <button
                      key={d}
                      type="button"
                      onClick={() => setTradeDirFilter(d)}
                      className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
                        tradeDirFilter === d
                          ? d === 'BULL'
                            ? 'bg-emerald-500/20 text-emerald-300'
                            : d === 'BEAR'
                              ? 'bg-rose-500/20 text-rose-300'
                              : 'bg-slate-700 text-slate-100'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {d === 'ALL' ? 'All' : d === 'BULL' ? 'Bull' : 'Bear'}
                    </button>
                  ))}
                </div>

                <div className="inline-flex rounded-lg border border-slate-700 bg-[#090d14] p-0.5">
                  {(
                    [
                      { id: 'ALL', label: 'All Tiers' },
                      { id: 'PULLBACK', label: 'Pullback' },
                      { id: 'EARLY_TURN_1H', label: '1H Turn' },
                      { id: 'INFLECTION', label: 'Inflection' },
                    ] as const
                  ).map((st) => (
                    <button
                      key={st.id}
                      type="button"
                      onClick={() => setTradeTypeFilter(st.id)}
                      className={`px-2 py-1 rounded-md text-xs font-medium whitespace-nowrap ${
                        tradeTypeFilter === st.id
                          ? 'bg-slate-700 text-slate-100'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {st.label}
                    </button>
                  ))}
                </div>

                <div className="inline-flex rounded-lg border border-slate-700 bg-[#090d14] p-0.5">
                  {(['ALL', 'OOS', 'IS'] as const).map((sp) => (
                    <button
                      key={sp}
                      type="button"
                      onClick={() => setTradeSplitFilter(sp)}
                      className={`px-2.5 py-1 rounded-md text-xs font-medium ${
                        tradeSplitFilter === sp
                          ? 'bg-slate-700 text-slate-100'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {sp === 'ALL' ? 'All Splits' : sp}
                    </button>
                  ))}
                </div>

                <select
                  value={tradeSortKey}
                  onChange={(e) => setTradeSortKey(e.target.value as TradeSortKey)}
                  className="rounded-lg border border-slate-700 bg-[#090d14] px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-sky-500"
                >
                  <option value="signalTime">Sort: Timestamp</option>
                  <option value="setupScore">Sort: Total Score</option>
                  <option value="mtfScore">Sort: MTF Score</option>
                  <option value="netPct">Sort: Net Return %</option>
                  <option value="mfePct">Sort: MFE Move %</option>
                  <option value="setupType">Sort: Tier</option>
                  <option value="direction">Sort: Direction</option>
                  <option value="ctfWtBars">Sort: CTF Bars</option>
                  <option value="htfWtBars">Sort: HTF Bars</option>
                </select>

                <button
                  type="button"
                  onClick={() => setTradeSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-700 bg-[#090d14] text-xs font-mono-num text-slate-200 hover:border-slate-500"
                >
                  {tradeSortDir === 'asc' ? (
                    <ArrowUp className="w-3.5 h-3.5 text-sky-400" />
                  ) : (
                    <ArrowDown className="w-3.5 h-3.5 text-sky-400" />
                  )}
                  <span>{tradeSortDir === 'asc' ? 'Asc' : 'Desc'}</span>
                </button>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-800 bg-[#0a0f18] text-[11px] uppercase tracking-wider text-slate-400">
                    <th className="px-4 py-2.5 font-medium">Symbol</th>
                    <th className="px-3 py-2.5 font-medium">Dir / Type / Split</th>
                    <th className="px-3 py-2.5 font-medium">
                      <button
                        type="button"
                        onClick={() => handleTradeSort('signalTime')}
                        className="inline-flex items-center gap-1 hover:text-slate-100"
                      >
                        <span>Timestamp (IST)</span>
                        {renderTradeSortIcon('signalTime')}
                      </button>
                    </th>
                    <th className="px-3 py-2.5 font-medium text-right">
                      <button
                        type="button"
                        onClick={() => handleTradeSort('setupScore')}
                        className="inline-flex items-center gap-1 hover:text-slate-100 ml-auto"
                      >
                        <span>Score</span>
                        {renderTradeSortIcon('setupScore')}
                      </button>
                    </th>
                    <th className="px-3 py-2.5 font-medium text-right">
                      <button
                        type="button"
                        onClick={() => handleTradeSort('mtfScore')}
                        className="inline-flex items-center gap-1 hover:text-slate-100 ml-auto"
                      >
                        <span>MTF</span>
                        {renderTradeSortIcon('mtfScore')}
                      </button>
                    </th>
                    <th className="px-3 py-2.5 font-medium">MTF Stack</th>
                    <th className="px-3 py-2.5 font-medium">
                      <button
                        type="button"
                        onClick={() => handleTradeSort('ctfWtBars')}
                        className="inline-flex items-center gap-1 hover:text-slate-100"
                      >
                        <span>CTF / HTF Levels</span>
                        {renderTradeSortIcon('ctfWtBars')}
                      </button>
                    </th>
                    <th className="px-4 py-2.5 font-medium text-right">
                      <button
                        type="button"
                        onClick={() => handleTradeSort('netPct')}
                        className="inline-flex items-center gap-1 hover:text-slate-100 ml-auto"
                      >
                        <span>Net %</span>
                        {renderTradeSortIcon('netPct')}
                      </button>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70 text-xs">
                  {filteredTrades.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="px-4 py-8 text-center text-slate-500">
                        No trades match the active filters.
                      </td>
                    </tr>
                  ) : (
                    filteredTrades.map((t) => (
                      <tr
                        key={t.id}
                        onClick={() =>
                          onOpenChart(t.symbol, t.timeframe, {
                            direction: t.direction,
                            entryTime: t.entryTime,
                            entryPrice: t.entryPrice,
                            exitTime: t.exitTime,
                            exitPrice: t.exitPrice,
                            netPct: t.netPct,
                            score: t.setupScore,
                          })
                        }
                        className="hover:bg-slate-800/35 cursor-pointer transition-colors"
                      >
                        <td className="px-4 py-2.5 whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <span className="font-mono-num font-semibold text-slate-100">
                              {t.symbol}
                            </span>
                            <TvLink symbol={t.symbol} compact />
                          </div>
                        </td>

                        <td className="px-3 py-2.5 whitespace-nowrap font-mono-num">
                          <span
                            className={
                              t.direction === 'BULL'
                                ? 'text-emerald-400 font-semibold'
                                : 'text-rose-400 font-semibold'
                            }
                          >
                            {t.direction}
                          </span>
                          <span className="text-slate-600"> · </span>
                          <span className={tierColor(t.setupType)}>
                            {fmtTierLabel(t.setupType)}
                          </span>
                          <span className="text-slate-500"> · {t.split}</span>
                        </td>

                        <td className="px-3 py-2.5 whitespace-nowrap font-mono-num text-slate-400">
                          {t.signalTimeIst}
                        </td>

                        <td className="px-3 py-2.5 whitespace-nowrap text-right font-mono-num">
                          <span className={`font-semibold ${scoreColor(t.setupScore)}`}>
                            {t.setupScore}
                          </span>
                        </td>

                        <td className="px-3 py-2.5 whitespace-nowrap text-right font-mono-num text-slate-300">
                          {t.mtfScore}
                        </td>

                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <MtfStackStrip stack={t.mtfStack} />
                        </td>

                        <td className="px-3 py-2.5 whitespace-nowrap font-mono-num text-[11px]">
                          <span className="text-slate-200">
                            CTF {fmtSigned(t.ctfWt1, 1)} ({t.ctfWtBars}b)
                          </span>
                          <span className="text-slate-500"> · </span>
                          <span className="text-slate-400">
                            HTF {fmtSigned(t.htfWt1, 1)} ({t.htfWtBars}b)
                          </span>
                        </td>

                        <td className="px-4 py-2.5 whitespace-nowrap text-right font-mono-num">
                          <span
                            className={`font-semibold ${
                              t.netPct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                            }`}
                          >
                            {fmtSigned(t.netPct, 2)}%
                          </span>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
