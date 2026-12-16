import type {
  Candle,
  CandleTf,
  DataProviderId,
  EquityPoint,
  FreshnessBucket,
  IntradayBacktestConfig,
  IntradayBacktestProgress,
  IntradayBacktestRunResult,
  IntradayBacktestTrade,
  IntradayBlueprint,
  IntradayHoldExitMode,
  IntradayScanTf,
  IntradaySessionWindow,
  IntradayTop3Alert,
  IntradayTop3LevelItem,
  IntradayTop3LevelsPayload,
  IntradayTop20CapturePayload,
  IntradayTop20FingerprintCell,
  LiveReversalAlert,
  OscCheckpointSnapshot,
  OscRegime,
  OscZone,
  SetupSymbolSample,
  SignalDirection,
  SpreadVelocity,
  TfCheckpointBundle,
  Top20DaySummary,
  Top20PerformerCapture,
  WatchlistKey,
} from '../../src/types/lab.ts';
import {
  fetchAndPersistCandles,
  fetchUpstoxIntradayToday,
  getActiveDataProvider,
  getProviderStoredCandles,
} from '../brokers/brokerManager.ts';
import {
  buildWeeklyFromDaily,
  ensureAllNseSymbols,
  formatIstTimestamp,
  getIstDateKey,
  getWatchlistSymbols,
  IST_OFFSET_SEC,
} from '../brokers/nseSession.ts';
import {
  CausalHtfTracker,
  classifyOscZone,
  IncrementalTsiWtState,
  type OscSnapshot,
} from '../indicators/tsiWaveTrendEngine.ts';
import { createRateLimiter, isMissingTodayIntradayBars } from '../indicators/upstoxEnrichment.ts';
import {
  getIntradayTop20Snapshot,
  getLatestIntradayBacktestRun,
  getPersistedIntradayBlueprints,
  getStoredCandles,
  saveIntradayBacktestRun,
  saveIntradayTop20Snapshot,
  saveIntradayTop3Alerts,
} from '../storage/candleStore.ts';

export const INTRADAY_MIN_SAMPLES = 20;
export const INTRADAY_MIN_OOS_SAMPLES = 6;
const TARGET_TOP20_DAYS = 30;
const TOP20_CACHE_TTL_MS = 15 * 60 * 1000;

const top20MemoryCache = new Map<string, { payload: IntradayTop20CapturePayload; cachedAt: number }>();
const top20InFlight = new Map<string, Promise<IntradayTop20CapturePayload>>();

let currentIntradayProgress: IntradayBacktestProgress = {
  running: false,
  runId: null,
  watchlist: 'fno',
  timeframe: '5m',
  sessionWindow: 'ALL',
  holdExitMode: '12b',
  totalSymbols: 0,
  processedSymbols: 0,
  currentSymbol: null,
  tradesFound: 0,
  stage: 'idle',
  message: 'Idle',
  startedAt: null,
  finishedAt: null,
};

const latestIntradayMemoryRuns = new Map<string, IntradayBacktestRunResult>();
let intradayRunInFlight: Promise<IntradayBacktestRunResult> | null = null;
let intradayRunStartedAt = 0;
const INTRADAY_FETCH_FRESH_MS = 15 * 60 * 1000;
const INTRADAY_REQ_TIMEOUT_MS = 10000;
const INTRADAY_INFLIGHT_STALE_MS = 8 * 60 * 1000;
const intradayHistoryFetchedAt = new Map<string, number>();

function makeIntradayMemKey(
  timeframe: IntradayScanTf,
  watchlist: WatchlistKey,
  sessionWindow: IntradaySessionWindow,
  holdExitMode: IntradayHoldExitMode
): string {
  return `${timeframe}|${watchlist}|${sessionWindow}|${holdExitMode}`;
}

export function clearIntradayTop20Cache(): void {
  top20MemoryCache.clear();
  latestIntradayMemoryRuns.clear();
}

export function getIntradayBacktestProgress(): IntradayBacktestProgress {
  return currentIntradayProgress;
}

export function getCachedOrPersistedIntradayBacktest(
  timeframe?: IntradayScanTf,
  watchlist?: WatchlistKey,
  sessionWindow?: IntradaySessionWindow,
  holdExitMode?: IntradayHoldExitMode
): IntradayBacktestRunResult | null {
  let memMatch: IntradayBacktestRunResult | null = null;
  for (const run of latestIntradayMemoryRuns.values()) {
    if (timeframe && run.config.timeframe !== timeframe) continue;
    if (watchlist && run.config.watchlist !== watchlist) continue;
    if (sessionWindow && run.config.sessionWindow !== sessionWindow) continue;
    if (holdExitMode && run.config.holdExitMode !== holdExitMode) continue;
    if (!memMatch || run.createdAt > memMatch.createdAt) {
      memMatch = run;
    }
  }
  if (memMatch) return memMatch;

  const persisted = getLatestIntradayBacktestRun(timeframe, watchlist, sessionWindow, holdExitMode);
  if (persisted) {
    latestIntradayMemoryRuns.set(
      makeIntradayMemKey(
        persisted.config.timeframe,
        persisted.config.watchlist,
        persisted.config.sessionWindow,
        persisted.config.holdExitMode
      ),
      persisted
    );
    return persisted;
  }
  return null;
}

function r2(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function getIstMinutesOfDay(unixSec: number): number {
  const ist = new Date((unixSec + IST_OFFSET_SEC) * 1000);
  return ist.getUTCHours() * 60 + ist.getUTCMinutes();
}

export function classifySessionWindow(unixSec: number): Exclude<IntradaySessionWindow, 'ALL'> {
  const mins = getIstMinutesOfDay(unixSec);
  if (mins < 630) return 'OPENING'; // 09:15 - 10:29 IST
  if (mins < 810) return 'MIDDAY'; // 10:30 - 13:29 IST
  return 'AFTERNOON'; // 13:30 - 15:29 IST
}

export function computeSpreadVelocity(currSpread: number, prevSpread: number): SpreadVelocity {
  const diff = Math.abs(currSpread) - Math.abs(prevSpread);
  if (diff > 0.05) return 'EXPANDING';
  if (diff < -0.05) return 'NARROWING';
  return 'FLAT';
}

function bucketFreshness(bars: number): FreshnessBucket {
  if (bars <= 2) return '1-2b';
  if (bars <= 5) return '3-5b';
  if (bars <= 12) return '6-12b';
  return '13b+';
}

function isIntradayExhaustionBlocked(
  direction: SignalDirection,
  ctf: OscSnapshot,
  htf: OscSnapshot
): boolean {
  if (direction === 'BULL') {
    return ctf.wt1 > 35 || ctf.scaledTsi > 35 || htf.wt1 > 35 || htf.scaledTsi > 35;
  }
  return ctf.wt1 < -35 || ctf.scaledTsi < -35 || htf.wt1 < -35 || htf.scaledTsi < -35;
}

function buildCheckpointSnapshot(
  candle: Candle,
  ctf: OscSnapshot,
  htf: OscSnapshot
): OscCheckpointSnapshot {
  return {
    time: candle.time,
    timeIst: formatIstTimestamp(candle.time),
    price: r2(candle.close),
    sessionWindow: classifySessionWindow(candle.time),
    wt1: r2(ctf.wt1),
    wt2: r2(ctf.wt2),
    wtRegime: ctf.wtRegime,
    wtBars: ctf.wtBars,
    wtZone: classifyOscZone(ctf.wt1),
    scaledTsi: r2(ctf.scaledTsi),
    scaledTsiSig: r2(ctf.scaledTsiSig),
    tsiRegime: ctf.tsiRegime,
    tsiBars: ctf.tsiBars,
    tsiZone: classifyOscZone(ctf.scaledTsi),
    htfWt1: r2(htf.wt1),
    htfWt2: r2(htf.wt2),
    htfWtRegime: htf.wtRegime,
    htfWtBars: htf.wtBars,
    htfWtZone: classifyOscZone(htf.wt1),
    htfTsi: r2(htf.scaledTsi),
    htfTsiSig: r2(htf.scaledTsiSig),
    htfTsiRegime: htf.tsiRegime,
    htfTsiBars: htf.tsiBars,
    htfTsiZone: classifyOscZone(htf.scaledTsi),
    wtSpreadVelocity: computeSpreadVelocity(ctf.wtSpread, ctf.prevWtSpread1),
    tsiSpreadVelocity: computeSpreadVelocity(ctf.tsiSpread, ctf.prevTsiSpread1),
    wtTsiSyncGap: Math.abs(ctf.wtBars - ctf.tsiBars),
  };
}

interface SymbolCandleBundle {
  symbol: string;
  candles5m: Candle[];
  candles60m: Candle[];
  candles1D: Candle[];
  candles1W: Candle[];
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), timeoutMs);
      }),
    ]);
  } catch {
    return fallback;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isNseClosedNow(nowSec: number): boolean {
  const ist = new Date((nowSec + IST_OFFSET_SEC) * 1000);
  const day = ist.getUTCDay();
  if (day === 0 || day === 6) return true;
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  return mins < 9 * 60 + 15 || mins >= 15 * 60 + 30;
}

function shouldSkipNetworkFetch(params: {
  existing: Candle[];
  tf: CandleTf;
  minNeeded: number;
  lastFetchedMs?: number;
  forceRefresh: boolean;
}): boolean {
  const { existing, tf, minNeeded, lastFetchedMs, forceRefresh } = params;
  if (forceRefresh) return false;
  if (existing.length < minNeeded) return false;

  const nowMs = Date.now();
  if (lastFetchedMs && nowMs - lastFetchedMs < INTRADAY_FETCH_FRESH_MS) {
    return true;
  }

  const last = existing[existing.length - 1];
  if (!last) return false;

  const nowSec = Math.floor(nowMs / 1000);
  const todayIst = getIstDateKey(nowSec);
  const lastIst = getIstDateKey(last.time);

  if (tf === '5m' || tf === '60m') {
    if (lastIst === todayIst && getIstMinutesOfDay(last.time) >= 15 * 60 + 15) {
      return true;
    }
    if (isNseClosedNow(nowSec) && nowSec - last.time <= 4 * 86400) {
      return true;
    }
    return false;
  }

  if (tf === '1D') {
    if (lastIst === todayIst) return true;
    if (isNseClosedNow(nowSec) && nowSec - last.time <= 4 * 86400) {
      return true;
    }
  }

  return false;
}

async function loadSymbolIntradayHistory(params: {
  symbols: string[];
  isUpstox: boolean;
  include5m: boolean;
  include60m: boolean;
  include1W?: boolean;
  forceRefresh?: boolean;
  onSymbolLoaded?: (doneCount: number, totalCount: number, symbol: string) => void;
}): Promise<SymbolCandleBundle[]> {
  const out: SymbolCandleBundle[] = [];
  const rateLimit = params.isUpstox ? createRateLimiter(2.5) : null;
  const providerTag = params.isUpstox ? 'upstox' : 'yahoo';

  const readCandles = (sym: string, tf: CandleTf): Candle[] =>
    params.isUpstox
      ? getProviderStoredCandles(sym, tf, undefined, undefined, 'upstox_readonly')
      : getStoredCandles(sym, tf);

  let cursor = 0;
  let completedCount = 0;
  const workerCount = Math.min(params.isUpstox ? 3 : 8, Math.max(1, params.symbols.length));

  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < params.symbols.length) {
      const idx = cursor++;
      await new Promise<void>((resolve) => setImmediate(resolve));
      const sym = params.symbols[idx];

      try {
        // Never fetch 1W remotely here; derive locally from 1D (saves 225 network calls)
        const needed: CandleTf[] = ['1D'];
        if (params.include60m || params.include5m) needed.push('60m');
        if (params.include5m) needed.push('5m');

        for (const tf of needed) {
          const minNeeded = tf === '5m' ? 350 : tf === '60m' ? 120 : 180;
          const existing = readCandles(sym, tf);
          const fetchKey = `${providerTag}:${sym}:${tf}`;
          const lastFetchedMs = intradayHistoryFetchedAt.get(fetchKey);

          if (
            shouldSkipNetworkFetch({
              existing,
              tf,
              minNeeded,
              lastFetchedMs,
              forceRefresh: Boolean(params.forceRefresh),
            })
          ) {
            continue;
          }

          if (existing.length < minNeeded || params.forceRefresh) {
            if (rateLimit) await rateLimit();
            await withTimeout(
              fetchAndPersistCandles(sym, tf, Boolean(params.forceRefresh)).catch(() => null),
              INTRADAY_REQ_TIMEOUT_MS,
              null
            );
            intradayHistoryFetchedAt.set(fetchKey, Date.now());
          } else if (
            params.isUpstox &&
            (tf === '5m' || tf === '60m') &&
            isMissingTodayIntradayBars(existing, tf)
          ) {
            if (rateLimit) await rateLimit();
            await withTimeout(
              fetchUpstoxIntradayToday(sym, tf).catch(() => null),
              INTRADAY_REQ_TIMEOUT_MS,
              null
            );
            intradayHistoryFetchedAt.set(fetchKey, Date.now());
          }
        }

        const candles1D = readCandles(sym, '1D');
        const candles60m = params.include60m || params.include5m ? readCandles(sym, '60m') : [];
        const candles5m = params.include5m ? readCandles(sym, '5m') : [];
        let candles1W = params.include1W ? readCandles(sym, '1W') : [];
        if (params.include1W && candles1W.length < 30 && candles1D.length >= 60) {
          candles1W = buildWeeklyFromDaily(candles1D);
        }

        if (candles1D.length >= 30 || candles60m.length >= 60 || candles5m.length >= 120) {
          out.push({
            symbol: sym,
            candles5m,
            candles60m,
            candles1D,
            candles1W,
          });
        }
      } catch {
        // skip faulty symbol
      } finally {
        completedCount++;
        params.onSymbolLoaded?.(completedCount, params.symbols.length, sym);
      }
    }
  });

  await Promise.all(workers);
  return out;
}

