import {
  FNO_WATCHLIST_SET,
  NIFTY50_WATCHLIST_SET,
  NIFTY500_WATCHLIST_SET,
  PERSONAL_WATCHLIST_SET,
} from '../../src/niftyPulse/watchlists.ts';
import type {
  UniverseFilter,
  WaveTrendDashboardPayload,
  WaveTrendSymbolRow,
  WaveTrendTimeframeSignal,
  XtsiHtf,
  XtsiTimeframe,
} from '../../src/niftyPulse/types/market.ts';
import { evaluateLayaWaveTrendDecision } from './layaXtsiEngine.ts';
import { UNIVERSE_BY_SYMBOL } from './universe.ts';
import {
  calcNormalizedTsiPine,
  calcWaveTrendPine,
  clearSymbolCandleCache,
  computeExactCtfBarsSinceCross,
  ensureAllNseSymbols,
  fetchYahooCandles,
  getIstDateKey,
  getScannerWatchlistCounts,
  getTvSymbol,
  getWatchlistSymbols,
  INDEX_SCALE_MAP,
  isAllNseLoaded,
  stitchLatestDailyBar,
  stitchLatestHourlyBar,
  stitchLatestWeeklyBar,
  type Candle,
} from './xtsiService.ts';

const IST_OFFSET_SEC = 19800;
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function round2(v: number): number {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

function formatIstLabel(unixSec: number, includeTime: boolean): string {
  if (!unixSec || !Number.isFinite(unixSec)) return '';
  const d = new Date((unixSec + IST_OFFSET_SEC) * 1000);
  const day = String(d.getUTCDate()).padStart(2, '0');
  const mon = SHORT_MONTHS[d.getUTCMonth()] || '';
  if (!includeTime) return `${day} ${mon}`;
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${day} ${mon} ${hh}:${mm}`;
}

/**
 * Aggregates weekly candles into IST calendar monthly candles (YYYY-MM)
 * so 1D -> HTF 1W -> HHTF 1M matches Pine Script v6 get_hhtf() with zero extra HTTP fetches.
 */
function buildMonthlyCandles(weeklyCandles: Candle[]): Candle[] {
  if (!weeklyCandles.length) return [];
  const byMonth = new Map<string, Candle>();
  for (const w of weeklyCandles) {
    const monthKey = getIstDateKey(w.time).slice(0, 7); // YYYY-MM
    const existing = byMonth.get(monthKey);
    if (!existing) {
      byMonth.set(monthKey, { ...w });
    } else {
      existing.high = Math.max(existing.high, w.high);
      existing.low = Math.min(existing.low, w.low);
      existing.close = w.close;
      existing.volume += w.volume;
    }
  }
  return Array.from(byMonth.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([, c]) => c);
}

/**
 * Finds the HHTF candle index active at a given HTF timestamp (lookahead_on parity).
 */
function findHhtfIndexForTime(hhtfCandles: Candle[], targetTime: number): number {
  if (!hhtfCandles.length) return -1;
  let lo = 0;
  let hi = hhtfCandles.length - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (hhtfCandles[mid].time <= targetTime) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/**
 * Strict contiguous regime walkback matching Pine Script v6:
 *   ta.crossover(wt1, wt2) for BULL regime
 *   ta.crossunder(wt1, wt2) for BEAR regime
 * Returns the exact bar index where the current uninterrupted Bull or Bear regime began.
 */
function findContiguousCrossIndex(
  wt1: number[],
  wt2: number[],
  lastIdx: number,
  isBull: boolean,
  isBear: boolean
): number {
  if (!isBull && !isBear) return -1;
  let k = lastIdx;
  while (k >= 1) {
    const w1Now = wt1[k];
    const w2Now = wt2[k];
    const w1Prev = wt1[k - 1];
    const w2Prev = wt2[k - 1];
    if (!Number.isFinite(w1Now) || !Number.isFinite(w2Now) || !Number.isFinite(w1Prev) || !Number.isFinite(w2Prev)) {
      return k;
    }
    if (isBull) {
      if (w1Now > w2Now && w1Prev <= w2Prev) return k;
      if (w1Now <= w2Now) return k + 1;
    } else {
      if (w1Now < w2Now && w1Prev >= w2Prev) return k;
      if (w1Now >= w2Now) return k + 1;
    }
    k--;
  }
  return 0;
}

function makeUnavailableSignal(ctf: XtsiTimeframe, htf: XtsiHtf): WaveTrendTimeframeSignal {
  return {
    ctf,
    htf,
    regime: 'NEUTRAL',
    isBull: false,
    isBear: false,
    freshCross: false,
    ctfBarsSinceCross: 0,
    htfBarsSinceCross: 0,
    crossTimestamp: 0,
    crossDateIst: '',
    wt1: 0,
    wt2: 0,
    ctfWt1: 0,
    ctfWt2: 0,
    hhtfBull: false,
    htfActiveState: 'NONE',
    isSyncBull: false,
    isSyncBear: false,
    isHUp: false,
    isHDn: false,
    isTb: false,
    isTs: false,
    consecutiveUp: 0,
    consecutiveDown: 0,
    unavailable: true,
  };
}

/**
 * Evaluates Current Timeframe (CTF) WaveTrend directly on `candles` (matching WtDashboard Current TF mode).
 */
function evaluateCurrentTfWaveTrend(
  ctf: XtsiTimeframe,
  htf: XtsiHtf,
  candles: Candle[],
  htfSig: WaveTrendTimeframeSignal
): WaveTrendTimeframeSignal {
  if (candles.length < 35) {
    return makeUnavailableSignal(ctf, htf);
  }

  const wt = calcWaveTrendPine(candles, 7, 18);
  const lastIdx = candles.length - 1;
  const curWt1 = wt.wt1[lastIdx];
  const curWt2 = wt.wt2[lastIdx];

  if (!Number.isFinite(curWt1) || !Number.isFinite(curWt2)) {
    return makeUnavailableSignal(ctf, htf);
  }

  const isBull = curWt1 > curWt2;
  const isBear = curWt1 < curWt2;
  const regime: 'BULL' | 'BEAR' | 'NEUTRAL' = isBull ? 'BULL' : isBear ? 'BEAR' : 'NEUTRAL';

  const crossIdx = findContiguousCrossIndex(wt.wt1, wt.wt2, lastIdx, isBull, isBear);
  const barsSinceCross = crossIdx >= 0 ? lastIdx - crossIdx + 1 : 0;
  const crossTimestamp = crossIdx >= 0 ? candles[crossIdx].time : 0;
  const crossDateIst = formatIstLabel(crossTimestamp, ctf !== '1D');

  // Consecutive candle up/down streaks while in active regime (matching NSE_Screener calcWaveTrendFullRegime)
  let consecutiveUp = 0;
  let consecutiveDown = 0;
  if (isBull) {
    for (let i = lastIdx; i >= Math.max(0, crossIdx); i--) {
      if (candles[i].close > candles[i].open) consecutiveUp++;
      else break;
    }
  } else if (isBear) {
    for (let i = lastIdx; i >= Math.max(0, crossIdx); i--) {
      if (candles[i].close < candles[i].open) consecutiveDown++;
      else break;
    }
  }

  return {
    ctf,
    htf,
    regime,
    isBull,
    isBear,
    freshCross: barsSinceCross === 1,
    ctfBarsSinceCross: barsSinceCross,
    htfBarsSinceCross: barsSinceCross,
    crossTimestamp,
    crossDateIst,
    wt1: round2(curWt1),
    wt2: round2(curWt2),
    ctfWt1: round2(curWt1),
    ctfWt2: round2(curWt2),
    hhtfBull: htfSig.isBull,
    htfActiveState: htfSig.htfActiveState,
    isSyncBull: htfSig.isSyncBull,
    isSyncBear: htfSig.isSyncBear,
    isHUp: htfSig.isHUp,
    isHDn: htfSig.isHDn,
    isTb: htfSig.isTb,
    isTs: htfSig.isTs,
    consecutiveUp,
    consecutiveDown,
  };
}

/**
 * Evaluates HTF WaveTrend (wt_calc(7, 18, "EMA")) strictly matching the pasted Pine Script v6:
 * - 5m chart -> HTF 1H (HHTF 1D)
 * - 1H chart -> HTF 1D (HHTF 1W)
 * - 1D chart -> HTF 1W (HHTF 1M)
 */
function evaluateWaveTrendPair(
  ctf: XtsiTimeframe,
  htf: XtsiHtf,
  ctfCandles: Candle[],
  htfCandles: Candle[],
  hhtfCandles: Candle[]
): WaveTrendTimeframeSignal {
  if (htfCandles.length < 35) {
    return makeUnavailableSignal(ctf, htf);
  }

  const htfWt = calcWaveTrendPine(htfCandles, 7, 18);
  const lastIdx = htfCandles.length - 1;

  const curWt1 = htfWt.wt1[lastIdx];
  const curWt2 = htfWt.wt2[lastIdx];

  if (!Number.isFinite(curWt1) || !Number.isFinite(curWt2)) {
    return makeUnavailableSignal(ctf, htf);
  }

  const isBull = curWt1 > curWt2;
  const isBear = curWt1 < curWt2;
  const regime: 'BULL' | 'BEAR' | 'NEUTRAL' = isBull ? 'BULL' : isBear ? 'BEAR' : 'NEUTRAL';

  const crossIdx = findContiguousCrossIndex(htfWt.wt1, htfWt.wt2, lastIdx, isBull, isBear);
  const htfBarsSinceCross = crossIdx >= 0 ? lastIdx - crossIdx + 1 : 0;
  const { ctfBars: ctfBarsSinceCross, crossTimestamp, crossDateIst } =
    computeExactCtfBarsSinceCross(ctf, ctfCandles, htfCandles, crossIdx, htfBarsSinceCross);

  // HHTF WaveTrend for H2XB/H2XS & SYNC validation
  let hhtfBull = false;
  let hhtfBear = false;
  let hhtfWtSeries: { wt1: number[]; wt2: number[] } | null = null;
  if (hhtfCandles.length >= 35) {
    const calc = calcWaveTrendPine(hhtfCandles, 7, 18);
    hhtfWtSeries = calc;
    const hLast = hhtfCandles.length - 1;
    if (Number.isFinite(calc.wt1[hLast]) && Number.isFinite(calc.wt2[hLast])) {
      hhtfBull = calc.wt1[hLast] > calc.wt2[hLast];
      hhtfBear = calc.wt1[hLast] < calc.wt2[hLast];
    }
  }

  // Exact Pine Script v6 htf_active_state evaluated at crossIdx
  let htfActiveState: WaveTrendTimeframeSignal['htfActiveState'] = 'NONE';
  if (crossIdx >= 0) {
    const crossWt2 = htfWt.wt2[crossIdx];
    let hhtfBullAtCross = hhtfBull;
    let hhtfBearAtCross = hhtfBear;
    if (hhtfWtSeries && hhtfCandles.length > 0) {
      const hIdx = findHhtfIndexForTime(hhtfCandles, htfCandles[crossIdx].time);
      if (hIdx >= 0 && Number.isFinite(hhtfWtSeries.wt1[hIdx]) && Number.isFinite(hhtfWtSeries.wt2[hIdx])) {
        hhtfBullAtCross = hhtfWtSeries.wt1[hIdx] > hhtfWtSeries.wt2[hIdx];
        hhtfBearAtCross = hhtfWtSeries.wt1[hIdx] < hhtfWtSeries.wt2[hIdx];
      }
    }
    if (isBull) {
      htfActiveState = hhtfBullAtCross ? 'H2XB' : crossWt2 <= -28 ? '$HB' : 'HB';
    } else if (isBear) {
      htfActiveState = hhtfBearAtCross ? 'H2XS' : crossWt2 >= 28 ? '$HS' : 'HS';
    }
  }

  // CTF WaveTrend + HTF TSI confluence (H-UP/H-DN, SYNC, TB/TS matching Pine Script v6)
  let ctfWt1 = 0;
  let ctfWt2 = 0;
  let isSyncBull = false;
  let isSyncBear = false;
  let isHUp = false;
  let isHDn = false;
  let isTb = false;
  let isTs = false;

  if (ctfCandles.length >= 35) {
    const ctfWt = calcWaveTrendPine(ctfCandles, 7, 18);
    const cLast = ctfCandles.length - 1;
    const cPrev = cLast - 1;
    if (
      Number.isFinite(ctfWt.wt1[cLast]) &&
      Number.isFinite(ctfWt.wt2[cLast]) &&
      Number.isFinite(ctfWt.wt1[cPrev]) &&
      Number.isFinite(ctfWt.wt2[cPrev])
    ) {
      ctfWt1 = ctfWt.wt1[cLast];
      ctfWt2 = ctfWt.wt2[cLast];
      const ctfBull = ctfWt1 > ctfWt2;
      const ctfBear = ctfWt1 < ctfWt2;
      const crossBull = ctfBull && ctfWt.wt1[cPrev] <= ctfWt.wt2[cPrev];
      const crossBear = ctfBear && ctfWt.wt1[cPrev] >= ctfWt.wt2[cPrev];

      isHUp = curWt1 < -20 && isBull && ctfWt1 < 0;
      isHDn = curWt1 > 20 && isBear && ctfWt1 > 0;
      isSyncBull = ctfBull && isBull && hhtfBull && ctfWt1 < -30;
      isSyncBear = ctfBear && isBear && hhtfBear && ctfWt1 > 30;

      if (htfCandles.length >= 52 && (crossBull || crossBear)) {
        const htfTsi = calcNormalizedTsiPine(htfCandles, 13, 25, 13, 100);
        const tVal = htfTsi.scaledTsi[lastIdx];
        const sVal = htfTsi.scaledTsiSig[lastIdx];
        if (Number.isFinite(tVal) && Number.isFinite(sVal)) {
          isTb = tVal > sVal && crossBull && ctfWt1 < -25;
          isTs = tVal < sVal && crossBear && ctfWt1 > 25;
        }
      }
    }
  }

  return {
    ctf,
    htf,
    regime,
    isBull,
    isBear,
    freshCross: htfBarsSinceCross === 1,
    ctfBarsSinceCross,
    htfBarsSinceCross,
    crossTimestamp,
    crossDateIst,
    wt1: round2(curWt1),
    wt2: round2(curWt2),
    ctfWt1: round2(ctfWt1),
    ctfWt2: round2(ctfWt2),
    hhtfBull,
    htfActiveState,
    isSyncBull,
    isSyncBear,
    isHUp,
    isHDn,
    isTb,
    isTs,
  };
}

function computeCompositeStrength(
  tf5m: WaveTrendTimeframeSignal,
  tf1H: WaveTrendTimeframeSignal,
  tf1D: WaveTrendTimeframeSignal
): { score: number; label: WaveTrendSymbolRow['wtStrengthLabel'] } {
  const weights: Record<XtsiTimeframe, number> = { '5m': 1, '1H': 2, '1D': 5 };
  let netScore = 0;
  let totalWeight = 0;
  for (const [tf, sig] of [
    ['5m', tf5m],
    ['1H', tf1H],
    ['1D', tf1D],
  ] as const) {
    if (!sig.unavailable) {
      const w = weights[tf];
      totalWeight += w;
      if (sig.isBull) netScore += w;
      else if (sig.isBear) netScore -= w;
    }
  }
  const score = totalWeight > 0 ? Math.round(((netScore + totalWeight) / (2 * totalWeight)) * 100) : 50;
  let label: WaveTrendSymbolRow['wtStrengthLabel'] = 'NEUTRAL';
  if (score >= 80) label = 'STRONG BULL';
  else if (score >= 60) label = 'BULL';
  else if (score > 40) label = 'NEUTRAL';
  else if (score >= 20) label = 'BEAR';
  else label = 'STRONG BEAR';
  return { score, label };
}

// =========================================================================
// CACHE & BACKGROUND SCANNER (SHARES YAHOO CANDLE CACHE WITH X TSI)
// =========================================================================

const wtRowCache = new Map<string, { row: WaveTrendSymbolRow; fetchedAt: number }>();
const ROW_TTL_MS = 3 * 60 * 1000;

async function computeSymbolWaveTrend(symbol: string, force = false): Promise<WaveTrendSymbolRow | null> {
  const cached = wtRowCache.get(symbol);
  if (!force && cached && Date.now() - cached.fetchedAt < ROW_TTL_MS) {
    return cached.row;
  }

  const [c5m, c1HRaw, c1DRaw, c1WRaw] = await Promise.all([
    fetchYahooCandles(symbol, '5m'),
    fetchYahooCandles(symbol, '1H'),
    fetchYahooCandles(symbol, '1D'),
    fetchYahooCandles(symbol, '1W'),
  ]);

  const c1H = stitchLatestHourlyBar(c1HRaw, c5m);
  const c1D = stitchLatestDailyBar(c1DRaw, c1H);
  const c1W = stitchLatestWeeklyBar(c1WRaw, c1D);
  const c1M = buildMonthlyCandles(c1W);

  // HTF WaveTrend (exact Pine Script v6 get_htf() & get_hhtf()):
  // 5m -> HTF 1H (HHTF 1D) | 1H -> HTF 1D (HHTF 1W) | 1D -> HTF 1W (HHTF 1M)
  const tf5m = evaluateWaveTrendPair('5m', '1H', c5m, c1H, c1D);
  const tf1H = evaluateWaveTrendPair('1H', '1D', c1H, c1D, c1W);
  const tf1D = evaluateWaveTrendPair('1D', '1W', c1D, c1W, c1M);

  // Current Timeframe (CTF) WaveTrend (matching NSE_Screener WtDashboard Current TF mode):
  const ctf5m = evaluateCurrentTfWaveTrend('5m', '1H', c5m, tf5m);
  const ctf1H = evaluateCurrentTfWaveTrend('1H', '1D', c1H, tf1H);
  const ctf1D = evaluateCurrentTfWaveTrend('1D', '1W', c1D, tf1D);

  const htfStrength = computeCompositeStrength(tf5m, tf1H, tf1D);
  const ctfStrength = computeCompositeStrength(ctf5m, ctf1H, ctf1D);

  const lastD = c1D[c1D.length - 1];
  const prevD = c1D[c1D.length - 2];
  const ltp = lastD?.close || c1H[c1H.length - 1]?.close || 0;
  const prevClose = prevD?.close || lastD?.open || ltp;
  const perChange = prevClose > 0 ? round2(((ltp - prevClose) / prevClose) * 100) : 0;

  const lookupSym = symbol === 'BAJAJ_AUTO' ? 'BAJAJ-AUTO' : symbol;
  const meta = UNIVERSE_BY_SYMBOL.get(lookupSym) || UNIVERSE_BY_SYMBOL.get(symbol);

  const htfBarCounts = [tf5m, tf1H, tf1D]
    .filter((t) => !t.unavailable && t.ctfBarsSinceCross > 0)
    .map((t) => t.ctfBarsSinceCross);
  const minCtfBars = htfBarCounts.length ? Math.min(...htfBarCounts) : 999;

  const ctfBarCounts = [ctf5m, ctf1H, ctf1D]
    .filter((t) => !t.unavailable && t.ctfBarsSinceCross > 0)
    .map((t) => t.ctfBarsSinceCross);
  const ctfMinBars = ctfBarCounts.length ? Math.min(...ctfBarCounts) : 999;

  const laya = evaluateLayaWaveTrendDecision(tf5m, tf1H, tf1D);
  const ctfLaya = evaluateLayaWaveTrendDecision(ctf5m, ctf1H, ctf1D);
  const tvSym = getTvSymbol(symbol);

  const row: WaveTrendSymbolRow = {
    symbol,
    tvSymbol: tvSym !== symbol ? tvSym : undefined,
    name: meta?.name || symbol,
    sector:
      meta?.sector ||
      (INDEX_SCALE_MAP[symbol.replace(/1!$/, '')] || symbol.includes('MID')
        ? 'Index / Derivatives'
        : 'NSE Equity'),
    ltp: round2(ltp),
    perChange,
    isPersonal: PERSONAL_WATCHLIST_SET.has(symbol),
    isFnO: FNO_WATCHLIST_SET.has(symbol) || Boolean(meta?.isFnO),
    isNifty50: NIFTY50_WATCHLIST_SET.has(symbol) || Boolean(meta?.isNifty50),
    isNifty500: NIFTY500_WATCHLIST_SET.has(symbol) || Boolean(meta?.isNifty500),
    wtStrength: htfStrength.score,
    wtStrengthLabel: htfStrength.label,
    hasFreshWt: tf5m.freshCross || tf1H.freshCross || tf1D.freshCross,
    minCtfBars,
    laya,
    timeframes: {
      '5m': tf5m,
      '1H': tf1H,
      '1D': tf1D,
    },
    ctfWtStrength: ctfStrength.score,
    ctfWtStrengthLabel: ctfStrength.label,
    ctfHasFreshWt: ctf5m.freshCross || ctf1H.freshCross || ctf1D.freshCross,
    ctfMinBars,
    ctfLaya,
    ctfTimeframes: {
      '5m': ctf5m,
      '1H': ctf1H,
      '1D': ctf1D,
    },
  };

  wtRowCache.set(symbol, { row, fetchedAt: Date.now() });
  return row;
}

const activeWtScans = new Map<string, Promise<void>>();

function startWtBackgroundScan(watchlist: UniverseFilter, symbols: string[], force: boolean) {
  const key = watchlist;
  if (activeWtScans.has(key)) return;

  const toFetch = symbols.filter((s) => {
    if (force) return true;
    const c = wtRowCache.get(s);
    return !c || Date.now() - c.fetchedAt >= ROW_TTL_MS;
  });

  if (toFetch.length === 0) return;

  const job = (async () => {
    let idx = 0;
    const concurrency = symbols.length > 300 ? 12 : 10;
    const workers = Array.from({ length: Math.min(concurrency, toFetch.length) }, async () => {
      while (idx < toFetch.length) {
        const sym = toFetch[idx++];
        await computeSymbolWaveTrend(sym, force).catch(() => null);
      }
    });
    await Promise.all(workers);
  })().finally(() => {
    activeWtScans.delete(key);
  });

  activeWtScans.set(key, job);
}

export async function getWaveTrendDashboardData(
  watchlist: UniverseFilter = 'personal',
  force = false
): Promise<WaveTrendDashboardPayload> {
  // Only fetch & compute the full All NSE directory when the user explicitly selects All NSE
  if (watchlist === 'all') {
    await ensureAllNseSymbols();
  }

  const symbols = getWatchlistSymbols(watchlist);

  if (force) {
    for (const sym of symbols) {
      wtRowCache.delete(sym);
      clearSymbolCandleCache(sym);
    }
  }

  const cachedCount = symbols.filter((s) => wtRowCache.has(s)).length;
  if (cachedCount < Math.min(10, symbols.length)) {
    const initialBatch = symbols.filter((s) => !wtRowCache.has(s)).slice(0, 12);
    await Promise.all(
      initialBatch.map((sym) => computeSymbolWaveTrend(sym, false).catch(() => null))
    );
  }

  startWtBackgroundScan(watchlist, symbols, force);

  const rows: WaveTrendSymbolRow[] = [];
  for (const sym of symbols) {
    const c = wtRowCache.get(sym);
    if (c) rows.push(c.row);
  }

  rows.sort((a, b) => {
    if (a.hasFreshWt !== b.hasFreshWt) return a.hasFreshWt ? -1 : 1;
    if (a.minCtfBars !== b.minCtfBars) return a.minCtfBars - b.minCtfBars;
    return b.wtStrength - a.wtStrength;
  });

  return {
    watchlist,
    updatedAt: new Date().toISOString(),
    totalSymbols: symbols.length,
    scannedCount: rows.length,
    scanning: activeWtScans.has(watchlist) || rows.length < symbols.length,
    allNseLoaded: isAllNseLoaded(),
    watchlistCounts: getScannerWatchlistCounts(),
    rows,
  };
}
