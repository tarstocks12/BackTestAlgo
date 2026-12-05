import crypto from 'crypto';
import type {
  BacktestConfig,
  BacktestProgress,
  BacktestRunResult,
  BacktestTrade,
  Candle,
  EquityPoint,
  HeatmapCell,
  HtfActiveState,
  ScanTf,
  SetupBlueprint,
  SignalDirection,
  SignalLabel,
  SmcBarFlags,
  TsiWtBar,
  WatchlistKey,
  WtBucket,
} from '../../src/types/lab.ts';
import {
  fetchAndPersistCandles,
  getActiveBroker,
  getRequiredTfsForCtf,
} from '../brokers/brokerManager.ts';
import {
  ensureAllNseSymbols,
  formatIstTimestamp,
  getIstDateKey,
  getWatchlistSymbols,
} from '../brokers/nseSession.ts';
import { computeSmcTimeline } from '../indicators/smcEngine.ts';
import {
  classifyWtBucket,
  computeTsiWaveTrendSeries,
  getMappedHtfs,
  WT_BUCKETS,
} from '../indicators/tsiWaveTrendEngine.ts';
import {
  getLatestBacktestRun,
  getStoredCandles,
  saveBacktestRun,
} from '../storage/candleStore.ts';

const BULL_SIGNALS = new Set<SignalLabel>([
  'B',
  '2XB',
  '4XB',
  '$2XB',
  '$4XB',
  'HB',
  '$HB',
  'H2XB',
  'SYNC_BULL',
  '+B2',
  '+B3',
  'H-UP',
  'TB',
  'BB',
  'POI_BULL',
  'PXT_BULL',
  'X_TSI_UP',
]);

const BEAR_SIGNALS = new Set<SignalLabel>([
  'S',
  '2XS',
  '4XS',
  '$2XS',
  '$4XS',
  'HS',
  '$HS',
  'H2XS',
  'SYNC_BEAR',
  '+S2',
  '+S3',
  'H-DN',
  'TS',
  'SS',
  'POI_BEAR',
  'PXT_BEAR',
  'X_TSI_DN',
]);

function r2(v: number): number {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

function pearsonCorrelation(xs: number[], ys: number[]): number {
  const n = Math.min(xs.length, ys.length);
  if (n < 5) return 0;
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i++) {
    sx += xs[i];
    sy += ys[i];
  }
  const mx = sx / n;
  const my = sy / n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i++) {
    const a = xs[i] - mx;
    const b = ys[i] - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  const den = Math.sqrt(dx * dy);
  return den > 1e-9 ? r2(num / den) : 0;
}

function computeAtr14Pct(candles: Candle[]): number[] {
  const n = candles.length;
  const out = new Array<number>(n).fill(0.65);
  let atr = 0;
  for (let i = 0; i < n; i++) {
    const tr =
      i === 0
        ? candles[i].high - candles[i].low
        : Math.max(
            candles[i].high - candles[i].low,
            Math.abs(candles[i].high - candles[i - 1].close),
            Math.abs(candles[i].low - candles[i - 1].close)
          );
    atr = i === 0 ? tr : i < 14 ? (atr * i + tr) / (i + 1) : (atr * 13 + tr) / 14;
    out[i] = candles[i].close > 0 ? (atr / candles[i].close) * 100 : 0.65;
  }
  return out;
}

function getDirectionalSmcTags(direction: SignalDirection, smc: SmcBarFlags | null): string[] {
  if (!smc) return [];
  const tags: string[] = [];
  if (direction === 'BULL') {
    if (smc.chochBull) tags.push('CHoCH');
    if (smc.pdlSweep) tags.push('PDL Sweep');
    if (smc.orLoSweep) tags.push('OR-Lo Sweep');
    if (smc.obTapBull) tags.push('OB Tap');
    if (smc.fvgTapBull) tags.push('FVG Tap');
    if (smc.vwapReclaimBull) tags.push('VWAP Reclaim');
  } else {
    if (smc.chochBear) tags.push('CHoCH');
    if (smc.pdhSweep) tags.push('PDH Sweep');
    if (smc.orHiSweep) tags.push('OR-Hi Sweep');
    if (smc.obTapBear) tags.push('OB Tap');
    if (smc.fvgTapBear) tags.push('FVG Tap');
    if (smc.vwapReclaimBear) tags.push('VWAP Reject');
  }
  return tags;
}

function primarySmcLabel(tags: string[]): string {
  if (!tags.length) return 'No SMC Filter';
  if (tags.includes('CHoCH') && (tags.includes('PDL Sweep') || tags.includes('PDH Sweep'))) {
    return 'CHoCH + Sweep';
  }
  if (tags.includes('CHoCH')) return 'CHoCH';
  if (tags.includes('PDL Sweep') || tags.includes('PDH Sweep')) return 'PDL/PDH Sweep';
  if (tags.includes('OR-Lo Sweep') || tags.includes('OR-Hi Sweep')) return 'OR Sweep';
  if (tags.includes('OB Tap') || tags.includes('FVG Tap')) return 'OB/FVG Tap';
  if (tags.includes('VWAP Reclaim') || tags.includes('VWAP Reject')) return 'VWAP Reclaim';
  return tags[0];
}