interface BarOscPair {
  candle: Candle;
  dateKey: string;
  ctf: OscSnapshot;
  htf: OscSnapshot;
}

function buildCausalSeries(
  ctfCandles: Candle[],
  htfTf: CandleTf,
  htfCandles: Candle[]
): BarOscPair[] {
  const minHtfBars = htfTf === '1W' ? 20 : 25;
  if (ctfCandles.length < 40 || htfCandles.length < minHtfBars) return [];
  const state = new IncrementalTsiWtState();
  const tracker = new CausalHtfTracker(htfTf, htfCandles);
  const pairs: BarOscPair[] = [];
  for (let i = 0; i < ctfCandles.length; i++) {
    const candle = ctfCandles[i];
    const ctf = state.commitBar(candle);
    const htf = tracker.step(candle);
    pairs.push({
      candle,
      dateKey: getIstDateKey(candle.time),
      ctf,
      htf,
    });
  }
  return pairs;
}

function extractCheckpointsForDate(
  series: BarOscPair[],
  dateKey: string,
  direction: SignalDirection
): { bundle: TfCheckpointBundle | null; peakMovePct: number } {
  const dayIndices: number[] = [];
  for (let i = 0; i < series.length; i++) {
    if (series[i].dateKey === dateKey) dayIndices.push(i);
  }
  if (dayIndices.length === 0) {
    return { bundle: null, peakMovePct: 0 };
  }

  const firstIdx = dayIndices[0];
  const lastIdx = dayIndices[dayIndices.length - 1];
  const isBull = direction === 'BULL';

  const openCandle = series[firstIdx].candle;
  const openPrice = openCandle.open > 0 ? openCandle.open : openCandle.close;

  // Find peak intraday excursion bar for this direction
  let peakIdx = firstIdx;
  let peakPrice = isBull ? series[firstIdx].candle.high : series[firstIdx].candle.low;
  for (const idx of dayIndices) {
    const c = series[idx].candle;
    if (isBull ? c.high > peakPrice : c.low < peakPrice) {
      peakPrice = isBull ? c.high : c.low;
      peakIdx = idx;
    }
  }

  const peakMovePct =
    openPrice > 0
      ? isBull
        ? ((peakPrice - openPrice) / openPrice) * 100
        : ((openPrice - peakPrice) / openPrice) * 100
      : 0;

  // Locate Move Launch bar strictly on or before peakIdx where directional leg ignited
  let launchIdx = firstIdx;
  let bestLaunchScore = -1e9;
  for (const idx of dayIndices) {
    if (idx > peakIdx) break;
    const { candle, ctf, htf } = series[idx];
    const wtAligned = ctf.wtRegime === direction;
    const tsiAligned = ctf.tsiRegime === direction;
    const htfWtAligned = htf.wtRegime === direction;
    const vel = computeSpreadVelocity(ctf.wtSpread, ctf.prevWtSpread1);
    const tsiVel = computeSpreadVelocity(ctf.tsiSpread, ctf.prevTsiSpread1);
    const syncGap = Math.abs(ctf.wtBars - ctf.tsiBars);

    // Remaining move from this bar close to intraday peak
    const remMove =
      candle.close > 0
        ? isBull
          ? ((peakPrice - candle.close) / candle.close) * 100
          : ((candle.close - peakPrice) / candle.close) * 100
        : 0;

    let score = 0;
    if (wtAligned) score += 35;
    if (wtAligned && ctf.wtBars >= 1 && ctf.wtBars <= 3) score += 30;
    else if (wtAligned && ctf.wtBars <= 6) score += 15;
    if (tsiAligned) score += 16;
    if (tsiAligned && ctf.tsiBars <= 4) score += 12;
    if (htfWtAligned) score += 10;
    if (vel === 'EXPANDING') score += 14;
    if (tsiVel === 'EXPANDING') score += 8;
    if (syncGap <= 3) score += 10;
    score += clamp(remMove * 3, -10, 22);
    // Slight preference for earliest ignition when tied
    score -= (idx - firstIdx) * 0.15;

    if (score > bestLaunchScore) {
      bestLaunchScore = score;
      launchIdx = idx;
    }
  }

  const openSnap = buildCheckpointSnapshot(
    series[firstIdx].candle,
    series[firstIdx].ctf,
    series[firstIdx].htf
  );
  const launchSnap = buildCheckpointSnapshot(
    series[launchIdx].candle,
    series[launchIdx].ctf,
    series[launchIdx].htf
  );
  const closeSnap = buildCheckpointSnapshot(
    series[lastIdx].candle,
    series[lastIdx].ctf,
    series[lastIdx].htf
  );

  return {
    bundle: {
      open: openSnap,
      launch: launchSnap,
      close: closeSnap,
    },
    peakMovePct: r2(peakMovePct),
  };
}

const yieldToEventLoop = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function buildTop20DaysFromBundles(
  bundles: SymbolCandleBundle[],
  onCaptureProgress?: (done: number, total: number, symbol: string) => void
): Promise<{
  days: Top20DaySummary[];
  top20BullSetByDate: Map<string, Set<string>>;
  top20BearSetByDate: Map<string, Set<string>>;
}> {
  // Build daily close-to-close (or open-to-close) returns per symbol & date
  const dateCoverage = new Map<string, number>();
  const returnsByDate = new Map<
    string,
    Array<{
      bundle: SymbolCandleBundle;
      dayReturnPct: number;
      openPrice: number;
      closePrice: number;
    }>
  >();

  for (const b of bundles) {
    const d1 = b.candles1D;
    if (d1.length >= 2) {
      for (let i = 1; i < d1.length; i++) {
        const prevClose = d1[i - 1].close;
        const curr = d1[i];
        if (!(prevClose > 0) || !(curr.close > 0)) continue;
        const pct = ((curr.close - prevClose) / prevClose) * 100;
        if (!Number.isFinite(pct) || Math.abs(pct) > 22) continue;
        const dateKey = getIstDateKey(curr.time);
        dateCoverage.set(dateKey, (dateCoverage.get(dateKey) ?? 0) + 1);
        let arr = returnsByDate.get(dateKey);
        if (!arr) {
          arr = [];
          returnsByDate.set(dateKey, arr);
        }
        arr.push({
          bundle: b,
          dayReturnPct: pct,
          openPrice: curr.open > 0 ? curr.open : prevClose,
          closePrice: curr.close,
        });
      }
    }
  }

  const minCov = Math.max(3, Math.floor(bundles.length * 0.35));
  const validDates = Array.from(dateCoverage.entries())
    .filter(([, cnt]) => cnt >= minCov)
    .map(([d]) => d)
    .sort((a, b) => a.localeCompare(b))
    .slice(-TARGET_TOP20_DAYS);

  const selectedDateSet = new Set(validDates);

  // Build causal series ONLY for symbols that appear in at least one Top-20 list over the last 30 days
  const bullLeadersByDate = new Map<
    string,
    Array<{ bundle: SymbolCandleBundle; dayReturnPct: number; openPrice: number; closePrice: number }>
  >();
  const bearLeadersByDate = new Map<
    string,
    Array<{ bundle: SymbolCandleBundle; dayReturnPct: number; openPrice: number; closePrice: number }>
  >();
  const involvedSymbols = new Set<string>();

  const targetsBySymbol = new Map<string, Array<{ date: string; direction: SignalDirection }>>();
  const addTarget = (sym: string, date: string, direction: SignalDirection) => {
    let list = targetsBySymbol.get(sym);
    if (!list) {
      list = [];
      targetsBySymbol.set(sym, list);
    }
    list.push({ date, direction });
  };

  for (const d of validDates) {
    const list = returnsByDate.get(d) ?? [];
    const bulls = list
      .filter((x) => x.dayReturnPct > 0)
      .sort((a, b) => b.dayReturnPct - a.dayReturnPct)
      .slice(0, 20);
    const bears = list
      .filter((x) => x.dayReturnPct < 0)
      .sort((a, b) => a.dayReturnPct - b.dayReturnPct)
      .slice(0, 20);
    bullLeadersByDate.set(d, bulls);
    bearLeadersByDate.set(d, bears);
    for (const item of bulls) {
      involvedSymbols.add(item.bundle.symbol);
      addTarget(item.bundle.symbol, d, 'BULL');
    }
    for (const item of bears) {
      involvedSymbols.add(item.bundle.symbol);
      addTarget(item.bundle.symbol, d, 'BEAR');
    }
  }

  type ExtractedDayCapture = {
    res5: ReturnType<typeof extractCheckpointsForDate>;
    res60: ReturnType<typeof extractCheckpointsForDate>;
    res1D: ReturnType<typeof extractCheckpointsForDate>;
  };
  const extractedByTarget = new Map<string, ExtractedDayCapture>();

  const involvedCount = involvedSymbols.size;
  let involvedProcessed = 0;

  // Stream causal series ONE symbol at a time and keep only the lightweight checkpoint summaries
  for (const b of bundles) {
    if (!involvedSymbols.has(b.symbol)) continue;
    involvedProcessed += 1;
    onCaptureProgress?.(involvedProcessed, involvedCount, b.symbol);

    const s5 =
      b.candles5m.length >= 60 && b.candles60m.length >= 25
        ? buildCausalSeries(b.candles5m, '60m', b.candles60m)
        : [];
    const s60 =
      b.candles60m.length >= 40 && b.candles1D.length >= 25
        ? buildCausalSeries(b.candles60m, '1D', b.candles1D)
        : [];
    const w1 =
      b.candles1W.length >= 20
        ? b.candles1W
        : b.candles1D.length >= 60
          ? buildWeeklyFromDaily(b.candles1D)
          : [];
    const s1D =
      b.candles1D.length >= 60 && w1.length >= 20
        ? buildCausalSeries(b.candles1D, '1W', w1)
        : [];

    const symTargets = targetsBySymbol.get(b.symbol) ?? [];
    for (const tgt of symTargets) {
      extractedByTarget.set(`${tgt.date}|${tgt.direction}|${b.symbol}`, {
        res5: extractCheckpointsForDate(s5, tgt.date, tgt.direction),
        res60: extractCheckpointsForDate(s60, tgt.date, tgt.direction),
        res1D: extractCheckpointsForDate(s1D, tgt.date, tgt.direction),
      });
    }

    if (involvedProcessed % 2 === 0) {
      await yieldToEventLoop();
    }
  }

  const emptyCapture = (): ExtractedDayCapture => ({
    res5: extractCheckpointsForDate([], '', 'BULL'),
    res60: extractCheckpointsForDate([], '', 'BULL'),
    res1D: extractCheckpointsForDate([], '', 'BULL'),
  });

  const days: Top20DaySummary[] = [];
  const top20BullSetByDate = new Map<string, Set<string>>();
  const top20BearSetByDate = new Map<string, Set<string>>();

  // Newest date first
  for (let i = validDates.length - 1; i >= 0; i--) {
    if ((validDates.length - 1 - i) % 5 === 0) {
      await yieldToEventLoop();
    }
    const d = validDates[i];
    if (!selectedDateSet.has(d)) continue;
    const bulls = bullLeadersByDate.get(d) ?? [];
    const bears = bearLeadersByDate.get(d) ?? [];

    const bullSet = new Set<string>();
    const bearSet = new Set<string>();

    const bullTop20: Top20PerformerCapture[] = bulls.map((item, idx) => {
      bullSet.add(item.bundle.symbol);
      const ext =
        extractedByTarget.get(`${d}|BULL|${item.bundle.symbol}`) ?? emptyCapture();
      const peakMovePct = Math.max(
        ext.res5.peakMovePct,
        ext.res60.peakMovePct,
        ext.res1D.peakMovePct,
        r2(item.dayReturnPct)
      );
      return {
        rank: idx + 1,
        symbol: item.bundle.symbol,
        date: d,
        direction: 'BULL',
        dayReturnPct: r2(item.dayReturnPct),
        peakMovePct: r2(peakMovePct),
        openPrice: r2(item.openPrice),
        closePrice: r2(item.closePrice),
        checkpoints5m: ext.res5.bundle,
        checkpoints60m: ext.res60.bundle,
        checkpoints1D: ext.res1D.bundle,
      };
    });

    const bearTop20: Top20PerformerCapture[] = bears.map((item, idx) => {
      bearSet.add(item.bundle.symbol);
      const ext =
        extractedByTarget.get(`${d}|BEAR|${item.bundle.symbol}`) ?? emptyCapture();
      const peakMovePct = Math.max(
        ext.res5.peakMovePct,
        ext.res60.peakMovePct,
        ext.res1D.peakMovePct,
        r2(Math.abs(item.dayReturnPct))
      );
      return {
        rank: idx + 1,
        symbol: item.bundle.symbol,
        date: d,
        direction: 'BEAR',
        dayReturnPct: r2(item.dayReturnPct),
        peakMovePct: r2(peakMovePct),
        openPrice: r2(item.openPrice),
        closePrice: r2(item.closePrice),
        checkpoints5m: ext.res5.bundle,
        checkpoints60m: ext.res60.bundle,
        checkpoints1D: ext.res1D.bundle,
      };
    });

    top20BullSetByDate.set(d, bullSet);
    top20BearSetByDate.set(d, bearSet);
    days.push({ date: d, bullTop20, bearTop20 });
  }

  return { days, top20BullSetByDate, top20BearSetByDate };
}

