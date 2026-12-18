import {
  Activity,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  BarChart3,
  Bell,
  BellOff,
  Check,
  Clock,
  Copy,
  Flame,
  Play,
  RefreshCw,
  Search,
  Sparkles,
  TrendingDown,
  TrendingUp,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import type {
  EquityPoint,
  IntradayBacktestConfig,
  IntradayBacktestProgress,
  IntradayBacktestRunResult,
  IntradayBacktestTrade,
  IntradayBlueprint,
  IntradayCheckpointKey,
  IntradayConsecutiveTfFilter,
  IntradayHoldExitMode,
  IntradayScanTf,
  IntradaySessionWindow,
  IntradayTop3Alert,
  IntradayTop3AlertsCountsByTf,
  IntradayTop3ConsecutiveCounts,
  IntradayTop3LevelItem,
  IntradayTop3LevelsPayload,
  IntradayTop20FingerprintCell,
  LiveReversalAlert,
  OscZone,
  ScanTf,
  SignalDirection,
  Top20PerformerCapture,
  WatchlistKey,
} from '../types/lab';
import { getTradingViewSymbol } from '../utils/tradingView';
import { TvLink } from './TvLink';

interface IntradayBacktestExplorerProps {
  config: IntradayBacktestConfig;
  onConfigChange: (next: IntradayBacktestConfig) => void;
  result: IntradayBacktestRunResult | null;
  resultsByTimeframe?: Partial<Record<IntradayScanTf, IntradayBacktestRunResult>>;
  progress: IntradayBacktestProgress | null;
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
  top3Levels: IntradayTop3LevelsPayload | null;
  top3Alerts: IntradayTop3Alert[];
  top3AlertCountsByTf?: IntradayTop3AlertsCountsByTf;
  top3AlertConsecutiveCounts?: IntradayTop3ConsecutiveCounts;
  alertLimit: 30 | 50 | 100;
  onAlertLimitChange: (next: 30 | 50 | 100) => void;
  alertTfFilter: 'ALL' | IntradayScanTf;
  onAlertTfFilterChange: (next: 'ALL' | IntradayScanTf) => void;
  alertConsecutiveFilter: IntradayConsecutiveTfFilter;
  onAlertConsecutiveFilterChange: (next: IntradayConsecutiveTfFilter) => void;
  soundEnabled: boolean;
  onToggleSound: () => void;
  onTestSound: () => void;
  desktopNotifyEnabled: boolean;
  desktopNotifyPermission: NotificationPermission | 'unsupported';
  onToggleDesktopNotify: () => void;
  onRefreshAlerts: () => void;
}

type SegmentTab = 'alerts' | 'seg1' | 'seg2' | 'seg3';
type TradeSortKey = 'signalTime' | 'netPct' | 'mfePct' | 'setupScore' | 'wtTsiSyncGap';
type Top3AlertSortKey = 'barTime' | 'score' | 'timeframe' | 'ctfWt1' | 'ctfTsi' | 'htfWt1';
type Top3BannerTf = 'ALL' | '5m' | '60m' | '1D';

const ZONES: OscZone[] = ['DEEP_OS', 'OS', 'NEUTRAL', 'OB', 'DEEP_OB'];

function formatAlertDateAndTime(barTimeIst: string): { time: string; date: string } {
  // Expected format like "15 Dec 14:25 IST" or "15 Dec, 14:25"
  const clean = barTimeIst.replace(/\s*IST$/i, '').trim();
  const timeMatch = clean.match(/(\d{2}:\d{2})/);
  const time = timeMatch ? timeMatch[1] : clean;
  const date = clean.replace(/(\d{2}:\d{2})/, '').replace(/,\s*$/, '').trim();
  return { time, date };
}

function fmtSigned(n: number, digits = 2): string {
  const s = n > 0 ? '+' : '';
  return `${s}${n.toFixed(digits)}`;
}

function zoneLabel(z: OscZone): string {
  if (z === 'DEEP_OS') return '< -40';
  if (z === 'OS') return '-40..-15';
  if (z === 'NEUTRAL') return '-15..+15';
  if (z === 'OB') return '+15..+40';
  return '> +40';
}

function buildEquitySvg(points: EquityPoint[]) {
  if (points.length < 2) return null;
  const w = 900;
  const h = 210;
  const padX = 16;
  const padY = 18;
  const minEq = Math.min(0, ...points.map((p) => p.equityPct));
  const maxEq = Math.max(0.5, ...points.map((p) => p.equityPct));
  const span = Math.max(1, maxEq - minEq);

  const coords = points.map((p, i) => {
    const x = padX + (i / (points.length - 1)) * (w - padX * 2);
    const y = h - padY - ((p.equityPct - minEq) / span) * (h - padY * 2);
    return { x, y, split: p.split };
  });

  const isPts = coords.filter((c) => c.split === 'IS');
  const oosPts = coords.filter((c) => c.split === 'OOS');
  const toPath = (arr: typeof coords) =>
    arr.map((c, idx) => `${idx === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`).join(' ');

  const oosConnected =
    isPts.length > 0 && oosPts.length > 0 ? [isPts[isPts.length - 1], ...oosPts] : oosPts;
  const zeroY = h - padY - ((0 - minEq) / span) * (h - padY * 2);
  const splitX = oosPts.length > 0 ? oosPts[0].x : w - padX;

  return {
    w,
    h,
    zeroY,
    splitX,
    isPath: toPath(isPts),
    oosPath: toPath(oosConnected),
    minEq,
    maxEq,
  };
}

export function IntradayBacktestExplorer({
  config,
  onConfigChange,
  result,
  resultsByTimeframe,
  progress,
  onRunBacktest,
  onOpenChart,
  top3Levels,
  top3Alerts,
  top3AlertCountsByTf,
  top3AlertConsecutiveCounts,
  alertLimit,
  onAlertLimitChange,
  alertTfFilter,
  onAlertTfFilterChange,
  alertConsecutiveFilter,
  onAlertConsecutiveFilterChange,
  soundEnabled,
  onToggleSound,
  onTestSound,
  desktopNotifyEnabled,
  desktopNotifyPermission,
  onToggleDesktopNotify,
  onRefreshAlerts,
}: IntradayBacktestExplorerProps) {
  const [segment, setSegment] = useState<SegmentTab>('alerts');
  const [top3BannerTf, setTop3BannerTf] = useState<Top3BannerTf>('ALL');
  const [captureCp, setCaptureCp] = useState<IntradayCheckpointKey>('launch');
  const [symbolFilter, setSymbolFilter] = useState('');
  const [tradeDirFilter, setTradeDirFilter] = useState<'ALL' | SignalDirection>('ALL');
  const [tradeTop20Only, setTradeTop20Only] = useState(false);
  const [tradeSortKey, setTradeSortKey] = useState<TradeSortKey>('signalTime');
  const [tradeSortDir, setTradeSortDir] = useState<'asc' | 'desc'>('desc');

  const [alertSymbolSearch, setAlertSymbolSearch] = useState('');
  const [alertSortKey, setAlertSortKey] = useState<Top3AlertSortKey>('barTime');
  const [alertSortDir, setAlertSortDir] = useState<'asc' | 'desc'>('desc');
  const [copiedBullSheets, setCopiedBullSheets] = useState(false);
  const [copiedBearSheets, setCopiedBearSheets] = useState(false);

  const isRunning = Boolean(progress?.running);
  const pct =
    progress && progress.totalSymbols > 0
      ? Math.round((progress.processedSymbols / progress.totalSymbols) * 100)
      : 0;

  const activeResult =
    resultsByTimeframe?.[config.timeframe] ??
    (result?.config.timeframe === config.timeframe ? result : result);

  const eqSvg = useMemo(() => buildEquitySvg(activeResult?.equityCurve ?? []), [activeResult]);

  const filteredTrades = useMemo(() => {
    const raw = activeResult?.trades ?? [];
    const q = symbolFilter.trim().toUpperCase();
    return raw
      .filter((t) => {
        if (tradeDirFilter !== 'ALL' && t.direction !== tradeDirFilter) return false;
        if (tradeTop20Only && !t.becameTop20) return false;
        if (q && !t.symbol.toUpperCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => {
        let cmp = 0;
        switch (tradeSortKey) {
          case 'signalTime':
            cmp = a.signalTime - b.signalTime;
            break;
          case 'netPct':
            cmp = a.netPct - b.netPct;
            break;
          case 'mfePct':
            cmp = a.mfePct - b.mfePct;
            break;
          case 'setupScore':
            cmp = a.setupScore - b.setupScore;
            break;
          case 'wtTsiSyncGap':
            cmp = a.wtTsiSyncGap - b.wtTsiSyncGap;
            break;
        }
        return tradeSortDir === 'asc' ? cmp : -cmp;
      });
  }, [activeResult, symbolFilter, tradeDirFilter, tradeTop20Only, tradeSortKey, tradeSortDir]);

  function toggleTradeSort(k: TradeSortKey) {
    if (tradeSortKey === k) {
      setTradeSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setTradeSortKey(k);
      setTradeSortDir(k === 'wtTsiSyncGap' ? 'asc' : 'desc');
    }
  }

  function renderSortIcon(k: TradeSortKey) {
    if (tradeSortKey !== k) return <ArrowUpDown className="w-3 h-3 text-slate-600" />;
    return tradeSortDir === 'asc' ? (
      <ArrowUp className="w-3 h-3 text-sky-400" />
    ) : (
      <ArrowDown className="w-3 h-3 text-sky-400" />
    );
  }

  const filteredTop3Alerts = useMemo(() => {
    const q = alertSymbolSearch.trim().toUpperCase();
    const newestFirst = [...top3Alerts]
      .filter((a) => !q || a.symbol.toUpperCase().includes(q))
      .sort(
        (a, b) =>
          b.barTime - a.barTime ||
          b.blueprintScore - a.blueprintScore ||
          b.createdAt.localeCompare(a.createdAt)
      );

    const perSymTfDirCount = new Map<string, number>();
    const capped: IntradayTop3Alert[] = [];
    for (const a of newestFirst) {
      const key = `${a.symbol}|${a.timeframe}|${a.direction}`;
      const count = perSymTfDirCount.get(key) ?? 0;
      if (count >= 2) continue;
      perSymTfDirCount.set(key, count + 1);
      capped.push(a);
    }

    let consecFiltered = capped;
    if (alertConsecutiveFilter !== 'NONE' && alertTfFilter === 'ALL') {
      const tfsBySymDir = new Map<string, Set<IntradayScanTf>>();
      for (const a of capped) {
        if (a.direction !== a.htfTsiRegime) continue;
        const symDirKey = `${a.symbol}|${a.direction}`;
        let set = tfsBySymDir.get(symDirKey);
        if (!set) {
          set = new Set<IntradayScanTf>();
          tfsBySymDir.set(symDirKey, set);
        }
        set.add(a.timeframe);
      }

      consecFiltered = capped.filter((a) => {
        if (a.direction !== a.htfTsiRegime) return false;
        const tfSet = tfsBySymDir.get(`${a.symbol}|${a.direction}`);
        if (!tfSet) return false;
        const has5m1h = tfSet.has('5m') && tfSet.has('60m');
        const has1h1d = tfSet.has('60m') && tfSet.has('1D');
        if (alertConsecutiveFilter === '5M_1H') {
          return has5m1h && (a.timeframe === '5m' || a.timeframe === '60m');
        }
        if (alertConsecutiveFilter === '1H_1D') {
          return has1h1d && (a.timeframe === '60m' || a.timeframe === '1D');
        }
        if (a.timeframe === '5m') return has5m1h;
        if (a.timeframe === '1D') return has1h1d;
        return has5m1h || has1h1d;
      });
    }

    const tfMatched =
      alertTfFilter === 'ALL'
        ? consecFiltered
        : consecFiltered.filter((a) => a.timeframe === alertTfFilter);

    return tfMatched.sort((a, b) => {
      let cmp = 0;
      switch (alertSortKey) {
        case 'barTime':
          cmp = a.barTime - b.barTime || a.blueprintScore - b.blueprintScore;
          break;
        case 'score':
          cmp = a.blueprintScore - b.blueprintScore || a.signalScore - b.signalScore;
          break;
        case 'timeframe': {
          const rank = (t: IntradayScanTf) => (t === '5m' ? 5 : t === '60m' ? 60 : 1440);
          cmp = rank(a.timeframe) - rank(b.timeframe);
          break;
        }
        case 'ctfWt1':
          cmp = a.ctfWt1 - b.ctfWt1;
          break;
        case 'ctfTsi':
          cmp = a.ctfTsi - b.ctfTsi;
          break;
        case 'htfWt1':
          cmp = a.htfWt1 - b.htfWt1;
          break;
      }
      return alertSortDir === 'asc' ? cmp : -cmp;
    });
  }, [
    top3Alerts,
    alertTfFilter,
    alertConsecutiveFilter,
    alertSymbolSearch,
    alertSortKey,
    alertSortDir,
  ]);

  const bullTop3Alerts = useMemo(
    () => filteredTop3Alerts.filter((a) => a.direction === 'BULL'),
    [filteredTop3Alerts]
  );
  const bearTop3Alerts = useMemo(
    () => filteredTop3Alerts.filter((a) => a.direction === 'BEAR'),
    [filteredTop3Alerts]
  );

  function toggleAlertSort(k: Top3AlertSortKey) {
    if (alertSortKey === k) {
      setAlertSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setAlertSortKey(k);
      setAlertSortDir('desc');
    }
  }

  function renderAlertSortIcon(k: Top3AlertSortKey) {
    if (alertSortKey !== k) return <ArrowUpDown className="w-3 h-3 text-slate-600" />;
    return alertSortDir === 'asc' ? (
      <ArrowUp className="w-3 h-3 text-sky-400" />
    ) : (
      <ArrowDown className="w-3 h-3 text-sky-400" />
    );
  }

  const displayedTop3Bull: IntradayTop3LevelItem[] = useMemo(() => {
    if (!top3Levels) return [];
    if (top3BannerTf === '5m') return top3Levels.byTimeframe['5m'].bull;
    if (top3BannerTf === '60m') return top3Levels.byTimeframe['60m'].bull;
    if (top3BannerTf === '1D') return top3Levels.byTimeframe['1D']?.bull ?? [];
    return top3Levels.combined.bull;
  }, [top3Levels, top3BannerTf]);

  const displayedTop3Bear: IntradayTop3LevelItem[] = useMemo(() => {
    if (!top3Levels) return [];
    if (top3BannerTf === '5m') return top3Levels.byTimeframe['5m'].bear;
    if (top3BannerTf === '60m') return top3Levels.byTimeframe['60m'].bear;
    if (top3BannerTf === '1D') return top3Levels.byTimeframe['1D']?.bear ?? [];
    return top3Levels.combined.bear;
  }, [top3Levels, top3BannerTf]);

  function renderTop3LevelColumn(
    title: string,
    dir: SignalDirection,
    items: IntradayTop3LevelItem[]
  ) {
    const isBull = dir === 'BULL';
    const scopeLabel =
      top3BannerTf === 'ALL' ? '5m + 1H + 1D' : top3BannerTf === '60m' ? '1H' : top3BannerTf;
    return (
      <div className="rounded-xl border border-slate-800 bg-[#0b101b] overflow-hidden flex flex-col">
        <div className="px-3.5 py-2.5 border-b border-slate-800 bg-[#090d14] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            {isBull ? (
              <TrendingUp className="w-4 h-4 text-emerald-400 shrink-0" />
            ) : (
              <TrendingDown className="w-4 h-4 text-rose-400 shrink-0" />
            )}
            <h3 className="text-xs sm:text-sm font-semibold text-slate-100 truncate">{title}</h3>
          </div>
          <span className="font-mono-num text-[11px] text-slate-400 whitespace-nowrap shrink-0">
            Top {items.length || 3} · {scopeLabel}
          </span>
        </div>

        <div className="divide-y divide-slate-800/80">
          {items.length === 0 ? (
            <div className="px-4 py-6 text-center text-xs text-slate-500 font-mono-num">
              Waiting for {top3BannerTf === 'ALL' ? '5m / 1H / 1D' : scopeLabel} calibrated blueprints with strict {dir} HTF TSI alignment.
            </div>
          ) : (
            items.map((item) => {
              const tfLabel = item.timeframe === '60m' ? '1H' : item.timeframe;
              const htfLabel =
                item.timeframe === '5m' ? '1H' : item.timeframe === '60m' ? '1D' : '1W';
              return (
                <div
                  key={`${item.direction}_${item.timeframe}_${item.blueprintId}_${item.rank}`}
                  className="px-3.5 py-2.5 hover:bg-slate-800/25 transition-colors space-y-1.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 font-mono-num text-xs">
                    <div className="flex items-center gap-2">
                      <span className="text-slate-400 font-semibold">#{item.rank}</span>
                      <span className="text-sky-300 font-semibold">[{tfLabel}]</span>
                      <span
                        className={`font-semibold ${
                          item.score >= 70
                            ? 'text-emerald-400'
                            : item.score >= 55
                              ? 'text-sky-400'
                              : 'text-amber-300'
                        }`}
                      >
                        Score {item.score}
                      </span>
                      <span className="text-slate-600" aria-hidden="true">
                        ·
                      </span>
                      <span className={item.meetsMinSamples ? 'text-emerald-400' : 'text-amber-300'}>
                        {item.meetsMinSamples ? 'PROVEN' : 'DEV'}
                      </span>
                    </div>

                    <div className="flex items-center gap-2 text-[11px] text-slate-300">
                      <span className="text-emerald-400 font-semibold">
                        OOS {item.oosWinRate.toFixed(1)}%
                      </span>
                      <span className="text-slate-600" aria-hidden="true">
                        ·
                      </span>
                      <span>PF {item.oosProfitFactor.toFixed(2)}</span>
                      <span className="text-slate-600" aria-hidden="true">
                        ·
                      </span>
                      <span className="text-sky-300">Top20 {item.top20HitRatePct.toFixed(1)}%</span>
                      <span className="text-slate-600" aria-hidden="true">
                        ·
                      </span>
                      <span className="text-slate-400">
                        N={item.totalSamples} / OOS={item.oosSamples}
                      </span>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5 font-mono-num text-[11px] text-slate-300">
                    <div>
                      <span className="text-slate-500">CTF ({tfLabel}): </span>
                      <span className="text-slate-100 font-semibold">
                        WT {fmtSigned(item.avgCtfWt, 1)}
                      </span>{' '}
                      <span className="text-slate-400">
                        ({item.ctfWtZone} · {item.ctfWtFreshness})
                      </span>
                      <div className="text-slate-300">
                        TSI {fmtSigned(item.avgCtfTsi, 1)}{' '}
                        <span className="text-slate-400">
                          ({item.ctfTsiZone} · {item.ctfTsiRegime})
                        </span>
                      </div>
                    </div>

                    <div>
                      <span className="text-slate-500">HTF1 ({htfLabel}): </span>
                      <span className="text-slate-100 font-semibold">
                        WT {fmtSigned(item.avgHtfWt, 1)}
                      </span>{' '}
                      <span className="text-slate-400">
                        ({item.htfWtZone} · {item.htfWtRegime})
                      </span>
                      <div className="text-slate-300">
                        TSI {fmtSigned(item.avgHtfTsi, 1)}{' '}
                        <span className="text-slate-400">
                          ({item.htfTsiZone} · {item.htfTsiRegime})
                        </span>
                      </div>
                    </div>

                    <div className="sm:text-right">
                      <span className="text-slate-500">Sync Gap: </span>
                      <span className="text-slate-100 font-semibold">
                        {item.avgSyncGap.toFixed(1)}b
                      </span>
                      <div className="text-slate-400">
                        {item.spreadVelocityPref} · {fmtSigned(item.oosAvgMovePct, 2)}%
                      </div>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    );
  }

  async function copyAlertsForGoogleSheets(dir: SignalDirection, rows: IntradayTop3Alert[]) {
    if (rows.length === 0) return;
    const header = 'TradingView Link\tSymbol\tTF\tDate & Time';
    const body = rows.map((a) => {
      const tvSym = getTradingViewSymbol(a.symbol);
      const tvLink = `https://www.tradingview.com/chart/?symbol=NSE:${encodeURIComponent(tvSym)}`;
      const tfLabel = a.timeframe === '5m' ? '5M' : a.timeframe === '60m' ? '1H' : '1D';
      const rawTime = a.barTimeIst.trim();
      const dateAndTime = /\bIST$/i.test(rawTime) ? rawTime : `${rawTime} IST`;
      return `${tvLink}\t${a.symbol}\t${tfLabel}\t${dateAndTime}`;
    });
    const tsv = [header, ...body].join('\n');

    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(tsv);
      } else {
        throw new Error('Clipboard API unavailable');
      }
    } catch {
      const ta = document.createElement('textarea');
      ta.value = tsv;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }

    if (dir === 'BULL') {
      setCopiedBullSheets(true);
      window.setTimeout(() => setCopiedBullSheets(false), 2000);
    } else {
      setCopiedBearSheets(true);
      window.setTimeout(() => setCopiedBearSheets(false), 2000);
    }
  }

  function renderParallelAlertsTable(
    title: string,
    dir: SignalDirection,
    rows: IntradayTop3Alert[]
  ) {
    const isBull = dir === 'BULL';
    const isCopied = isBull ? copiedBullSheets : copiedBearSheets;
    return (
      <div className="rounded-xl border border-slate-800 bg-[#0d131f] overflow-hidden flex flex-col">
        <div className="px-4 py-3 border-b border-slate-800 bg-[#0a0f18] flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {isBull ? (
              <TrendingUp className="w-4 h-4 text-emerald-400 shrink-0" />
            ) : (
              <TrendingDown className="w-4 h-4 text-rose-400 shrink-0" />
            )}
            <h4 className="text-sm font-semibold text-slate-100">{title}</h4>
          </div>
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              disabled={rows.length === 0}
              onClick={() => void copyAlertsForGoogleSheets(dir, rows)}
              aria-label={`Copy ${isBull ? 'Bullish' : 'Bearish'} alerts for Google Sheets`}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-medium whitespace-nowrap transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                isCopied
                  ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
                  : 'border-slate-700 bg-[#090d14] hover:border-sky-500/50 text-slate-200'
              }`}
            >
              {isCopied ? (
                <Check className="w-3 h-3 text-emerald-400 shrink-0" />
              ) : (
                <Copy className="w-3 h-3 shrink-0" />
              )}
              <span>{isCopied ? 'Copied!' : 'Copy for Google Sheets'}</span>
            </button>
            <span className="font-mono-num text-xs text-slate-400 whitespace-nowrap">
              {rows.length} hits
            </span>
          </div>
        </div>

        <div className="overflow-x-auto max-h-[560px]">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800/80 text-[11px] uppercase tracking-wider text-slate-400 bg-[#0b111b]">
                <th className="px-3 py-2 font-medium whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() => toggleAlertSort('barTime')}
                    className="inline-flex items-center gap-1"
                  >
                    <span>Time (IST)</span>
                    {renderAlertSortIcon('barTime')}
                  </button>
                </th>
                <th className="px-3 py-2 font-medium whitespace-nowrap">Symbol</th>
                <th className="px-3 py-2 font-medium whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() => toggleAlertSort('score')}
                    className="inline-flex items-center gap-1"
                  >
                    <span>TF · Top-3</span>
                    {renderAlertSortIcon('score')}
                  </button>
                </th>
                <th className="px-3 py-2 font-medium whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() => toggleAlertSort('ctfWt1')}
                    className="inline-flex items-center gap-1"
                  >
                    <span>CTF Levels</span>
                    {renderAlertSortIcon('ctfWt1')}
                  </button>
                </th>
                <th className="px-3 py-2 font-medium whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() => toggleAlertSort('htfWt1')}
                    className="inline-flex items-center gap-1"
                  >
                    <span>HTF1 Levels</span>
                    {renderAlertSortIcon('htfWt1')}
                  </button>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70 text-xs font-mono-num">
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-slate-500">
                    No {isBull ? 'bullish' : 'bearish'} Top-3 level alerts recorded yet for current filter.
                  </td>
                </tr>
              ) : (
                rows.map((a) => {
                  const tfLabel = a.timeframe === '60m' ? '1H' : a.timeframe;
                  const htfLabel = a.timeframe === '5m' ? '1H' : a.timeframe === '60m' ? '1D' : '1W';
                  const { time, date } = formatAlertDateAndTime(a.barTimeIst);
                  return (
                    <tr
                      key={a.id}
                      onClick={() => onOpenChart(a.symbol, a.timeframe, null)}
                      className="hover:bg-slate-800/35 cursor-pointer align-top"
                    >
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <div className="text-slate-100 font-semibold">{time}</div>
                        <div className="text-[10px] text-slate-500">{date || a.barTimeIst}</div>
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <span className="font-semibold text-slate-100">{a.symbol}</span>
                          <TvLink symbol={a.symbol} compact />
                        </div>
                        <div className="text-[10px] text-slate-400 mt-0.5">
                          ₹{a.ltp.toFixed(2)} · {a.timeframe === '1D' ? 'DAILY' : a.sessionBucket}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <div>
                          <span className="text-sky-300 font-semibold">{tfLabel}</span>{' '}
                          <span className="text-slate-500">·</span>{' '}
                          <span className="text-amber-300 font-semibold">#{a.top3Rank}</span>
                        </div>
                        <div className="text-[10px] text-slate-400 mt-0.5">
                          Score <span className="text-slate-200">{a.blueprintScore}</span>
                        </div>
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <div className="text-slate-200">
                          WT {fmtSigned(a.ctfWt1, 1)}{' '}
                          <span
                            className={
                              a.ctfWtRegime === 'BULL' ? 'text-emerald-400' : 'text-rose-400'
                            }
                          >
                            {a.ctfWtRegime}
                          </span>{' '}
                          <span className="text-sky-300">{a.ctfWtBars}b</span>
                        </div>
                        <div className="text-[10px] text-slate-400 mt-0.5">
                          TSI {fmtSigned(a.ctfTsi, 1)} {a.ctfTsiRegime} {a.ctfTsiBars}b
                        </div>
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <div className="text-slate-200">
                          <span className="text-slate-500">{htfLabel}</span> WT {fmtSigned(a.htfWt1, 1)}{' '}
                          <span
                            className={
                              a.htfWtRegime === 'BULL' ? 'text-emerald-400' : 'text-rose-400'
                            }
                          >
                            {a.htfWtRegime}
                          </span>{' '}
                          <span className="text-slate-400">{a.htfWtBars}b</span>
                        </div>
                        <div className="text-[10px] text-slate-400 mt-0.5">
                          TSI {fmtSigned(a.htfTsi, 1)} {a.htfTsiBars}b{' '}
                          <span
                            className={
                              isBull ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'
                            }
                          >
                            {a.htfTsiRegime} HTF TSI ✓
                          </span>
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

  function renderHeatmapGrid(
    title: string,
    dir: SignalDirection,
    cells: IntradayTop20FingerprintCell[]
  ) {
    const isBull = dir === 'BULL';
    const byKey = new Map<string, IntradayTop20FingerprintCell>();
    for (const c of cells) {
      byKey.set(`${c.htfWtZone}|${c.htfTsiZone}`, c);
    }

    return (
      <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            {isBull ? (
              <TrendingUp className="w-4 h-4 text-emerald-400" />
            ) : (
              <TrendingDown className="w-4 h-4 text-rose-400" />
            )}
            <h4 className="text-sm font-semibold text-slate-100">{title}</h4>
          </div>
          <span className="text-[11px] font-mono-num text-slate-400">
            HTF1 WT (Rows) × HTF1 TSI (Cols)
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-center font-mono-num text-[11px]">
            <thead>
              <tr className="text-slate-400">
                <th className="p-1.5 text-left text-[10px]">WT \ TSI</th>
                {ZONES.map((tz) => (
                  <th key={tz} className="p-1.5 text-[10px] font-medium">
                    {zoneLabel(tz)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {ZONES.map((wz) => (
                <tr key={wz}>
                  <td className="p-1.5 text-left text-[10px] text-slate-400 font-medium whitespace-nowrap">
                    {zoneLabel(wz)}
                  </td>
                  {ZONES.map((tz) => {
                    const cell = byKey.get(`${wz}|${tz}`);
                    const cnt = cell?.top20Count ?? 0;
                    const bg =
                      cnt === 0
                        ? 'bg-[#090d14] text-slate-600'
                        : isBull
                          ? cnt >= 25
                            ? 'bg-emerald-500/30 text-emerald-100 border-emerald-400/50'
                            : cnt >= 10
                              ? 'bg-emerald-500/18 text-emerald-200 border-emerald-500/30'
                              : 'bg-emerald-500/10 text-emerald-300 border-emerald-500/20'
                          : cnt >= 25
                            ? 'bg-rose-500/30 text-rose-100 border-rose-400/50'
                            : cnt >= 10
                              ? 'bg-rose-500/18 text-rose-200 border-rose-500/30'
                              : 'bg-rose-500/10 text-rose-300 border-rose-500/20';
                    return (
                      <td key={tz} className="p-1">
                        <div className={`rounded border border-slate-800/80 px-1.5 py-2 ${bg}`}>
                          <div className="font-semibold">
                            {cnt > 0 ? `${cell!.top20SharePct.toFixed(0)}%` : '—'}
                          </div>
                          <div className="text-[9px] opacity-80">
                            {cnt > 0 ? `n=${cnt} · +${cell!.avgPeakMovePct.toFixed(1)}%` : '0'}
                          </div>
                        </div>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  function renderBlueprintsTable(
    title: string,
    dir: SignalDirection,
    blueprints: IntradayBlueprint[]
  ) {
    const isBull = dir === 'BULL';
    return (
      <div className="rounded-xl border border-slate-800 bg-[#0d131f] overflow-hidden flex flex-col">
        <div className="px-4 py-3 border-b border-slate-800 bg-[#0a0f18] flex items-center justify-between">
          <div className="flex items-center gap-2">
            {isBull ? (
              <TrendingUp className="w-4 h-4 text-emerald-400" />
            ) : (
              <TrendingDown className="w-4 h-4 text-rose-400" />
            )}
            <h4 className="text-sm font-semibold text-slate-100">{title}</h4>
          </div>
          <span className="font-mono-num text-xs text-slate-400">
            {blueprints.length} setups
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800/80 text-[11px] uppercase tracking-wider text-slate-400 bg-[#0b111b]">
                <th className="px-3 py-2 font-medium">Rank / Score</th>
                <th className="px-3 py-2 font-medium">CTF + HTF1 Profile</th>
                <th className="px-3 py-2 font-medium text-right">OOS Win %</th>
                <th className="px-3 py-2 font-medium text-right">Top-20 Hit %</th>
                <th className="px-3 py-2 font-medium text-right">Avg Move · PF</th>
                <th className="px-3 py-2 font-medium text-right">Samples</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70 text-xs font-mono-num">
              {blueprints.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                    Run Intraday Backtest to generate proven full-universe blueprints.
                  </td>
                </tr>
              ) : (
                blueprints.map((bp) => (
                  <tr key={bp.id} className="hover:bg-slate-800/35 align-top">
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <span className="text-slate-500 mr-1.5">#{bp.rank}</span>
                      <span
                        className={`text-sm font-semibold ${
                          bp.score >= 70
                            ? 'text-emerald-400'
                            : bp.score >= 55
                              ? 'text-sky-400'
                              : 'text-amber-300'
                        }`}
                      >
                        {bp.score}
                      </span>
                      <div className="text-[10px] text-slate-400 mt-0.5">
                        {bp.meetsMinSamples ? (
                          <span className="text-emerald-400">PROVEN N≥20</span>
                        ) : (
                          <span className="text-amber-300">DEV n={bp.totalSamples}</span>
                        )}
                      </div>
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="text-slate-200">
                        WT {bp.ctfWtZone} ({bp.ctfWtFreshness}) · TSI {bp.ctfTsiRegime}
                      </div>
                      <div className="text-[10px] text-slate-400 mt-0.5">
                        HTF WT {bp.htfWtZone} ({bp.htfWtRegime}) · TSI {bp.htfTsiRegime} · Sync{' '}
                        {bp.avgSyncGap.toFixed(1)}b
                      </div>
                    </td>
                    <td className="px-3 py-2.5 text-right whitespace-nowrap">
                      <span
                        className={`font-semibold ${
                          bp.oosWinRate >= 55 ? 'text-emerald-400' : 'text-slate-200'
                        }`}
                      >
                        {bp.oosWinRate.toFixed(1)}%
                      </span>
                      <div className="text-[10px] text-slate-500">
                        IS {bp.isWinRate.toFixed(0)}%
                      </div>
                    </td>
                    <td className="px-3 py-2.5 text-right whitespace-nowrap">
                      <span className="text-sky-300 font-semibold">
                        {bp.top20HitRatePct.toFixed(1)}%
                      </span>
                    </td>
                    <td className="px-3 py-2.5 text-right whitespace-nowrap">
                      <span
                        className={bp.oosAvgMovePct >= 0 ? 'text-emerald-400' : 'text-rose-400'}
                      >
                        {fmtSigned(bp.oosAvgMovePct, 2)}%
                      </span>
                      <span className="text-slate-500"> · PF {bp.oosProfitFactor.toFixed(2)}</span>
                      <div className="text-[10px] text-slate-400 mt-0.5">
                        MFE +{bp.oosAvgMfePct.toFixed(2)}% / MAE {bp.oosAvgMaePct.toFixed(2)}%
                      </div>
                    </td>
                    <td className="px-3 py-2.5 text-right whitespace-nowrap text-slate-300">
                      <div>N={bp.totalSamples}</div>
                      <div className="text-[10px] text-slate-500">OOS={bp.oosSamples}</div>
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

  function renderScreenerTable(
    title: string,
    dir: SignalDirection,
    alerts: LiveReversalAlert[]
  ) {
    const isBull = dir === 'BULL';
    return (
      <div className="rounded-xl border border-slate-800 bg-[#0d131f] overflow-hidden flex flex-col">
        <div className="px-4 py-3 border-b border-slate-800 bg-[#0a0f18] flex items-center justify-between">
          <div className="flex items-center gap-2">
            {isBull ? (
              <TrendingUp className="w-4 h-4 text-emerald-400" />
            ) : (
              <TrendingDown className="w-4 h-4 text-rose-400" />
            )}
            <h4 className="text-sm font-semibold text-slate-100">{title}</h4>
          </div>
          <span className="font-mono-num text-xs text-slate-400">{alerts.length} setups</span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800/80 text-[11px] uppercase tracking-wider text-slate-400 bg-[#0b111b]">
                <th className="px-3 py-2 font-medium">Rank / Score</th>
                <th className="px-3 py-2 font-medium">Symbol</th>
                <th className="px-3 py-2 font-medium">CTF WT &amp; TSI</th>
                <th className="px-3 py-2 font-medium">HTF1 WT &amp; TSI</th>
                <th className="px-3 py-2 font-medium text-right">Spread · Sync</th>
                <th className="px-3 py-2 font-medium text-right">Proof</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70 text-xs font-mono-num">
              {alerts.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                    0 {isBull ? 'bullish' : 'bearish'} intraday setups currently pass strict fresh turn + ±35 exhaustion guards.
                  </td>
                </tr>
              ) : (
                alerts.map((a) => (
                  <tr
                    key={a.id}
                    onClick={() => onOpenChart(a.symbol, a.timeframe, null)}
                    className="hover:bg-slate-800/35 cursor-pointer align-top"
                  >
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <span className="text-slate-500 mr-1.5">#{a.setupRank}</span>
                      <span
                        className={`text-sm font-semibold ${
                          a.setupScore >= 70
                            ? 'text-emerald-400'
                            : a.setupScore >= 55
                              ? 'text-sky-400'
                              : 'text-amber-300'
                        }`}
                      >
                        {a.setupScore}
                      </span>
                      <div className="text-[10px] text-slate-400 mt-0.5">
                        {a.sessionBucket ?? 'SESSION'}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        <span className="font-semibold text-slate-100">{a.symbol}</span>
                        <TvLink symbol={a.symbol} compact />
                      </div>
                      <div className="text-[10px] text-slate-400 mt-0.5">
                        {a.timeframe === '60m' ? '1H' : a.timeframe} · ₹{a.ltp.toFixed(2)}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <div className="text-slate-200">
                        WT {fmtSigned(a.ctfWt1, 1)} ·{' '}
                        <span className="text-sky-300 font-semibold">{a.ctfWtBars}b</span>{' '}
                        <span
                          className={
                            a.ctfWtRegime === 'BULL' ? 'text-emerald-400' : 'text-rose-400'
                          }
                        >
                          {a.ctfWtRegime}
                        </span>
                      </div>
                      <div className="text-[10px] text-slate-400 mt-0.5">
                        TSI {fmtSigned(a.ctfTsi, 1)} · {a.ctfTsiBars}b {a.ctfTsiRegime}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <div className="text-slate-200">
                        WT {fmtSigned(a.htfWt1, 1)} · {a.htfWtBars}b {a.htfWtRegime}
                      </div>
                      <div className="text-[10px] text-slate-400 mt-0.5">
                        TSI {fmtSigned(a.htfTsi, 1)} · {a.htfTsiBars}b {a.htfTsiRegime}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 text-right whitespace-nowrap">
                      <div
                        className={
                          a.spreadVelocity === 'EXPANDING'
                            ? 'text-emerald-400 font-semibold'
                            : 'text-slate-300'
                        }
                      >
                        {a.spreadVelocity ?? 'FLAT'}
                      </div>
                      <div className="text-[10px] text-slate-400 mt-0.5">
                        Sync {a.wtTsiSyncGap ?? 0}b
                      </div>
                    </td>
                    <td className="px-3 py-2.5 text-right whitespace-nowrap">
                      {a.proof.totalSamples > 0 ? (
                        <>
                          <div className="text-emerald-400 font-semibold">
                            {a.proof.oosWinRate.toFixed(1)}% · n={a.proof.totalSamples}
                          </div>
                          <div className="text-[10px] text-sky-300 mt-0.5">
                            Top20 Hit {(a.top20HitRate ?? 0).toFixed(1)}%
                          </div>
                        </>
                      ) : (
                        <span className="text-slate-500">Fresh</span>
                      )}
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
      {/* Top Control & 30-Day Calibration Banner */}
      <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4 pb-3 border-b border-slate-800/80">
          <div className="flex items-center gap-3">
            <Flame className="w-5 h-5 text-amber-400 shrink-0" />
            <div>
              <h2 className="text-base font-display font-semibold text-slate-100">
                30-Day Top-20 Performer Calibration
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                Empirical level discovery across 5M + HTF, 1H + HTF, and 1D + HTF on 30d Top-20 movers, causal walk-forward validation (70% IS / 30% OOS), and HTF TSI aligned Top-3 alerts.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Sound Mute Toggle */}
            <button
              type="button"
              onClick={onToggleSound}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium whitespace-nowrap transition-colors ${
                soundEnabled
                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20'
                  : 'border-slate-700 bg-[#090d14] text-slate-400 hover:text-slate-200'
              }`}
            >
              {soundEnabled ? (
                <Volume2 className="w-3.5 h-3.5 shrink-0" />
              ) : (
                <VolumeX className="w-3.5 h-3.5 shrink-0" />
              )}
              <span>{soundEnabled ? 'Sound On' : 'Muted'}</span>
            </button>

            {/* Test Sound Button */}
            <button
              type="button"
              onClick={onTestSound}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-700 bg-[#090d14] hover:border-sky-500/50 text-xs font-medium text-slate-200 whitespace-nowrap transition-colors"
            >
              <span>Test Sound</span>
            </button>

            {/* Desktop Notifications Opt-In */}
            {desktopNotifyPermission !== 'unsupported' && (
              <button
                type="button"
                onClick={onToggleDesktopNotify}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium whitespace-nowrap transition-colors ${
                  desktopNotifyEnabled && desktopNotifyPermission === 'granted'
                    ? 'border-sky-500/40 bg-sky-500/10 text-sky-300 hover:bg-sky-500/20'
                    : 'border-slate-700 bg-[#090d14] text-slate-400 hover:text-slate-200'
                }`}
              >
                {desktopNotifyEnabled && desktopNotifyPermission === 'granted' ? (
                  <Bell className="w-3.5 h-3.5 shrink-0" />
                ) : (
                  <BellOff className="w-3.5 h-3.5 shrink-0" />
                )}
                <span>
                  {desktopNotifyPermission === 'denied'
                    ? 'Desktop Blocked'
                    : desktopNotifyEnabled && desktopNotifyPermission === 'granted'
                      ? 'Desktop Alerts On'
                      : 'Desktop Alerts'}
                </span>
              </button>
            )}

            <button
              type="button"
              disabled={isRunning}
              onClick={onRunBacktest}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50 transition-colors whitespace-nowrap"
            >
              <Play className="w-3.5 h-3.5 fill-current" />
              <span>{isRunning ? 'Calibrating...' : 'Run 30d Calibration'}</span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-[1fr_1.45fr_1fr_1fr] gap-3">
          <div>
            <label className="block text-[11px] uppercase tracking-wider text-slate-400 mb-1">
              Watchlist
            </label>
            <select
              value={config.watchlist}
              onChange={(e) =>
                onConfigChange({ ...config, watchlist: e.target.value as WatchlistKey })
              }
              className="w-full rounded-lg border border-slate-700 bg-[#090d14] px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-sky-500"
            >
              <option value="fno">NSE F&amp;O (225)</option>
              <option value="personal">Personal 143 (143)</option>
              <option value="nifty50">Nifty 50 (50)</option>
              <option value="nifty500">Nifty 500 (507)</option>
              <option value="all">All NSE</option>
            </select>
          </div>

          <div>
            <label className="block text-[11px] uppercase tracking-wider text-slate-400 mb-1">
              Calibration Scope
            </label>
            <div className="w-full rounded-lg border border-slate-700/80 bg-[#090d14] px-3 py-2 font-mono-num text-xs text-sky-300 whitespace-nowrap truncate">
              Scope: 5M+1H · 1H+1D · 1D+1W Simultaneous
            </div>
          </div>

          <div>
            <label className="block text-[11px] uppercase tracking-wider text-slate-400 mb-1">
              NSE Session Window
            </label>
            <select
              value={config.sessionWindow}
              onChange={(e) =>
                onConfigChange({
                  ...config,
                  sessionWindow: e.target.value as IntradaySessionWindow,
                })
              }
              className="w-full rounded-lg border border-slate-700 bg-[#090d14] px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-sky-500"
            >
              <option value="ALL">All Sessions (09:15–15:15)</option>
              <option value="OPENING">Opening (09:15–10:30)</option>
              <option value="MIDDAY">Midday (10:30–13:30)</option>
              <option value="AFTERNOON">Afternoon (13:30–15:15)</option>
            </select>
          </div>

          <div>
            <label className="block text-[11px] uppercase tracking-wider text-slate-400 mb-1">
              Hold / Exit Horizon
            </label>
            <select
              value={config.holdExitMode}
              onChange={(e) =>
                onConfigChange({
                  ...config,
                  holdExitMode: e.target.value as IntradayHoldExitMode,
                })
              }
              className="w-full rounded-lg border border-slate-700 bg-[#090d14] px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-sky-500"
            >
              <option value="6b">6 Bars Horizon</option>
              <option value="12b">12 Bars Horizon</option>
              <option value="24b">24 Bars Horizon</option>
              <option value="eod_1520">15:20 IST Intraday Square-Off</option>
            </select>
          </div>
        </div>

        {/* Live Progress Bar */}
        {isRunning && progress && (
          <div className="space-y-1.5 pt-2">
            <div className="flex items-center justify-between text-xs font-mono-num text-sky-300">
              <span>{progress.message}</span>
              <span>
                {progress.processedSymbols}/{progress.totalSymbols} ({pct}%) · {progress.tradesFound} signals
              </span>
            </div>
            <div className="h-1.5 rounded-full bg-slate-800 overflow-hidden">
              <div
                className="h-full bg-sky-400 transition-all duration-300"
                style={{ width: `${Math.max(4, pct)}%` }}
              />
            </div>
          </div>
        )}
      </div>

      {/* 4-Segment Navigation Switcher (Alerts First & Default) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 rounded-xl border border-slate-800 bg-[#090d14] p-1.5">
        {(
          [
            {
              id: 'alerts' as const,
              title: 'Alerts',
              sub: `Latest ${alertLimit} Top-3 Entry Level Hits`,
              icon: Bell,
              count: top3Alerts.length,
            },
            {
              id: 'seg1' as const,
              title: 'Segment 1 · Top-20 Movers Discovery',
              sub: '30-Day Launch & HTF1 Heatmaps',
              icon: Sparkles,
              count: null,
            },
            {
              id: 'seg2' as const,
              title: 'Segment 2 · Full-Universe Backtest',
              sub: 'All-Stock IS/OOS Validation & Blueprints',
              icon: BarChart3,
              count: null,
            },
            {
              id: 'seg3' as const,
              title: 'Segment 3 · Next-Day Screener',
              sub: 'Top 20 Bull & Bear Favorable Setups',
              icon: Activity,
              count: null,
            },
          ] as const
        ).map((tab) => {
          const Icon = tab.icon;
          const active = segment === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSegment(tab.id)}
              className={`flex items-center gap-2.5 px-3.5 py-2.5 rounded-lg text-left border transition-colors ${
                active
                  ? 'bg-sky-500/15 border-sky-500/50 text-slate-100'
                  : 'border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'
              }`}
            >
              <Icon className={`w-4 h-4 shrink-0 ${active ? 'text-sky-400' : 'text-slate-500'}`} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2 text-xs font-semibold">
                  <span className="truncate">{tab.title}</span>
                  {tab.count !== null && (
                    <span className="font-mono-num text-xs text-amber-300 shrink-0">
                      {tab.count}
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-slate-400 truncate">{tab.sub}</div>
              </div>
            </button>
          );
        })}
      </div>

      {segment === 'alerts' ? (
        /* =====================================================================
           SEGMENT 4: LATEST 30 TOP-3 LEVEL ALERTS (PARALLEL BULLISH & BEARISH)
        ===================================================================== */
        <div className="space-y-4">
          <div className="rounded-xl border border-slate-800 bg-[#0d131f] px-4 py-3 flex flex-wrap items-center justify-between gap-3">
            <div className="font-mono-num text-xs text-slate-300">
              Showing{' '}
              <span className="text-slate-100 font-semibold">{filteredTop3Alerts.length}</span>{' '}
              persisted Top-3 hits ({bullTop3Alerts.length} Bullish · {bearTop3Alerts.length} Bearish)
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex rounded-lg border border-slate-700 bg-[#090d14] p-0.5">
                {(
                  [
                    { id: 'ALL' as const, label: 'All' },
                    { id: '5m' as const, label: '5m' },
                    { id: '60m' as const, label: '1H' },
                    { id: '1D' as const, label: '1D' },
                  ] as const
                ).map((tfOpt) => {
                  const tfTotal =
                    !top3AlertCountsByTf
                      ? null
                      : tfOpt.id === 'ALL'
                        ? top3AlertCountsByTf['5m'].bull +
                          top3AlertCountsByTf['5m'].bear +
                          top3AlertCountsByTf['60m'].bull +
                          top3AlertCountsByTf['60m'].bear +
                          top3AlertCountsByTf['1D'].bull +
                          top3AlertCountsByTf['1D'].bear
                        : top3AlertCountsByTf[tfOpt.id].bull + top3AlertCountsByTf[tfOpt.id].bear;
                  return (
                    <button
                      key={tfOpt.id}
                      type="button"
                      onClick={() => onAlertTfFilterChange(tfOpt.id)}
                      className={`inline-flex items-center gap-1 px-2.5 py-1 rounded text-xs font-medium whitespace-nowrap ${
                        alertTfFilter === tfOpt.id
                          ? 'bg-slate-700 text-white'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      <span>{tfOpt.label}</span>
                      {tfTotal !== null && (
                        <span className="font-mono-num text-[10px] opacity-75">({tfTotal})</span>
                      )}
                    </button>
                  );
                })}
              </div>

              <div className="inline-flex rounded-lg border border-slate-700 bg-[#090d14] p-0.5">
                {(
                  [
                    {
                      id: 'NONE' as const,
                      label: 'Single TF',
                      count: null,
                      title: 'Show all Level Alerts without multi-TF requirement',
                    },
                    {
                      id: 'ANY_PAIR' as const,
                      label: '2-TF Align',
                      count: top3AlertConsecutiveCounts?.anyPair ?? null,
                      title:
                        'Symbols Bullish or Bearish on 2 consecutive TFs (5m+1H with 1H/1D HTF, or 1H+1D with 1D/1W HTF)',
                    },
                    {
                      id: '5M_1H' as const,
                      label: '5m + 1H',
                      count: top3AlertConsecutiveCounts?.tf5m1h ?? null,
                      title:
                        'Symbols aligned in the same direction on both 5m (+1H HTF) and 1H (+1D HTF)',
                    },
                    {
                      id: '1H_1D' as const,
                      label: '1H + 1D',
                      count: top3AlertConsecutiveCounts?.tf1h1d ?? null,
                      title:
                        'Symbols aligned in the same direction on both 1H (+1D HTF) and 1D (+1W HTF)',
                    },
                  ] as const
                ).map((consecOpt) => (
                  <button
                    key={consecOpt.id}
                    type="button"
                    title={consecOpt.title}
                    onClick={() => onAlertConsecutiveFilterChange(consecOpt.id)}
                    className={`inline-flex items-center gap-1 px-2.5 py-1 rounded text-xs font-medium whitespace-nowrap transition-colors ${
                      alertConsecutiveFilter === consecOpt.id
                        ? consecOpt.id === 'NONE'
                          ? 'bg-slate-700 text-white'
                          : 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <span>{consecOpt.label}</span>
                    {consecOpt.count !== null && (
                      <span className="font-mono-num text-[10px] opacity-75">
                        ({consecOpt.count})
                      </span>
                    )}
                  </button>
                ))}
              </div>

              <div className="inline-flex rounded-lg border border-slate-700 bg-[#090d14] p-0.5">
                {(
                  [
                    { id: 'barTime' as const, label: 'Time' },
                    { id: 'score' as const, label: 'Score' },
                    { id: 'timeframe' as const, label: 'TF' },
                    { id: 'ctfWt1' as const, label: 'WT' },
                    { id: 'ctfTsi' as const, label: 'TSI' },
                  ] as const
                ).map((sOpt) => (
                  <button
                    key={sOpt.id}
                    type="button"
                    onClick={() => toggleAlertSort(sOpt.id)}
                    className={`inline-flex items-center gap-1 px-2 py-1 rounded text-xs whitespace-nowrap ${
                      alertSortKey === sOpt.id
                        ? 'bg-sky-500/20 text-sky-300'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <span>{sOpt.label}</span>
                    {alertSortKey === sOpt.id && renderAlertSortIcon(sOpt.id)}
                  </button>
                ))}
              </div>

              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={alertSymbolSearch}
                  onChange={(e) => setAlertSymbolSearch(e.target.value)}
                  placeholder="Symbol..."
                  className="w-32 rounded-lg border border-slate-700 bg-[#090d14] pl-8 pr-2.5 py-1 text-xs text-slate-100 focus:outline-none focus:border-sky-500"
                />
              </div>

              <select
                value={alertLimit}
                onChange={(e) =>
                  onAlertLimitChange(Number(e.target.value) as 30 | 50 | 100)
                }
                aria-label="History Limit"
                className="rounded-lg border border-slate-700 bg-[#090d14] px-2.5 py-1 text-xs font-mono-num text-slate-100 focus:outline-none focus:border-sky-500"
              >
                <option value={30}>Last 30</option>
                <option value={50}>Last 50</option>
                <option value={100}>Last 100</option>
              </select>

              <button
                type="button"
                onClick={onRefreshAlerts}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-slate-700 bg-[#090d14] hover:border-sky-500/50 text-xs text-slate-200 whitespace-nowrap"
              >
                <RefreshCw className="w-3 h-3" />
                <span>Refresh</span>
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
            {renderParallelAlertsTable('Bullish Level Alerts', 'BULL', bullTop3Alerts)}
            {renderParallelAlertsTable('Bearish Level Alerts', 'BEAR', bearTop3Alerts)}
          </div>
        </div>
      ) : (
        <div className="space-y-5">
          {/* View Filter Bar for Simultaneously Calibrated Timeframes inside Segments 1–3 */}
          <div className="rounded-xl border border-slate-800 bg-[#0d131f] px-4 py-2.5 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <span className="text-[11px] uppercase tracking-wider text-slate-400">
                Inspect Timeframe:
              </span>
              <div className="inline-flex rounded-lg border border-slate-700 bg-[#090d14] p-0.5">
                {(
                  [
                    { id: '5m' as const, label: '5m + 1H' },
                    { id: '60m' as const, label: '1H + 1D' },
                    { id: '1D' as const, label: '1D + 1W' },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => onConfigChange({ ...config, timeframe: opt.id })}
                    className={`px-2.5 py-1 rounded text-xs font-medium whitespace-nowrap transition-colors ${
                      config.timeframe === opt.id
                        ? 'bg-sky-500/20 text-sky-300'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="font-mono-num text-[11px] text-slate-400">
              {activeResult
                ? `${activeResult.config.watchlist.toUpperCase()} · ${activeResult.daysCaptured}d · ${activeResult.symbolsEvaluated} symbols · Run ${activeResult.runId}`
                : 'Click Run 30d Calibration to calibrate 5M+1H, 1H+1D, and 1D+1W simultaneously'}
            </div>
          </div>

          {!activeResult ? (
            <div className="rounded-xl border border-slate-800 bg-[#0d131f] px-6 py-12 text-center space-y-3">
              <div className="text-sm font-semibold text-slate-200">
                No Calibration Run Stored Yet for Selected Configuration
              </div>
              <p className="text-xs text-slate-400 max-w-xl mx-auto">
                Click &ldquo;Run 30d Calibration&rdquo; above to capture the last 30 NSE sessions&apos; Top-20 performers across 5M+1H, 1H+1D, and 1D+1W simultaneously, validate them out-of-sample across the full watchlist, and populate Top-3 alerts &amp; screener setups.
              </p>
            </div>
          ) : segment === 'seg1' ? (
        /* =====================================================================
           SEGMENT 1: TOP-20 MOVERS PURE LEVEL DISCOVERY & HTF1 HEATMAPS
        ===================================================================== */
        <div className="space-y-5">
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-4">
              <div className="text-[11px] text-slate-400 uppercase tracking-wider">
                30d Top-20 Bull Samples
              </div>
              <div className="font-mono-num text-xl font-semibold text-emerald-400 mt-1">
                {activeResult.segment1Summary.top20BullSamples}
              </div>
              <div className="text-[11px] font-mono-num text-slate-400 mt-0.5">
                Avg Day +{activeResult.segment1Summary.avgBullDayPct.toFixed(2)}% · Peak +
                {activeResult.segment1Summary.avgBullPeakPct.toFixed(2)}%
              </div>
            </div>

            <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-4">
              <div className="text-[11px] text-slate-400 uppercase tracking-wider">
                30d Top-20 Bear Samples
              </div>
              <div className="font-mono-num text-xl font-semibold text-rose-400 mt-1">
                {activeResult.segment1Summary.top20BearSamples}
              </div>
              <div className="text-[11px] font-mono-num text-slate-400 mt-0.5">
                Avg Day {activeResult.segment1Summary.avgBearDayPct.toFixed(2)}% · Peak -
                {activeResult.segment1Summary.avgBearPeakPct.toFixed(2)}%
              </div>
            </div>

            <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-4">
              <div className="text-[11px] text-slate-400 uppercase tracking-wider">
                Launch Spread Expanding
              </div>
              <div className="font-mono-num text-xl font-semibold text-sky-300 mt-1">
                {activeResult.segment1Summary.bullExpandingLaunchPct.toFixed(0)}% /{' '}
                {activeResult.segment1Summary.bearExpandingLaunchPct.toFixed(0)}%
              </div>
              <div className="text-[11px] font-mono-num text-slate-400 mt-0.5">
                Bull vs Bear at Launch Bar
              </div>
            </div>

            <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-4">
              <div className="text-[11px] text-slate-400 uppercase tracking-wider">
                Launch WT–TSI Sync Gap
              </div>
              <div className="font-mono-num text-xl font-semibold text-slate-100 mt-1">
                {activeResult.segment1Summary.avgBullSyncGap.toFixed(1)}b /{' '}
                {activeResult.segment1Summary.avgBearSyncGap.toFixed(1)}b
              </div>
              <div className="text-[11px] font-mono-num text-slate-400 mt-0.5">
                Avg |WT bars - TSI bars|
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
            {renderHeatmapGrid(
              `Top-20 Bull Launch Heatmap (${
                activeResult.config.timeframe === '5m'
                  ? '1H'
                  : activeResult.config.timeframe === '60m'
                    ? '1D'
                    : '1W'
              } HTF1)`,
              'BULL',
              activeResult.segment1HeatmapBull
            )}
            {renderHeatmapGrid(
              `Top-20 Bear Launch Heatmap (${
                activeResult.config.timeframe === '5m'
                  ? '1H'
                  : activeResult.config.timeframe === '60m'
                    ? '1D'
                    : '1W'
              } HTF1)`,
              'BEAR',
              activeResult.segment1HeatmapBear
            )}
          </div>

          {/* Captured Top-20 Launch Fingerprints Sample */}
          <div className="rounded-xl border border-slate-800 bg-[#0d131f] overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-800 bg-[#0a0f18] flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-sm font-semibold text-slate-100">
                Recent 30-Day Top-20 Performer Checkpoints ({activeResult.daysCaptured} trading days)
              </h4>
              <div className="inline-flex rounded-lg border border-slate-700 bg-[#090d14] p-0.5">
                {(['launch', 'open', 'close'] as const).map((cp) => (
                  <button
                    key={cp}
                    type="button"
                    onClick={() => setCaptureCp(cp)}
                    className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium ${
                      captureCp === cp
                        ? 'bg-emerald-500/20 text-emerald-300'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <Clock className="w-3 h-3" />
                    <span>
                      {cp === 'launch' ? 'Launch' : cp === 'open' ? '09:15 Open' : '15:25 Close'}
                    </span>
                  </button>
                ))}
              </div>
            </div>

            <div className="overflow-x-auto max-h-[420px]">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-800/80 text-[11px] uppercase tracking-wider text-slate-400 bg-[#0b111b]">
                    <th className="px-3 py-2 font-medium">Date · Rank</th>
                    <th className="px-3 py-2 font-medium">Symbol</th>
                    <th className="px-3 py-2 font-medium text-right">Day / Peak %</th>
                    <th className="px-3 py-2 font-medium">CTF WT &amp; TSI</th>
                    <th className="px-3 py-2 font-medium">HTF1 WT &amp; TSI</th>
                    <th className="px-3 py-2 font-medium text-right">Spread · Sync</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70 text-xs font-mono-num">
                  {activeResult.segment1RecentCaptures.slice(0, 60).map((cap: Top20PerformerCapture) => {
                    const snap = (
                      activeResult.config.timeframe === '5m'
                        ? cap.checkpoints5m
                        : activeResult.config.timeframe === '60m'
                          ? cap.checkpoints60m
                          : cap.checkpoints1D
                    )?.[captureCp];
                    return (
                      <tr
                        key={`${cap.date}_${cap.symbol}_${cap.direction}`}
                        onClick={() => onOpenChart(cap.symbol, activeResult.config.timeframe, null)}
                        className="hover:bg-slate-800/35 cursor-pointer"
                      >
                        <td className="px-3 py-2 whitespace-nowrap text-slate-400">
                          {cap.date} · #{cap.rank}{' '}
                          <span
                            className={
                              cap.direction === 'BULL' ? 'text-emerald-400' : 'text-rose-400'
                            }
                          >
                            {cap.direction}
                          </span>
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap">
                          <span className="font-semibold text-slate-100 mr-1.5">{cap.symbol}</span>
                          <TvLink symbol={cap.symbol} compact />
                        </td>
                        <td className="px-3 py-2 text-right whitespace-nowrap">
                          <span
                            className={cap.dayReturnPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}
                          >
                            {fmtSigned(cap.dayReturnPct, 2)}%
                          </span>
                          <span className="text-slate-500"> · {cap.peakMovePct.toFixed(1)}%</span>
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap text-slate-200">
                          {snap
                            ? `WT ${fmtSigned(snap.wt1, 1)} (${snap.wtBars}b) · TSI ${fmtSigned(
                                snap.scaledTsi,
                                1
                              )} (${snap.tsiBars}b)`
                            : '—'}
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap text-slate-300">
                          {snap
                            ? `WT ${fmtSigned(snap.htfWt1, 1)} ${snap.htfWtRegime} · TSI ${fmtSigned(
                                snap.htfTsi,
                                1
                              )}`
                            : '—'}
                        </td>
                        <td className="px-3 py-2 text-right whitespace-nowrap text-slate-300">
                          {snap
                            ? `${snap.wtSpreadVelocity} · ${snap.wtTsiSyncGap}b`
                            : '—'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      ) : segment === 'seg2' ? (
        /* =====================================================================
           SEGMENT 2: FULL-UNIVERSE VALIDATED BACKTEST
        ===================================================================== */
        <div className="space-y-5">
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-4">
              <div className="text-[11px] text-slate-400 uppercase tracking-wider">
                Full-Universe OOS Win %
              </div>
              <div className="font-mono-num text-xl font-semibold text-emerald-400 mt-1">
                {activeResult.segment2Summary.oosWinRate.toFixed(1)}%
              </div>
              <div className="text-[11px] font-mono-num text-slate-400 mt-0.5">
                All Signals: {activeResult.segment2Summary.universeWinRate.toFixed(1)}% ({activeResult.totalSignalsTested})
              </div>
            </div>

            <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-4">
              <div className="text-[11px] text-slate-400 uppercase tracking-wider">
                Top-20 Mover Hit Rate %
              </div>
              <div className="font-mono-num text-xl font-semibold text-sky-300 mt-1">
                {activeResult.segment2Summary.top20HitRatePct.toFixed(1)}%
              </div>
              <div className="text-[11px] font-mono-num text-slate-400 mt-0.5">
                Ended in Day Top-20 Gainers/Losers
              </div>
            </div>

            <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-4">
              <div className="text-[11px] text-slate-400 uppercase tracking-wider">
                OOS Avg Move · MFE / MAE
              </div>
              <div
                className={`font-mono-num text-xl font-semibold mt-1 ${
                  activeResult.segment2Summary.oosAvgMovePct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                }`}
              >
                {fmtSigned(activeResult.segment2Summary.oosAvgMovePct, 2)}%
              </div>
              <div className="text-[11px] font-mono-num text-slate-400 mt-0.5">
                +{activeResult.segment2Summary.oosAvgMfePct.toFixed(2)}% /{' '}
                {activeResult.segment2Summary.oosAvgMaePct.toFixed(2)}%
              </div>
            </div>

            <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-4">
              <div className="text-[11px] text-slate-400 uppercase tracking-wider">
                OOS Profit Factor · Proven
              </div>
              <div className="font-mono-num text-xl font-semibold text-slate-100 mt-1">
                {activeResult.segment2Summary.oosProfitFactor.toFixed(2)}
              </div>
              <div className="text-[11px] font-mono-num text-slate-400 mt-0.5">
                {activeResult.segment2Summary.provenRulesCount} proven rules (N≥20, OOS≥6)
              </div>
            </div>
          </div>

          {/* Walk-Forward Equity Curve */}
          {eqSvg && (
            <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-4 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-slate-100">
                  Walk-Forward Cumulative Net Return Curve (6.5 bps/side deducted)
                </span>
                <div className="font-mono-num flex items-center gap-4 text-[11px]">
                  <span className="text-sky-400">― In-Sample (70%)</span>
                  <span className="text-emerald-400">― Out-of-Sample (30%)</span>
                  <span className="text-slate-400">Split: {activeResult.isSplitCutoffIst}</span>
                </div>
              </div>
              <svg viewBox={`0 0 ${eqSvg.w} ${eqSvg.h}`} className="w-full h-48 overflow-visible">
                <line
                  x1={16}
                  x2={eqSvg.w - 16}
                  y1={eqSvg.zeroY}
                  y2={eqSvg.zeroY}
                  stroke="#334155"
                  strokeDasharray="4 4"
                />
                <line
                  x1={eqSvg.splitX}
                  x2={eqSvg.splitX}
                  y1={12}
                  y2={eqSvg.h - 12}
                  stroke="#64748b"
                  strokeDasharray="3 3"
                />
                {eqSvg.isPath && (
                  <path d={eqSvg.isPath} fill="none" stroke="#38bdf8" strokeWidth={2} />
                )}
                {eqSvg.oosPath && (
                  <path d={eqSvg.oosPath} fill="none" stroke="#34d399" strokeWidth={2.2} />
                )}
              </svg>
            </div>
          )}

          {/* Top 20 Proven Bullish & Bearish Blueprints */}
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
            {renderBlueprintsTable(
              'Top 20 Proven Bullish Intraday Setups',
              'BULL',
              activeResult.top20BullBlueprints
            )}
            {renderBlueprintsTable(
              'Top 20 Proven Bearish Intraday Setups',
              'BEAR',
              activeResult.top20BearBlueprints
            )}
          </div>

          {/* Trade Audit Log */}
          <div className="rounded-xl border border-slate-800 bg-[#0d131f] overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-800 bg-[#0a0f18] flex flex-wrap items-center justify-between gap-3">
              <div className="text-sm font-semibold text-slate-100">
                Full-Universe Trade Audit Log ({filteredTrades.length} shown)
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <label className="inline-flex items-center gap-1.5 text-xs text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={tradeTop20Only}
                    onChange={(e) => setTradeTop20Only(e.target.checked)}
                    className="rounded border-slate-600 bg-slate-900 accent-sky-500"
                  />
                  <span>Top-20 Movers Only</span>
                </label>

                <div className="inline-flex rounded-lg border border-slate-700 bg-[#090d14] p-0.5">
                  {(['ALL', 'BULL', 'BEAR'] as const).map((d) => (
                    <button
                      key={d}
                      type="button"
                      onClick={() => setTradeDirFilter(d)}
                      className={`px-2 py-1 rounded text-xs ${
                        tradeDirFilter === d ? 'bg-slate-700 text-white' : 'text-slate-400'
                      }`}
                    >
                      {d}
                    </button>
                  ))}
                </div>

                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={symbolFilter}
                    onChange={(e) => setSymbolFilter(e.target.value)}
                    placeholder="Symbol..."
                    className="w-32 rounded-lg border border-slate-700 bg-[#090d14] pl-8 pr-2.5 py-1 text-xs text-slate-100"
                  />
                </div>
              </div>
            </div>

            <div className="overflow-x-auto max-h-[420px]">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-800/80 text-[11px] uppercase tracking-wider text-slate-400 bg-[#0b111b]">
                    <th className="px-3 py-2 font-medium">
                      <button
                        type="button"
                        onClick={() => toggleTradeSort('signalTime')}
                        className="inline-flex items-center gap-1"
                      >
                        <span>Signal (IST)</span>
                        {renderSortIcon('signalTime')}
                      </button>
                    </th>
                    <th className="px-3 py-2 font-medium">Symbol</th>
                    <th className="px-3 py-2 font-medium">Session · Split</th>
                    <th className="px-3 py-2 font-medium">Oscillators</th>
                    <th className="px-3 py-2 font-medium text-right">
                      <button
                        type="button"
                        onClick={() => toggleTradeSort('wtTsiSyncGap')}
                        className="inline-flex items-center gap-1 ml-auto"
                      >
                        <span>Spread · Sync</span>
                        {renderSortIcon('wtTsiSyncGap')}
                      </button>
                    </th>
                    <th className="px-3 py-2 font-medium text-right">
                      <button
                        type="button"
                        onClick={() => toggleTradeSort('netPct')}
                        className="inline-flex items-center gap-1 ml-auto"
                      >
                        <span>Net % · MFE</span>
                        {renderSortIcon('netPct')}
                      </button>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70 text-xs font-mono-num">
                  {filteredTrades.slice(0, 150).map((t: IntradayBacktestTrade) => (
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
                      className="hover:bg-slate-800/35 cursor-pointer"
                    >
                      <td className="px-3 py-2 whitespace-nowrap text-slate-300">
                        {t.signalTimeIst}
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        <span className="font-semibold text-slate-100 mr-1.5">{t.symbol}</span>
                        <TvLink symbol={t.symbol} compact />
                        {t.becameTop20 && (
                          <span className="ml-1.5 text-[10px] font-semibold text-amber-300">
                            TOP20
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        <span
                          className={
                            t.direction === 'BULL' ? 'text-emerald-400' : 'text-rose-400'
                          }
                        >
                          {t.direction}
                        </span>{' '}
                        · {t.sessionBucket} ·{' '}
                        <span className={t.split === 'OOS' ? 'text-sky-300' : 'text-slate-500'}>
                          {t.split}
                        </span>
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap text-slate-300">
                        WT {fmtSigned(t.ctfWt1, 1)} ({t.ctfWtBars}b) · TSI {fmtSigned(t.ctfTsi, 1)}{' '}
                        · HTF {fmtSigned(t.htfWt1, 1)}
                      </td>
                      <td className="px-3 py-2 text-right whitespace-nowrap text-slate-300">
                        {t.spreadVelocity} · {t.wtTsiSyncGap}b
                      </td>
                      <td className="px-3 py-2 text-right whitespace-nowrap">
                        <span className={t.netPct >= 0 ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                          {fmtSigned(t.netPct, 2)}%
                        </span>
                        <span className="text-slate-500"> · +{t.mfePct.toFixed(1)}%</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      ) : (
        /* =====================================================================
           SEGMENT 3: NEXT-DAY / CURRENT-SESSION FAVORABLE TOP 20 SCREENER
        ===================================================================== */
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
          {renderScreenerTable(
            'Top 20 Bullish Intraday Setups (Favorable)',
            'BULL',
            activeResult.segment3LiveBull
          )}
          {renderScreenerTable(
            'Top 20 Bearish Intraday Setups (Favorable)',
            'BEAR',
            activeResult.segment3LiveBear
          )}
        </div>
      )}
        </div>
      )}

      {/* Top 3 Most Suitable Entry Levels Banner (Relocated to Bottom) */}
      <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-800/80">
          <div>
            <h2 className="text-base font-display font-semibold text-slate-100">
              Top 3 Most Suitable Entry Levels
            </h2>
            <p className="text-xs text-slate-400 mt-0.5 font-mono-num">
              Highest-ranked proven setups across 5m, 1H &amp; 1D ({top3Levels?.watchlist?.toUpperCase() ?? config.watchlist.toUpperCase()} · N≥20, OOS≥6 prioritized · Strict HTF TSI aligned)
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Timeframe Toggle */}
            <div className="inline-flex rounded-lg border border-slate-700 bg-[#090d14] p-0.5">
              {(
                [
                  { id: 'ALL' as const, label: '5m + 1H + 1D' },
                  { id: '5m' as const, label: '5m' },
                  { id: '60m' as const, label: '1H' },
                  { id: '1D' as const, label: '1D' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setTop3BannerTf(opt.id)}
                  className={`px-2.5 py-1 rounded-md text-xs font-medium whitespace-nowrap transition-colors ${
                    top3BannerTf === opt.id
                      ? 'bg-sky-500/20 text-sky-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
          {renderTop3LevelColumn('Top 3 Most Suitable Bullish Levels', 'BULL', displayedTop3Bull)}
          {renderTop3LevelColumn('Top 3 Most Suitable Bearish Levels', 'BEAR', displayedTop3Bear)}
        </div>
      </div>
    </div>
  );
}