interface RawTradeRecord extends BacktestTrade {
  htfWtAligned: boolean;
  htfTsiWidening: boolean;
  specificTsiAligned: boolean | null;
  smcGroup: string;
}

let progressState: BacktestProgress = {
  running: false,
  runId: null,
  watchlist: 'nifty50',
  timeframe: '5m',
  totalSymbols: 0,
  processedSymbols: 0,
  currentSymbol: null,
  tradesFound: 0,
  stage: 'idle',
  message: 'Ready to run reversal discovery scan',
  startedAt: null,
  finishedAt: null,
};

let latestResultCache: BacktestRunResult | null = null;

export function getBacktestProgress(): BacktestProgress {
  return { ...progressState };
}

export function getCachedOrPersistedBacktest(
  timeframe?: ScanTf,
  watchlist?: WatchlistKey
): BacktestRunResult | null {
  if (
    latestResultCache &&
    (!timeframe || latestResultCache.config.timeframe === timeframe) &&
    (!watchlist || latestResultCache.config.watchlist === watchlist)
  ) {
    return latestResultCache;
  }
  const persisted = getLatestBacktestRun(timeframe, watchlist);
  if (persisted) {
    latestResultCache = persisted;
    return persisted;
  }
  return latestResultCache;
}

function computeStats(trades: RawTradeRecord[]) {
  const n = trades.length;
  if (n === 0) {
    return {
      winRate: 0,
      profitFactor: 0,
      expectancyR: 0,
      avgMovePct: 0,
      avgMfePct: 0,
      avgMaePct: 0,
      avgRet6: 0,
      avgRet12: 0,
      avgRet24: 0,
      avgRetEod: 0,
    };
  }
  let wins = 0;
  let grossWin = 0;
  let grossLoss = 0;
  let sumR = 0;
  let sumPct = 0;
  let sumMfe = 0;
  let sumMae = 0;
  let sum6 = 0;
  let sum12 = 0;
  let sum24 = 0;
  let sumEod = 0;

  for (const t of trades) {
    if (t.netPct > 0) {
      wins++;
      grossWin += t.netPct;
    } else {
      grossLoss += Math.abs(t.netPct);
    }
    sumR += t.rMultiple;
    sumPct += t.netPct;
    sumMfe += t.mfePct;
    sumMae += t.maePct;
    sum6 += t.ret6Pct;
    sum12 += t.ret12Pct;
    sum24 += t.ret24Pct;
    sumEod += t.retEodPct;
  }

  const pf = grossLoss > 1e-6 ? grossWin / grossLoss : grossWin > 0 ? 5.0 : 0;
  return {
    winRate: r2((wins / n) * 100),
    profitFactor: r2(Math.min(pf, 9.99)),
    expectancyR: r2(sumR / n),
    avgMovePct: r2(sumPct / n),
    avgMfePct: r2(sumMfe / n),
    avgMaePct: r2(sumMae / n),
    avgRet6: r2(sum6 / n),
    avgRet12: r2(sum12 / n),
    avgRet24: r2(sum24 / n),
    avgRetEod: r2(sumEod / n),
  };
}

function buildHeatmap(trades: RawTradeRecord[], direction: SignalDirection): HeatmapCell[] {
  const dirTrades = trades.filter((t) => t.direction === direction);
  const map = new Map<string, RawTradeRecord[]>();
  for (const t of dirTrades) {
    const key = `${t.htfWtBucket}|${t.htfTsiBucket}`;
    const arr = map.get(key);
    if (arr) arr.push(t);
    else map.set(key, [t]);
  }

  const cells: HeatmapCell[] = [];
  for (const htfWtBucket of WT_BUCKETS) {
    for (const htfTsiBucket of WT_BUCKETS) {
      const list = map.get(`${htfWtBucket}|${htfTsiBucket}`) || [];
      if (list.length === 0) continue;
      const st = computeStats(list);
      cells.push({
        htfWtBucket,
        htfTsiBucket,
        direction,
        samples: list.length,
        winRate: st.winRate,
        avgMfePct: st.avgMfePct,
        avgNetPct: st.avgMovePct,
        profitFactor: st.profitFactor,
      });
    }
  }
  return cells;
}

function formatTriggerDisplay(trigger: SignalLabel): string {
  return trigger.replace(/_BULL|_BEAR|_UP|_DN/g, (m) => {
    if (m === '_UP') return ' Up';
    if (m === '_DN') return ' Dn';
    return '';
  });
}