export async function getIntradayTop20Capture(params?: {
  watchlist?: WatchlistKey;
  forceRefresh?: boolean;
  maxSymbols?: number;
}): Promise<IntradayTop20CapturePayload> {
  const watchlist: WatchlistKey = params?.watchlist ?? 'fno';
  const activeProvider = getActiveDataProvider();
  const isUpstox = activeProvider.id === 'upstox_readonly';
  const snapshotKey = `${activeProvider.id}|top20|${watchlist}`;

  if (!params?.forceRefresh) {
    const mem = top20MemoryCache.get(snapshotKey);
    if (mem && Date.now() - mem.cachedAt < TOP20_CACHE_TTL_MS) {
      return mem.payload;
    }
  }

  const persisted = !params?.maxSymbols
    ? getIntradayTop20Snapshot(snapshotKey, {
        watchlist,
        provider: activeProvider.id,
      })
    : null;

  if (!params?.forceRefresh && persisted && persisted.providerUsed === activeProvider.id) {
    const ageMs = Date.now() - Date.parse(persisted.updatedAt);
    if (Number.isFinite(ageMs) && ageMs < TOP20_CACHE_TTL_MS && persisted.days.length > 0) {
      top20MemoryCache.set(snapshotKey, { payload: persisted, cachedAt: Date.now() - ageMs });
      return persisted;
    }
  }

  const runCapture = async (): Promise<IntradayTop20CapturePayload> => {
    if (watchlist === 'all') {
      await ensureAllNseSymbols();
    }
    const allSymbols = getWatchlistSymbols(watchlist);
    const cap =
      params?.maxSymbols && params.maxSymbols > 0
        ? Math.min(allSymbols.length, params.maxSymbols)
        : watchlist === 'nifty50' || watchlist === 'personal' || watchlist === 'fno'
          ? allSymbols.length
          : Math.min(allSymbols.length, 225);
    const symbols = allSymbols.slice(0, cap);

    const bundles = await loadSymbolIntradayHistory({
      symbols,
      isUpstox,
      include5m: true,
      include60m: true,
      include1W: true,
      forceRefresh: Boolean(params?.forceRefresh),
    });

    const { days } = await buildTop20DaysFromBundles(bundles);

    const payload: IntradayTop20CapturePayload = {
      watchlist,
      providerUsed: activeProvider.id,
      updatedAt: new Date().toISOString(),
      symbolsScanned: bundles.length,
      daysCaptured: days.length,
      scanning: false,
      scanProgress: null,
      days,
    };

    top20MemoryCache.set(snapshotKey, { payload, cachedAt: Date.now() });
    if (!params?.maxSymbols) {
      saveIntradayTop20Snapshot(snapshotKey, payload);
    }
    return payload;
  };

  let inFlight = top20InFlight.get(snapshotKey);
  if (!inFlight) {
    inFlight = runCapture().finally(() => {
      top20InFlight.delete(snapshotKey);
    });
    inFlight.catch(() => null);
    top20InFlight.set(snapshotKey, inFlight);
  }

  // SWR: immediately return persisted snapshot if available while refreshing in background
  if (persisted && persisted.days.length > 0 && !params?.forceRefresh) {
    return {
      ...persisted,
      scanning: true,
    };
  }

  return inFlight;
}

// ============================================================================
// SEGMENT 1 / 2 / 3 SHARED EVALUATION & BACKTEST ENGINE
// ============================================================================

export function scoreIntradayBlueprintMatch(
  bp: IntradayBlueprint,
  ctf: Pick<OscSnapshot, 'wt1' | 'wtBars' | 'scaledTsi' | 'tsiRegime' | 'wtRegime'>,
  htf: Pick<OscSnapshot, 'wt1' | 'wtBars' | 'scaledTsi' | 'tsiRegime' | 'wtRegime'>,
  sessionBucket: Exclude<IntradaySessionWindow, 'ALL'>
): number {
  let sim = 0;
  if (classifyOscZone(ctf.wt1) === bp.ctfWtZone) sim += 0.22;
  if (bucketFreshness(ctf.wtBars) === bp.ctfWtFreshness) sim += 0.14;
  if (classifyOscZone(ctf.scaledTsi) === bp.ctfTsiZone) sim += 0.14;
  if (ctf.tsiRegime === bp.ctfTsiRegime) sim += 0.1;
  if (classifyOscZone(htf.wt1) === bp.htfWtZone) sim += 0.16;
  if (htf.wtRegime === bp.htfWtRegime) sim += 0.08;
  if (classifyOscZone(htf.scaledTsi) === bp.htfTsiZone) sim += 0.08;
  if (htf.tsiRegime === bp.htfTsiRegime) sim += 0.04;
  if (bp.sessionWindow === 'ALL' || bp.sessionWindow === sessionBucket) sim += 0.04;
  return sim;
}

export interface LiveIntradayEvaluationResult {
  pick: LiveReversalAlert | null;
  blockedByExhaustion: boolean;
}

