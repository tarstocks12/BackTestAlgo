import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowDown,
  ArrowUp,
  Check,
  Copy,
  Download,
  ExternalLink,
  Flame,
  RefreshCw,
  RotateCcw,
  Search,
} from 'lucide-react';
import {
  FNO_WATCHLIST,
  NIFTY50_WATCHLIST,
  NIFTY500_WATCHLIST,
  PERSONAL_WATCHLIST_143,
} from '../watchlists';
import type {
  LayaAction,
  LayaXtsiDecision,
  UniverseFilter,
  WaveTrendDashboardPayload,
  WaveTrendSymbolRow,
  WaveTrendTimeframeSignal,
  XtsiFilterOption,
  XtsiTimeframe,
} from '../types/market';
import { readWaveTrendCache, writeWaveTrendCache } from '../services/firestoreCache';
import { formatINR, formatSignedPct, getTradingViewUrl } from '../utils/format';
import { SymbolLink } from './SymbolLink';
import { Top20IntradayLevelsSection } from '../../components/Top20IntradayLevelsSection';
import type { ScanTf } from '../../types/lab';

interface WaveTrendDashboardViewProps {
  watchlist: UniverseFilter;
  watchlistCounts?: Record<UniverseFilter, number>;
  allNseLoaded?: boolean;
  cloudUserId?: string | null;
  onWatchlistCountsChange?: (counts: Record<UniverseFilter, number>) => void;
  onAllNseLoadedChange?: (loaded: boolean) => void;
  onWatchlistChange: (wl: UniverseFilter) => void;
  onSelectSymbolForStrength: (symbol: string) => void;
  onOpenChartWithTf?: (symbol: string, tf: ScanTf) => void;
}

const WT_FILTER_OPTIONS: XtsiFilterOption[] = [
  'All',
  'Regime: Bull',
  'Regime: Bear',
  'Bull & OSC < -25',
  'Bull & OSC < -40',
  'Bull & OSC < 0',
  'Bear & OSC > 0',
  'Bull & OSC > 0 (P2)',
  'Bear & OSC < 0 (P2)',
];

const TIMEFRAMES: { tf: XtsiTimeframe; htf: string; label: string; tvInterval: '5' | '60' | 'D' }[] = [
  { tf: '5m', htf: '1H', label: '5m Chart · HTF 1H', tvInterval: '5' },
  { tf: '1H', htf: '1D', label: '1H Chart · HTF 1D', tvInterval: '60' },
  { tf: '1D', htf: '1W', label: '1D Chart · HTF 1W', tvInterval: 'D' },
];

type StrengthFilter =
  | 'All'
  | 'All Bull'
  | 'STRONG BULL'
  | 'BULL'
  | 'NEUTRAL'
  | 'BEAR'
  | 'STRONG BEAR'
  | 'All Bear';

type BarCountFilter = 'all' | 'fresh' | '3' | '5' | '10' | '25';

type LayaFilterOption =
  | 'All'
  | 'Actionable'
  | 'Longs'
  | 'Shorts'
  | 'HighConviction'
  | 'Abstain';

type SortField = 'minCtfBars' | 'wtStrength' | 'layaProb' | 'perChange' | 'symbol' | '5m' | '1H' | '1D';
type TfSortMode = 'bars' | 'oscillator';

function layaBadgeClass(action: LayaAction): string {
  switch (action) {
    case 'STRONG LONG':
      return 'bg-emerald-500/18 text-emerald-700 dark:text-emerald-300 border-emerald-500/40';
    case 'LONG':
      return 'bg-teal-500/12 text-teal-700 dark:text-teal-300 border-teal-500/30';
    case 'STRONG SHORT':
      return 'bg-rose-500/18 text-rose-700 dark:text-rose-300 border-rose-500/40';
    case 'SHORT':
      return 'bg-orange-500/12 text-orange-700 dark:text-orange-300 border-orange-500/30';
    case 'ABSTAIN':
    default:
      return 'bg-slate-500/10 text-slate-600 dark:text-slate-400 border-slate-500/25';
  }
}

function matchesWtFilter(sig: WaveTrendTimeframeSignal | undefined, filter: XtsiFilterOption): boolean {
  if (filter === 'All') return true;
  if (!sig || sig.unavailable) return false;
  const isStrictlyBull = sig.regime === 'BULL' && sig.isBull === true;
  const isStrictlyBear = sig.regime === 'BEAR' && sig.isBear === true;
  switch (filter) {
    case 'Regime: Bull':
      return isStrictlyBull;
    case 'Regime: Bear':
      return isStrictlyBear;
    case 'Bull & OSC < -25':
      return isStrictlyBull && sig.wt1 < -25;
    case 'Bull & OSC < -40':
      return isStrictlyBull && sig.wt1 < -40;
    case 'Bull & OSC < 0':
      return isStrictlyBull && sig.wt1 < 0;
    case 'Bear & OSC > 0':
      return isStrictlyBear && sig.wt1 > 0;
    case 'Bull & OSC > 0 (P2)':
      return isStrictlyBull && sig.wt1 > 0;
    case 'Bear & OSC < 0 (P2)':
      return isStrictlyBear && sig.wt1 < 0;
    default:
      return true;
  }
}

function strengthBadgeClass(label: WaveTrendSymbolRow['wtStrengthLabel']): string {
  switch (label) {
    case 'STRONG BULL':
      return 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/35';
    case 'BULL':
      return 'bg-teal-500/12 text-teal-700 dark:text-teal-300 border-teal-500/30';
    case 'BEAR':
      return 'bg-orange-500/12 text-orange-700 dark:text-orange-300 border-orange-500/30';
    case 'STRONG BEAR':
      return 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/35';
    default:
      return 'bg-slate-500/10 text-slate-600 dark:text-slate-300 border-slate-500/25';
  }
}