function buildTop20Blueprints(
  trades: RawTradeRecord[],
  direction: SignalDirection,
  config: BacktestConfig
): SetupBlueprint[] {
  const dirTrades = trades.filter((t) => t.direction === direction);
  if (dirTrades.length === 0) return [];

  interface CandidateGroup {
    signature: string;
    trigger: SignalLabel;
    ctfWtBucket: WtBucket;
    htfWtBucket: WtBucket;
    htfWtAligned: boolean;
    htfActiveState: HtfActiveState | 'ANY';
    htfTsiBucket: WtBucket;
    htfTsiAligned: boolean;
    htfTsiWidening: boolean | null;
    specificTsiAligned: boolean | null;
    smcConfluence: string;
    trades: RawTradeRecord[];
  }

  const groups = new Map<string, CandidateGroup>();

  const addTradeToGroup = (sig: string, meta: Omit<CandidateGroup, 'signature' | 'trades'>, t: RawTradeRecord) => {
    const g = groups.get(sig);
    if (g) {
      g.trades.push(t);
    } else {
      groups.set(sig, { signature: sig, ...meta, trades: [t] });
    }
  };

  for (const t of dirTrades) {
    // Tier A (Granular): Trigger + CTF WT Bucket + HTF WT Bucket + HTF TSI Aligned + SMC
    const sigA = `A|${t.trigger}|${t.ctfWtBucket}|${t.htfWtBucket}|${t.htfTsiAligned ? 1 : 0}|${t.smcGroup}`;
    addTradeToGroup(
      sigA,
      {
        trigger: t.trigger,
        ctfWtBucket: t.ctfWtBucket,
        htfWtBucket: t.htfWtBucket,
        htfWtAligned: t.htfWtAligned,
        htfActiveState: t.htfActiveState,
        htfTsiBucket: t.htfTsiBucket,
        htfTsiAligned: t.htfTsiAligned,
        htfTsiWidening: t.htfTsiWidening,
        specificTsiAligned: t.specificTsiAligned,
        smcConfluence: t.smcGroup,
      },
      t
    );

    // Tier B (Core Oscillator Matrix): Trigger + CTF WT Bucket + HTF WT Bucket + HTF TSI Aligned
    const sigB = `B|${t.trigger}|${t.ctfWtBucket}|${t.htfWtBucket}|${t.htfTsiAligned ? 1 : 0}`;
    addTradeToGroup(
      sigB,
      {
        trigger: t.trigger,
        ctfWtBucket: t.ctfWtBucket,
        htfWtBucket: t.htfWtBucket,
        htfWtAligned: t.htfWtAligned,
        htfActiveState: 'ANY',
        htfTsiBucket: t.htfTsiBucket,
        htfTsiAligned: t.htfTsiAligned,
        htfTsiWidening: null,
        specificTsiAligned: t.specificTsiAligned,
        smcConfluence: 'Any SMC',
      },
      t
    );

    // Tier C (Broad High-Sample Setup): Trigger + CTF WT Bucket + HTF WT Aligned + HTF TSI Aligned
    const sigC = `C|${t.trigger}|${t.ctfWtBucket}|${t.htfWtAligned ? 1 : 0}|${t.htfTsiAligned ? 1 : 0}`;
    addTradeToGroup(
      sigC,
      {
        trigger: t.trigger,
        ctfWtBucket: t.ctfWtBucket,
        htfWtBucket: t.htfWtBucket,
        htfWtAligned: t.htfWtAligned,
        htfActiveState: 'ANY',
        htfTsiBucket: t.htfTsiBucket,
        htfTsiAligned: t.htfTsiAligned,
        htfTsiWidening: null,
        specificTsiAligned: null,
        smcConfluence: 'Any SMC',
      },
      t
    );
  }

  const scored: { bp: SetupBlueprint; rankScore: number; dedupeKey: string }[] = [];

  for (const g of groups.values()) {
    const isTrades = g.trades.filter((t) => t.split === 'IS');
    const oosTrades = g.trades.filter((t) => t.split === 'OOS');
    if (g.trades.length < 6 || oosTrades.length < 2) continue;

    const isStats = computeStats(isTrades);
    const oosStats = computeStats(oosTrades);
    const allStats = computeStats(g.trades);

    // Compute mode HTF TSI bucket & HTF active state for accurate description
    const tsiBucketCounts = new Map<WtBucket, number>();
    const stateCounts = new Map<HtfActiveState, number>();
    for (const tr of g.trades) {
      tsiBucketCounts.set(tr.htfTsiBucket, (tsiBucketCounts.get(tr.htfTsiBucket) ?? 0) + 1);
      stateCounts.set(tr.htfActiveState, (stateCounts.get(tr.htfActiveState) ?? 0) + 1);
    }
    const dominantHtfTsiBucket =
      Array.from(tsiBucketCounts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? g.htfTsiBucket;
    const dominantState =
      g.htfActiveState !== 'ANY'
        ? g.htfActiveState
        : (Array.from(stateCounts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'ANY');

    // Correlation between HTF WT + HTF TSI composite positioning and net move
    const htfPosVec = g.trades.map((tr) =>
      direction === 'BULL' ? -(tr.htfWt1 + tr.htfTsi) / 2 : (tr.htfWt1 + tr.htfTsi) / 2
    );
    const retVec = g.trades.map((tr) => tr.mfePct);
    const corr = pearsonCorrelation(htfPosVec, retVec);

    const meetsMinSamples = g.trades.length >= 30;
    const trigLabel = formatTriggerDisplay(g.trigger);
    const htfTsiTag = g.htfTsiAligned ? 'HTF TSI Aligned' : 'HTF TSI Counter';
    const smcSuffix = g.smcConfluence !== 'Any SMC' && g.smcConfluence !== 'No SMC Filter' ? ` + ${g.smcConfluence}` : '';
    const name = `${trigLabel} · CTF WT [${g.ctfWtBucket}] · HTF WT [${g.htfWtBucket}] · ${htfTsiTag}${smcSuffix}`;

    // Ranking score strongly prioritizes N >= 30, then Out-of-Sample Expectancy & Profit Factor
    const sampleBonus = meetsMinSamples ? 10 : Math.min(4, g.trades.length / 10);
    const pfTerm = Math.log(1 + Math.max(0.05, oosStats.profitFactor));
    const rankScore = sampleBonus + oosStats.expectancyR * 3.0 + pfTerm * 1.4 + (oosStats.winRate - 50) * 0.04;

    const dedupeKey = `${g.trigger}|${g.ctfWtBucket}|${g.htfWtBucket}|${g.htfTsiAligned ? 1 : 0}|${g.smcConfluence}`;

    scored.push({
      dedupeKey,
      rankScore,
      bp: {
        id: `${direction.toLowerCase()}_${crypto.createHash('md5').update(g.signature).digest('hex').slice(0, 8)}`,
        rank: 0,
        direction,
        name,
        timeframe: config.timeframe,
        watchlist: config.watchlist,
        trigger: g.trigger,
        ctfWtBucket: g.ctfWtBucket,
        htfWtBucket: g.htfWtBucket,
        htfWtAligned: g.htfWtAligned,
        htfActiveState: dominantState,
        htfTsiBucket: dominantHtfTsiBucket,
        htfTsiAligned: g.htfTsiAligned,
        htfTsiWidening: g.htfTsiWidening,
        specificTsiAligned: g.specificTsiAligned,
        smcConfluence: g.smcConfluence,
        totalSamples: g.trades.length,
        isSamples: isTrades.length,
        oosSamples: oosTrades.length,
        meetsMinSamples,
        oosWinRate: oosStats.winRate,
        oosProfitFactor: oosStats.profitFactor,
        oosExpectancyR: oosStats.expectancyR,
        oosAvgMovePct: oosStats.avgMovePct,
        oosAvgMfePct: oosStats.avgMfePct,
        oosAvgMaePct: oosStats.avgMaePct,
        isWinRate: isStats.winRate,
        isProfitFactor: isStats.profitFactor,
        isExpectancyR: isStats.expectancyR,
        avgRet6Pct: allStats.avgRet6,
        avgRet12Pct: allStats.avgRet12,
        avgRet24Pct: allStats.avgRet24,
        avgRetEodPct: allStats.avgRetEod,
        htfPositionCorr: corr,
      },
    });
  }

  // Sort by rankScore descending, ensuring diversity across trigger/bucket archetypes
  scored.sort((a, b) => b.rankScore - a.rankScore);

  const selected: SetupBlueprint[] = [];
  const seenKeys = new Set<string>();
  const triggerCounts = new Map<SignalLabel, number>();

  for (const item of scored) {
    if (selected.length >= 20) break;
    if (seenKeys.has(item.dedupeKey)) continue;
    const tCnt = triggerCounts.get(item.bp.trigger) ?? 0;
    // Allow at most 4 variants of the same trigger so Top 20 explores rich combinations
    if (tCnt >= 4 && scored.length > 25) continue;
    seenKeys.add(item.dedupeKey);
    triggerCounts.set(item.bp.trigger, tCnt + 1);
    selected.push({ ...item.bp, rank: selected.length + 1 });
  }

  // Fill remaining slots up to 20 if diversity cap left room
  if (selected.length < 20) {
    for (const item of scored) {
      if (selected.length >= 20) break;
      if (seenKeys.has(item.dedupeKey)) continue;
      seenKeys.add(item.dedupeKey);
      selected.push({ ...item.bp, rank: selected.length + 1 });
    }
  }

  return selected;
}

function simulateSymbol(
  symbol: string,
  config: BacktestConfig,
  ctfCandles: Candle[],
  htf1Candles: Candle[],
  hhtfCandles: Candle[],
  candles5m: Candle[],
  candles15m: Candle[]
): { trades: RawTradeRecord[]; barsScanned: number } {
  if (ctfCandles.length < 60) return { trades: [], barsScanned: 0 };

  const cutoffSec = Math.floor(Date.now() / 1000) - config.lookbackDays * 86400;
  const indicatorSeries = computeTsiWaveTrendSeries({
    ctf: config.timeframe,
    ctfCandles,
    htf1Candles,
    hhtfCandles,
    candles5m,
    candles15m,
  });
  if (indicatorSeries.length < 30) return { trades: [], barsScanned: 0 };

  const smcMap = computeSmcTimeline(ctfCandles, 2);
  const atrPctArr = computeAtr14Pct(ctfCandles);

  // Build time -> candle index map
  const idxByTime = new Map<number, number>();
  for (let i = 0; i < ctfCandles.length; i++) {
    idxByTime.set(ctfCandles[i].time, i);
  }

  const trades: RawTradeRecord[] = [];
  const lastFiredBarByKey = new Map<string, number>();
  const costFrac = Math.max(0, config.costBps) / 10000;

  let barsScanned = 0;

  for (let b = 0; b < indicatorSeries.length; b++) {
    const ind: TsiWtBar = indicatorSeries[b];
    const cIdx = idxByTime.get(ind.time);
    if (cIdx == null || cIdx < 14 || cIdx >= ctfCandles.length - 6) continue;
    if (ind.time < cutoffSec) continue;
    barsScanned++;

    if (ind.signals.length === 0) continue;

    const cNow = ctfCandles[cIdx];
    const cPrior8 = ctfCandles[cIdx - 8];
    const priorMovePct = cPrior8.close > 0 ? ((cNow.close - cPrior8.close) / cPrior8.close) * 100 : 0;

    // Trailing 12-bar swing high/low distance
    let trailHi = -Infinity;
    let trailLo = Infinity;
    for (let k = cIdx - 12; k <= cIdx; k++) {
      if (ctfCandles[k].high > trailHi) trailHi = ctfCandles[k].high;
      if (ctfCandles[k].low < trailLo) trailLo = ctfCandles[k].low;
    }
    const ddFromHiPct = trailHi > 0 ? ((cNow.close - trailHi) / trailHi) * 100 : 0;
    const rallyFromLoPct = trailLo > 0 ? ((cNow.close - trailLo) / trailLo) * 100 : 0;

    const smc = smcMap.get(ind.time) ?? null;

    for (const sig of ind.signals) {
      const isBullSig = BULL_SIGNALS.has(sig);
      const isBearSig = BEAR_SIGNALS.has(sig);
      if (!isBullSig && !isBearSig) continue;

      const direction: SignalDirection = isBullSig ? 'BULL' : 'BEAR';

      // Reversal Qualification (filter out mid-trend continuations)
      let reversalQualifier = '';
      if (direction === 'BULL') {
        if (smc?.pdlSweep) reversalQualifier = 'PDL Liquidity Sweep';
        else if (smc?.orLoSweep) reversalQualifier = 'OR-Low Sweep';
        else if (priorMovePct <= -0.3) reversalQualifier = `Prior Drop ${r2(priorMovePct)}%`;
        else if (ddFromHiPct <= -0.55) reversalQualifier = `Swing Pullback ${r2(ddFromHiPct)}%`;
        else continue;
      } else {
        if (smc?.pdhSweep) reversalQualifier = 'PDH Liquidity Sweep';
        else if (smc?.orHiSweep) reversalQualifier = 'OR-High Sweep';
        else if (priorMovePct >= 0.3) reversalQualifier = `Prior Run-Up +${r2(priorMovePct)}%`;
        else if (rallyFromLoPct >= 0.55) reversalQualifier = `Swing Extension +${r2(rallyFromLoPct)}%`;
        else continue;
      }

      const dirSmcTags = getDirectionalSmcTags(direction, smc);
      if (config.requireSmc && dirSmcTags.length === 0) continue;

      // Cooldown per symbol+direction+trigger
      const coolKey = `${direction}|${sig}`;
      const prevBar = lastFiredBarByKey.get(coolKey) ?? -999;
      if (cIdx - prevBar < 6) continue;
      lastFiredBarByKey.set(coolKey, cIdx);

      // Entry execution (zero lookahead: next bar open or signal bar close)
      const entryIdx = config.entryMode === 'next_open' ? cIdx + 1 : cIdx;
      const entryBar = ctfCandles[entryIdx];
      const entryPrice = config.entryMode === 'next_open' ? entryBar.open : entryBar.close;
      if (!Number.isFinite(entryPrice) || entryPrice <= 0) continue;

      const riskPct = Math.max(0.35, Math.min(2.0, atrPctArr[cIdx] * 1.15));
      const stopPrice =
        direction === 'BULL' ? entryPrice * (1 - riskPct / 100) : entryPrice * (1 + riskPct / 100);
      const targetPrice =
        direction === 'BULL'
          ? entryPrice * (1 + (riskPct * 2.2) / 100)
          : entryPrice * (1 - (riskPct * 2.2) / 100);

      const entryDay = getIstDateKey(entryBar.time);
      const maxExitIdx = Math.min(ctfCandles.length - 1, entryIdx + 24);

      let mfePct = 0;
      let maePct = 0;
      let exitIdx = Math.min(ctfCandles.length - 1, entryIdx + 12);
      let exitPrice = ctfCandles[exitIdx].close;
      let exited = false;
      let eodIdx = entryIdx;

      for (let k = entryIdx; k <= maxExitIdx; k++) {
        const ck = ctfCandles[k];
        const sameDay = getIstDateKey(ck.time) === entryDay;
        if (sameDay) eodIdx = k;

        const favPct =
          direction === 'BULL'
            ? ((ck.high - entryPrice) / entryPrice) * 100
            : ((entryPrice - ck.low) / entryPrice) * 100;
        const advPct =
          direction === 'BULL'
            ? ((entryPrice - ck.low) / entryPrice) * 100
            : ((ck.high - entryPrice) / entryPrice) * 100;

        if (k <= entryIdx + 12) {
          if (favPct > mfePct) mfePct = favPct;
          if (advPct > maePct) maePct = advPct;
        }

        if (!exited && k > entryIdx) {
          if (direction === 'BULL') {
            if (ck.low <= stopPrice) {
              exitIdx = k;
              exitPrice = stopPrice;
              exited = true;
            } else if (ck.high >= targetPrice) {
              exitIdx = k;
              exitPrice = targetPrice;
              exited = true;
            } else if (!sameDay && config.timeframe !== '60m') {
              exitIdx = Math.max(entryIdx, k - 1);
              exitPrice = ctfCandles[exitIdx].close;
              exited = true;
            } else if (k === entryIdx + 12) {
              exitIdx = k;
              exitPrice = ck.close;
              exited = true;
            }
          } else {
            if (ck.high >= stopPrice) {
              exitIdx = k;
              exitPrice = stopPrice;
              exited = true;
            } else if (ck.low <= targetPrice) {
              exitIdx = k;
              exitPrice = targetPrice;
              exited = true;
            } else if (!sameDay && config.timeframe !== '60m') {
              exitIdx = Math.max(entryIdx, k - 1);
              exitPrice = ctfCandles[exitIdx].close;
              exited = true;
            } else if (k === entryIdx + 12) {
              exitIdx = k;
              exitPrice = ck.close;
              exited = true;
            }
          }
        }
      }

      const rawRetPct =
        direction === 'BULL'
          ? ((exitPrice - entryPrice) / entryPrice) * 100
          : ((entryPrice - exitPrice) / entryPrice) * 100;
      const netPct = rawRetPct - costFrac * 100;
      const rMultiple = netPct / riskPct;

      const calcHorizonRet = (offset: number) => {
        const hi = Math.min(ctfCandles.length - 1, entryIdx + offset);
        const px = ctfCandles[hi].close;
        const raw =
          direction === 'BULL'
            ? ((px - entryPrice) / entryPrice) * 100
            : ((entryPrice - px) / entryPrice) * 100;
        return r2(raw - costFrac * 100);
      };

      const eodPx = ctfCandles[eodIdx].close;
      const retEodPct = r2(
        (direction === 'BULL'
          ? ((eodPx - entryPrice) / entryPrice) * 100
          : ((entryPrice - eodPx) / entryPrice) * 100) -
          costFrac * 100
      );

      const ctfWtBucket = classifyWtBucket(ind.wt1);
      const htfWtBucket = classifyWtBucket(ind.htfWt1);
      const htfTsiBucket = classifyWtBucket(ind.htfScaledTsi);
      const htfWtAligned = direction === 'BULL' ? ind.htfWt1 > ind.htfWt2 : ind.htfWt1 < ind.htfWt2;
      const htfTsiAligned = direction === 'BULL' ? ind.htfTsiBull : ind.htfTsiBear;

      let specificTsiAligned: boolean | null = null;
      if (config.timeframe === '1m' && ind.extraTsi5m != null && ind.extraTsiSig5m != null) {
        specificTsiAligned =
          direction === 'BULL' ? ind.extraTsi5m > ind.extraTsiSig5m : ind.extraTsi5m < ind.extraTsiSig5m;
      } else if (config.timeframe === '5m' && ind.extraTsi15m != null && ind.extraTsiSig15m != null) {
        specificTsiAligned =
          direction === 'BULL' ? ind.extraTsi15m > ind.extraTsiSig15m : ind.extraTsi15m < ind.extraTsiSig15m;
      }

      const smcGroup = primarySmcLabel(dirSmcTags);

      trades.push({
        id: `${symbol}_${ind.time}_${sig}`,
        symbol,
        timeframe: config.timeframe,
        direction,
        setupId: '',
        setupName: `${formatTriggerDisplay(sig)} · CTF [${ctfWtBucket}] · HTF [${htfWtBucket}]`,
        trigger: sig,
        split: 'IS', // Assigned chronologically after aggregating all symbols
        signalTime: ind.time,
        signalTimeIst: formatIstTimestamp(ind.time, true),
        entryTime: entryBar.time,
        entryPrice: r2(entryPrice),
        exitTime: ctfCandles[exitIdx].time,
        exitPrice: r2(exitPrice),
        netPct: r2(netPct),
        rMultiple: r2(rMultiple),
        mfePct: r2(mfePct),
        maePct: r2(maePct),
        ret6Pct: calcHorizonRet(6),
        ret12Pct: calcHorizonRet(12),
        ret24Pct: calcHorizonRet(24),
        retEodPct,
        ctfWt1: ind.wt1,
        ctfWtBucket,
        htfWt1: ind.htfWt1,
        htfWtBucket,
        htfActiveState: ind.htfActiveState,
        htfTsi: ind.htfScaledTsi,
        htfTsiBucket,
        htfTsiAligned,
        smcTags: dirSmcTags,
        priorMovePct: r2(priorMovePct),
        reversalQualifier,
        htfWtAligned,
        htfTsiWidening: ind.htfTsiSpreadWidening,
        specificTsiAligned,
        smcGroup,
      });
    }
  }

  return { trades, barsScanned };
}

export async function runReversalBacktest(config: BacktestConfig): Promise<BacktestRunResult> {
  if (progressState.running) {
    throw new Error('A reversal backtest run is already in progress');
  }

  const runId = `bt_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
  const brokerUsed = getActiveBroker().id;

  if (config.watchlist === 'all') {
    await ensureAllNseSymbols();
  }

  const allWatchlistSyms = getWatchlistSymbols(config.watchlist);
  const maxSyms = config.maxSymbols && config.maxSymbols > 0 ? config.maxSymbols : allWatchlistSyms.length;
  const symbols = allWatchlistSyms.slice(0, maxSyms);

  progressState = {
    running: true,
    runId,
    watchlist: config.watchlist,
    timeframe: config.timeframe,
    totalSymbols: symbols.length,
    processedSymbols: 0,
    currentSymbol: null,
    tradesFound: 0,
    stage: 'fetching_candles',
    message: `Loading SQLite warehouse & fetching missing ${config.timeframe} candles for ${symbols.length} symbols...`,
    startedAt: new Date().toISOString(),
    finishedAt: null,
  };

  try {
    const reqTfs = getRequiredTfsForCtf(config.timeframe);
    const { htf1, hhtf } = getMappedHtfs(config.timeframe);

    const allTrades: RawTradeRecord[] = [];
    let totalBarsScanned = 0;
    let symbolsEvaluated = 0;

    // Process with bounded concurrency (4 workers) to respect broker limits while staying fast
    let cursor = 0;
    const workerCount = Math.min(4, Math.max(1, symbols.length));

    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < symbols.length) {
        const sym = symbols[cursor++];
        progressState.currentSymbol = sym;
        try {
          // Ensure all required TFs are in SQLite (instant if already cached)
          for (const tf of reqTfs) {
            const stored = getStoredCandles(sym, tf);
            if (stored.length < 70) {
              await fetchAndPersistCandles(sym, tf, false).catch(() => null);
            }
          }

          const ctfCandles = getStoredCandles(sym, config.timeframe);
          const htf1Candles = getStoredCandles(sym, htf1);
          const hhtfCandles = getStoredCandles(sym, hhtf);
          const candles5m = config.timeframe === '1m' ? getStoredCandles(sym, '5m') : [];
          const candles15m =
            config.timeframe === '1m' || config.timeframe === '5m' ? getStoredCandles(sym, '15m') : [];

          if (ctfCandles.length >= 60) {
            progressState.stage = 'simulating';
            progressState.message = `Simulating zero-lookahead 2x_TSI_WT + SMC on ${sym} (${progressState.processedSymbols + 1}/${symbols.length})...`;
            const sim = simulateSymbol(
              sym,
              config,
              ctfCandles,
              htf1Candles,
              hhtfCandles,
              candles5m,
              candles15m
            );
            totalBarsScanned += sim.barsScanned;
            if (sim.trades.length > 0) {
              allTrades.push(...sim.trades);
              progressState.tradesFound = allTrades.length;
            }
            symbolsEvaluated++;
          }
        } catch {
          // Continue scanning other symbols if one fails
        } finally {
          progressState.processedSymbols++;
        }
      }
    });

    await Promise.all(workers);

    progressState.stage = 'ranking';
    progressState.message = `Splitting 70% IS / 30% OOS walk-forward & ranking Top 20 Bull / Top 20 Bear setups...`;

    // Sort all trades chronologically for strict 70% In-Sample / 30% Out-of-Sample split
    allTrades.sort((a, b) => a.signalTime - b.signalTime);
    const splitIdx = Math.floor(allTrades.length * 0.7);
    const isSplitCutoffTime = allTrades.length > 0 ? allTrades[Math.min(splitIdx, allTrades.length - 1)].signalTime : 0;

    for (let i = 0; i < allTrades.length; i++) {
      allTrades[i].split = i <= splitIdx ? 'IS' : 'OOS';
    }

    const top20Bull = buildTop20Blueprints(allTrades, 'BULL', config);
    const top20Bear = buildTop20Blueprints(allTrades, 'BEAR', config);

    const heatmapBull = buildHeatmap(allTrades, 'BULL');
    const heatmapBear = buildHeatmap(allTrades, 'BEAR');

    // Compute overall & split summaries
    const overallStats = computeStats(allTrades);
    const bullStats = computeStats(allTrades.filter((t) => t.direction === 'BULL'));
    const bearStats = computeStats(allTrades.filter((t) => t.direction === 'BEAR'));
    const oosTrades = allTrades.filter((t) => t.split === 'OOS');
    const oosStats = computeStats(oosTrades);

    const htfPosScore = allTrades.map((t) =>
      t.direction === 'BULL' ? -(t.htfWt1 + t.htfTsi) / 2 : (t.htfWt1 + t.htfTsi) / 2
    );
    const mfeVec = allTrades.map((t) => t.mfePct);
    const htfTsiWtCorrelation = pearsonCorrelation(htfPosScore, mfeVec);

    // Build Equity Curve (downsampled to max 220 points for crisp rendering)
    const equityCurve: EquityPoint[] = [];
    let cumEq = 0;
    let oosEq = 0;
    const step = Math.max(1, Math.floor(allTrades.length / 220));
    for (let i = 0; i < allTrades.length; i++) {
      const tr = allTrades[i];
      cumEq += tr.netPct;
      if (tr.split === 'OOS') oosEq += tr.netPct;
      if (i % step === 0 || i === allTrades.length - 1) {
        equityCurve.push({
          index: i + 1,
          time: tr.signalTime,
          timeIst: tr.signalTimeIst,
          equityPct: r2(cumEq),
          oosEquityPct: tr.split === 'OOS' ? r2(oosEq) : null,
          split: tr.split,
        });
      }
    }

    // Link trades to matched Top 20 setupId where applicable & return most recent 350 trades for audit table
    const bpByDirTrigger = new Map<string, SetupBlueprint>();
    for (const bp of [...top20Bull, ...top20Bear]) {
      const k = `${bp.direction}|${bp.trigger}|${bp.ctfWtBucket}|${bp.htfWtBucket}`;
      if (!bpByDirTrigger.has(k)) bpByDirTrigger.set(k, bp);
    }

    const auditTrades: BacktestTrade[] = allTrades
      .slice(-350)
      .reverse()
      .map((t) => {
        const matched = bpByDirTrigger.get(`${t.direction}|${t.trigger}|${t.ctfWtBucket}|${t.htfWtBucket}`);
        return {
          id: t.id,
          symbol: t.symbol,
          timeframe: t.timeframe,
          direction: t.direction,
          setupId: matched?.id ?? '',
          setupName: matched?.name ?? t.setupName,
          trigger: t.trigger,
          split: t.split,
          signalTime: t.signalTime,
          signalTimeIst: t.signalTimeIst,
          entryTime: t.entryTime,
          entryPrice: t.entryPrice,
          exitTime: t.exitTime,
          exitPrice: t.exitPrice,
          netPct: t.netPct,
          rMultiple: t.rMultiple,
          mfePct: t.mfePct,
          maePct: t.maePct,
          ret6Pct: t.ret6Pct,
          ret12Pct: t.ret12Pct,
          ret24Pct: t.ret24Pct,
          retEodPct: t.retEodPct,
          ctfWt1: t.ctfWt1,
          ctfWtBucket: t.ctfWtBucket,
          htfWt1: t.htfWt1,
          htfWtBucket: t.htfWtBucket,
          htfActiveState: t.htfActiveState,
          htfTsi: t.htfTsi,
          htfTsiBucket: t.htfTsiBucket,
          htfTsiAligned: t.htfTsiAligned,
          smcTags: t.smcTags,
          priorMovePct: t.priorMovePct,
          reversalQualifier: t.reversalQualifier,
        };
      });

    const lowSampleWarning =
      [...top20Bull, ...top20Bear].length > 0 &&
      [...top20Bull, ...top20Bear].every((b) => !b.meetsMinSamples);

    const result: BacktestRunResult = {
      runId,
      config,
      createdAt: new Date().toISOString(),
      brokerUsed,
      symbolsEvaluated,
      totalBarsScanned,
      totalQualifiedTrades: allTrades.length,
      isSplitCutoffTime,
      isSplitCutoffIst: formatIstTimestamp(isSplitCutoffTime, true),
      summary: {
        overallWinRate: overallStats.winRate,
        overallProfitFactor: overallStats.profitFactor,
        overallExpectancyR: overallStats.expectancyR,
        bullWinRate: bullStats.winRate,
        bearWinRate: bearStats.winRate,
        oosWinRate: oosStats.winRate,
        oosProfitFactor: oosStats.profitFactor,
        htfTsiWtCorrelation,
        minSampleThreshold: 30,
        lowSampleWarning,
      },
      top20Bull,
      top20Bear,
      heatmapBull,
      heatmapBear,
      equityCurve,
      trades: auditTrades,
    };

    saveBacktestRun(result);
    latestResultCache = result;

    progressState = {
      ...progressState,
      running: false,
      stage: 'completed',
      currentSymbol: null,
      message: `Completed: ${allTrades.length} qualified reversals across ${symbolsEvaluated} symbols (${top20Bull.length} Bull / ${top20Bear.length} Bear blueprints ranked)`,
      finishedAt: new Date().toISOString(),
    };

    return result;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    progressState = {
      ...progressState,
      running: false,
      stage: 'error',
      currentSymbol: null,
      message: `Backtest error: ${msg}`,
      finishedAt: new Date().toISOString(),
    };
    throw err;
  }
}