export function evaluateLiveIntradayAtIndex(params: {
  symbol: string;
  ctf: IntradayScanTf;
  series: BarOscPair[];
  idx: number;
  provenBlueprints: IntradayBlueprint[];
}): LiveIntradayEvaluationResult {
  const { symbol, ctf, series, idx, provenBlueprints } = params;
  if (idx < 49 || idx >= series.length) {
    return { pick: null, blockedByExhaustion: false };
  }

  const { candle, ctf: snapCtf, htf: snapHtf } = series[idx];

  if (snapCtf.wtRegime === 'NEUTRAL') {
    return { pick: null, blockedByExhaustion: false };
  }

  const direction: SignalDirection = snapCtf.wtRegime;
  const isBull = direction === 'BULL';

  if (isIntradayExhaustionBlocked(direction, snapCtf, snapHtf)) {
    return { pick: null, blockedByExhaustion: true };
  }

  // Fresh intraday ignition: 1-3b WT cross or fresh 1-3b TSI cross with aligned WT
  const freshWt = snapCtf.wtBars >= 1 && snapCtf.wtBars <= 3;
  const freshTsi = snapCtf.tsiBars >= 1 && snapCtf.tsiBars <= 3 && snapCtf.tsiRegime === direction;
  if (!freshWt && !freshTsi) {
    return { pick: null, blockedByExhaustion: false };
  }

  const spreadVel = computeSpreadVelocity(snapCtf.wtSpread, snapCtf.prevWtSpread1);
  const tsiVel = computeSpreadVelocity(snapCtf.tsiSpread, snapCtf.prevTsiSpread1);
  const syncGap = Math.abs(snapCtf.wtBars - snapCtf.tsiBars);
  const sessionBucket = classifySessionWindow(candle.time);

  // Depth check at turn: avoid chasing extended mid-trend bars
  if (isBull && snapCtf.wt1 > 22) return { pick: null, blockedByExhaustion: false };
  if (!isBull && snapCtf.wt1 < -22) return { pick: null, blockedByExhaustion: false };

  let score = 46;
  if (freshWt) score += snapCtf.wtBars <= 2 ? 16 : 12;
  if (snapCtf.tsiRegime === direction) score += snapCtf.tsiBars <= 3 ? 11 : 6;
  if (snapHtf.wtRegime === direction) score += 8;
  if (snapHtf.tsiRegime === direction) score += 6;
  if (spreadVel === 'EXPANDING') score += 7;
  if (tsiVel === 'EXPANDING') score += 4;
  if (syncGap <= 2) score += 7;
  else if (syncGap <= 4) score += 4;
  if (isBull && snapCtf.wt1 <= -20) score += 6;
  if (!isBull && snapCtf.wt1 >= 20) score += 6;

  // Match against Segment 2 Proven Blueprints (N >= 20 && OOS >= 6)
  let bestBp: IntradayBlueprint | null = null;
  let bestSim = 0;
  for (const bp of provenBlueprints) {
    if (bp.direction !== direction) continue;
    const sim = scoreIntradayBlueprintMatch(bp, snapCtf, snapHtf, sessionBucket);
    if (sim > bestSim) {
      bestSim = sim;
      bestBp = bp;
    }
  }
  if (bestBp && bestSim >= 0.45) {
    score += Math.round((bestBp.score / 100) * 14 * bestSim);
  }

  const finalScore = Math.round(clamp(score, 10, 99));

  const proof = bestBp
    ? {
        oosWinRate: bestBp.oosWinRate,
        oosProfitFactor: bestBp.oosProfitFactor,
        oosAvgMovePct: bestBp.oosAvgMovePct,
        oosAvgMfePct: bestBp.oosAvgMfePct,
        oosAvgMaePct: bestBp.oosAvgMaePct,
        totalSamples: bestBp.totalSamples,
        oosSamples: bestBp.oosSamples,
        meetsMinSamples: bestBp.meetsMinSamples,
      }
    : {
        oosWinRate: 0,
        oosProfitFactor: 0,
        oosAvgMovePct: 0,
        oosAvgMfePct: 0,
        oosAvgMaePct: 0,
        totalSamples: 0,
        oosSamples: 0,
        meetsMinSamples: false,
      };

  const pick: LiveReversalAlert = {
    id: `intraday_${symbol}_${ctf}_${candle.time}_${direction}`,
    source: 'intraday',
    symbol,
    timeframe: ctf,
    direction,
    setupRank: 0,
    setupScore: finalScore,
    setupId: bestBp?.id ?? `intraday_${ctf}_${direction}_${classifyOscZone(snapHtf.wt1)}`,
    triggerTime: candle.time,
    triggerTimeIst: formatIstTimestamp(candle.time),
    ltp: r2(candle.close),
    ctfWt1: r2(snapCtf.wt1),
    ctfWt2: r2(snapCtf.wt2),
    ctfWtRegime: snapCtf.wtRegime,
    ctfWtBars: snapCtf.wtBars,
    ctfWtZone: classifyOscZone(snapCtf.wt1),
    ctfTsi: r2(snapCtf.scaledTsi),
    ctfTsiSig: r2(snapCtf.scaledTsiSig),
    ctfTsiRegime: snapCtf.tsiRegime,
    ctfTsiBars: snapCtf.tsiBars,
    ctfTsiZone: classifyOscZone(snapCtf.scaledTsi),
    htfWt1: r2(snapHtf.wt1),
    htfWt2: r2(snapHtf.wt2),
    htfWtRegime: snapHtf.wtRegime,
    htfWtBars: snapHtf.wtBars,
    htfWtSlope: snapHtf.wtSlope,
    htfWtZone: classifyOscZone(snapHtf.wt1),
    htfTsi: r2(snapHtf.scaledTsi),
    htfTsiSig: r2(snapHtf.scaledTsiSig),
    htfTsiRegime: snapHtf.tsiRegime,
    htfTsiBars: snapHtf.tsiBars,
    htfTsiSlope: snapHtf.tsiSlope,
    htfTsiZone: classifyOscZone(snapHtf.scaledTsi),
    spreadVelocity: spreadVel,
    wtTsiSyncGap: syncGap,
    sessionBucket,
    top20HitRate: bestBp?.top20HitRatePct,
    matchedRuleSummary: `${sessionBucket} · ${spreadVel} spread · Sync ${syncGap}b${
      bestBp ? ` · Top20 Hit ${bestBp.top20HitRatePct.toFixed(1)}%` : ''
    }`,
    proof,
  };

  return { pick, blockedByExhaustion: false };
}

export function evaluateLiveIntradayForSymbol(params: {
  symbol: string;
  ctf: IntradayScanTf;
  candlesByTf: Partial<Record<CandleTf, Candle[]>>;
  provenBlueprints: IntradayBlueprint[];
}): LiveIntradayEvaluationResult {
  const { symbol, ctf, candlesByTf, provenBlueprints } = params;
  const ctfCandles = candlesByTf[ctf] ?? [];
  const htfTf: CandleTf = ctf === '5m' ? '60m' : ctf === '60m' ? '1D' : '1W';
  let htfCandles = candlesByTf[htfTf] ?? [];
  if (ctf === '1D' && htfCandles.length < 25 && ctfCandles.length >= 60) {
    htfCandles = buildWeeklyFromDaily(ctfCandles);
  }

  const minHtfBars = htfTf === '1W' ? 20 : 25;
  if (ctfCandles.length < 60 || htfCandles.length < minHtfBars) {
    return { pick: null, blockedByExhaustion: false };
  }

  const series = buildCausalSeries(ctfCandles, htfTf, htfCandles);
  if (series.length < 50) return { pick: null, blockedByExhaustion: false };

  return evaluateLiveIntradayAtIndex({
    symbol,
    ctf,
    series,
    idx: series.length - 1,
    provenBlueprints,
  });
}

function buildHeatmapFromTop20(
  captures: Top20PerformerCapture[],
  timeframe: IntradayScanTf,
  sessionWindow: IntradaySessionWindow,
  direction: SignalDirection
): IntradayTop20FingerprintCell[] {
  const dirCaps = captures.filter((c) => c.direction === direction);
  const buckets = new Map<
    string,
    {
      htfWtZone: OscZone;
      htfTsiZone: OscZone;
      snaps: OscCheckpointSnapshot[];
      peakSum: number;
    }
  >();

  let matchedTotal = 0;
  for (const cap of dirCaps) {
    const bundle =
      timeframe === '5m'
        ? cap.checkpoints5m
        : timeframe === '60m'
          ? cap.checkpoints60m
          : cap.checkpoints1D;
    const launch = bundle?.launch;
    if (!launch) continue;
    if (timeframe !== '1D' && sessionWindow !== 'ALL' && launch.sessionWindow !== sessionWindow) {
      continue;
    }
    matchedTotal++;
    const key = `${launch.htfWtZone}|${launch.htfTsiZone}`;
    let b = buckets.get(key);
    if (!b) {
      b = {
        htfWtZone: launch.htfWtZone,
        htfTsiZone: launch.htfTsiZone,
        snaps: [],
        peakSum: 0,
      };
      buckets.set(key, b);
    }
    b.snaps.push(launch);
    b.peakSum += cap.peakMovePct;
  }

  const cells: IntradayTop20FingerprintCell[] = [];
  for (const b of buckets.values()) {
    const n = b.snaps.length;
    const expCount = b.snaps.filter((s) => s.wtSpreadVelocity === 'EXPANDING').length;
    cells.push({
      htfWtZone: b.htfWtZone,
      htfTsiZone: b.htfTsiZone,
      direction,
      top20Count: n,
      top20SharePct: matchedTotal > 0 ? r2((n / matchedTotal) * 100) : 0,
      avgPeakMovePct: r2(b.peakSum / n),
      avgLaunchCtfWt: r2(b.snaps.reduce((s, x) => s + x.wt1, 0) / n),
      avgLaunchCtfTsi: r2(b.snaps.reduce((s, x) => s + x.scaledTsi, 0) / n),
      avgSyncGap: r2(b.snaps.reduce((s, x) => s + x.wtTsiSyncGap, 0) / n),
      expandingSharePct: r2((expCount / n) * 100),
    });
  }

  return cells.sort((a, b) => b.top20Count - a.top20Count || b.avgPeakMovePct - a.avgPeakMovePct);
}

interface RawIntradaySimTrade {
  symbol: string;
  date: string;
  direction: SignalDirection;
  sessionBucket: Exclude<IntradaySessionWindow, 'ALL'>;
  signalTime: number;
  entryTime: number;
  entryPrice: number;
  exitTime: number;
  exitPrice: number;
  netPct: number;
  mfePct: number;
  maePct: number;
  becameTop20: boolean;
  spreadVelocity: SpreadVelocity;
  wtTsiSyncGap: number;
  ctfWt1: number;
  ctfWtBars: number;
  ctfWtZone: OscZone;
  ctfWtFreshness: FreshnessBucket;
  ctfTsi: number;
  ctfTsiBars: number;
  ctfTsiZone: OscZone;
  ctfTsiRegime: OscRegime;
  htfWt1: number;
  htfWtRegime: OscRegime;
  htfWtZone: OscZone;
  htfTsi: number;
  htfTsiRegime: OscRegime;
  htfTsiZone: OscZone;
}