export function WaveTrendDashboardView({
  watchlist,
  watchlistCounts,
  allNseLoaded,
  cloudUserId,
  onWatchlistCountsChange,
  onAllNseLoadedChange,
  onWatchlistChange,
  onSelectSymbolForStrength,
  onOpenChartWithTf,
}: WaveTrendDashboardViewProps) {
  const [payload, setPayload] = useState<WaveTrendDashboardPayload | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef<number>(0);
  const lastCachedCountsRef = useRef<Record<string, { count: number; done: boolean }>>({});
  const cloudUserIdRef = useRef<string | null>(cloudUserId ?? null);
  cloudUserIdRef.current = cloudUserId ?? null;

  // View Mode: HTF WaveTrend (exact X TSI replica) vs Current TF WaveTrend (NSE_Screener WtDashboard)
  const [viewMode, setViewMode] = useState<'htf' | 'ctf'>('htf');

  // Exact D4 Filters (9 Dropdown Options per Timeframe)
  const [tfFilters, setTfFilters] = useState<Record<XtsiTimeframe, XtsiFilterOption>>({
    '5m': 'All',
    '1H': 'All',
    '1D': 'All',
  });
  const [strengthFilter, setStrengthFilter] = useState<StrengthFilter>('All');
  const [layaFilter, setLayaFilter] = useState<LayaFilterOption>('All');
  const [freshOnly, setFreshOnly] = useState<boolean>(false);
  const [barFilter, setBarFilter] = useState<BarCountFilter>('all');
  const [barFilterTf, setBarFilterTf] = useState<'any' | XtsiTimeframe>('any');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [sortField, setSortField] = useState<SortField>('minCtfBars');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [tfSortMode, setTfSortMode] = useState<TfSortMode>('bars');
  const [copiedSheets, setCopiedSheets] = useState<boolean>(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const fetchWaveTrend = useCallback(
    async (force = false) => {
      const seq = ++requestSeqRef.current;
      if (force) setRefreshing(true);
      try {
        const res = await fetch(
          `/api/wavetrend?watchlist=${encodeURIComponent(watchlist)}${force ? '&refresh=1' : ''}`
        );
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.error || `HTTP ${res.status}`);
        }
        const data: WaveTrendDashboardPayload = await res.json();
        if (seq !== requestSeqRef.current) return;
        if (data.watchlistCounts && onWatchlistCountsChange) {
          onWatchlistCountsChange(data.watchlistCounts);
        }
        if (typeof data.allNseLoaded === 'boolean' && onAllNseLoadedChange) {
          onAllNseLoadedChange(data.allNseLoaded);
        }
        setPayload((prev) => {
          if (prev && prev.watchlist === data.watchlist && data.rows.length === 0 && prev.rows.length > 0) {
            return prev;
          }
          return data;
        });
        // Persist live scan progress asynchronously to Firestore cache when signed in
        const uid = cloudUserIdRef.current;
        if (uid && data.rows.length > 0) {
          const prevSaved = lastCachedCountsRef.current[data.watchlist];
          const isComplete = !data.scanning;
          const meaningfulProgress =
            !prevSaved ||
            data.scannedCount - prevSaved.count >= 60 ||
            (isComplete && (!prevSaved.done || prevSaved.count !== data.scannedCount));
          if (meaningfulProgress) {
            lastCachedCountsRef.current[data.watchlist] = {
              count: data.scannedCount,
              done: isComplete,
            };
            void writeWaveTrendCache(uid, data);
          }
        }
        setError(null);
      } catch (err: any) {
        if (seq !== requestSeqRef.current) return;
        setError(err?.message || 'Unable to load WaveTrend scan.');
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [watchlist, onWatchlistCountsChange, onAllNseLoadedChange]
  );

  // Stale-while-revalidate: hydrate Firestore cache immediately on watchlist change while live scan runs
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const uid = cloudUserIdRef.current;
    if (uid) {
      void readWaveTrendCache(uid, watchlist).then((cached) => {
        if (cancelled || !cached || cached.rows.length === 0) return;
        setPayload((prev) => {
          if (prev && prev.watchlist === watchlist && prev.rows.length > 0) return prev;
          return cached;
        });
        setLoading(false);
      });
    }
    fetchWaveTrend(false);
    return () => {
      cancelled = true;
    };
  }, [fetchWaveTrend, watchlist, cloudUserId]);

  // Progressive background poll while scanning remaining watchlist symbols
  useEffect(() => {
    if (!payload || payload.watchlist !== watchlist || !payload.scanning) return;
    const timer = setTimeout(() => {
      fetchWaveTrend(false);
    }, 2000);
    return () => clearTimeout(timer);
  }, [payload, watchlist, fetchWaveTrend]);

  const handleSort = (field: SortField) => {
    if (sortField === field) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(field);
      setSortDir(field === 'minCtfBars' || field === 'symbol' || tfSortMode === 'bars' ? 'asc' : 'desc');
    }
  };

  const resetAllFilters = () => {
    setTfFilters({ '5m': 'All', '1H': 'All', '1D': 'All' });
    setStrengthFilter('All');
    setLayaFilter('All');
    setFreshOnly(false);
    setBarFilter('all');
    setBarFilterTf('any');
    setSearchQuery('');
  };

  const activePayload = payload?.watchlist === watchlist ? payload : null;
  const rawRows = activePayload?.rows || [];

  const resolvedCounts: Record<UniverseFilter, number> = activePayload?.watchlistCounts ??
    watchlistCounts ?? {
      all: NIFTY500_WATCHLIST.length,
      personal: PERSONAL_WATCHLIST_143.length,
      fno: FNO_WATCHLIST.length,
      nifty50: NIFTY50_WATCHLIST.length,
      nifty500: NIFTY500_WATCHLIST.length,
    };

  const rows = useMemo<WaveTrendSymbolRow[]>(() => {
    if (viewMode === 'htf') return rawRows;
    return rawRows.map((row) => ({
      ...row,
      wtStrength: row.ctfWtStrength ?? row.wtStrength,
      wtStrengthLabel: row.ctfWtStrengthLabel ?? row.wtStrengthLabel,
      hasFreshWt: row.ctfHasFreshWt ?? row.hasFreshWt,
      minCtfBars: row.ctfMinBars ?? row.minCtfBars,
      laya: row.ctfLaya ?? row.laya,
      timeframes: row.ctfTimeframes ?? row.timeframes,
    }));
  }, [rawRows, viewMode]);

  const activeFilteredTfs = useMemo(
    () => (['5m', '1H', '1D'] as XtsiTimeframe[]).filter((tf) => tfFilters[tf] !== 'All'),
    [tfFilters]
  );

  const getEffectiveMinBars = useCallback(
    (row: WaveTrendSymbolRow): number => {
      if (activeFilteredTfs.length === 0) return row.minCtfBars;
      const bars = activeFilteredTfs
        .map((tf) => row.timeframes[tf])
        .filter((s) => s && !s.unavailable && s.ctfBarsSinceCross > 0)
        .map((s) => s.ctfBarsSinceCross);
      return bars.length > 0 ? Math.min(...bars) : 999;
    },
    [activeFilteredTfs]
  );

  const getEffectiveHasFresh = useCallback(
    (row: WaveTrendSymbolRow): boolean => {
      if (activeFilteredTfs.length === 0) return row.hasFreshWt;
      return activeFilteredTfs.some((tf) => {
        const s = row.timeframes[tf];
        return Boolean(s && !s.unavailable && s.freshCross);
      });
    },
    [activeFilteredTfs]
  );

  const filteredRows = useMemo(() => {
    const q = searchQuery.trim().toUpperCase();
    return rows
      .filter((row) => {
        if (
          q &&
          !row.symbol.toUpperCase().includes(q) &&
          !(row.tvSymbol || '').toUpperCase().includes(q) &&
          !row.name.toUpperCase().includes(q)
        ) {
          return false;
        }
        // Strength filter
        if (strengthFilter !== 'All') {
          if (strengthFilter === 'All Bull') {
            if (row.wtStrengthLabel !== 'STRONG BULL' && row.wtStrengthLabel !== 'BULL') return false;
          } else if (strengthFilter === 'All Bear') {
            if (row.wtStrengthLabel !== 'STRONG BEAR' && row.wtStrengthLabel !== 'BEAR') return false;
          } else if (row.wtStrengthLabel !== strengthFilter) {
            return false;
          }
        }
        // Laya calibrated decision filter
        if (layaFilter !== 'All') {
          const laya = row.laya;
          if (!laya) return false;
          if (layaFilter === 'Actionable' && laya.abstained) return false;
          if (layaFilter === 'Longs' && laya.direction !== 'BULL') return false;
          if (layaFilter === 'Shorts' && laya.direction !== 'BEAR') return false;
          if (
            layaFilter === 'HighConviction' &&
            (laya.abstained || (laya.conviction !== 'High' && laya.conviction !== 'Institutional'))
          ) {
            return false;
          }
          if (layaFilter === 'Abstain' && !laya.abstained) return false;
        }
        // Strict individual timeframe dropdown filters (ONLY matching regime/condition passes)
        for (const tf of ['5m', '1H', '1D'] as XtsiTimeframe[]) {
          if (!matchesWtFilter(row.timeframes[tf], tfFilters[tf])) {
            return false;
          }
        }
        // Universal Fresh tab: strictly show fresh WaveTrend breakouts across all timeframes (or active filtered TFs)
        if (freshOnly) {
          const freshTfs: XtsiTimeframe[] =
            activeFilteredTfs.length > 0 ? activeFilteredTfs : ['5m', '1H', '1D'];
          const hasFresh = freshTfs.some((tf) => {
            const s = row.timeframes[tf];
            return Boolean(s && !s.unavailable && s.freshCross);
          });
          if (!hasFresh) return false;
        }
        // Bar count filter after WT cross (scoped to actively filtered TFs when barFilterTf === 'any')
        if (barFilter !== 'all') {
          const tfsToCheck: XtsiTimeframe[] =
            barFilterTf === 'any'
              ? activeFilteredTfs.length > 0
                ? activeFilteredTfs
                : ['5m', '1H', '1D']
              : [barFilterTf];
          const ok = tfsToCheck.some((tf) => {
            const s = row.timeframes[tf];
            if (!s || s.unavailable || s.ctfBarsSinceCross <= 0) return false;
            if (barFilter === 'fresh') return s.freshCross;
            return s.ctfBarsSinceCross <= Number(barFilter);
          });
          if (!ok) return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (sortField === 'symbol') {
          return sortDir === 'asc'
            ? a.symbol.localeCompare(b.symbol)
            : b.symbol.localeCompare(a.symbol);
        }
        if (sortField === 'wtStrength') {
          return sortDir === 'asc' ? a.wtStrength - b.wtStrength : b.wtStrength - a.wtStrength;
        }
        if (sortField === 'layaProb') {
          const la = a.laya?.abstained ? -1 : a.laya?.followThroughProb ?? 0;
          const lb = b.laya?.abstained ? -1 : b.laya?.followThroughProb ?? 0;
          return sortDir === 'asc' ? la - lb : lb - la;
        }
        if (sortField === 'perChange') {
          return sortDir === 'asc' ? a.perChange - b.perChange : b.perChange - a.perChange;
        }
        if (sortField === 'minCtfBars') {
          const ba = getEffectiveMinBars(a);
          const bb = getEffectiveMinBars(b);
          return sortDir === 'asc' ? ba - bb : bb - ba;
        }
        // Timeframe column sort (by bar count or oscillator value)
        const sA = a.timeframes[sortField];
        const sB = b.timeframes[sortField];
        if (tfSortMode === 'oscillator') {
          const va = sA?.unavailable ? -999 : sA.wt1;
          const vb = sB?.unavailable ? -999 : sB.wt1;
          return sortDir === 'asc' ? va - vb : vb - va;
        }
        const ba = sA?.unavailable || sA.ctfBarsSinceCross <= 0 ? 9999 : sA.ctfBarsSinceCross;
        const bb = sB?.unavailable || sB.ctfBarsSinceCross <= 0 ? 9999 : sB.ctfBarsSinceCross;
        return sortDir === 'asc' ? ba - bb : bb - ba;
      });
  }, [
    rows,
    searchQuery,
    strengthFilter,
    layaFilter,
    tfFilters,
    activeFilteredTfs,
    freshOnly,
    barFilter,
    barFilterTf,
    sortField,
    sortDir,
    tfSortMode,
    getEffectiveMinBars,
  ]);

  const freshBreakoutCount = useMemo(() => {
    const tfs: XtsiTimeframe[] = activeFilteredTfs.length > 0 ? activeFilteredTfs : ['5m', '1H', '1D'];
    return rows.filter((row) => {
      for (const tf of ['5m', '1H', '1D'] as XtsiTimeframe[]) {
        if (!matchesWtFilter(row.timeframes[tf], tfFilters[tf])) return false;
      }
      return tfs.some((tf) => {
        const s = row.timeframes[tf];
        return Boolean(s && !s.unavailable && s.freshCross);
      });
    }).length;
  }, [rows, activeFilteredTfs, tfFilters]);

  const hasActiveFilter =
    freshOnly ||
    tfFilters['5m'] !== 'All' ||
    tfFilters['1H'] !== 'All' ||
    tfFilters['1D'] !== 'All' ||
    strengthFilter !== 'All' ||
    layaFilter !== 'All' ||
    barFilter !== 'all' ||
    searchQuery.trim().length > 0;

  const statTf: XtsiTimeframe = activeFilteredTfs.length === 1 ? activeFilteredTfs[0] : '1H';
  const statHtf = statTf === '5m' ? '1H' : statTf === '1H' ? '1D' : '1W';

  const stats = useMemo(() => {
    const sourceRows = hasActiveFilter ? filteredRows : rows;
    const tfsForOsc: XtsiTimeframe[] = activeFilteredTfs.length > 0 ? activeFilteredTfs : ['5m', '1H', '1D'];
    let freshCount = 0;
    let bullStatTf = 0;
    let bearStatTf = 0;
    let deepBullOversold = 0;
    let bearOverbought = 0;
    let layaActionable = 0;

    for (const r of sourceRows) {
      if (getEffectiveHasFresh(r)) freshCount++;
      if (r.laya && !r.laya.abstained) layaActionable++;
      const sStat = r.timeframes[statTf];
      if (sStat && !sStat.unavailable && sStat.regime === 'BULL' && sStat.isBull) bullStatTf++;
      if (sStat && !sStat.unavailable && sStat.regime === 'BEAR' && sStat.isBear) bearStatTf++;
      if (
        tfsForOsc.some((tf) => {
          const s = r.timeframes[tf];
          return s && !s.unavailable && s.regime === 'BULL' && s.isBull && s.wt1 < -25;
        })
      ) {
        deepBullOversold++;
      }
      if (
        tfsForOsc.some((tf) => {
          const s = r.timeframes[tf];
          return s && !s.unavailable && s.regime === 'BEAR' && s.isBear && s.wt1 > 0;
        })
      ) {
        bearOverbought++;
      }
    }
    return { freshCount, bullStatTf, bearStatTf, deepBullOversold, bearOverbought, layaActionable };
  }, [rows, filteredRows, hasActiveFilter, activeFilteredTfs, statTf, getEffectiveHasFresh]);

  const buildExportTable = () => {
    const headers = [
      'Symbol',
      'LTP',
      '1D %',
      'WT Strength',
      'Laya Decision',
      'Laya FT %',
      'Laya Trap %',
      'Laya Regime',
      '5m_HTF1H_Regime',
      '5m_Bars',
      '5m_Cross_IST',
      '1H_HTF_Bars',
      '5m_HTF1H_WT1',
      '5m_HTF1H_WT2',
      '1H_HTF1D_Regime',
      '1H_Bars',
      '1H_Cross_IST',
      '1D_HTF_Bars',
      '1H_HTF1D_WT1',
      '1H_HTF1D_WT2',
      '1D_HTF1W_Regime',
      '1D_Bars',
      '1D_Cross_IST',
      '1W_HTF_Bars',
      '1D_HTF1W_WT1',
      '1D_HTF1W_WT2',
      'TradingViewURL',
    ];
    const dataRows = filteredRows.map((r) => [
      r.symbol,
      r.ltp,
      r.perChange,
      `${r.wtStrength} (${r.wtStrengthLabel})`,
      r.laya?.action || 'ABSTAIN',
      r.laya?.followThroughProb ?? 0,
      r.laya?.trapRisk ?? 0,
      r.laya?.regime || 'Chop / Abstain',
      r.timeframes['5m'].regime,
      r.timeframes['5m'].ctfBarsSinceCross,
      r.timeframes['5m'].crossDateIst || '',
      r.timeframes['5m'].htfBarsSinceCross,
      r.timeframes['5m'].wt1,
      r.timeframes['5m'].wt2,
      r.timeframes['1H'].regime,
      r.timeframes['1H'].ctfBarsSinceCross,
      r.timeframes['1H'].crossDateIst || '',
      r.timeframes['1H'].htfBarsSinceCross,
      r.timeframes['1H'].wt1,
      r.timeframes['1H'].wt2,
      r.timeframes['1D'].regime,
      r.timeframes['1D'].ctfBarsSinceCross,
      r.timeframes['1D'].crossDateIst || '',
      r.timeframes['1D'].htfBarsSinceCross,
      r.timeframes['1D'].wt1,
      r.timeframes['1D'].wt2,
      getTradingViewUrl(r.tvSymbol || r.symbol),
    ]);
    return { headers, dataRows };
  };

  const handleExportCsv = () => {
    const { headers, dataRows } = buildExportTable();
    const csv = [headers.join(','), ...dataRows.map((x) => x.join(','))].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `niftypulse-wavetrend-${watchlist}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleCopyGoogleSheets = async () => {
    const { headers, dataRows } = buildExportTable();
    const sanitizeCell = (v: unknown) =>
      String(v ?? '')
        .replace(/[\t\r\n]+/g, ' ')
        .trim();
    const tsv = [
      headers.map(sanitizeCell).join('\t'),
      ...dataRows.map((row) => row.map(sanitizeCell).join('\t')),
    ].join('\n');

    let copied = false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(tsv);
        copied = true;
      }
    } catch {
      copied = false;
    }

    if (!copied) {
      const textarea = document.createElement('textarea');
      textarea.value = tsv;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      textarea.style.pointerEvents = 'none';
      document.body.appendChild(textarea);
      textarea.select();
      try {
        copied = document.execCommand('copy');
      } catch {
        copied = false;
      } finally {
        document.body.removeChild(textarea);
      }
    }

    if (copied) {
      setCopiedSheets(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedSheets(false);
        copyTimerRef.current = null;
      }, 2200);
    }
  };

  const SortIcon = ({ f }: { f: SortField }) => {
    if (sortField !== f) return null;
    return sortDir === 'asc' ? (
      <ArrowUp className="w-3 h-3 inline ml-0.5" />
    ) : (
      <ArrowDown className="w-3 h-3 inline ml-0.5" />
    );
  };

  return (
    <div className="space-y-5">
      {/* Header & Watchlist Switcher */}
      <div className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-lg p-4 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <Activity className="w-4 h-4 text-sky-500 shrink-0" />
              <h1 className="font-display text-base font-bold text-slate-900 dark:text-white">
                WaveTrend Scanner — HTF WaveTrend Cross Dashboard (2x TSI WaveTrend Pine v6)
              </h1>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Exact Pine Script sync: WT(7, 18, EMA · SMA 4 Signal) with HHTF 2x/SYNC/H-UP alignment ·{' '}
              <span className="font-mono text-slate-700 dark:text-slate-300">5m → HTF 1H</span> ·{' '}
              <span className="font-mono text-slate-700 dark:text-slate-300">1H → HTF 1D</span> ·{' '}
              <span className="font-mono text-slate-700 dark:text-slate-300">1D → HTF 1W</span>
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* View Mode Switcher: HTF WaveTrend (X TSI Replica) vs Current TF (NSE_Screener WtDashboard) */}
            <div className="flex items-center gap-0.5 p-0.5 bg-slate-100 dark:bg-slate-800 rounded-md">
              {(
                [
                  ['htf', 'HTF WT'],
                  ['ctf', 'Current TF'],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setViewMode(mode)}
                  className={`px-2.5 py-1.5 text-xs font-medium rounded-xs transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    viewMode === mode
                      ? 'bg-sky-600 text-white shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {/* Watchlist Selector with exact symbol counts (All NSE last & lazy on click) */}
            <div className="flex items-center gap-0.5 p-0.5 bg-slate-100 dark:bg-slate-800 rounded-md overflow-x-auto max-w-full">
              {(
                [
                  ['personal', 'Personal'],
                  ['fno', 'Nifty F&O'],
                  ['nifty50', 'Nifty 50'],
                  ['nifty500', 'Nifty 500'],
                  ['all', 'All NSE'],
                ] as const
              ).map(([id, label]) => {
                const isAllReady = Boolean(activePayload?.allNseLoaded || allNseLoaded);
                const showCount = id !== 'all' || isAllReady;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => onWatchlistChange(id)}
                    title={
                      id === 'all' && !isAllReady
                        ? 'Click to load & scan full All NSE universe on demand'
                        : undefined
                    }
                    className={`px-2.5 py-1.5 text-xs font-medium rounded-xs transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      watchlist === id
                        ? 'bg-white dark:bg-[#111827] text-slate-900 dark:text-white shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                    }`}
                  >
                    {label}
                    {showCount ? (
                      <>
                        {' '}
                        <span className="font-mono text-[11px] opacity-75">
                          ({resolvedCounts[id]})
                        </span>
                      </>
                    ) : null}
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={() => fetchWaveTrend(true)}
              disabled={refreshing}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              Rescan WT
            </button>
          </div>
        </div>

        {/* Scan Progress Strip */}
        {activePayload && (
          <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-slate-100 dark:border-slate-800 text-xs">
            <div className="flex flex-wrap items-center gap-4 font-mono tabular-nums">
              <span className="text-slate-600 dark:text-slate-300">
                Scanned <strong className="text-slate-900 dark:text-white">{activePayload.scannedCount}</strong> / {activePayload.totalSymbols}
              </span>
              <span className="text-amber-600 dark:text-amber-400">
                Fresh WT: <strong>{stats.freshCount}</strong>
              </span>
              <span className="text-emerald-600 dark:text-emerald-400">
                {viewMode === 'htf' ? `${statTf}→${statHtf} Bull` : `${statTf} Bull`}: <strong>{stats.bullStatTf}</strong>
              </span>
              <span className="text-rose-600 dark:text-rose-400">
                {viewMode === 'htf' ? `${statTf}→${statHtf} Bear` : `${statTf} Bear`}: <strong>{stats.bearStatTf}</strong>
              </span>
              <span className="text-sky-600 dark:text-sky-400">
                Bull &amp; OSC &lt; -25: <strong>{stats.deepBullOversold}</strong>
              </span>
              <span className="text-orange-600 dark:text-orange-400">
                Bear &amp; OSC &gt; 0: <strong>{stats.bearOverbought}</strong>
              </span>
              <span className="text-indigo-600 dark:text-indigo-400">
                Laya Actionable: <strong>{stats.layaActionable}</strong>
              </span>
            </div>

            {activePayload.scanning && (
              <div className="flex items-center gap-2 text-xs text-emerald-600 dark:text-emerald-400 font-mono">
                <div className="w-24 h-1.5 bg-slate-200 dark:bg-slate-800 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-emerald-500 transition-all duration-300"
                    style={{
                      width: `${Math.min(100, Math.round((activePayload.scannedCount / Math.max(1, activePayload.totalSymbols)) * 100))}%`,
                    }}
                  />
                </div>
                <span>Syncing candles...</span>
              </div>
            )}
          </div>
        )}
      </div>

      {/* WaveTrend Filter Bar (Universal Fresh Breakouts Tab + Exact 9 Dropdown Options per Timeframe) */}
      <div className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-lg p-4 space-y-3">
        {/* Universal Quick Filter Tabs: All Signals vs Fresh Breakouts across all timeframes */}
        <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-slate-100 dark:border-slate-800">
          <div className="flex items-center gap-1 p-0.5 bg-slate-100 dark:bg-slate-800 rounded-md">
            <button
              type="button"
              onClick={() => setFreshOnly(false)}
              className={`px-3 py-1.5 text-xs font-medium rounded-xs transition-colors whitespace-nowrap cursor-pointer ${
                !freshOnly
                  ? 'bg-white dark:bg-[#111827] text-slate-900 dark:text-white shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              All Signals{' '}
              <span className="font-mono text-[11px] opacity-75">({rows.length})</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setFreshOnly(true);
                setSortField('minCtfBars');
                setSortDir('asc');
              }}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-xs transition-colors whitespace-nowrap cursor-pointer ${
                freshOnly
                  ? 'bg-amber-500 text-slate-950 shadow-xs'
                  : 'text-amber-700 dark:text-amber-400 hover:bg-amber-500/10'
              }`}
            >
              <Flame className="w-3.5 h-3.5" />
              <span>Fresh</span>
              <span
                className={`font-mono text-[11px] ${
                  freshOnly ? 'text-slate-950/80' : 'opacity-80'
                }`}
              >
                ({freshBreakoutCount})
              </span>
            </button>
          </div>

          {freshOnly && (
            <span className="text-[11px] font-mono text-amber-600 dark:text-amber-400">
              Showing fresh WaveTrend breakouts across 5m, 1H &amp; 1D timeframes
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3">
          {/* 3 Per-Timeframe Dropdowns */}
          {TIMEFRAMES.map(({ tf, htf }) => (
            <div key={tf} className="space-y-1">
              <label
                htmlFor={`wt-filter-${tf}`}
                className="block text-[11px] font-medium text-slate-500 dark:text-slate-400"
              >
                {viewMode === 'htf' ? `${tf} Filter (HTF: ${htf} WT)` : `${tf} Filter (${tf} WT)`}
              </label>
              <select
                id={`wt-filter-${tf}`}
                value={tfFilters[tf]}
                onChange={(e) =>
                  setTfFilters((prev) => ({
                    ...prev,
                    [tf]: e.target.value as XtsiFilterOption,
                  }))
                }
                className={`w-full px-2.5 py-1.5 text-xs rounded-md border bg-slate-50 dark:bg-slate-900 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500 cursor-pointer ${
                  tfFilters[tf] !== 'All'
                    ? 'border-emerald-500 dark:border-emerald-500 font-semibold'
                    : 'border-slate-200 dark:border-slate-700'
                }`}
              >
                {WT_FILTER_OPTIONS.map((opt) => (
                  <option key={opt} value={opt}>
                    {opt}
                  </option>
                ))}
              </select>
            </div>
          ))}

          {/* Bar Count After WT Cross Filter */}
          <div className="space-y-1">
            <label
              htmlFor="wt-bar-filter"
              className="block text-[11px] font-medium text-slate-500 dark:text-slate-400"
            >
              Bars After WT Cross
            </label>
            <div className="flex gap-1.5">
              <select
                id="wt-bar-filter"
                value={barFilter}
                onChange={(e) => setBarFilter(e.target.value as BarCountFilter)}
                className={`flex-1 px-2 py-1.5 text-xs rounded-md border bg-slate-50 dark:bg-slate-900 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500 cursor-pointer ${
                  barFilter !== 'all'
                    ? 'border-amber-500 font-semibold'
                    : 'border-slate-200 dark:border-slate-700'
                }`}
              >
                <option value="all">All Bars</option>
                <option value="fresh">Fresh Cross (Current HTF Bar)</option>
                <option value="3">≤ 3 CTF Bars</option>
                <option value="5">≤ 5 CTF Bars</option>
                <option value="10">≤ 10 CTF Bars</option>
                <option value="25">≤ 25 CTF Bars</option>
              </select>
              <select
                aria-label="Bar count timeframe scope"
                value={barFilterTf}
                onChange={(e) => setBarFilterTf(e.target.value as 'any' | XtsiTimeframe)}
                className="w-14 px-1 py-1.5 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-900 dark:text-slate-100 cursor-pointer"
              >
                <option value="any">Any</option>
                <option value="5m">5m</option>
                <option value="1H">1H</option>
                <option value="1D">1D</option>
              </select>
            </div>
          </div>

          {/* WT Composite Strength Filter */}
          <div className="space-y-1">
            <label
              htmlFor="wt-strength-filter"
              className="block text-[11px] font-medium text-slate-500 dark:text-slate-400"
            >
              WT Composite Strength
            </label>
            <select
              id="wt-strength-filter"
              value={strengthFilter}
              onChange={(e) => setStrengthFilter(e.target.value as StrengthFilter)}
              className={`w-full px-2.5 py-1.5 text-xs rounded-md border bg-slate-50 dark:bg-slate-900 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500 cursor-pointer ${
                strengthFilter !== 'All'
                  ? 'border-emerald-500 font-semibold'
                  : 'border-slate-200 dark:border-slate-700'
              }`}
            >
              <option value="All">All Regimes</option>
              <option value="All Bull">All Bull (Strong + Bull)</option>
              <option value="STRONG BULL">STRONG BULL</option>
              <option value="BULL">BULL</option>
              <option value="NEUTRAL">NEUTRAL</option>
              <option value="BEAR">BEAR</option>
              <option value="STRONG BEAR">STRONG BEAR</option>
              <option value="All Bear">All Bear (Strong + Bear)</option>
            </select>
          </div>

          {/* Laya Calibrated Decision Filter */}
          <div className="space-y-1">
            <label
              htmlFor="wt-laya-filter"
              className="block text-[11px] font-medium text-slate-500 dark:text-slate-400"
            >
              Laya Decision Gate
            </label>
            <select
              id="wt-laya-filter"
              value={layaFilter}
              onChange={(e) => setLayaFilter(e.target.value as LayaFilterOption)}
              className={`w-full px-2.5 py-1.5 text-xs rounded-md border bg-slate-50 dark:bg-slate-900 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500 cursor-pointer ${
                layaFilter !== 'All'
                  ? 'border-indigo-500 font-semibold'
                  : 'border-slate-200 dark:border-slate-700'
              }`}
            >
              <option value="All">All Decisions</option>
              <option value="Actionable">Actionable (No Abstain)</option>
              <option value="Longs">Long Signals</option>
              <option value="Shorts">Short Signals</option>
              <option value="HighConviction">High / Institutional</option>
              <option value="Abstain">Abstain / Chop Only</option>
            </select>
          </div>
        </div>

        {/* Secondary Toolbar: Search, TF Column Sort Mode, Reset, CSV */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100 dark:border-slate-800">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter symbol..."
                className="pl-8 pr-3 py-1.5 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-500 w-44"
              />
            </div>

            <div className="flex items-center gap-1 p-0.5 bg-slate-100 dark:bg-slate-800 rounded-md text-xs">
              <span className="px-2 text-[11px] text-slate-500 dark:text-slate-400">TF Sort:</span>
              <button
                type="button"
                onClick={() => setTfSortMode('bars')}
                className={`px-2 py-1 rounded-xs cursor-pointer ${
                  tfSortMode === 'bars'
                    ? 'bg-white dark:bg-[#111827] text-slate-900 dark:text-white font-medium'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                Bar Count
              </button>
              <button
                type="button"
                onClick={() => setTfSortMode('oscillator')}
                className={`px-2 py-1 rounded-xs cursor-pointer ${
                  tfSortMode === 'oscillator'
                    ? 'bg-white dark:bg-[#111827] text-slate-900 dark:text-white font-medium'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                OSC Level
              </button>
            </div>

            {hasActiveFilter && (
              <button
                type="button"
                onClick={resetAllFilters}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-md text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Reset Filters
              </button>
            )}
          </div>

          <div className="flex items-center gap-2 text-xs">
            <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400 mr-1">
              Showing <strong className="text-slate-900 dark:text-white">{filteredRows.length}</strong> of {rows.length} symbols
            </span>
            <button
              type="button"
              onClick={handleExportCsv}
              disabled={filteredRows.length === 0}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" />
              Export CSV
            </button>
            <button
              type="button"
              onClick={handleCopyGoogleSheets}
              disabled={filteredRows.length === 0}
              title="Copy filtered table as tab-separated values for direct paste into Google Sheets"
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border disabled:opacity-40 cursor-pointer whitespace-nowrap shrink-0 transition-colors ${
                copiedSheets
                  ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                  : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
              }`}
            >
              {copiedSheets ? (
                <>
                  <Check className="w-3.5 h-3.5" />
                  Copied for Sheets
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" />
                  Copy for Sheets
                </>
              )}
            </button>
          </div>
        </div>
      </div>

      {error && (
        <div className="p-3.5 rounded-lg border border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300 text-xs flex items-center justify-between">
          <span>{error}</span>
          <button
            type="button"
            onClick={() => fetchWaveTrend(true)}
            className="px-3 py-1 rounded-md bg-rose-600 text-white font-medium cursor-pointer"
          >
            Retry
          </button>
        </div>
      )}

      {/* WaveTrend Multi-Timeframe Results Table */}
      <div className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        {loading && rows.length === 0 ? (
          <div className="p-8 space-y-2.5 animate-pulse">
            {Array.from({ length: 10 }).map((_, i) => (
              <div key={i} className="h-11 rounded-md bg-slate-200/70 dark:bg-slate-800/60" />
            ))}
          </div>
        ) : filteredRows.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <div className="text-sm font-semibold text-slate-900 dark:text-white">
              No symbols match your active WaveTrend filter combination
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Try loosening one of the timeframe OSC or bar-count filters to view all tracked symbols.
            </p>
            <button
              type="button"
              onClick={resetAllFilters}
              className="mt-2 px-3.5 py-1.5 text-xs font-medium rounded-md bg-emerald-600 text-white hover:bg-emerald-700 cursor-pointer"
            >
              Reset All Filters
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900/60 text-slate-500 dark:text-slate-400">
                  <th className="py-2.5 pl-4 pr-2 text-left font-medium w-9">#</th>
                  <th className="py-2.5 px-2 text-left font-medium min-w-[210px]">
                    <button type="button" onClick={() => handleSort('symbol')} className="hover:text-slate-900 dark:hover:text-white cursor-pointer">
                      Symbol &amp; TradingView <SortIcon f="symbol" />
                    </button>
                  </th>
                  <th className="py-2.5 px-2 text-right font-medium">
                    <button type="button" onClick={() => handleSort('perChange')} className="hover:text-slate-900 dark:hover:text-white cursor-pointer whitespace-nowrap">
                      LTP / 1D % <SortIcon f="perChange" />
                    </button>
                  </th>
                  <th className="py-2.5 px-2 text-center font-medium">
                    <button type="button" onClick={() => handleSort('wtStrength')} className="hover:text-slate-900 dark:hover:text-white cursor-pointer whitespace-nowrap">
                      WT Strength <SortIcon f="wtStrength" />
                    </button>
                  </th>
                  <th className="py-2.5 px-2 text-left font-medium min-w-[165px]">
                    <button type="button" onClick={() => handleSort('layaProb')} className="hover:text-slate-900 dark:hover:text-white cursor-pointer whitespace-nowrap">
                      Laya Decision <SortIcon f="layaProb" />
                    </button>
                  </th>
                  {TIMEFRAMES.map(({ tf, htf }) => (
                    <th key={tf} className="py-2.5 px-3 text-left font-medium min-w-[215px]">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <button
                          type="button"
                          onClick={() => handleSort(tf)}
                          className="hover:text-slate-900 dark:hover:text-white cursor-pointer whitespace-nowrap"
                        >
                          {viewMode === 'htf' ? `${tf} (HTF: ${htf} WT)` : `${tf} WaveTrend`} <SortIcon f={tf} />
                        </button>
                        {tfFilters[tf] !== 'All' && (
                          <span className="px-1.5 py-0.5 text-[9px] font-mono font-semibold rounded-xs bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30 whitespace-nowrap">
                            {tfFilters[tf]}
                          </span>
                        )}
                      </div>
                    </th>
                  ))}
                  <th className="py-2.5 pl-2 pr-4 text-right font-medium">
                    <button type="button" onClick={() => handleSort('minCtfBars')} className="hover:text-slate-900 dark:hover:text-white cursor-pointer whitespace-nowrap">
                      Min Bars <SortIcon f="minCtfBars" />
                    </button>
                  </th>
                </tr>
              </thead>

              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                {filteredRows.map((row, idx) => (
                  <tr
                    key={row.symbol}
                    className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                  >
                    <td className="py-2.5 pl-4 pr-2 font-mono text-slate-400 dark:text-slate-500 tabular-nums">
                      {idx + 1}
                    </td>

                    <td className="py-2.5 px-2">
                      <SymbolLink
                        symbol={row.tvSymbol || row.symbol}
                        name={row.tvSymbol ? `${row.name} (${row.symbol})` : row.name}
                        isFnO={row.isFnO}
                        isNifty50={row.isNifty50}
                        onSelect={() => onSelectSymbolForStrength(row.symbol)}
                      />
                    </td>

                    <td className="py-2.5 px-2 text-right font-mono tabular-nums whitespace-nowrap">
                      <div className="font-semibold text-slate-900 dark:text-white">
                        {row.ltp > 0 ? formatINR(row.ltp) : '—'}
                      </div>
                      <div
                        className={`text-[11px] font-medium ${
                          row.perChange >= 0
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-rose-600 dark:text-rose-400'
                        }`}
                      >
                        {formatSignedPct(row.perChange)}
                      </div>
                    </td>

                    <td className="py-2.5 px-2 text-center whitespace-nowrap">
                      <span
                        className={`inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-mono font-semibold border rounded-xs ${strengthBadgeClass(
                          row.wtStrengthLabel
                        )}`}
                      >
                        <span>{row.wtStrengthLabel}</span>
                        <span className="opacity-75">({row.wtStrength})</span>
                      </span>
                    </td>

                    <td className="py-2 px-2">
                      <LayaDecisionCell laya={row.laya} />
                    </td>

                    {TIMEFRAMES.map(({ tf, tvInterval }) => (
                      <td key={tf} className="py-2 px-3">
                        <WaveTrendCell
                          symbol={row.tvSymbol || row.symbol}
                          signal={row.timeframes[tf]}
                          tvInterval={tvInterval}
                          viewMode={viewMode}
                        />
                      </td>
                    ))}

                    <td className="py-2.5 pl-2 pr-4 text-right font-mono tabular-nums whitespace-nowrap">
                      {(() => {
                        const effMinBars = getEffectiveMinBars(row);
                        const effFresh = getEffectiveHasFresh(row);
                        return effMinBars < 999 ? (
                          <span
                            className={`font-semibold ${
                              effFresh
                                ? 'text-amber-600 dark:text-amber-400'
                                : effMinBars <= 5
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : 'text-slate-600 dark:text-slate-300'
                            }`}
                          >
                            {effMinBars}B
                          </span>
                        ) : (
                          <span className="text-slate-400">—</span>
                        );
                      })()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 30-Day Top-20 Daily Performers · WaveTrend Intraday Level Capture */}
      <Top20IntradayLevelsSection
        mode="wavetrend"
        watchlist={watchlist}
        onOpenChart={(sym, tf) =>
          onOpenChartWithTf ? onOpenChartWithTf(sym, tf) : onSelectSymbolForStrength(sym)
        }
      />
    </div>
  );
}

function LayaDecisionCell({ laya }: { laya?: LayaXtsiDecision }) {
  if (!laya) {
    return <span className="text-[11px] font-mono text-slate-400">—</span>;
  }

  const tooltip = `${laya.reason} · Follow-Through: ${laya.followThroughProb}% · Trap Risk: ${laya.trapRisk}% · Conviction: ${laya.conviction}`;

  return (
    <div className="space-y-1" title={tooltip}>
      <div className="flex items-center gap-1.5">
        <span
          className={`px-1.5 py-0.5 text-[10px] font-mono font-bold border rounded-xs whitespace-nowrap ${layaBadgeClass(
            laya.action
          )}`}
        >
          {laya.action}
        </span>
        {!laya.abstained && (
          <span className="font-mono text-[10px] font-semibold tabular-nums text-slate-700 dark:text-slate-200 whitespace-nowrap">
            {laya.followThroughProb}% FT
          </span>
        )}
      </div>
      <div className="flex items-center gap-1.5 text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400 whitespace-nowrap">
        <span className="truncate max-w-[115px]">{laya.regime}</span>
        <span className="opacity-60">·</span>
        <span
          className={
            laya.trapRisk >= 55
              ? 'text-rose-500 dark:text-rose-400'
              : laya.trapRisk <= 30
                ? 'text-emerald-600 dark:text-emerald-400'
                : ''
          }
        >
          Trap {laya.trapRisk}%
        </span>
      </div>
    </div>
  );
}

function WaveTrendCell({
  symbol,
  signal,
  tvInterval,
  viewMode,
}: {
  symbol: string;
  signal: WaveTrendTimeframeSignal;
  tvInterval: '5' | '60' | 'D';
  viewMode: 'htf' | 'ctf';
}) {
  if (!signal || signal.unavailable) {
    return <span className="text-[11px] font-mono text-slate-400 dark:text-slate-600">N/A</span>;
  }

  const bull = signal.isBull;
  const bear = signal.isBear;
  const tvUrl = getTradingViewUrl(symbol, tvInterval);
  const barTooltip =
    viewMode === 'htf'
      ? `${signal.ctfBarsSinceCross} ${signal.ctf} bars (${signal.htfBarsSinceCross} ${signal.htf} bars) since HTF WT cross${signal.crossDateIst ? ` on ${signal.crossDateIst} IST` : ''}`
      : `${signal.ctfBarsSinceCross} ${signal.ctf} bars since ${signal.ctf} WT cross${signal.crossDateIst ? ` on ${signal.crossDateIst} IST` : ''}`;

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex items-center gap-1.5">
          <span
            className={`px-1.5 py-0.5 text-[10px] font-mono font-bold border rounded-xs whitespace-nowrap ${
              bull
                ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/30'
                : bear
                  ? 'bg-rose-500/12 text-rose-700 dark:text-rose-300 border-rose-500/30'
                  : 'bg-slate-500/10 text-slate-500 border-slate-500/20'
            }`}
          >
            {bull ? 'WT BULL' : bear ? 'WT BEAR' : 'WAIT'}
          </span>

          {/* Bar Count after WaveTrend Cross */}
          <span
            title={barTooltip}
            className={`font-mono text-[11px] font-semibold tabular-nums whitespace-nowrap ${
              signal.freshCross
                ? 'text-amber-600 dark:text-amber-400'
                : 'text-slate-700 dark:text-slate-200'
            }`}
          >
            {signal.ctfBarsSinceCross}B
          </span>

          {signal.freshCross && (
            <span className="px-1 py-0.5 text-[9px] font-mono font-bold bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/35 rounded-xs">
              FRESH
            </span>
          )}
        </div>

        {/* Direct timeframe-locked TradingView chart verify link */}
        <a
          href={tvUrl}
          target="_blank"
          rel="noopener noreferrer"
          title={`Verify ${symbol} ${signal.ctf} chart (${viewMode === 'htf' ? `HTF ${signal.htf} ` : ''}WaveTrend) on TradingView`}
          className="text-[10px] font-mono text-slate-400 hover:text-sky-500 inline-flex items-center gap-0.5 shrink-0"
        >
          <span>{signal.ctf}</span>
          <ExternalLink className="w-2.5 h-2.5" />
        </a>
      </div>

      {/* WaveTrend Oscillator & HTF Bar Count / Streak + Trigger Timestamp + Pine Confluence Badges */}
      <div className="flex items-center justify-between gap-2 text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
        <span>
          OSC{' '}
          <strong
            className={
              signal.wt1 <= -25
                ? 'text-emerald-600 dark:text-emerald-400'
                : signal.wt1 >= 25
                  ? 'text-rose-600 dark:text-rose-400'
                  : 'text-slate-700 dark:text-slate-300'
            }
          >
            {signal.wt1 >= 0 ? '+' : ''}
            {signal.wt1.toFixed(1)}
          </strong>
          <span className="opacity-70"> / {signal.wt2.toFixed(1)}</span>
        </span>

        <span className="flex items-center gap-1 whitespace-nowrap">
          <span title={signal.crossDateIst ? `Triggered ${signal.crossDateIst} IST` : undefined}>
            {signal.crossDateIst ? `${signal.crossDateIst}` : ''}
            {viewMode === 'htf'
              ? `${signal.crossDateIst ? ' · ' : ''}${signal.htf}:${signal.htfBarsSinceCross}b`
              : signal.isBull && (signal.consecutiveUp ?? 0) > 0
                ? ` · Up:${signal.consecutiveUp}`
                : signal.isBear && (signal.consecutiveDown ?? 0) > 0
                  ? ` · Dn:${signal.consecutiveDown}`
                  : ''}
          </span>
          {viewMode === 'htf' && (signal.htfActiveState === 'H2XB' || signal.htfActiveState === '$HB') && (
            <span className="px-1 bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 font-bold rounded-xs">
              {signal.htfActiveState}
            </span>
          )}
          {viewMode === 'htf' && (signal.htfActiveState === 'H2XS' || signal.htfActiveState === '$HS') && (
            <span className="px-1 bg-rose-500/20 text-rose-700 dark:text-rose-300 font-bold rounded-xs">
              {signal.htfActiveState}
            </span>
          )}
          {(signal.isSyncBull || signal.isSyncBear) && (
            <span className="px-1 bg-indigo-500/20 text-indigo-700 dark:text-indigo-300 font-bold rounded-xs">
              SYNC
            </span>
          )}
          {signal.isHUp && (
            <span className="px-1 bg-teal-500/20 text-teal-700 dark:text-teal-300 font-bold rounded-xs">
              H-UP
            </span>
          )}
          {signal.isHDn && (
            <span className="px-1 bg-orange-500/20 text-orange-700 dark:text-orange-300 font-bold rounded-xs">
              H-DN
            </span>
          )}
          {signal.isTb && (
            <span className="px-1 bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 font-bold rounded-xs">
              TB
            </span>
          )}
          {signal.isTs && (
            <span className="px-1 bg-rose-500/20 text-rose-700 dark:text-rose-300 font-bold rounded-xs">
              TS
            </span>
          )}
        </span>
      </div>
    </div>
  );
}
