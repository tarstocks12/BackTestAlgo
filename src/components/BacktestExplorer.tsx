import { useMemo, useState } from 'react';
import { Play, Search, ArrowUpRight, ArrowDownRight, SlidersHorizontal, LineChart } from 'lucide-react';
import type {
  BacktestConfig,
  BacktestProgress,
  BacktestRunResult,
  BacktestTrade,
  HeatmapCell,
  ScanTf,
  SetupBlueprint,
  SignalDirection,
  WatchlistKey,
  WtBucket,
} from '../types/lab';
import type { ChartModalRequest } from './ChartModal';

interface BacktestExplorerProps {
  result: BacktestRunResult | null;
  progress: BacktestProgress;
  watchlistCounts: Record<WatchlistKey, number>;
  config: BacktestConfig;
  onConfigChange: (next: BacktestConfig) => void;
  onRunBacktest: () => void;
  onOpenChart: (req: ChartModalRequest) => void;
}

const WATCHLISTS: { key: WatchlistKey; label: string }[] = [
  { key: 'nifty50', label: 'Nifty 50' },
  { key: 'personal', label: 'Personal 143' },
  { key: 'fno', label: 'NSE F&O' },
  { key: 'nifty500', label: 'Nifty 500' },
  { key: 'all', label: 'All NSE' },
];

const TIMEFRAMES: { key: ScanTf; label: string }[] = [
  { key: '1m', label: '1m' },
  { key: '5m', label: '5m' },
  { key: '15m', label: '15m' },
  { key: '60m', label: '1H' },
];

const LOOKBACKS = [7, 14, 30, 60];

const WT_BUCKETS: WtBucket[] = [
  '<-60',
  '-60..-53',
  '-53..-40',
  '-40..-25',
  '-25..0',
  '0..25',
  '25..40',
  '40..53',
  '53..60',
  '>60',
];

function fmtSigned(v: number, suffix = '%'): string {
  const s = v > 0 ? `+${v.toFixed(2)}` : v.toFixed(2);
  return `${s}${suffix}`;
}

function heatCellBg(cell: HeatmapCell | undefined, metric: 'mfe' | 'win' | 'pf'): string {
  if (!cell || cell.samples === 0) return 'bg-[#0D131F] text-slate-600';
  if (metric === 'win') {
    if (cell.winRate >= 62) return 'bg-emerald-500/35 text-emerald-100';
    if (cell.winRate >= 54) return 'bg-emerald-500/20 text-emerald-200';
    if (cell.winRate >= 46) return 'bg-slate-800/80 text-slate-200';
    return 'bg-rose-500/20 text-rose-200';
  }
  if (metric === 'pf') {
    if (cell.profitFactor >= 1.8) return 'bg-emerald-500/35 text-emerald-100';
    if (cell.profitFactor >= 1.25) return 'bg-emerald-500/20 text-emerald-200';
    if (cell.profitFactor >= 0.95) return 'bg-slate-800/80 text-slate-200';
    return 'bg-rose-500/20 text-rose-200';
  }
  // mfe
  if (cell.avgMfePct >= 1.4) return 'bg-sky-500/35 text-sky-100';
  if (cell.avgMfePct >= 0.9) return 'bg-sky-500/20 text-sky-200';
  if (cell.avgMfePct >= 0.5) return 'bg-slate-800/80 text-slate-200';
  return 'bg-slate-900/90 text-slate-400';
}