async function simulateIntradayForTimeframe(params: {
  runId: string;
  timeframe: IntradayScanTf;
  config: IntradayBacktestConfig;
  activeProviderId: DataProviderId;
  bundles: SymbolCandleBundle[];
  days: Top20DaySummary[];
  allCaptures: Top20PerformerCapture[];
  top20BullSetByDate: Map<string, Set<string>>;
  top20BearSetByDate: Map<string, Set<string>>;
  progressOffset: number;
  baseTradesFound: number;
  tfStepLabel: string;
}): Promise<IntradayBacktestRunResult> {
  const {
    runId,
    timeframe,
    config,
    activeProviderId,
    bundles,
    days,
    allCaptures,
    top20BullSetByDate,
    top20BearSetByDate,
    progressOffset,
    baseTradesFound,
    tfStepLabel,
  } = params;

  const tfConfig: IntradayBacktestConfig = {
    ...config,
    timeframe,
  };

  const bullCaps = allCaptures.filter((c) => c.direction === 'BULL');
  const bearCaps = allCaptures.filter((c) => c.direction === 'BEAR');

  const getLaunchSnap = (c: Top20PerformerCapture): OscCheckpointSnapshot | null =>
    timeframe === '5m'
      ? c.checkpoints5m?.launch ?? null
      : timeframe === '60m'
        ? c.checkpoints60m?.launch ?? null
        : c.checkpoints1D?.launch ?? null;

  const bullLaunches = bullCaps.map(getLaunchSnap).filter((x): x is OscCheckpointSnapshot => x !== null);
  const bearLaunches = bearCaps.map(getLaunchSnap).filter((x): x is OscCheckpointSnapshot => x !== null);

  const segment1Summary = {
    top20BullSamples: bullCaps.length,
    top20BearSamples: bearCaps.length,
    avgBullDayPct: bullCaps.length ? r2(bullCaps.reduce((s, c) => s + c.dayReturnPct, 0) / bullCaps.length) : 0,
    avgBearDayPct: bearCaps.length ? r2(bearCaps.reduce((s, c) => s + c.dayReturnPct, 0) / bearCaps.length) : 0,
    avgBullPeakPct: bullCaps.length ? r2(bullCaps.reduce((s, c) => s + c.peakMovePct, 0) / bullCaps.length) : 0,
    avgBearPeakPct: bearCaps.length ? r2(bearCaps.reduce((s, c) => s + c.peakMovePct, 0) / bearCaps.length) : 0,
    bullExpandingLaunchPct: bullLaunches.length
      ? r2(
          (bullLaunches.filter((s) => s.wtSpreadVelocity === 'EXPANDING').length /
            bullLaunches.length) *
            100
        )
      : 0,
    bearExpandingLaunchPct: bearLaunches.length
      ? r2(
          (bearLaunches.filter((s) => s.wtSpreadVelocity === 'EXPANDING').length /
            bearLaunches.length) *
            100
        )
      : 0,
    avgBullSyncGap: bullLaunches.length
      ? r2(bullLaunches.reduce((s, x) => s + x.wtTsiSyncGap, 0) / bullLaunches.length)
      : 0,
    avgBearSyncGap: bearLaunches.length
      ? r2(bearLaunches.reduce((s, x) => s + x.wtTsiSyncGap, 0) / bearLaunches.length)
      : 0,
  };

  const segment1HeatmapBull = buildHeatmapFromTop20(
    allCaptures,
    timeframe,
    tfConfig.sessionWindow,
    'BULL'
  );
  const segment1HeatmapBear = buildHeatmapFromTop20(
    allCaptures,
    timeframe,
    tfConfig.sessionWindow,
    'BEAR'
  );

  currentIntradayProgress.timeframe = timeframe;
  currentIntradayProgress.stage = 'simulating';
  currentIntradayProgress.message = `Simulating ${tfStepLabel} triggers across ${bundles.length} stocks...`;

  const htfTf: CandleTf = timeframe === '5m' ? '60m' : timeframe === '60m' ? '1D' : '1W';
  const rawTrades: RawIntradaySimTrade[] = [];
  let exhaustionBlockedCount = 0;
  const roundTripCostPct = (tfConfig.costBps * 2) / 100;
  const cooldownBars = timeframe === '5m' ? 4 : 2;
  const maxHoldBars =
    tfConfig.holdExitMode === '6b'
      ? 6
      : tfConfig.holdExitMode === '12b'
        ? 12
        : tfConfig.holdExitMode === '24b'
          ? 24
          : timeframe === '1D'
            ? 6
            : 75;

  for (let bIdx = 0; bIdx < bundles.length; bIdx++) {
    if (bIdx > 0 && bIdx % 2 === 0) {
      await yieldToEventLoop();
    }
    const b = bundles[bIdx];
    currentIntradayProgress.processedSymbols = progressOffset + bIdx + 1;
    currentIntradayProgress.currentSymbol = b.symbol;

    const ctfCandles =
      timeframe === '5m' ? b.candles5m : timeframe === '60m' ? b.candles60m : b.candles1D;
    const htfCandles =
      timeframe === '5m'
        ? b.candles60m
        : timeframe === '60m'
          ? b.candles1D
          : b.candles1W.length >= 20
            ? b.candles1W
            : buildWeeklyFromDaily(b.candles1D);
    const series = buildCausalSeries(ctfCandles, htfTf, htfCandles);
    if (series.length < 75) continue;

    let lastBullSignalIdx = -999;
    let lastBearSignalIdx = -999;

    for (let i = 55; i < series.length - 2; i++) {
      const { candle, dateKey, ctf: snapCtf, htf: snapHtf } = series[i];
      const mins = getIstMinutesOfDay(candle.time);
      if (timeframe !== '1D' && mins > 915) continue;
      const sessionBucket = classifySessionWindow(candle.time);
      if (
        timeframe !== '1D' &&
        tfConfig.sessionWindow !== 'ALL' &&
        sessionBucket !== tfConfig.sessionWindow
      ) {
        continue;
      }
      if (snapCtf.wtRegime === 'NEUTRAL') continue;
      const dir: SignalDirection = snapCtf.wtRegime;
      const isBull = dir === 'BULL';

      if (i - (isBull ? lastBullSignalIdx : lastBearSignalIdx) < cooldownBars) {
        continue;
      }

      if (isIntradayExhaustionBlocked(dir, snapCtf, snapHtf)) {
        exhaustionBlockedCount++;
        continue;
      }

      const freshWt = snapCtf.wtBars >= 1 && snapCtf.wtBars <= 3;
      const freshTsi = snapCtf.tsiBars >= 1 && snapCtf.tsiBars <= 3 && snapCtf.tsiRegime === dir;
      if (!freshWt && !freshTsi) continue;
      if (isBull && snapCtf.wt1 > 22) continue;
      if (!isBull && snapCtf.wt1 < -22) continue;

      if (isBull) lastBullSignalIdx = i;
      else lastBearSignalIdx = i;

      const nextCandle = series[i + 1].candle;
      const entryTime = nextCandle.time;
      const entryPrice = nextCandle.open > 0 ? nextCandle.open : candle.close;
      if (!(entryPrice > 0)) continue;

      let exitIdx = Math.min(series.length - 1, i + 1 + maxHoldBars - 1);
      if (timeframe !== '1D' && tfConfig.holdExitMode === 'eod_1520') {
        let eodIdx = i + 1;
        for (let j = i + 1; j < series.length; j++) {
          const jDate = series[j].dateKey;
          if (jDate !== dateKey) break;
          eodIdx = j;
          if (getIstMinutesOfDay(series[j].candle.time) >= 920) {
            break;
          }
        }
        exitIdx = eodIdx;
      }

      let maxFav = 0;
      let maxAdv = 0;
      for (let j = i + 1; j <= exitIdx; j++) {
        const fc = series[j].candle;
        const fav = isBull
          ? ((fc.high - entryPrice) / entryPrice) * 100
          : ((entryPrice - fc.low) / entryPrice) * 100;
        const adv = isBull
          ? ((fc.low - entryPrice) / entryPrice) * 100
          : ((entryPrice - fc.high) / entryPrice) * 100;
        if (fav > maxFav) maxFav = fav;
        if (adv < maxAdv) maxAdv = adv;
      }

      const exitCandle = series[exitIdx].candle;
      const exitPrice = exitCandle.close;
      const rawPct = isBull
        ? ((exitPrice - entryPrice) / entryPrice) * 100
        : ((entryPrice - exitPrice) / entryPrice) * 100;
      if (!Number.isFinite(rawPct) || Math.abs(rawPct) > 22) continue;

      const netPct = rawPct - roundTripCostPct;
      const becameTop20 = isBull
        ? Boolean(top20BullSetByDate.get(dateKey)?.has(b.symbol))
        : Boolean(top20BearSetByDate.get(dateKey)?.has(b.symbol));

      rawTrades.push({
        symbol: b.symbol,
        date: dateKey,
        direction: dir,
        sessionBucket,
        signalTime: candle.time,
        entryTime,
        entryPrice,
        exitTime: exitCandle.time,
        exitPrice,
        netPct,
        mfePct: Math.max(0, maxFav),
        maePct: Math.min(0, maxAdv),
        becameTop20,
        spreadVelocity: computeSpreadVelocity(snapCtf.wtSpread, snapCtf.prevWtSpread1),
        wtTsiSyncGap: Math.abs(snapCtf.wtBars - snapCtf.tsiBars),
        ctfWt1: snapCtf.wt1,
        ctfWtBars: snapCtf.wtBars,
        ctfWtZone: classifyOscZone(snapCtf.wt1),
        ctfWtFreshness: bucketFreshness(snapCtf.wtBars),
        ctfTsi: snapCtf.scaledTsi,
        ctfTsiBars: snapCtf.tsiBars,
        ctfTsiZone: classifyOscZone(snapCtf.scaledTsi),
        ctfTsiRegime: snapCtf.tsiRegime,
        htfWt1: snapHtf.wt1,
        htfWtRegime: snapHtf.wtRegime,
        htfWtZone: classifyOscZone(snapHtf.wt1),
        htfTsi: snapHtf.scaledTsi,
        htfTsiRegime: snapHtf.tsiRegime,
        htfTsiZone: classifyOscZone(snapHtf.scaledTsi),
      });
    }
    currentIntradayProgress.tradesFound = baseTradesFound + rawTrades.length;
  }

  currentIntradayProgress.stage = 'ranking';
  currentIntradayProgress.message = `Ranking 70% IS / 30% OOS ${tfStepLabel} blueprints...`;

  rawTrades.sort((a, b) => a.signalTime - b.signalTime);
  const splitIdx = Math.floor(rawTrades.length * 0.7);
  const isSplitCutoffTime =
    rawTrades.length > 0
      ? rawTrades[Math.min(rawTrades.length - 1, splitIdx)].signalTime
      : Math.floor(Date.now() / 1000);
  const isSplitCutoffIst = formatIstTimestamp(isSplitCutoffTime);

  interface BpGroup {
    key: string;
    direction: SignalDirection;
    ctfWtZone: OscZone;
    ctfWtFreshness: FreshnessBucket;
    ctfTsiZone: OscZone;
    ctfTsiRegime: OscRegime;
    htfWtZone: OscZone;
    htfWtRegime: OscRegime;
    htfTsiZone: OscZone;
    htfTsiRegime: OscRegime;
    isTrades: RawIntradaySimTrade[];
    oosTrades: RawIntradaySimTrade[];
    allTrades: RawIntradaySimTrade[];
  }

  const groups = new Map<string, BpGroup>();
  const finalizedTrades: IntradayBacktestTrade[] = [];

  for (let i = 0; i < rawTrades.length; i++) {
    const t = rawTrades[i];
    const split: 'IS' | 'OOS' = i < splitIdx ? 'IS' : 'OOS';
    const bpId = `${timeframe}_${t.direction}_${t.ctfWtZone}_${t.ctfWtFreshness}_${t.ctfTsiRegime}_${t.htfWtZone}_${t.htfTsiRegime}`;
    let g = groups.get(bpId);
    if (!g) {
      g = {
        key: bpId,
        direction: t.direction,
        ctfWtZone: t.ctfWtZone,
        ctfWtFreshness: t.ctfWtFreshness,
        ctfTsiZone: t.ctfTsiZone,
        ctfTsiRegime: t.ctfTsiRegime,
        htfWtZone: t.htfWtZone,
        htfWtRegime: t.htfWtRegime,
        htfTsiZone: t.htfTsiZone,
        htfTsiRegime: t.htfTsiRegime,
        isTrades: [],
        oosTrades: [],
        allTrades: [],
      };
      groups.set(bpId, g);
    }
    g.allTrades.push(t);
    if (split === 'IS') g.isTrades.push(t);
    else g.oosTrades.push(t);
  }

  const scoreMap = new Map<string, number>();
  const allBlueprints: IntradayBlueprint[] = [];

  for (const g of groups.values()) {
    const total = g.allTrades.length;
    const isN = g.isTrades.length;
    const oosN = g.oosTrades.length;
    if (total < 5) continue;

    const evalPool = oosN >= 3 ? g.oosTrades : g.allTrades;
    const wins = evalPool.filter((x) => x.netPct > 0);
    const losses = evalPool.filter((x) => x.netPct <= 0);
    const winRate = (wins.length / evalPool.length) * 100;
    const grossWin = wins.reduce((s, x) => s + x.netPct, 0);
    const grossLoss = Math.abs(losses.reduce((s, x) => s + x.netPct, 0));
    const pf = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 3.5 : 1;
    const avgMove = evalPool.reduce((s, x) => s + x.netPct, 0) / evalPool.length;
    const avgMfe = evalPool.reduce((s, x) => s + x.mfePct, 0) / evalPool.length;
    const avgMae = evalPool.reduce((s, x) => s + x.maePct, 0) / evalPool.length;
    const isWinRate = isN ? (g.isTrades.filter((x) => x.netPct > 0).length / isN) * 100 : winRate;

    const top20Hits = g.allTrades.filter((x) => x.becameTop20).length;
    const top20HitRatePct = (top20Hits / total) * 100;
    const expShare = g.allTrades.filter((x) => x.spreadVelocity === 'EXPANDING').length / total;
    const avgSyncGap = g.allTrades.reduce((s, x) => s + x.wtTsiSyncGap, 0) / total;

    const meetsMinSamples = total >= INTRADAY_MIN_SAMPLES && oosN >= INTRADAY_MIN_OOS_SAMPLES;
    const compositeScore = clamp(
      winRate * 0.45 +
        Math.min(pf, 3.0) * 10 +
        clamp(avgMove * 10, -10, 20) +
        top20HitRatePct * 0.35 +
        (meetsMinSamples ? 12 : 0),
      10,
      99
    );

    scoreMap.set(g.key, Math.round(compositeScore));

    const sampleSymbols: SetupSymbolSample[] = g.allTrades
      .slice(-5)
      .reverse()
      .map((x) => ({
        symbol: x.symbol,
        time: x.signalTime,
        timeIst: formatIstTimestamp(x.signalTime),
        ctfWt1: r2(x.ctfWt1),
        ctfWtBars: x.ctfWtBars,
        ctfTsi: r2(x.ctfTsi),
        ctfTsiBars: x.ctfTsiBars,
        htfWt1: r2(x.htfWt1),
        htfWtBars: 0,
        htfTsi: r2(x.htfTsi),
        htfTsiBars: 0,
        netPct: r2(x.netPct),
      }));

    allBlueprints.push({
      id: g.key,
      rank: 0,
      score: Math.round(compositeScore),
      direction: g.direction,
      timeframe,
      watchlist: tfConfig.watchlist,
      sessionWindow: tfConfig.sessionWindow,
      ctfWtZone: g.ctfWtZone,
      ctfWtFreshness: g.ctfWtFreshness,
      ctfTsiZone: g.ctfTsiZone,
      ctfTsiRegime: g.ctfTsiRegime,
      htfWtZone: g.htfWtZone,
      htfWtRegime: g.htfWtRegime,
      htfTsiZone: g.htfTsiZone,
      htfTsiRegime: g.htfTsiRegime,
      spreadVelocityPref: expShare >= 0.45 ? 'EXPANDING' : 'FLAT',
      avgSyncGap: r2(avgSyncGap),
      avgCtfWt: r2(g.allTrades.reduce((s, x) => s + x.ctfWt1, 0) / total),
      avgCtfTsi: r2(g.allTrades.reduce((s, x) => s + x.ctfTsi, 0) / total),
      avgHtfWt: r2(g.allTrades.reduce((s, x) => s + x.htfWt1, 0) / total),
      avgHtfTsi: r2(g.allTrades.reduce((s, x) => s + x.htfTsi, 0) / total),
      totalSamples: total,
      isSamples: isN,
      oosSamples: oosN,
      meetsMinSamples,
      oosWinRate: r2(winRate),
      top20HitRatePct: r2(top20HitRatePct),
      oosProfitFactor: r2(pf),
      oosAvgMovePct: r2(avgMove),
      oosAvgMfePct: r2(avgMfe),
      oosAvgMaePct: r2(avgMae),
      isWinRate: r2(isWinRate),
      sampleSymbols,
    });
  }

  const rankBlueprints = (dir: SignalDirection) => {
    const sortBp = (a: IntradayBlueprint, b: IntradayBlueprint) => {
      if (a.meetsMinSamples !== b.meetsMinSamples) {
        return a.meetsMinSamples ? -1 : 1;
      }
      return b.score - a.score || b.oosWinRate - a.oosWinRate || b.totalSamples - a.totalSamples;
    };
    const pool = allBlueprints.filter((bp) => bp.direction === dir).sort(sortBp);
    // Guarantee HTF-TSI-aligned setups are ALWAYS retained for Top-3 Alerts & Levels across 5m, 1H & 1D
    const aligned = pool.filter((bp) => bp.htfTsiRegime === dir).slice(0, 10);
    const alignedIds = new Set(aligned.map((bp) => bp.id));
    const rest = pool.filter((bp) => !alignedIds.has(bp.id));
    return [...aligned, ...rest]
      .slice(0, 20)
      .sort(sortBp)
      .map((bp, idx) => ({ ...bp, rank: idx + 1 }));
  };

  const top20BullBlueprints = rankBlueprints('BULL');
  const top20BearBlueprints = rankBlueprints('BEAR');
  const provenRuleCount = [...top20BullBlueprints, ...top20BearBlueprints].filter(
    (bp) => bp.meetsMinSamples
  ).length;

  let cumEq = 0;
  let oosEq = 0;
  const equityCurve: EquityPoint[] = [];
  const equityStride = Math.max(1, Math.floor(rawTrades.length / 180));
  const tailStartIdx = Math.max(0, rawTrades.length - 400);

  for (let i = 0; i < rawTrades.length; i++) {
    const t = rawTrades[i];
    const split: 'IS' | 'OOS' = i < splitIdx ? 'IS' : 'OOS';
    cumEq += t.netPct;
    if (split === 'OOS') oosEq += t.netPct;

    if (i % equityStride === 0 || i === rawTrades.length - 1) {
      equityCurve.push({
        index: i + 1,
        time: t.exitTime,
        timeIst: formatIstTimestamp(t.exitTime),
        equityPct: r2(cumEq),
        oosEquityPct: split === 'OOS' ? r2(oosEq) : null,
        split,
      });
    }

    if (i >= tailStartIdx) {
      const bpId = `${timeframe}_${t.direction}_${t.ctfWtZone}_${t.ctfWtFreshness}_${t.ctfTsiRegime}_${t.htfWtZone}_${t.htfTsiRegime}`;
      finalizedTrades.push({
        id: `it_${timeframe}_${i}_${t.symbol}_${t.signalTime}`,
        symbol: t.symbol,
        date: t.date,
        timeframe,
        direction: t.direction,
        sessionBucket: t.sessionBucket,
        setupId: bpId,
        setupScore: scoreMap.get(bpId) ?? 55,
        split,
        signalTime: t.signalTime,
        signalTimeIst: formatIstTimestamp(t.signalTime),
        entryTime: t.entryTime,
        entryPrice: r2(t.entryPrice),
        exitTime: t.exitTime,
        exitPrice: r2(t.exitPrice),
        netPct: r2(t.netPct),
        mfePct: r2(t.mfePct),
        maePct: r2(t.maePct),
        becameTop20: t.becameTop20,
        spreadVelocity: t.spreadVelocity,
        wtTsiSyncGap: t.wtTsiSyncGap,
        ctfWt1: r2(t.ctfWt1),
        ctfWtBars: t.ctfWtBars,
        ctfTsi: r2(t.ctfTsi),
        ctfTsiBars: t.ctfTsiBars,
        htfWt1: r2(t.htfWt1),
        htfTsi: r2(t.htfTsi),
      });
    }
  }

  const oosPool = rawTrades.slice(splitIdx);
  const evalUniverse = oosPool.length > 0 ? oosPool : rawTrades;
  const univWins = rawTrades.filter((x) => x.netPct > 0).length;
  const oosWins = evalUniverse.filter((x) => x.netPct > 0);
  const oosLosses = evalUniverse.filter((x) => x.netPct <= 0);
  const oosGrossWin = oosWins.reduce((s, x) => s + x.netPct, 0);
  const oosGrossLoss = Math.abs(oosLosses.reduce((s, x) => s + x.netPct, 0));
  const top20HitCount = rawTrades.filter((x) => x.becameTop20).length;

  const provenPool = [...top20BullBlueprints, ...top20BearBlueprints].filter(
    (bp) => bp.meetsMinSamples
  );
  const effectiveLivePool =
    provenPool.length > 0 ? provenPool : [...top20BullBlueprints, ...top20BearBlueprints];

  const liveBull: LiveReversalAlert[] = [];
  const liveBear: LiveReversalAlert[] = [];

  for (const b of bundles) {
    const candlesByTf = {
      '5m': b.candles5m,
      '60m': b.candles60m,
      '1D': b.candles1D,
      '1W': b.candles1W,
    };
    const evalRes = evaluateLiveIntradayForSymbol({
      symbol: b.symbol,
      ctf: timeframe,
      candlesByTf,
      provenBlueprints: effectiveLivePool,
    });
    if (evalRes.pick) {
      if (evalRes.pick.direction === 'BULL') liveBull.push(evalRes.pick);
      else liveBear.push(evalRes.pick);
    }
  }

  const rankLive = (arr: LiveReversalAlert[]) =>
    arr
      .sort(
        (a, b) =>
          b.setupScore - a.setupScore ||
          (b.top20HitRate ?? 0) - (a.top20HitRate ?? 0) ||
          a.ctfWtBars - b.ctfWtBars
      )
      .slice(0, 20)
      .map((item, idx) => ({ ...item, setupRank: idx + 1 }));

  const tfResult: IntradayBacktestRunResult = {
    runId: `${runId}_${timeframe}`,
    config: tfConfig,
    createdAt: new Date().toISOString(),
    providerUsed: activeProviderId,
    symbolsEvaluated: bundles.length,
    daysCaptured: days.length,
    totalSignalsTested: rawTrades.length,
    exhaustionBlockedCount,
    isSplitCutoffTime,
    isSplitCutoffIst,
    segment1Summary,
    segment1HeatmapBull,
    segment1HeatmapBear,
    segment1RecentCaptures: allCaptures.slice(0, 120),
    segment2Summary: {
      universeWinRate: rawTrades.length ? r2((univWins / rawTrades.length) * 100) : 0,
      oosWinRate: evalUniverse.length ? r2((oosWins.length / evalUniverse.length) * 100) : 0,
      top20HitRatePct: rawTrades.length ? r2((top20HitCount / rawTrades.length) * 100) : 0,
      oosProfitFactor:
        oosGrossLoss > 0 ? r2(oosGrossWin / oosGrossLoss) : oosGrossWin > 0 ? 3.5 : 0,
      oosAvgMovePct: evalUniverse.length
        ? r2(evalUniverse.reduce((s, x) => s + x.netPct, 0) / evalUniverse.length)
        : 0,
      oosAvgMfePct: evalUniverse.length
        ? r2(evalUniverse.reduce((s, x) => s + x.mfePct, 0) / evalUniverse.length)
        : 0,
      oosAvgMaePct: evalUniverse.length
        ? r2(evalUniverse.reduce((s, x) => s + x.maePct, 0) / evalUniverse.length)
        : 0,
      provenRulesCount: provenRuleCount,
      rulesTested: groups.size,
    },
    top20BullBlueprints,
    top20BearBlueprints,
    equityCurve,
    trades: finalizedTrades.slice(-400).reverse(),
    segment3LiveBull: rankLive(liveBull),
    segment3LiveBear: rankLive(liveBear),
    segment3UpdatedAt: new Date().toISOString(),
  };

  latestIntradayMemoryRuns.set(
    makeIntradayMemKey(
      timeframe,
      tfConfig.watchlist,
      tfConfig.sessionWindow,
      tfConfig.holdExitMode
    ),
    tfResult
  );
  saveIntradayBacktestRun(tfResult);

  return tfResult;
}

export async function runIntradayBacktest(
  config: IntradayBacktestConfig
): Promise<IntradayBacktestRunResult> {
  const runId = `intra_${Date.now()}`;
  const activeProvider = getActiveDataProvider();
  const isUpstox = activeProvider.id === 'upstox_readonly';

  currentIntradayProgress = {
    running: true,
    runId,
    watchlist: config.watchlist,
    timeframe: config.timeframe,
    sessionWindow: config.sessionWindow,
    holdExitMode: config.holdExitMode,
    totalSymbols: 0,
    processedSymbols: 0,
    currentSymbol: null,
    tradesFound: 0,
    stage: 'capturing_top20',
    message: 'Loading 5m, 1H, 1D & 1W history and capturing 30-day Top-20 performers...',
    startedAt: new Date().toISOString(),
    finishedAt: null,
  };

  try {
    if (config.watchlist === 'all') {
      await ensureAllNseSymbols();
    }
    const allSymbols = getWatchlistSymbols(config.watchlist);
    const defaultCap =
      config.watchlist === 'nifty50' || config.watchlist === 'personal' || config.watchlist === 'fno'
        ? allSymbols.length
        : Math.min(allSymbols.length, 225);
    const scanLimit =
      config.maxSymbols && config.maxSymbols > 0
        ? Math.min(allSymbols.length, config.maxSymbols)
        : defaultCap;
    const symbols = allSymbols.slice(0, scanLimit);

    currentIntradayProgress.totalSymbols = symbols.length;
    currentIntradayProgress.processedSymbols = 0;

    // Load 5m, 60m, and 1D bundles ONCE per symbol (1W derived locally from 1D) with immediate progress updates
    const bundles = await loadSymbolIntradayHistory({
      symbols,
      isUpstox,
      include5m: true,
      include60m: true,
      include1W: true,
      forceRefresh: false,
      onSymbolLoaded: (doneCount, totalCount, sym) => {
        currentIntradayProgress.totalSymbols = totalCount;
        currentIntradayProgress.processedSymbols = doneCount;
        currentIntradayProgress.currentSymbol = sym;
        currentIntradayProgress.message = `Loading market candles (${doneCount}/${totalCount}): ${sym}...`;
      },
    });

    // Segment 1: 30-day Top-20 Daily Performers Capture across 5m, 60m & 1D checkpoints
    currentIntradayProgress.message = 'Capturing 30-day Top-20 performers across 5m, 1H & 1D...';
    const { days, top20BullSetByDate, top20BearSetByDate } = await buildTop20DaysFromBundles(
      bundles,
      (done, total, sym) => {
        currentIntradayProgress.totalSymbols = Math.max(1, total);
        currentIntradayProgress.processedSymbols = done;
        currentIntradayProgress.currentSymbol = sym;
        currentIntradayProgress.message = `Capturing 30-day Top-20 performers (${done}/${total}): ${sym}...`;
      }
    );
    const allCaptures: Top20PerformerCapture[] = [];
    for (const d of days) {
      allCaptures.push(...d.bullTop20, ...d.bearTop20);
    }

    const snapKey = `${activeProvider.id}|top20|${config.watchlist}`;
    const top20Payload: IntradayTop20CapturePayload = {
      watchlist: config.watchlist,
      providerUsed: activeProvider.id,
      updatedAt: new Date().toISOString(),
      symbolsScanned: bundles.length,
      daysCaptured: days.length,
      scanning: false,
      scanProgress: null,
      days,
    };
    top20MemoryCache.set(snapKey, { payload: top20Payload, cachedAt: Date.now() });
    saveIntradayTop20Snapshot(snapKey, top20Payload);

    // Calibrate ALL THREE timeframes simultaneously: 5M+1H, 1H+1D, and 1D+1W
    const tfs: Array<{ tf: IntradayScanTf; label: string }> = [
      { tf: '5m', label: '5M+1H (1/3)' },
      { tf: '60m', label: '1H+1D (2/3)' },
      { tf: '1D', label: '1D+1W (3/3)' },
    ];

    const resultsByTf: Partial<Record<IntradayScanTf, IntradayBacktestRunResult>> = {};
    let totalTradesAcrossTfs = 0;
    let totalProvenRulesAcrossTfs = 0;

    currentIntradayProgress.totalSymbols = Math.max(1, bundles.length) * 3;
    currentIntradayProgress.processedSymbols = 0;

    for (let tfIdx = 0; tfIdx < tfs.length; tfIdx++) {
      const { tf, label } = tfs[tfIdx];
      const tfRes = await simulateIntradayForTimeframe({
        runId,
        timeframe: tf,
        config,
        activeProviderId: activeProvider.id,
        bundles,
        days,
        allCaptures,
        top20BullSetByDate,
        top20BearSetByDate,
        progressOffset: tfIdx * bundles.length,
        baseTradesFound: totalTradesAcrossTfs,
        tfStepLabel: label,
      });
      resultsByTf[tf] = tfRes;
      totalTradesAcrossTfs += tfRes.totalSignalsTested;
      totalProvenRulesAcrossTfs += tfRes.segment2Summary.provenRulesCount;
    }

    // Immediate post-calibration Top-3 session backfill sweep across 5m, 1H, and 1D (non-destructive INSERT OR IGNORE)
    currentIntradayProgress.message = 'Backfilling qualifying Top-3 session alerts across 5m, 1H & 1D...';
    const top3Config = getTop3IntradayBlueprintsForAlerts(config.watchlist);
    const backfillHits: IntradayTop3Alert[] = [];

    for (let bIdx = 0; bIdx < bundles.length; bIdx++) {
      if (bIdx > 0 && bIdx % 2 === 0) {
        await yieldToEventLoop();
      }
      const b = bundles[bIdx];
      const candlesByTf = {
        '5m': b.candles5m,
        '60m': b.candles60m,
        '1D': b.candles1D,
        '1W': b.candles1W,
      };
      for (const { tf } of tfs) {
        const hits = evaluateTop3IntradayBackfillForSymbol({
          symbol: b.symbol,
          ctf: tf,
          candlesByTf,
          top3Blueprints: top3Config.blueprintsByTf[tf],
          top3RankLookup: top3Config.rankLookupByTf[tf],
          providerUsed: activeProvider.id,
        });
        if (hits.length > 0) {
          backfillHits.push(...hits);
        }
      }
    }

    if (backfillHits.length > 0) {
      saveIntradayTop3Alerts(backfillHits);
    }

    currentIntradayProgress = {
      ...currentIntradayProgress,
      running: false,
      timeframe: config.timeframe,
      stage: 'completed',
      totalSymbols: Math.max(1, bundles.length) * 3,
      processedSymbols: Math.max(1, bundles.length) * 3,
      currentSymbol: null,
      tradesFound: totalTradesAcrossTfs,
      message: `Completed simultaneous 5M+1H, 1H+1D & 1D+1W calibration across ${bundles.length} stocks (${totalTradesAcrossTfs} signals, ${totalProvenRulesAcrossTfs} proven rules, ${backfillHits.length} Top-3 session hits).`,
      finishedAt: new Date().toISOString(),
    };

    return resultsByTf[config.timeframe] ?? resultsByTf['5m']!;
  } catch (err) {
    currentIntradayProgress = {
      ...currentIntradayProgress,
      running: false,
      stage: 'error',
      message: err instanceof Error ? err.message : 'Intraday backtest failed',
      finishedAt: new Date().toISOString(),
    };
    throw err;
  }
}