function EquityCurveChart({ result }: { result: BacktestRunResult }) {
  const pts = result.equityCurve;
  if (pts.length < 2) {
    return (
      <div className="flex h-44 items-center justify-center text-xs text-slate-500">
        Run a backtest with at least 2 qualified trades to plot the walk-forward equity curve.
      </div>
    );
  }

  const width = 920;
  const height = 188;
  const padL = 48;
  const padR = 16;
  const padT = 14;
  const padB = 26;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const vals = pts.map((p) => p.equityPct);
  const minV = Math.min(0, ...vals);
  const maxV = Math.max(0.5, ...vals);
  const span = Math.max(1, maxV - minV);

  const toX = (i: number) => padL + (i / (pts.length - 1)) * plotW;
  const toY = (v: number) => padT + ((maxV - v) / span) * plotH;

  const firstOosIdx = pts.findIndex((p) => p.split === 'OOS');
  const oosX = firstOosIdx >= 0 ? toX(firstOosIdx) : width - padR;
  const zeroY = toY(0);

  const pathD = pts
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${toX(i).toFixed(1)} ${toY(p.equityPct).toFixed(1)}`)
    .join(' ');

  const areaD = `${pathD} L ${toX(pts.length - 1).toFixed(1)} ${zeroY.toFixed(1)} L ${toX(0).toFixed(1)} ${zeroY.toFixed(1)} Z`;

  const lastPt = pts[pts.length - 1];

  return (
    <div className="w-full overflow-x-auto">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-3 text-xs font-mono-num">
        <div className="flex items-center gap-3 text-slate-400">
          <span>Chronological Walk-Forward Curve (70% IS / 30% OOS)</span>
          <span aria-hidden="true">·</span>
          <span>OOS Cutoff: {result.isSplitCutoffIst || '—'}</span>
        </div>
        <div className="flex items-center gap-4">
          <span className={lastPt.equityPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
            Total Net: {fmtSigned(lastPt.equityPct)}
          </span>
          {lastPt.oosEquityPct != null && (
            <span className={lastPt.oosEquityPct >= 0 ? 'text-sky-400' : 'text-rose-400'}>
              OOS Net: {fmtSigned(lastPt.oosEquityPct)}
            </span>
          )}
        </div>
      </div>

      <svg viewBox={`0 0 ${width} ${height}`} className="h-48 w-full">
        {/* OOS Shaded Region */}
        {firstOosIdx >= 0 && (
          <rect
            x={oosX}
            y={padT}
            width={Math.max(0, width - padR - oosX)}
            height={plotH}
            fill="rgba(56, 189, 248, 0.07)"
          />
        )}

        {/* Zero line */}
        <line
          x1={padL}
          y1={zeroY}
          x2={width - padR}
          y2={zeroY}
          stroke="#334155"
          strokeDasharray="3 3"
          strokeWidth="1"
        />

        {/* IS / OOS Vertical Divider */}
        {firstOosIdx >= 0 && (
          <>
            <line
              x1={oosX}
              y1={padT}
              x2={oosX}
              y2={height - padB}
              stroke="#38BDF8"
              strokeDasharray="4 4"
              strokeWidth="1"
              opacity="0.7"
            />
            <text
              x={oosX + 6}
              y={padT + 11}
              fill="#38BDF8"
              fontSize="10"
              fontFamily="JetBrains Mono, monospace"
            >
              30% Walk-Forward OOS
            </text>
          </>
        )}

        {/* Area + Line */}
        <path d={areaD} fill="rgba(16, 185, 129, 0.08)" />
        <path
          d={pathD}
          fill="none"
          stroke={lastPt.equityPct >= 0 ? '#10B981' : '#F43F5E'}
          strokeWidth="2"
        />

        {/* Y Axis labels */}
        <text x={padL - 6} y={padT + 8} textAnchor="end" fill="#64748B" fontSize="10" fontFamily="JetBrains Mono, monospace">
          {maxV.toFixed(1)}%
        </text>
        <text x={padL - 6} y={zeroY + 3} textAnchor="end" fill="#94A3B8" fontSize="10" fontFamily="JetBrains Mono, monospace">
          0.0%
        </text>
        <text x={padL - 6} y={height - padB} textAnchor="end" fill="#64748B" fontSize="10" fontFamily="JetBrains Mono, monospace">
          {minV.toFixed(1)}%
        </text>

        {/* X Axis start / end */}
        <text x={padL} y={height - 6} fill="#64748B" fontSize="10" fontFamily="JetBrains Mono, monospace">
          {pts[0].timeIst}
        </text>
        <text x={width - padR} y={height - 6} textAnchor="end" fill="#64748B" fontSize="10" fontFamily="JetBrains Mono, monospace">
          {lastPt.timeIst}
        </text>
      </svg>
    </div>
  );
}

export default function BacktestExplorer({
  result,
  progress,
  watchlistCounts,
  config,
  onConfigChange,
  onRunBacktest,
  onOpenChart,
}: BacktestExplorerProps) {
  const [boardSide, setBoardSide] = useState<SignalDirection>('BULL');
  const [heatmapSide, setHeatmapSide] = useState<SignalDirection>('BULL');
  const [heatmapMetric, setHeatmapMetric] = useState<'mfe' | 'win' | 'pf'>('mfe');
  const [selectedBlueprint, setSelectedBlueprint] = useState<SetupBlueprint | null>(null);
  const [tradeSearch, setTradeSearch] = useState('');
  const [tradeDirFilter, setTradeDirFilter] = useState<'ALL' | 'BULL' | 'BEAR'>('ALL');
  const [tradeSplitFilter, setTradeSplitFilter] = useState<'ALL' | 'IS' | 'OOS'>('ALL');

  const activeBlueprints = useMemo(() => {
    if (!result) return [];
    return boardSide === 'BULL' ? result.top20Bull : result.top20Bear;
  }, [result, boardSide]);

  const heatmapLookup = useMemo(() => {
    const map = new Map<string, HeatmapCell>();
    if (!result) return map;
    const cells = heatmapSide === 'BULL' ? result.heatmapBull : result.heatmapBear;
    for (const c of cells) {
      map.set(`${c.htfWtBucket}|${c.htfTsiBucket}`, c);
    }
    return map;
  }, [result, heatmapSide]);

  const filteredTrades = useMemo(() => {
    if (!result) return [];
    const q = tradeSearch.trim().toUpperCase();
    return result.trades.filter((t) => {
      if (tradeDirFilter !== 'ALL' && t.direction !== tradeDirFilter) return false;
      if (tradeSplitFilter !== 'ALL' && t.split !== tradeSplitFilter) return false;
      if (selectedBlueprint) {
        if (
          t.direction !== selectedBlueprint.direction ||
          t.trigger !== selectedBlueprint.trigger ||
          t.ctfWtBucket !== selectedBlueprint.ctfWtBucket
        ) {
          return false;
        }
      }
      if (q) {
        return (
          t.symbol.includes(q) ||
          t.trigger.toUpperCase().includes(q) ||
          t.reversalQualifier.toUpperCase().includes(q) ||
          t.smcTags.some((tag) => tag.toUpperCase().includes(q))
        );
      }
      return true;
    });
  }, [result, tradeSearch, tradeDirFilter, tradeSplitFilter, selectedBlueprint]);

  const pct =
    progress.totalSymbols > 0
      ? Math.min(100, Math.round((progress.processedSymbols / progress.totalSymbols) * 100))
      : 0;

  function openTradeChart(t: BacktestTrade) {
    onOpenChart({
      symbol: t.symbol,
      timeframe: t.timeframe,
      tradeOverlay: {
        direction: t.direction,
        entryTime: t.entryTime,
        entryPrice: t.entryPrice,
        exitTime: t.exitTime,
        exitPrice: t.exitPrice,
        setupName: t.setupName,
        netPct: t.netPct,
      },
    });
  }

  return (
    <div className="space-y-8">
      {/* Configuration Toolbar */}
      <section className="rounded-xl border border-slate-800 bg-[#111827] p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="font-display text-xl font-bold tracking-tight text-slate-50">
              Reversal Discovery Backtest Explorer
            </h1>
            <p className="mt-0.5 text-xs text-slate-400">
              Zero-lookahead Pine Script v6 2x_TSI_WT (EMA) + Smart Money Concepts · 70% In-Sample Discovery / 30% Walk-Forward OOS Validation
            </p>
          </div>

          <button
            type="button"
            disabled={progress.running}
            onClick={onRunBacktest}
            className={`flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
              progress.running
                ? 'bg-sky-500/20 text-sky-300 cursor-wait'
                : 'bg-sky-500 text-slate-950 hover:bg-sky-400 cursor-pointer'
            }`}
          >
            <Play className="h-3.5 w-3.5 fill-current" />
            {progress.running ? `Scanning ${pct}%...` : 'Run Reversal Discovery'}
          </button>
        </div>

        {/* Control Row */}
        <div className="flex flex-wrap items-center gap-4 border-t border-slate-800/80 pt-4">
          {/* Watchlist */}
          <div className="flex items-center gap-1 rounded-lg bg-[#0B0F17] p-1 border border-slate-800">
            {WATCHLISTS.map((w) => (
              <button
                key={w.key}
                type="button"
                onClick={() => onConfigChange({ ...config, watchlist: w.key })}
                className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  config.watchlist === w.key
                    ? 'bg-slate-800 text-slate-50'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {w.label}
                <span className="ml-1 text-[11px] text-slate-500 font-mono-num">
                  {watchlistCounts[w.key] ?? ''}
                </span>
              </button>
            ))}
          </div>

          {/* Timeframe */}
          <div className="flex items-center gap-1 rounded-lg bg-[#0B0F17] p-1 border border-slate-800">
            {TIMEFRAMES.map((tf) => (
              <button
                key={tf.key}
                type="button"
                onClick={() => onConfigChange({ ...config, timeframe: tf.key })}
                className={`rounded-md px-2.5 py-1.5 text-xs font-medium font-mono-num transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  config.timeframe === tf.key
                    ? 'bg-sky-500/20 text-sky-300'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {tf.label}
              </button>
            ))}
          </div>

          {/* Lookback */}
          <div className="flex items-center gap-1 rounded-lg bg-[#0B0F17] p-1 border border-slate-800">
            {LOOKBACKS.map((days) => (
              <button
                key={days}
                type="button"
                onClick={() => onConfigChange({ ...config, lookbackDays: days })}
                className={`rounded-md px-2 py-1.5 text-xs font-mono-num transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  config.lookbackDays === days
                    ? 'bg-slate-800 text-slate-100'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {days}d
              </button>
            ))}
          </div>

          {/* Entry Mode */}
          <div className="flex items-center gap-1 rounded-lg bg-[#0B0F17] p-1 border border-slate-800">
            <button
              type="button"
              onClick={() => onConfigChange({ ...config, entryMode: 'next_open' })}
              className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                config.entryMode === 'next_open'
                  ? 'bg-slate-800 text-slate-100'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Next Open
            </button>
            <button
              type="button"
              onClick={() => onConfigChange({ ...config, entryMode: 'signal_close' })}
              className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                config.entryMode === 'signal_close'
                  ? 'bg-slate-800 text-slate-100'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Signal Close
            </button>
          </div>

          {/* Require SMC Toggle */}
          <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none whitespace-nowrap">
            <input
              type="checkbox"
              checked={config.requireSmc}
              onChange={(e) => onConfigChange({ ...config, requireSmc: e.target.checked })}
              className="rounded border-slate-600 bg-[#0B0F17] text-sky-500 focus:ring-sky-500"
            />
            Require SMC Confirmation (CHoCH / Sweep / OB)
          </label>
        </div>

        {/* Live Progress Bar */}
        {progress.running && (
          <div className="space-y-1.5 border-t border-slate-800/80 pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono-num">
              <span className="text-sky-300">{progress.message}</span>
              <span className="text-slate-400">
                {progress.processedSymbols}/{progress.totalSymbols} symbols · {progress.tradesFound} reversals found
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
              <div
                className="h-full bg-sky-400 transition-all duration-300"
                style={{ width: `${Math.max(4, pct)}%` }}
              />
            </div>
          </div>
        )}
      </section>

      {/* Empty State before first backtest */}
      {!result && !progress.running && (
        <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-slate-800 bg-[#0F1522] px-6 py-16 text-center">
          <SlidersHorizontal className="h-8 w-8 text-slate-500 mb-3" />
          <h2 className="font-display text-lg font-semibold text-slate-100">
            No Backtest Run Stored Yet
          </h2>
          <p className="mt-1.5 max-w-md text-xs leading-relaxed text-slate-400">
            Select a watchlist and timeframe above, then run Reversal Discovery to fetch &amp; persist NSE candles into SQLite,
            discover the Top 20 Bull and Top 20 Bear reversal setups out-of-sample, and arm the Live Reversal Alert feed.
          </p>
          <button
            type="button"
            onClick={onRunBacktest}
            className="mt-5 flex items-center gap-2 rounded-lg bg-sky-500 px-5 py-2.5 text-xs font-semibold text-slate-950 hover:bg-sky-400 transition-colors cursor-pointer"
          >
            <Play className="h-3.5 w-3.5 fill-current" />
            Run First Discovery Scan ({config.watchlist.toUpperCase()} · {config.timeframe === '60m' ? '1H' : config.timeframe})
          </button>
        </div>
      )}

      {result && (
        <>
          {/* 5-Column Quantitative KPI Strip */}
          <section className="grid grid-cols-2 gap-6 border-b border-slate-800 pb-6 md:grid-cols-5">
            <div>
              <div className="text-xs text-slate-400">Qualified Reversals</div>
              <div className="mt-1 text-2xl font-semibold text-slate-50 font-mono-num">
                {result.totalQualifiedTrades.toLocaleString('en-IN')}
              </div>
              <div className="mt-0.5 text-[11px] text-slate-500 font-mono-num">
                {result.symbolsEvaluated} symbols · {result.totalBarsScanned.toLocaleString('en-IN')} bars
              </div>
            </div>
            <div>
              <div className="text-xs text-slate-400">Out-of-Sample Win Rate</div>
              <div className={`mt-1 text-2xl font-semibold font-mono-num ${result.summary.oosWinRate >= 50 ? 'text-emerald-400' : 'text-amber-300'}`}>
                {result.summary.oosWinRate.toFixed(1)}%
              </div>
              <div className="mt-0.5 text-[11px] text-slate-500 font-mono-num">
                Bull {result.summary.bullWinRate.toFixed(1)}% · Bear {result.summary.bearWinRate.toFixed(1)}%
              </div>
            </div>
            <div>
              <div className="text-xs text-slate-400">OOS Profit Factor</div>
              <div className={`mt-1 text-2xl font-semibold font-mono-num ${result.summary.oosProfitFactor >= 1.2 ? 'text-emerald-400' : 'text-slate-100'}`}>
                {result.summary.oosProfitFactor.toFixed(2)}
              </div>
              <div className="mt-0.5 text-[11px] text-slate-500 font-mono-num">
                Net of {result.config.costBps} bps India intraday cost
              </div>
            </div>
            <div>
              <div className="text-xs text-slate-400">Overall Expectancy</div>
              <div className={`mt-1 text-2xl font-semibold font-mono-num ${result.summary.overallExpectancyR >= 0 ? 'text-sky-400' : 'text-rose-400'}`}>
                {result.summary.overallExpectancyR >= 0 ? '+' : ''}
                {result.summary.overallExpectancyR.toFixed(2)}R
              </div>
              <div className="mt-0.5 text-[11px] text-slate-500 font-mono-num">
                All-sample Win {result.summary.overallWinRate.toFixed(1)}%
              </div>
            </div>
            <div>
              <div className="text-xs text-slate-400">HTF WT + TSI × MFE Corr</div>
              <div className="mt-1 text-2xl font-semibold text-slate-50 font-mono-num">
                {result.summary.htfTsiWtCorrelation >= 0 ? '+' : ''}
                {result.summary.htfTsiWtCorrelation.toFixed(2)}
              </div>
              <div className="mt-0.5 text-[11px] text-slate-500 font-mono-num">
                Run {result.config.watchlist} · {result.config.timeframe === '60m' ? '1H' : result.config.timeframe}
              </div>
            </div>
          </section>

          {/* Top 20 Bull & Top 20 Bear Leaderboards */}
          <section className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <h2 className="font-display text-lg font-bold text-slate-50">
                  Top 20 {boardSide === 'BULL' ? 'Bullish' : 'Bearish'} Reversal Setups
                </h2>
                <p className="text-xs text-slate-400">
                  Ranked by 30% Out-of-Sample Expectancy (R) &amp; Profit Factor (prioritizing N &ge; 30). Click any setup row to filter the Trade Audit Table below.
                </p>
              </div>

              <div className="flex items-center gap-2">
                {selectedBlueprint && (
                  <button
                    type="button"
                    onClick={() => setSelectedBlueprint(null)}
                    className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800 cursor-pointer whitespace-nowrap"
                  >
                    Clear Setup Filter
                  </button>
                )}
                <div className="flex items-center gap-1 rounded-lg bg-[#111827] p-1 border border-slate-800">
                  <button
                    type="button"
                    onClick={() => setBoardSide('BULL')}
                    className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      boardSide === 'BULL'
                        ? 'bg-emerald-500/20 text-emerald-300'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <ArrowUpRight className="h-3.5 w-3.5" />
                    Top 20 Bull ({result.top20Bull.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setBoardSide('BEAR')}
                    className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      boardSide === 'BEAR'
                        ? 'bg-rose-500/20 text-rose-300'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <ArrowDownRight className="h-3.5 w-3.5" />
                    Top 20 Bear ({result.top20Bear.length})
                  </button>
                </div>
              </div>
            </div>

            <div className="overflow-x-auto rounded-xl border border-slate-800 bg-[#111827]">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-800 text-slate-400">
                    <th className="px-3 py-3 font-medium">Rank</th>
                    <th className="px-3 py-3 font-medium">Trigger &amp; Oscillator Coordinates</th>
                    <th className="px-3 py-3 font-medium">HTF State / SMC</th>
                    <th className="px-3 py-3 font-medium text-right">Samples (IS/OOS)</th>
                    <th className="px-3 py-3 font-medium text-right">OOS Win %</th>
                    <th className="px-3 py-3 font-medium text-right">OOS PF</th>
                    <th className="px-3 py-3 font-medium text-right">OOS Exp (R)</th>
                    <th className="px-3 py-3 font-medium text-right">Avg Move</th>
                    <th className="px-3 py-3 font-medium text-right">MFE / MAE</th>
                    <th className="px-3 py-3 font-medium text-right">6b / 12b / EOD</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {activeBlueprints.length === 0 ? (
                    <tr>
                      <td colSpan={10} className="px-4 py-10 text-center text-slate-500">
                        No {boardSide.toLowerCase()} setups met walk-forward validation thresholds for this run.
                        Try expanding the lookback window or disabling the strict SMC filter.
                      </td>
                    </tr>
                  ) : (
                    activeBlueprints.map((bp) => {
                      const isSelected = selectedBlueprint?.id === bp.id;
                      return (
                        <tr
                          key={bp.id}
                          onClick={() => setSelectedBlueprint(isSelected ? null : bp)}
                          className={`cursor-pointer transition-colors ${
                            isSelected ? 'bg-sky-500/10' : 'hover:bg-slate-800/40'
                          }`}
                        >
                          <td className="px-3 py-3 font-mono-num font-semibold text-slate-300">
                            #{bp.rank}
                          </td>
                          <td className="px-3 py-3">
                            <div className="font-medium text-slate-100">
                              <span className={bp.direction === 'BULL' ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                                {bp.trigger.replace(/_BULL|_BEAR/g, '')}
                              </span>
                              <span className="mx-1.5 text-slate-600">·</span>
                              <span className="font-mono-num text-slate-300">CTF [{bp.ctfWtBucket}]</span>
                              <span className="mx-1.5 text-slate-600">·</span>
                              <span className="font-mono-num text-slate-300">HTF WT [{bp.htfWtBucket}]</span>
                            </div>
                            <div className="mt-0.5 text-[11px] text-slate-400 font-mono-num">
                              HTF TSI [{bp.htfTsiBucket}] ({bp.htfTsiAligned ? 'Aligned' : 'Counter'})
                              {bp.specificTsiAligned != null && (
                                <> · 5m/15m TSI {bp.specificTsiAligned ? 'Aligned' : 'Divergent'}</>
                              )}
                            </div>
                          </td>
                          <td className="px-3 py-3 text-slate-300 font-mono-num text-[11px]">
                            <div>{bp.htfActiveState}</div>
                            <div className="text-slate-400">{bp.smcConfluence}</div>
                          </td>
                          <td className="px-3 py-3 text-right font-mono-num">
                            <div className={bp.meetsMinSamples ? 'text-slate-100' : 'text-amber-300'}>
                              N={bp.totalSamples}
                            </div>
                            <div className="text-[11px] text-slate-500">
                              {bp.isSamples} / {bp.oosSamples}
                            </div>
                          </td>
                          <td className="px-3 py-3 text-right font-mono-num">
                            <span className={bp.oosWinRate >= 52 ? 'text-emerald-400 font-medium' : 'text-slate-300'}>
                              {bp.oosWinRate.toFixed(1)}%
                            </span>
                            <div className="text-[11px] text-slate-500">IS {bp.isWinRate.toFixed(0)}%</div>
                          </td>
                          <td className="px-3 py-3 text-right font-mono-num">
                            <span className={bp.oosProfitFactor >= 1.3 ? 'text-emerald-400 font-semibold' : 'text-slate-200'}>
                              {bp.oosProfitFactor.toFixed(2)}
                            </span>
                          </td>
                          <td className="px-3 py-3 text-right font-mono-num">
                            <span className={bp.oosExpectancyR >= 0 ? 'text-sky-400 font-semibold' : 'text-rose-400'}>
                              {bp.oosExpectancyR >= 0 ? '+' : ''}
                              {bp.oosExpectancyR.toFixed(2)}R
                            </span>
                          </td>
                          <td className="px-3 py-3 text-right font-mono-num">
                            <span className={bp.oosAvgMovePct >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                              {fmtSigned(bp.oosAvgMovePct)}
                            </span>
                          </td>
                          <td className="px-3 py-3 text-right font-mono-num text-[11px]">
                            <span className="text-emerald-400">+{bp.oosAvgMfePct.toFixed(2)}%</span>
                            <span className="mx-1 text-slate-600">/</span>
                            <span className="text-rose-400">-{bp.oosAvgMaePct.toFixed(2)}%</span>
                          </td>
                          <td className="px-3 py-3 text-right font-mono-num text-[11px] text-slate-300">
                            {fmtSigned(bp.avgRet6Pct, '')}% / {fmtSigned(bp.avgRet12Pct, '')}% / {fmtSigned(bp.avgRetEodPct, '')}%
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </section>

          {/* HTF TSI × HTF WaveTrend Correlation Heatmap */}
          <section className="rounded-xl border border-slate-800 bg-[#111827] p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <h2 className="font-display text-base font-bold text-slate-50">
                  HTF1 TSI &times; HTF1 WaveTrend Correlation Heatmap
                </h2>
                <p className="text-xs text-slate-400">
                  Rows = HTF1 WaveTrend level bucket · Columns = HTF1 Normalized TSI level bucket · Cell shows selected metric &amp; sample count
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="flex items-center gap-1 rounded-lg bg-[#0B0F17] p-1 border border-slate-800">
                  <button
                    type="button"
                    onClick={() => setHeatmapSide('BULL')}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer ${
                      heatmapSide === 'BULL' ? 'bg-emerald-500/20 text-emerald-300' : 'text-slate-400'
                    }`}
                  >
                    Bull Reversals
                  </button>
                  <button
                    type="button"
                    onClick={() => setHeatmapSide('BEAR')}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer ${
                      heatmapSide === 'BEAR' ? 'bg-rose-500/20 text-rose-300' : 'text-slate-400'
                    }`}
                  >
                    Bear Reversals
                  </button>
                </div>

                <div className="flex items-center gap-1 rounded-lg bg-[#0B0F17] p-1 border border-slate-800">
                  {(
                    [
                      ['mfe', 'Avg MFE %'],
                      ['win', 'Win Rate %'],
                      ['pf', 'Profit Factor'],
                    ] as const
                  ).map(([k, lbl]) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setHeatmapMetric(k)}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer whitespace-nowrap ${
                        heatmapMetric === k ? 'bg-slate-800 text-slate-100' : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-[11px] font-mono-num">
                <thead>
                  <tr>
                    <th className="border border-slate-800/80 bg-[#0B0F17] px-2 py-2 text-left text-slate-400">
                      HTF WT \ TSI
                    </th>
                    {WT_BUCKETS.map((b) => (
                      <th
                        key={b}
                        className="border border-slate-800/80 bg-[#0B0F17] px-2 py-2 text-center font-medium text-slate-400 whitespace-nowrap"
                      >
                        {b}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {WT_BUCKETS.map((wtB) => (
                    <tr key={wtB}>
                      <td className="border border-slate-800/80 bg-[#0B0F17] px-2 py-2 font-medium text-slate-300 whitespace-nowrap">
                        {wtB}
                      </td>
                      {WT_BUCKETS.map((tsiB) => {
                        const cell = heatmapLookup.get(`${wtB}|${tsiB}`);
                        return (
                          <td
                            key={tsiB}
                            title={
                              cell
                                ? `HTF WT ${wtB} × HTF TSI ${tsiB}: N=${cell.samples}, Win ${cell.winRate}%, MFE +${cell.avgMfePct}%, PF ${cell.profitFactor}`
                                : 'No samples'
                            }
                            className={`border border-slate-800/80 px-1.5 py-2 text-center ${heatCellBg(
                              cell,
                              heatmapMetric
                            )}`}
                          >
                            {cell ? (
                              <div>
                                <div className="font-semibold">
                                  {heatmapMetric === 'mfe'
                                    ? `+${cell.avgMfePct.toFixed(2)}%`
                                    : heatmapMetric === 'win'
                                      ? `${cell.winRate.toFixed(0)}%`
                                      : cell.profitFactor.toFixed(2)}
                                </div>
                                <div className="text-[10px] opacity-70">n={cell.samples}</div>
                              </div>
                            ) : (
                              <span>—</span>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* Walk-Forward Equity Curve */}
          <section className="rounded-xl border border-slate-800 bg-[#111827] p-5">
            <EquityCurveChart result={result} />
          </section>

          {/* Trade-by-Trade Audit Table */}
          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="font-display text-base font-bold text-slate-50">
                  Trade-by-Trade Audit Log ({filteredTrades.length})
                </h2>
                <p className="text-xs text-slate-400">
                  Click any trade row to open the synced candlestick + SMC + 2x_TSI_WT interactive chart modal.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-500" />
                  <input
                    type="text"
                    value={tradeSearch}
                    onChange={(e) => setTradeSearch(e.target.value)}
                    placeholder="Filter symbol, trigger, SMC..."
                    className="w-52 rounded-lg border border-slate-800 bg-[#111827] pl-8 pr-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
                  />
                </div>

                <div className="flex items-center gap-1 rounded-lg bg-[#111827] p-1 border border-slate-800">
                  {(['ALL', 'BULL', 'BEAR'] as const).map((d) => (
                    <button
                      key={d}
                      type="button"
                      onClick={() => setTradeDirFilter(d)}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer ${
                        tradeDirFilter === d ? 'bg-slate-800 text-slate-100' : 'text-slate-400'
                      }`}
                    >
                      {d}
                    </button>
                  ))}
                </div>

                <div className="flex items-center gap-1 rounded-lg bg-[#111827] p-1 border border-slate-800">
                  {(['ALL', 'OOS', 'IS'] as const).map((sp) => (
                    <button
                      key={sp}
                      type="button"
                      onClick={() => setTradeSplitFilter(sp)}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer ${
                        tradeSplitFilter === sp ? 'bg-sky-500/20 text-sky-300' : 'text-slate-400'
                      }`}
                    >
                      {sp}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="overflow-x-auto rounded-xl border border-slate-800 bg-[#111827]">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-800 text-slate-400">
                    <th className="px-3 py-3 font-medium">Symbol</th>
                    <th className="px-3 py-3 font-medium">Signal &amp; Split</th>
                    <th className="px-3 py-3 font-medium">Timestamp (IST)</th>
                    <th className="px-3 py-3 font-medium">Qualifier &amp; SMC</th>
                    <th className="px-3 py-3 font-medium text-right">CTF / HTF WT / HTF TSI</th>
                    <th className="px-3 py-3 font-medium text-right">Entry → Exit</th>
                    <th className="px-3 py-3 font-medium text-right">Net % / R</th>
                    <th className="px-3 py-3 font-medium text-right">MFE / MAE</th>
                    <th className="px-3 py-3 font-medium text-right">Chart</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {filteredTrades.slice(0, 120).map((t) => (
                    <tr
                      key={t.id}
                      onClick={() => openTradeChart(t)}
                      className="cursor-pointer hover:bg-slate-800/40 transition-colors"
                    >
                      <td className="px-3 py-2.5 font-semibold text-slate-100 whitespace-nowrap">
                        {t.symbol}
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap font-mono-num">
                        <span className={t.direction === 'BULL' ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                          {t.direction} {t.trigger.replace(/_BULL|_BEAR/g, '')}
                        </span>
                        <span className="mx-1.5 text-slate-600">·</span>
                        <span className={t.split === 'OOS' ? 'text-sky-400' : 'text-slate-500'}>
                          {t.split}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 font-mono-num text-slate-400 whitespace-nowrap">
                        {t.signalTimeIst}
                      </td>
                      <td className="px-3 py-2.5 text-slate-300">
                        <span>{t.reversalQualifier}</span>
                        {t.smcTags.length > 0 && (
                          <span className="ml-1.5 text-[11px] text-sky-300/90">
                            · {t.smcTags.slice(0, 2).join(' · ')}
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono-num text-[11px] text-slate-300 whitespace-nowrap">
                        {t.ctfWt1.toFixed(1)} / {t.htfWt1.toFixed(1)} / {t.htfTsi.toFixed(1)}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono-num text-slate-300 whitespace-nowrap">
                        ₹{t.entryPrice.toFixed(1)} → ₹{t.exitPrice.toFixed(1)}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono-num whitespace-nowrap">
                        <span className={t.netPct >= 0 ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                          {fmtSigned(t.netPct)}
                        </span>
                        <span className="ml-1.5 text-[11px] text-slate-400">
                          ({t.rMultiple >= 0 ? '+' : ''}
                          {t.rMultiple.toFixed(2)}R)
                        </span>
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono-num text-[11px] whitespace-nowrap">
                        <span className="text-emerald-400">+{t.mfePct.toFixed(2)}%</span>
                        <span className="mx-1 text-slate-600">/</span>
                        <span className="text-rose-400">-{t.maePct.toFixed(2)}%</span>
                      </td>
                      <td className="px-3 py-2.5 text-right">
                        <LineChart className="inline h-4 w-4 text-slate-400 hover:text-sky-400" />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