export function startIntradayBacktestAsync(
  config: IntradayBacktestConfig
): IntradayBacktestProgress {
  if (
    intradayRunInFlight &&
    intradayRunStartedAt > 0 &&
    Date.now() - intradayRunStartedAt < INTRADAY_INFLIGHT_STALE_MS
  ) {
    return currentIntradayProgress;
  }
  intradayRunInFlight = null;
  intradayRunStartedAt = Date.now();
  const job = runIntradayBacktest(config).finally(() => {
    intradayRunInFlight = null;
    intradayRunStartedAt = 0;
  });
  job.catch(() => null);
  intradayRunInFlight = job;
  return currentIntradayProgress;
}

export function getIntradayRequiredTfs(ctf: IntradayScanTf): CandleTf[] {
  if (ctf === '5m') return ['5m', '60m'];
  if (ctf === '60m') return ['60m', '1D'];
  return ['1D', '1W'];
}

export function getProvenIntradayBlueprintsForLive(
  timeframe?: IntradayScanTf,
  watchlist?: WatchlistKey
): { runId: string | null; blueprints: IntradayBlueprint[] } {
  const exact = getPersistedIntradayBlueprints(timeframe, watchlist);
  const provenExact = exact.blueprints.filter(
    (bp) => bp.totalSamples >= INTRADAY_MIN_SAMPLES && bp.oosSamples >= INTRADAY_MIN_OOS_SAMPLES
  );
  if (provenExact.length > 0) {
    return { runId: exact.runId, blueprints: provenExact };
  }
  if (exact.blueprints.length > 0) {
    return exact;
  }
  const anyWl = getPersistedIntradayBlueprints(timeframe);
  const provenAny = anyWl.blueprints.filter(
    (bp) => bp.totalSamples >= INTRADAY_MIN_SAMPLES && bp.oosSamples >= INTRADAY_MIN_OOS_SAMPLES
  );
  if (provenAny.length > 0) {
    return { runId: anyWl.runId, blueprints: provenAny };
  }
  return anyWl;
}

function sortAndPickTop3Blueprints(
  blueprints: IntradayBlueprint[],
  direction: SignalDirection
): IntradayBlueprint[] {
  return [...blueprints]
    .filter((bp) => bp.direction === direction && bp.htfTsiRegime === direction)
    .sort((a, b) => {
      const aProven = a.totalSamples >= INTRADAY_MIN_SAMPLES && a.oosSamples >= INTRADAY_MIN_OOS_SAMPLES;
      const bProven = b.totalSamples >= INTRADAY_MIN_SAMPLES && b.oosSamples >= INTRADAY_MIN_OOS_SAMPLES;
      if (aProven !== bProven) return aProven ? -1 : 1;
      return (
        b.score - a.score ||
        b.oosWinRate - a.oosWinRate ||
        b.top20HitRatePct - a.top20HitRatePct ||
        b.totalSamples - a.totalSamples
      );
    })
    .slice(0, 3);
}

function toTop3LevelItem(
  bp: IntradayBlueprint,
  rank: 1 | 2 | 3
): IntradayTop3LevelItem {
  return {
    rank,
    timeframe: bp.timeframe,
    direction: bp.direction,
    blueprintId: bp.id,
    watchlist: bp.watchlist,
    score: bp.score,
    oosWinRate: bp.oosWinRate,
    oosProfitFactor: bp.oosProfitFactor,
    top20HitRatePct: bp.top20HitRatePct,
    oosAvgMovePct: bp.oosAvgMovePct,
    totalSamples: bp.totalSamples,
    oosSamples: bp.oosSamples,
    meetsMinSamples: bp.totalSamples >= INTRADAY_MIN_SAMPLES && bp.oosSamples >= INTRADAY_MIN_OOS_SAMPLES,
    avgCtfWt: bp.avgCtfWt,
    ctfWtZone: bp.ctfWtZone,
    ctfWtFreshness: bp.ctfWtFreshness,
    avgCtfTsi: bp.avgCtfTsi,
    ctfTsiZone: bp.ctfTsiZone,
    ctfTsiRegime: bp.ctfTsiRegime,
    avgHtfWt: bp.avgHtfWt,
    htfWtZone: bp.htfWtZone,
    htfWtRegime: bp.htfWtRegime,
    avgHtfTsi: bp.avgHtfTsi,
    htfTsiZone: bp.htfTsiZone,
    htfTsiRegime: bp.htfTsiRegime,
    avgSyncGap: bp.avgSyncGap,
    spreadVelocityPref: bp.spreadVelocityPref,
  };
}

function pickCombinedTop3Items(
  items5m: IntradayTop3LevelItem[],
  items60m: IntradayTop3LevelItem[],
  items1D: IntradayTop3LevelItem[]
): IntradayTop3LevelItem[] {
  const rankSort = (a: IntradayTop3LevelItem, b: IntradayTop3LevelItem) => {
    if (a.meetsMinSamples !== b.meetsMinSamples) return a.meetsMinSamples ? -1 : 1;
    return (
      b.score - a.score ||
      b.oosWinRate - a.oosWinRate ||
      b.top20HitRatePct - a.top20HitRatePct ||
      b.totalSamples - a.totalSamples
    );
  };

  // Ensure #1 level from each available timeframe (5m, 1H, 1D) surfaces in Combined Top 3
  const leads: IntradayTop3LevelItem[] = [];
  const rest: IntradayTop3LevelItem[] = [];
  for (const list of [items5m, items60m, items1D]) {
    if (list.length > 0) {
      leads.push(list[0]);
      rest.push(...list.slice(1));
    }
  }
  leads.sort(rankSort);
  rest.sort(rankSort);

  return [...leads, ...rest]
    .slice(0, 3)
    .sort(rankSort)
    .map((item, idx) => ({ ...item, rank: (idx + 1) as 1 | 2 | 3 }));
}

export function getTop3IntradayBlueprintsForAlerts(watchlist?: WatchlistKey): {
  blueprintsByTf: Record<IntradayScanTf, IntradayBlueprint[]>;
  rankLookupByTf: Record<IntradayScanTf, Map<string, 1 | 2 | 3>>;
} {
  const bp5 = getProvenIntradayBlueprintsForLive('5m', watchlist).blueprints;
  const bp60 = getProvenIntradayBlueprintsForLive('60m', watchlist).blueprints;
  const bp1D = getProvenIntradayBlueprintsForLive('1D', watchlist).blueprints;

  const bull5 = sortAndPickTop3Blueprints(bp5, 'BULL');
  const bear5 = sortAndPickTop3Blueprints(bp5, 'BEAR');
  const bull60 = sortAndPickTop3Blueprints(bp60, 'BULL');
  const bear60 = sortAndPickTop3Blueprints(bp60, 'BEAR');
  const bull1D = sortAndPickTop3Blueprints(bp1D, 'BULL');
  const bear1D = sortAndPickTop3Blueprints(bp1D, 'BEAR');

  const map5 = new Map<string, 1 | 2 | 3>();
  bull5.forEach((b, i) => map5.set(b.id, (i + 1) as 1 | 2 | 3));
  bear5.forEach((b, i) => map5.set(b.id, (i + 1) as 1 | 2 | 3));

  const map60 = new Map<string, 1 | 2 | 3>();
  bull60.forEach((b, i) => map60.set(b.id, (i + 1) as 1 | 2 | 3));
  bear60.forEach((b, i) => map60.set(b.id, (i + 1) as 1 | 2 | 3));

  const map1D = new Map<string, 1 | 2 | 3>();
  bull1D.forEach((b, i) => map1D.set(b.id, (i + 1) as 1 | 2 | 3));
  bear1D.forEach((b, i) => map1D.set(b.id, (i + 1) as 1 | 2 | 3));

  return {
    blueprintsByTf: {
      '5m': [...bull5, ...bear5],
      '60m': [...bull60, ...bear60],
      '1D': [...bull1D, ...bear1D],
    },
    rankLookupByTf: {
      '5m': map5,
      '60m': map60,
      '1D': map1D,
    },
  };
}

export function getTop3IntradayLevels(watchlist: WatchlistKey = 'fno'): IntradayTop3LevelsPayload {
  const res5 = getPersistedIntradayBlueprints('5m', watchlist);
  const bp5Raw = res5.blueprints.length > 0 ? res5.blueprints : getPersistedIntradayBlueprints('5m').blueprints;

  const res60 = getPersistedIntradayBlueprints('60m', watchlist);
  const bp60Raw = res60.blueprints.length > 0 ? res60.blueprints : getPersistedIntradayBlueprints('60m').blueprints;

  const res1D = getPersistedIntradayBlueprints('1D', watchlist);
  const bp1DRaw = res1D.blueprints.length > 0 ? res1D.blueprints : getPersistedIntradayBlueprints('1D').blueprints;

  const bull5 = sortAndPickTop3Blueprints(bp5Raw, 'BULL').map((bp, i) =>
    toTop3LevelItem(bp, (i + 1) as 1 | 2 | 3)
  );
  const bear5 = sortAndPickTop3Blueprints(bp5Raw, 'BEAR').map((bp, i) =>
    toTop3LevelItem(bp, (i + 1) as 1 | 2 | 3)
  );
  const bull60 = sortAndPickTop3Blueprints(bp60Raw, 'BULL').map((bp, i) =>
    toTop3LevelItem(bp, (i + 1) as 1 | 2 | 3)
  );
  const bear60 = sortAndPickTop3Blueprints(bp60Raw, 'BEAR').map((bp, i) =>
    toTop3LevelItem(bp, (i + 1) as 1 | 2 | 3)
  );
  const bull1D = sortAndPickTop3Blueprints(bp1DRaw, 'BULL').map((bp, i) =>
    toTop3LevelItem(bp, (i + 1) as 1 | 2 | 3)
  );
  const bear1D = sortAndPickTop3Blueprints(bp1DRaw, 'BEAR').map((bp, i) =>
    toTop3LevelItem(bp, (i + 1) as 1 | 2 | 3)
  );

  return {
    watchlist,
    updatedAt: new Date().toISOString(),
    has5mBlueprints: bp5Raw.length > 0,
    has60mBlueprints: bp60Raw.length > 0,
    has1dBlueprints: bp1DRaw.length > 0,
    combined: {
      bull: pickCombinedTop3Items(bull5, bull60, bull1D),
      bear: pickCombinedTop3Items(bear5, bear60, bear1D),
    },
    byTimeframe: {
      '5m': { bull: bull5, bear: bear5 },
      '60m': { bull: bull60, bear: bear60 },
      '1D': { bull: bull1D, bear: bear1D },
    },
  };
}

export function evaluateTop3AtIndex(params: {
  symbol: string;
  ctf: IntradayScanTf;
  series: BarOscPair[];
  idx: number;
  top3Blueprints: IntradayBlueprint[];
  top3RankLookup: Map<string, 1 | 2 | 3>;
  providerUsed: DataProviderId;
}): IntradayTop3Alert | null {
  if (params.top3Blueprints.length === 0) return null;

  const evalRes = evaluateLiveIntradayAtIndex({
    symbol: params.symbol,
    ctf: params.ctf,
    series: params.series,
    idx: params.idx,
    provenBlueprints: params.top3Blueprints,
  });

  if (!evalRes.pick) return null;

  const pick = evalRes.pick;
  // Strict HTF TSI directional gate: Bullish requires Bullish HTF TSI; Bearish requires Bearish HTF TSI
  if (pick.htfTsiRegime !== pick.direction) return null;

  const matchedBp = params.top3Blueprints.find(
    (bp) =>
      bp.id === pick.setupId &&
      bp.direction === pick.direction &&
      bp.htfTsiRegime === pick.direction
  );
  if (!matchedBp) return null;

  // Verify blueprint similarity meets strict Top-3 match threshold
  const sim = scoreIntradayBlueprintMatch(
    matchedBp,
    {
      wt1: pick.ctfWt1,
      wtRegime: pick.ctfWtRegime,
      wtBars: pick.ctfWtBars,
      scaledTsi: pick.ctfTsi,
      tsiRegime: pick.ctfTsiRegime,
    },
    {
      wt1: pick.htfWt1,
      wtRegime: pick.htfWtRegime,
      wtBars: pick.htfWtBars,
      scaledTsi: pick.htfTsi,
      tsiRegime: pick.htfTsiRegime,
    },
    pick.sessionBucket ?? 'OPENING'
  );

  if (sim < 0.45) return null;

  const rank = params.top3RankLookup.get(matchedBp.id) ?? 1;

  return {
    id: `top3_${pick.symbol}_${params.ctf}_${pick.direction}_${pick.triggerTime}`,
    symbol: pick.symbol,
    timeframe: params.ctf,
    direction: pick.direction,
    barTime: pick.triggerTime,
    barTimeIst: pick.triggerTimeIst,
    ltp: pick.ltp,
    top3Rank: rank,
    blueprintId: matchedBp.id,
    blueprintScore: matchedBp.score,
    signalScore: pick.setupScore,
    ctfWt1: pick.ctfWt1,
    ctfWtRegime: pick.ctfWtRegime,
    ctfWtBars: pick.ctfWtBars,
    ctfWtZone: pick.ctfWtZone,
    ctfTsi: pick.ctfTsi,
    ctfTsiRegime: pick.ctfTsiRegime,
    ctfTsiBars: pick.ctfTsiBars,
    ctfTsiZone: pick.ctfTsiZone,
    htfWt1: pick.htfWt1,
    htfWtRegime: pick.htfWtRegime,
    htfWtBars: pick.htfWtBars,
    htfWtZone: pick.htfWtZone,
    htfTsi: pick.htfTsi,
    htfTsiRegime: pick.htfTsiRegime,
    htfTsiBars: pick.htfTsiBars,
    htfTsiZone: pick.htfTsiZone,
    spreadVelocity: pick.spreadVelocity ?? 'FLAT',
    wtTsiSyncGap: pick.wtTsiSyncGap ?? 0,
    sessionBucket: pick.sessionBucket ?? 'OPENING',
    top20HitRatePct: matchedBp.top20HitRatePct,
    oosWinRate: matchedBp.oosWinRate,
    providerUsed: params.providerUsed,
    createdAt: new Date().toISOString(),
  };
}

export function evaluateTop3IntradayBackfillForSymbol(params: {
  symbol: string;
  ctf: IntradayScanTf;
  candlesByTf: Partial<Record<CandleTf, Candle[]>>;
  top3Blueprints: IntradayBlueprint[];
  top3RankLookup: Map<string, 1 | 2 | 3>;
  providerUsed: DataProviderId;
}): IntradayTop3Alert[] {
  if (params.top3Blueprints.length === 0) return [];
  const ctfCandles = params.candlesByTf[params.ctf] ?? [];
  const htfTf: CandleTf =
    params.ctf === '5m' ? '60m' : params.ctf === '60m' ? '1D' : '1W';
  let htfCandles = params.candlesByTf[htfTf] ?? [];
  if (params.ctf === '1D' && htfCandles.length < 25 && ctfCandles.length >= 60) {
    htfCandles = buildWeeklyFromDaily(ctfCandles);
  }
  const minHtfBars = htfTf === '1W' ? 20 : 25;
  if (ctfCandles.length < 60 || htfCandles.length < minHtfBars) return [];

  const series = buildCausalSeries(ctfCandles, htfTf, htfCandles);
  if (series.length < 50) return [];

  // Backfill recent bars across session & recent days:
  // 5m: up to last 150 bars (today + prior NSE session), 60m: up to last 45 bars (~6 trading days), 1D: up to last 20 bars (~1 month)
  const lookbackBars = params.ctf === '5m' ? 150 : params.ctf === '60m' ? 45 : 20;
  const startIdx = Math.max(49, series.length - lookbackBars);
  const hits: IntradayTop3Alert[] = [];

  for (let idx = startIdx; idx < series.length; idx++) {
    const hit = evaluateTop3AtIndex({
      symbol: params.symbol,
      ctf: params.ctf,
      series,
      idx,
      top3Blueprints: params.top3Blueprints,
      top3RankLookup: params.top3RankLookup,
      providerUsed: params.providerUsed,
    });
    if (hit) hits.push(hit);
  }

  return hits;
}

export function evaluateTop3IntradayMatchForSymbol(params: {
  symbol: string;
  ctf: IntradayScanTf;
  candlesByTf: Partial<Record<CandleTf, Candle[]>>;
  top3Blueprints: IntradayBlueprint[];
  top3RankLookup: Map<string, 1 | 2 | 3>;
  providerUsed: DataProviderId;
}): IntradayTop3Alert | null {
  if (params.top3Blueprints.length === 0) return null;
  const ctfCandles = params.candlesByTf[params.ctf] ?? [];
  const htfTf: CandleTf =
    params.ctf === '5m' ? '60m' : params.ctf === '60m' ? '1D' : '1W';
  let htfCandles = params.candlesByTf[htfTf] ?? [];
  if (params.ctf === '1D' && htfCandles.length < 25 && ctfCandles.length >= 60) {
    htfCandles = buildWeeklyFromDaily(ctfCandles);
  }
  const minHtfBars = htfTf === '1W' ? 20 : 25;
  if (ctfCandles.length < 60 || htfCandles.length < minHtfBars) return null;

  const series = buildCausalSeries(ctfCandles, htfTf, htfCandles);
  if (series.length < 50) return null;

  return evaluateTop3AtIndex({
    symbol: params.symbol,
    ctf: params.ctf,
    series,
    idx: series.length - 1,
    top3Blueprints: params.top3Blueprints,
    top3RankLookup: params.top3RankLookup,
    providerUsed: params.providerUsed,
  });
}

