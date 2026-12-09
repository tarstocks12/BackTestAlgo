import type {
  Candle,
  CandleTf,
  LiveAlertScanProgress,
  MtfTfSlot,
  OscRegime,
  SignalDirection,
  SwingAlert,
  SwingAlertsPayload,
  SwingSetupFilter,
  SwingSetupType,
  SwingTf,
  WatchlistKey,
} from '../../src/types/lab.ts';
import {
  fetchAndPersistCandles,
  fetchUpstoxBatchFullMarketQuotes,
  fetchUpstoxIntradayToday,
  getActiveDataProvider,
  getProviderStoredCandles,
} from '../brokers/brokerManager.ts';
import {
  ensureAllNseSymbols,
  getBucketStartTime,
  getWatchlistSymbols,
} from '../brokers/nseSession.ts';
import type { UpstoxFullMarketQuote } from '../brokers/upstoxAdapter.ts';
import {
  CausalHtfTracker,
  classifyOscZone,
  IncrementalTsiWtState,
  type OscSnapshot,
} from '../indicators/tsiWaveTrendEngine.ts';
import {
  computeAtr14,
  createRateLimiter,
  getIstDateStr,
  isMissingTodayIntradayBars,
  patchCandlesWithLiveQuote,
} from '../indicators/upstoxEnrichment.ts';
import {
  getLatestSnapshotAgeMs,
  getStoredCandles,
  getSwingAlertSnapshot,
  saveSwingAlertSnapshot,
} from '../storage/candleStore.ts';

interface SwingCacheEntry {
  payload: SwingAlertsPayload;
  scannedAt: number;
}

const ALL_SWING_VARIANTS: SwingSetupFilter[] = ['REVERSAL', 'PULLBACK', 'ALL'];
const SWING_CACHE_TTL_MS = 90 * 1000;
const swingCache = new Map<string, SwingCacheEntry>();
const inFlightSwingBatches = new Map<string, Promise<Record<SwingSetupFilter, SwingAlertsPayload>>>();
const swingScanProgressMap = new Map<string, LiveAlertScanProgress>();

const MONTHS_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

function r2(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export function formatSwingDateIst(unixSec: number): string {
  const dateStr = getIstDateStr(unixSec); // YYYY-MM-DD
  const parts = dateStr.split('-');
  if (parts.length !== 3) return dateStr;
  const mIdx = Number(parts[1]) - 1;
  return `${parts[2]} ${MONTHS_SHORT[mIdx] ?? parts[1]} ${parts[0]}`;
}

export function computeSma(candles: Candle[], period: number, endIdx?: number): number | null {
  const last = endIdx !== undefined ? endIdx : candles.length - 1;
  if (last + 1 < period || last < 0) return null;
  let sum = 0;
  for (let i = last - period + 1; i <= last; i++) {
    const c = candles[i]?.close;
    if (!Number.isFinite(c)) return null;
    sum += c;
  }
  return sum / period;
}

export function computeReturnPct(candles: Candle[], lookbackBars = 20, endIdx?: number): number | null {
  const last = endIdx !== undefined ? endIdx : candles.length - 1;
  const start = last - lookbackBars;
  if (start < 0 || last < 0) return null;
  const prevClose = candles[start]?.close;
  const curClose = candles[last]?.close;
  if (!Number.isFinite(prevClose) || !Number.isFinite(curClose) || prevClose <= 0) return null;
  return ((curClose - prevClose) / prevClose) * 100;
}

export function computeVolumeRatio(candles: Candle[], endIdx?: number): number | null {
  const last = endIdx !== undefined ? endIdx : candles.length - 1;
  if (last < 20) return null;
  const evalIdx = candles[last].volume > 0 ? last : last - 1;
  if (evalIdx < 20) return null;
  let sum = 0;
  let cnt = 0;
  for (let i = evalIdx - 20; i < evalIdx; i++) {
    const v = candles[i].volume;
    if (Number.isFinite(v) && v > 0) {
      sum += v;
      cnt++;
    }
  }
  const sma20 = cnt >= 10 ? sum / cnt : 0;
  const curVol = candles[evalIdx].volume;
  if (sma20 <= 0 || curVol <= 0) return null;
  return r2(curVol / sma20);
}

export function computeSwingAtrRiskLevels(
  entryPrice: number,
  direction: SignalDirection,
  atr14: number
): { stopLoss: number; targetPrice: number; riskReward: number } {
  const slDist = 1.5 * atr14;
  const tgtDist = 3.0 * atr14;
  const stopLoss =
    direction === 'BULL' ? Math.max(0.05, entryPrice - slDist) : entryPrice + slDist;
  const targetPrice =
    direction === 'BULL' ? entryPrice + tgtDist : Math.max(0.05, entryPrice - tgtDist);
  return {
    stopLoss: r2(stopLoss),
    targetPrice: r2(targetPrice),
    riskReward: 2.0,
  };
}

function isWtSpreadNarrowing(snap: OscSnapshot): boolean {
  return (
    Number.isFinite(snap.wtSpread) &&
    Number.isFinite(snap.prevWtSpread1) &&
    Math.abs(snap.wtSpread) < Math.abs(snap.prevWtSpread1)
  );
}

function isTsiSpreadNarrowing(snap: OscSnapshot): boolean {
  return (
    Number.isFinite(snap.tsiSpread) &&
    Number.isFinite(snap.prevTsiSpread1) &&
    Math.abs(snap.tsiSpread) < Math.abs(snap.prevTsiSpread1)
  );
}

function isSpreadNarrowing(snap: OscSnapshot): boolean {
  return isTsiSpreadNarrowing(snap) || isWtSpreadNarrowing(snap);
}

export function deriveMonthlyFromCandles(candles: Candle[]): Candle[] {
  if (candles.length === 0) return [];
  const buckets = new Map<number, Candle>();
  for (const c of candles) {
    const t = getBucketStartTime(c.time, '1M');
    const existing = buckets.get(t);
    if (!existing) {
      buckets.set(t, {
        time: t,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
      });
    } else {
      if (c.high > existing.high) existing.high = c.high;
      if (c.low < existing.low) existing.low = c.low;
      existing.close = c.close;
      existing.volume += c.volume;
    }
  }
  return Array.from(buckets.values()).sort((a, b) => a.time - b.time);
}

function buildMtfSlot(tf: CandleTf, snap: OscSnapshot | null | undefined): MtfTfSlot {
  if (!snap || !Number.isFinite(snap.wt1) || !Number.isFinite(snap.wt2)) {
    return {
      tf,
      wt1: 0,
      wt2: 0,
      wtRegime: 'NEUTRAL',
      wtBars: 0,
      tsi: 0,
      tsiSig: 0,
      tsiRegime: 'NEUTRAL',
      tsiBars: 0,
      tsiSpreadNarrowing: false,
      available: false,
    };
  }
  return {
    tf,
    wt1: r2(snap.wt1),
    wt2: r2(snap.wt2),
    wtRegime: snap.wtRegime,
    wtBars: snap.wtBars,
    tsi: r2(snap.scaledTsi),
    tsiSig: r2(snap.scaledTsiSig),
    tsiRegime: snap.tsiRegime,
    tsiBars: snap.tsiBars,
    tsiSpreadNarrowing: isSpreadNarrowing(snap),
    available: true,
  };
}

function describeSmaStructure(
  aboveSma50: boolean | undefined,
  aboveSma200: boolean | undefined
): string {
  if (aboveSma200 === true && aboveSma50 === true) return 'Above 50 & 200-SMA';
  if (aboveSma200 === true && aboveSma50 === false) return 'Above 200-SMA · Below 50';
  if (aboveSma200 === true) return 'Above 200-SMA';
  if (aboveSma200 === false && aboveSma50 === true) return 'Below 200-SMA · Above 50';
  if (aboveSma200 === false && aboveSma50 === false) return 'Below 50 & 200-SMA';
  if (aboveSma200 === false) return 'Below 200-SMA';
  if (aboveSma50 === true) return 'Above 50-SMA';
  if (aboveSma50 === false) return 'Below 50-SMA';
  return 'SMA Warming';
}

export interface SwingEvalOutcome {
  direction: SignalDirection;
  setupType: SwingSetupType;
  swingScore: number;
  mtfScore: number;
  triggerBarsAgo: number;
  setupSummary: string;
}

export interface SwingEvalInput {
  tf: SwingTf;
  snap1H: OscSnapshot | null;
  snap1D: OscSnapshot;
  snap1W: OscSnapshot;
  snap1M: OscSnapshot | null;
  has1M: boolean;
  aboveSma50?: boolean;
  aboveSma200?: boolean;
  volRatio?: number | null;
  rs20dPct?: number | null;
  setupFilter?: SwingSetupFilter;
}

/**
 * Pure EMA WaveTrend (7,18,4) + Normalized TSI (13,25,13) Multi-Day Swing Decision Rules.
 * Evaluates both SWING PULLBACK and SWING REVERSAL archetypes with strict macro exhaustion guards
 * and accuracy bonuses (50/200-SMA structure, Vol ratio, 20D RS vs Nifty 50).
 * Shared identically by live Swing Trades scanning and the 30-day Swing Walk-Forward Audit.
 */
export function evaluateSwingSetupOnSnapshots(input: SwingEvalInput): {
  match: SwingEvalOutcome | null;
  blockedByExhaustion: boolean;
} {
  const {
    tf,
    snap1H,
    snap1D,
    snap1W,
    snap1M,
    has1M,
    aboveSma50,
    aboveSma200,
    volRatio,
    rs20dPct,
    setupFilter = 'ALL',
  } = input;

  const snapCtf = tf === '60m' ? snap1H : tf === '1W' ? snap1W : snap1D;
  if (!snapCtf || !Number.isFinite(snapCtf.wt1) || !Number.isFinite(snapCtf.wt2)) {
    return { match: null, blockedByExhaustion: false };
  }
  if (!Number.isFinite(snap1D.wt1) || !Number.isFinite(snap1W.wt1)) {
    return { match: null, blockedByExhaustion: false };
  }

  let blockedByExhaustion = false;

  const checkBullPullback = (): { ok: boolean; triggerBarsAgo: number; summary: string } => {
    if (tf === '1W') {
      // Weekly swing pullback: 1M supportive (if available) + 1W fresh cross UP from cooled level
      const macro1MOk =
        !has1M ||
        !snap1M ||
        snap1M.tsiRegime === 'BULL' ||
        snap1M.wtRegime === 'BULL' ||
        snap1M.wt1 < -10;
      if (!macro1MOk) return { ok: false, triggerBarsAgo: 0, summary: '' };
      if (snap1W.wt1 > 35 || snap1W.scaledTsi > 35) {
        blockedByExhaustion = true;
        return { ok: false, triggerBarsAgo: 0, summary: '' };
      }
      const wtFresh =
        snap1W.wtRegime === 'BULL' &&
        snap1W.wtBars >= 1 &&
        snap1W.wtBars <= 3 &&
        ((Number.isFinite(snap1W.wt1AtCross) && snap1W.wt1AtCross <= 10) || snap1W.wt1 <= 15);
      const tsiFresh =
        snap1W.tsiRegime === 'BULL' &&
        snap1W.tsiBars >= 1 &&
        snap1W.tsiBars <= 3 &&
        snap1W.scaledTsi <= 20;
      if (!wtFresh && !tsiFresh) return { ok: false, triggerBarsAgo: 0, summary: '' };
      const barsAgo = wtFresh ? snap1W.wtBars - 1 : snap1W.tsiBars - 1;
      return {
        ok: true,
        triggerBarsAgo: barsAgo,
        summary: `1W fresh ${wtFresh ? 'WT' : 'TSI'} pullback turn (${barsAgo + 1}b)`,
      };
    }

    // 1W Macro Tide must be Bullish and NOT exhausted
    const wBullTide = snap1W.tsiRegime === 'BULL' || snap1W.wtRegime === 'BULL';
    if (!wBullTide) return { ok: false, triggerBarsAgo: 0, summary: '' };
    if (snap1W.wt1 > 40 || snap1W.scaledTsi > 40) {
      blockedByExhaustion = true;
      return { ok: false, triggerBarsAgo: 0, summary: '' };
    }

    if (tf === '60m') {
      if (!snap1H) return { ok: false, triggerBarsAgo: 0, summary: '' };
      if (snap1D.tsiRegime !== 'BULL') return { ok: false, triggerBarsAgo: 0, summary: '' };
      if (snap1D.scaledTsi > 35 || snap1D.wt1 > 38) {
        blockedByExhaustion = true;
        return { ok: false, triggerBarsAgo: 0, summary: '' };
      }
      const h1Cooled =
        (Number.isFinite(snap1H.wt1AtCross) && snap1H.wt1AtCross <= -20) ||
        snap1H.wt1 <= -10 ||
        (snap1H.wt1 <= 5 && snap1H.prevClosedWt1 <= -15);
      const h1Fresh = snap1H.wtRegime === 'BULL' && snap1H.wtBars >= 1 && snap1H.wtBars <= 3;
      if (h1Fresh && h1Cooled) {
        return {
          ok: true,
          triggerBarsAgo: snap1H.wtBars - 1,
          summary: `1W+1D Bull tide · 1H WT pullback turn (${snap1H.wtBars}b)`,
        };
      }
      return { ok: false, triggerBarsAgo: 0, summary: '' };
    }

    // 1D Pullback
    if (snap1D.wt1 > 30 || snap1D.scaledTsi > 35) {
      blockedByExhaustion = true;
      return { ok: false, triggerBarsAgo: 0, summary: '' };
    }
    const d1Cooled =
      (Number.isFinite(snap1D.wt1AtCross) && snap1D.wt1AtCross <= 0) ||
      snap1D.wt1 <= 0 ||
      snap1D.prevClosedWt1 <= 0;
    const d1WtFresh = snap1D.wtRegime === 'BULL' && snap1D.wtBars >= 1 && snap1D.wtBars <= 4;
    const d1TsiFresh = snap1D.tsiRegime === 'BULL' && snap1D.tsiBars >= 1 && snap1D.tsiBars <= 4;

    if (d1Cooled && (d1WtFresh || d1TsiFresh)) {
      const barsAgo = d1WtFresh ? snap1D.wtBars - 1 : snap1D.tsiBars - 1;
      return {
        ok: true,
        triggerBarsAgo: barsAgo,
        summary: `1W Bull tide · 1D cooled ${d1WtFresh ? 'WT' : 'TSI'} turn (${barsAgo + 1}b)`,
      };
    }

    // Secondary 1D pullback via 1H dip turn while 1D TSI is healthy Bullish
    if (
      snap1H &&
      snap1D.tsiRegime === 'BULL' &&
      snap1D.scaledTsi <= 35 &&
      snap1H.wtRegime === 'BULL' &&
      snap1H.wtBars >= 1 &&
      snap1H.wtBars <= 3 &&
      ((Number.isFinite(snap1H.wt1AtCross) && snap1H.wt1AtCross <= -20) || snap1H.wt1 <= -10)
    ) {
      return {
        ok: true,
        triggerBarsAgo: 0,
        summary: `1W+1D Bull tide · 1H oversold pullback turn`,
      };
    }

    return { ok: false, triggerBarsAgo: 0, summary: '' };
  };

  const checkBearPullback = (): { ok: boolean; triggerBarsAgo: number; summary: string } => {
    if (tf === '1W') {
      const macro1MOk =
        !has1M ||
        !snap1M ||
        snap1M.tsiRegime === 'BEAR' ||
        snap1M.wtRegime === 'BEAR' ||
        snap1M.wt1 > 10;
      if (!macro1MOk) return { ok: false, triggerBarsAgo: 0, summary: '' };
      if (snap1W.wt1 < -35 || snap1W.scaledTsi < -35) {
        blockedByExhaustion = true;
        return { ok: false, triggerBarsAgo: 0, summary: '' };
      }
      const wtFresh =
        snap1W.wtRegime === 'BEAR' &&
        snap1W.wtBars >= 1 &&
        snap1W.wtBars <= 3 &&
        ((Number.isFinite(snap1W.wt1AtCross) && snap1W.wt1AtCross >= -10) || snap1W.wt1 >= -15);
      const tsiFresh =
        snap1W.tsiRegime === 'BEAR' &&
        snap1W.tsiBars >= 1 &&
        snap1W.tsiBars <= 3 &&
        snap1W.scaledTsi >= -20;
      if (!wtFresh && !tsiFresh) return { ok: false, triggerBarsAgo: 0, summary: '' };
      const barsAgo = wtFresh ? snap1W.wtBars - 1 : snap1W.tsiBars - 1;
      return {
        ok: true,
        triggerBarsAgo: barsAgo,
        summary: `1W fresh ${wtFresh ? 'WT' : 'TSI'} rally fade (${barsAgo + 1}b)`,
      };
    }

    const wBearTide = snap1W.tsiRegime === 'BEAR' || snap1W.wtRegime === 'BEAR';
    if (!wBearTide) return { ok: false, triggerBarsAgo: 0, summary: '' };
    if (snap1W.wt1 < -40 || snap1W.scaledTsi < -40) {
      blockedByExhaustion = true;
      return { ok: false, triggerBarsAgo: 0, summary: '' };
    }

    if (tf === '60m') {
      if (!snap1H) return { ok: false, triggerBarsAgo: 0, summary: '' };
      if (snap1D.tsiRegime !== 'BEAR') return { ok: false, triggerBarsAgo: 0, summary: '' };
      if (snap1D.scaledTsi < -35 || snap1D.wt1 < -38) {
        blockedByExhaustion = true;
        return { ok: false, triggerBarsAgo: 0, summary: '' };
      }
      const h1Rallied =
        (Number.isFinite(snap1H.wt1AtCross) && snap1H.wt1AtCross >= 20) ||
        snap1H.wt1 >= 10 ||
        (snap1H.wt1 >= -5 && snap1H.prevClosedWt1 >= 15);
      const h1Fresh = snap1H.wtRegime === 'BEAR' && snap1H.wtBars >= 1 && snap1H.wtBars <= 3;
      if (h1Fresh && h1Rallied) {
        return {
          ok: true,
          triggerBarsAgo: snap1H.wtBars - 1,
          summary: `1W+1D Bear tide · 1H WT rally fade (${snap1H.wtBars}b)`,
        };
      }
      return { ok: false, triggerBarsAgo: 0, summary: '' };
    }

    if (snap1D.wt1 < -30 || snap1D.scaledTsi < -35) {
      blockedByExhaustion = true;
      return { ok: false, triggerBarsAgo: 0, summary: '' };
    }
    const d1Rallied =
      (Number.isFinite(snap1D.wt1AtCross) && snap1D.wt1AtCross >= 0) ||
      snap1D.wt1 >= 0 ||
      snap1D.prevClosedWt1 >= 0;
    const d1WtFresh = snap1D.wtRegime === 'BEAR' && snap1D.wtBars >= 1 && snap1D.wtBars <= 4;
    const d1TsiFresh = snap1D.tsiRegime === 'BEAR' && snap1D.tsiBars >= 1 && snap1D.tsiBars <= 4;

    if (d1Rallied && (d1WtFresh || d1TsiFresh)) {
      const barsAgo = d1WtFresh ? snap1D.wtBars - 1 : snap1D.tsiBars - 1;
      return {
        ok: true,
        triggerBarsAgo: barsAgo,
        summary: `1W Bear tide · 1D rallied ${d1WtFresh ? 'WT' : 'TSI'} fade (${barsAgo + 1}b)`,
      };
    }

    if (
      snap1H &&
      snap1D.tsiRegime === 'BEAR' &&
      snap1D.scaledTsi >= -35 &&
      snap1H.wtRegime === 'BEAR' &&
      snap1H.wtBars >= 1 &&
      snap1H.wtBars <= 3 &&
      ((Number.isFinite(snap1H.wt1AtCross) && snap1H.wt1AtCross >= 20) || snap1H.wt1 >= 10)
    ) {
      return {
        ok: true,
        triggerBarsAgo: 0,
        summary: `1W+1D Bear tide · 1H overbought rally fade`,
      };
    }

    return { ok: false, triggerBarsAgo: 0, summary: '' };
  };

  const checkBullReversal = (): {
    ok: boolean;
    triggerBarsAgo: number;
    summary: string;
    tier: 'A' | 'B' | null;
  } => {
    // Hard exhaustion block for Bullish Swing Reversal
    if (
      snap1D.wt1 > 25 ||
      snap1D.scaledTsi > 30 ||
      snap1W.wt1 > 35 ||
      snap1W.scaledTsi > 35
    ) {
      if (snapCtf.wtRegime === 'BULL' && snapCtf.wtBars <= 4) {
        blockedByExhaustion = true;
      }
      return { ok: false, triggerBarsAgo: 0, summary: '', tier: null };
    }

    const deeplyOversold =
      (Number.isFinite(snapCtf.wt1AtCross) && snapCtf.wt1AtCross <= -25) ||
      snapCtf.wt1 <= -25 ||
      snapCtf.scaledTsi <= -20;
    const wtFresh = snapCtf.wtRegime === 'BULL' && snapCtf.wtBars >= 1 && snapCtf.wtBars <= 4;
    const tsiFresh = snapCtf.tsiRegime === 'BULL' && snapCtf.tsiBars >= 1 && snapCtf.tsiBars <= 4;
    if (!deeplyOversold || (!wtFresh && !tsiFresh)) {
      return { ok: false, triggerBarsAgo: 0, summary: '', tier: null };
    }

    // Strict 1W + 1M Macro Support (Tier A or Tier B)
    const w1TsiImprovingUp =
      snap1W.tsiRegime === 'BULL' ||
      isTsiSpreadNarrowing(snap1W) ||
      snap1W.tsiSlope === 'RISING';

    // Tier A: Macro-Confirmed Reversal (Strongest)
    const tierA =
      (snap1W.tsiRegime === 'BULL' && snap1W.scaledTsi <= 25) ||
      (snap1W.wtRegime === 'BULL' &&
        snap1W.wtBars >= 1 &&
        snap1W.wtBars <= 6 &&
        snap1W.wt1 <= 20 &&
        w1TsiImprovingUp);

    // Tier B: Deep Weekly Bottom Inflection (Strictly Gated)
    const w1WtBothNarrowingUp =
      snap1W.wtRegime === 'BULL'
        ? snap1W.wtSlope === 'RISING'
        : isWtSpreadNarrowing(snap1W);
    const w1TsiBothNarrowingUp =
      snap1W.tsiRegime === 'BULL'
        ? snap1W.tsiSlope === 'RISING'
        : isTsiSpreadNarrowing(snap1W);
    const d1DualBull =
      snap1D.wtRegime === 'BULL' &&
      snap1D.wtBars >= 1 &&
      snap1D.wtBars <= 4 &&
      (snap1D.tsiRegime === 'BULL' ||
        isTsiSpreadNarrowing(snap1D) ||
        snap1D.tsiSlope === 'RISING');
    const monthlyNotStronglyBear =
      !has1M ||
      !snap1M ||
      !(snap1M.tsiRegime === 'BEAR' && !isSpreadNarrowing(snap1M) && snap1M.wt1 > -25);

    const tierB =
      !tierA &&
      snap1W.wt1 <= -25 &&
      snap1W.scaledTsi <= -20 &&
      w1WtBothNarrowingUp &&
      w1TsiBothNarrowingUp &&
      d1DualBull &&
      monthlyNotStronglyBear;

    if (!tierA && !tierB) {
      return { ok: false, triggerBarsAgo: 0, summary: '', tier: null };
    }

    const barsAgo = wtFresh ? snapCtf.wtBars - 1 : snapCtf.tsiBars - 1;
    const macroTag = tierA
      ? snap1W.wtRegime === 'BULL' && snap1W.tsiRegime === 'BULL'
        ? '1W WT+TSI Bull'
        : snap1W.tsiRegime === 'BULL'
          ? '1W TSI Bull'
          : '1W fresh WT Bull'
      : '1W Deep-OS inflection';
    return {
      ok: true,
      triggerBarsAgo: barsAgo,
      tier: tierA ? 'A' : 'B',
      summary: `Deep oversold ${tf === '60m' ? '1H' : tf} ${wtFresh ? 'WT' : 'TSI'} reversal · ${macroTag}`,
    };
  };

  const checkBearReversal = (): {
    ok: boolean;
    triggerBarsAgo: number;
    summary: string;
    tier: 'A' | 'B' | null;
  } => {
    // Hard exhaustion block for Bearish Swing Reversal
    if (
      snap1D.wt1 < -25 ||
      snap1D.scaledTsi < -30 ||
      snap1W.wt1 < -35 ||
      snap1W.scaledTsi < -35
    ) {
      if (snapCtf.wtRegime === 'BEAR' && snapCtf.wtBars <= 4) {
        blockedByExhaustion = true;
      }
      return { ok: false, triggerBarsAgo: 0, summary: '', tier: null };
    }

    const deeplyOverbought =
      (Number.isFinite(snapCtf.wt1AtCross) && snapCtf.wt1AtCross >= 25) ||
      snapCtf.wt1 >= 25 ||
      snapCtf.scaledTsi >= 20;
    const wtFresh = snapCtf.wtRegime === 'BEAR' && snapCtf.wtBars >= 1 && snapCtf.wtBars <= 4;
    const tsiFresh = snapCtf.tsiRegime === 'BEAR' && snapCtf.tsiBars >= 1 && snapCtf.tsiBars <= 4;
    if (!deeplyOverbought || (!wtFresh && !tsiFresh)) {
      return { ok: false, triggerBarsAgo: 0, summary: '', tier: null };
    }

    // Strict 1W + 1M Macro Resistance (Tier A or Tier B)
    const w1TsiImprovingDown =
      snap1W.tsiRegime === 'BEAR' ||
      isTsiSpreadNarrowing(snap1W) ||
      snap1W.tsiSlope === 'FALLING';

    // Tier A: Macro-Confirmed Bearish Reversal (Strongest)
    const tierA =
      (snap1W.tsiRegime === 'BEAR' && snap1W.scaledTsi >= -25) ||
      (snap1W.wtRegime === 'BEAR' &&
        snap1W.wtBars >= 1 &&
        snap1W.wtBars <= 6 &&
        snap1W.wt1 >= -20 &&
        w1TsiImprovingDown);

    // Tier B: Deep Weekly Top Inflection (Strictly Gated)
    const w1WtBothNarrowingDown =
      snap1W.wtRegime === 'BEAR'
        ? snap1W.wtSlope === 'FALLING'
        : isWtSpreadNarrowing(snap1W);
    const w1TsiBothNarrowingDown =
      snap1W.tsiRegime === 'BEAR'
        ? snap1W.tsiSlope === 'FALLING'
        : isTsiSpreadNarrowing(snap1W);
    const d1DualBear =
      snap1D.wtRegime === 'BEAR' &&
      snap1D.wtBars >= 1 &&
      snap1D.wtBars <= 4 &&
      (snap1D.tsiRegime === 'BEAR' ||
        isTsiSpreadNarrowing(snap1D) ||
        snap1D.tsiSlope === 'FALLING');
    const monthlyNotStronglyBull =
      !has1M ||
      !snap1M ||
      !(snap1M.tsiRegime === 'BULL' && !isSpreadNarrowing(snap1M) && snap1M.wt1 < 25);

    const tierB =
      !tierA &&
      snap1W.wt1 >= 25 &&
      snap1W.scaledTsi >= 20 &&
      w1WtBothNarrowingDown &&
      w1TsiBothNarrowingDown &&
      d1DualBear &&
      monthlyNotStronglyBull;

    if (!tierA && !tierB) {
      return { ok: false, triggerBarsAgo: 0, summary: '', tier: null };
    }

    const barsAgo = wtFresh ? snapCtf.wtBars - 1 : snapCtf.tsiBars - 1;
    const macroTag = tierA
      ? snap1W.wtRegime === 'BEAR' && snap1W.tsiRegime === 'BEAR'
        ? '1W WT+TSI Bear'
        : snap1W.tsiRegime === 'BEAR'
          ? '1W TSI Bear'
          : '1W fresh WT Bear'
      : '1W Deep-OB inflection';
    return {
      ok: true,
      triggerBarsAgo: barsAgo,
      tier: tierA ? 'A' : 'B',
      summary: `Deep overbought ${tf === '60m' ? '1H' : tf} ${wtFresh ? 'WT' : 'TSI'} roll · ${macroTag}`,
    };
  };

  // Evaluate candidates honoring setupFilter; prefer PULLBACK when both match unless REVERSAL is deeper/requested
  let direction: SignalDirection | null = null;
  let setupType: SwingSetupType | null = null;
  let triggerBarsAgo = 0;
  let setupSummary = '';
  let reversalTier: 'A' | 'B' | null = null;

  const allowPullback = setupFilter === 'ALL' || setupFilter === 'PULLBACK';
  const allowReversal = setupFilter === 'ALL' || setupFilter === 'REVERSAL';

  const bullPb = allowPullback ? checkBullPullback() : { ok: false, triggerBarsAgo: 0, summary: '' };
  const bearPb = allowPullback ? checkBearPullback() : { ok: false, triggerBarsAgo: 0, summary: '' };
  const bullRev = allowReversal
    ? checkBullReversal()
    : { ok: false, triggerBarsAgo: 0, summary: '', tier: null };
  const bearRev = allowReversal
    ? checkBearReversal()
    : { ok: false, triggerBarsAgo: 0, summary: '', tier: null };

  if (bullPb.ok) {
    direction = 'BULL';
    setupType = 'PULLBACK';
    triggerBarsAgo = bullPb.triggerBarsAgo;
    setupSummary = bullPb.summary;
  } else if (bearPb.ok) {
    direction = 'BEAR';
    setupType = 'PULLBACK';
    triggerBarsAgo = bearPb.triggerBarsAgo;
    setupSummary = bearPb.summary;
  } else if (bullRev.ok) {
    direction = 'BULL';
    setupType = 'REVERSAL';
    triggerBarsAgo = bullRev.triggerBarsAgo;
    setupSummary = bullRev.summary;
    reversalTier = bullRev.tier;
  } else if (bearRev.ok) {
    direction = 'BEAR';
    setupType = 'REVERSAL';
    triggerBarsAgo = bearRev.triggerBarsAgo;
    setupSummary = bearRev.summary;
    reversalTier = bearRev.tier;
  }

  if (!direction || !setupType) {
    return { match: null, blockedByExhaustion };
  }

  const isBull = direction === 'BULL';

  // Compute Cascading Macro-to-Entry MTF Score (0-100)
  let mtfScore: number;
  if (setupType === 'REVERSAL') {
    // Macro-dominant MTF Score: boosted 1W (+24 WT, +20 TSI) and 1M (+12)
    mtfScore = 20;
    if (snap1W.wtRegime === direction) mtfScore += 24;
    else if (isWtSpreadNarrowing(snap1W)) mtfScore += 8;
    if (snap1W.tsiRegime === direction) mtfScore += 20;
    else if (isTsiSpreadNarrowing(snap1W)) mtfScore += 6;
    if (has1M && snap1M) {
      if (snap1M.tsiRegime === direction || snap1M.wtRegime === direction) mtfScore += 12;
      else if (isSpreadNarrowing(snap1M)) mtfScore += 5;
      else mtfScore -= 6;
    }
    if (snap1D.wtRegime === direction) mtfScore += 10;
    if (snap1D.tsiRegime === direction) mtfScore += 8;
    if (snap1H && snap1H.wtRegime === direction) mtfScore += 5;
    mtfScore = Math.round(clamp(mtfScore, 15, 99));
  } else {
    mtfScore = 36;
    if (snap1W.wtRegime === direction) mtfScore += 18;
    else if (isSpreadNarrowing(snap1W)) mtfScore += 10;
    if (snap1W.tsiRegime === direction) mtfScore += 14;
    if (snap1D.wtRegime === direction) mtfScore += 12;
    if (snap1D.tsiRegime === direction) mtfScore += 10;
    if (snap1H && snap1H.wtRegime === direction) mtfScore += 6;
    if (has1M && snap1M) {
      if (snap1M.tsiRegime === direction || snap1M.wtRegime === direction) mtfScore += 8;
      else if (isSpreadNarrowing(snap1M)) mtfScore += 4;
    }
    mtfScore = Math.round(clamp(mtfScore, 15, 99));
  }

  // Compute Composite Swing Score (0-100)
  let score: number;

  if (setupType === 'REVERSAL') {
    // Macro-Weighted SWING REVERSAL Scoring (~58% Macro: 1W 36 + 1M 14 + 200-SMA 8; 1D Entry 24; Vol/1H/RS 18)
    score = 0;

    // 1A. 1W Macro Alignment (36 pts max)
    const w1WtAligned = snap1W.wtRegime === direction;
    const w1TsiAligned = snap1W.tsiRegime === direction;
    if (w1WtAligned && w1TsiAligned) {
      score += Math.abs(snap1W.wt1) <= 20 ? 36 : 30;
    } else if (
      w1TsiAligned ||
      (w1WtAligned && snap1W.wtBars >= 1 && snap1W.wtBars <= 4)
    ) {
      score += 24;
    } else if (reversalTier === 'A' && w1WtAligned) {
      score += 20;
    } else {
      // Tier B (1W uncrossed deep-OS/OB narrowing inflection — capped low)
      score += 10;
    }

    // 1B. 1M Monthly Macro Tide (14 pts max / -12 penalty)
    if (has1M && snap1M) {
      const m1TsiAligned = snap1M.tsiRegime === direction;
      const m1WtAligned = snap1M.wtRegime === direction;
      if (m1TsiAligned && m1WtAligned) {
        score += 14;
      } else if (m1TsiAligned || m1WtAligned) {
        score += 10;
      } else {
        const m1DeepExtreme = isBull ? snap1M.wt1 <= -20 : snap1M.wt1 >= 20;
        const m1Narrowing = isSpreadNarrowing(snap1M);
        if (m1DeepExtreme && m1Narrowing) {
          score += 6;
        } else if (!m1Narrowing) {
          score -= 12;
        }
      }
    }

    // 1C. 200-SMA Long-Term Structure (+8 / -8 penalty)
    if (aboveSma200 !== undefined) {
      const aligned200 = isBull ? aboveSma200 : !aboveSma200;
      score += aligned200 ? 8 : -8;
    }

    // 2. Daily (1D) Entry Quality (24 pts max)
    // Freshness (10 pts max)
    if (triggerBarsAgo === 0) score += 10;
    else if (triggerBarsAgo === 1) score += 7;
    else if (triggerBarsAgo === 2) score += 4;
    else score += 2;

    // Deep OS/OB zone (8 pts max)
    const crossLvl = Number.isFinite(snapCtf.wt1AtCross) ? snapCtf.wt1AtCross : snapCtf.wt1;
    const extremeDepth = Math.max(
      isBull ? -crossLvl : crossLvl,
      isBull ? -snapCtf.wt1 : snapCtf.wt1
    );
    if (extremeDepth >= 35) score += 8;
    else if (extremeDepth >= 25) score += 5;
    else score += 2;

    // Dual 1D WT + 1D TSI aligned (6 pts max)
    if (snap1D.wtRegime === direction && snap1D.tsiRegime === direction) {
      score += 6;
    }

    // 3. Volume, 1H & Relative Strength Confirmation (18 pts max)
    if (volRatio != null && Number.isFinite(volRatio)) {
      if (volRatio >= 1.8) score += 8;
      else if (volRatio >= 1.25) score += 5;
      else if (volRatio < 0.5) score -= 5;
    }
    if (snap1H && snap1H.wtRegime === direction) {
      score += 5;
    }
    if (rs20dPct != null && Number.isFinite(rs20dPct)) {
      const alignedRs = isBull ? rs20dPct : -rs20dPct;
      if (alignedRs >= 2) score += 5;
      else if (alignedRs > 0) score += 3;
    }
  } else {
    // SWING PULLBACK Scoring (100% preserved)
    score = 42;

    // 1. Trigger freshness (Day 1 highest conviction, smooth decay up to Day 4)
    if (triggerBarsAgo === 0) score += 16;
    else if (triggerBarsAgo === 1) score += 12;
    else if (triggerBarsAgo === 2) score += 8;
    else score += 4;

    // 2. Oscillator zone depth / sweet-spot room to run
    const crossLvl = Number.isFinite(snapCtf.wt1AtCross) ? snapCtf.wt1AtCross : snapCtf.wt1;
    if (isBull) {
      if (crossLvl <= -40) score += 14;
      else if (crossLvl <= -25) score += 11;
      else if (crossLvl <= -5) score += 7;
      else score += 3;
    } else {
      if (crossLvl >= 40) score += 14;
      else if (crossLvl >= 25) score += 11;
      else if (crossLvl >= 5) score += 7;
      else score += 3;
    }

    // 3. MTF Alignment weight
    score += Math.round((mtfScore - 50) * 0.25);

    // 4. Dual CTF WT + TSI confluence
    if (snapCtf.wtRegime === direction && snapCtf.tsiRegime === direction) {
      score += 6;
    }

    // 5. 50-SMA & 200-SMA Trend Structure Bonus
    if (aboveSma200 !== undefined) {
      const aligned200 = isBull ? aboveSma200 : !aboveSma200;
      score += aligned200 ? 8 : -4;
    }
    if (aboveSma50 !== undefined) {
      const aligned50 = isBull ? aboveSma50 : !aboveSma50;
      if (aligned50) score += 4;
    }

    // 6. Relative Swing Volume Surge (volRatio >= 1.25x)
    if (volRatio != null && Number.isFinite(volRatio)) {
      if (volRatio >= 1.8) score += 7;
      else if (volRatio >= 1.25) score += 5;
      else if (volRatio < 0.5) score -= 4;
    }

    // 7. 20-Day Relative Strength vs NIFTY 50
    if (rs20dPct != null && Number.isFinite(rs20dPct)) {
      const alignedRs = isBull ? rs20dPct : -rs20dPct;
      if (alignedRs >= 4) score += 7;
      else if (alignedRs >= 1.5) score += 5;
      else if (alignedRs > 0) score += 2;
      else if (alignedRs < -4) score -= 4;
    }
  }

  return {
    blockedByExhaustion: false,
    match: {
      direction,
      setupType,
      swingScore: Math.round(clamp(score, 15, 99)),
      mtfScore,
      triggerBarsAgo,
      setupSummary,
    },
  };
}

function isCandleCacheStale(candles: Candle[], maxAgeSec: number): boolean {
  if (candles.length === 0) return true;
  const latest = candles[candles.length - 1].time;
  return Math.floor(Date.now() / 1000) - latest > maxAgeSec;
}

export function clearSwingAlertsCache(): void {
  swingCache.clear();
}

function buildSwingSnapshotKey(
  providerId: string,
  watchlist: WatchlistKey,
  normalizedTfs: string,
  setupType: SwingSetupFilter,
  capKey: string
): string {
  return `${providerId}|swing|${watchlist}|${normalizedTfs}|${setupType}|${capKey}`;
}

function normalizeSwingScanParams(params: {
  watchlist: WatchlistKey;
  timeframes: SwingTf[];
  setupType?: SwingSetupFilter;
  maxSymbols?: number;
}) {
  const tfs: SwingTf[] = params.timeframes.length ? params.timeframes : ['1D', '1W'];
  const setupType: SwingSetupFilter = params.setupType ?? 'ALL';
  const capKey = params.maxSymbols && params.maxSymbols > 0 ? String(params.maxSymbols) : 'default';
  const activeProvider = getActiveDataProvider();
  const providerId = activeProvider.id;
  const normalizedTfs = tfs.join(',');
  const snapshotKey = buildSwingSnapshotKey(providerId, params.watchlist, normalizedTfs, setupType, capKey);
  const batchKey = `${providerId}|swing|${params.watchlist}|${normalizedTfs}|${capKey}`;
  return {
    tfs,
    normalizedTfs,
    setupType,
    capKey,
    providerId,
    snapshotKey,
    batchKey,
  };
}

export interface SwingScanStatusPayload {
  scanning: boolean;
  scanProgress: LiveAlertScanProgress | null;
  hasNewResult: boolean;
  updatedAt: string | null;
  payload: SwingAlertsPayload | null;
}

export function getSwingScanStatus(params: {
  watchlist: WatchlistKey;
  timeframes: SwingTf[];
  setupType?: SwingSetupFilter;
  maxSymbols?: number;
  since?: string | null;
}): SwingScanStatusPayload {
  const { normalizedTfs, setupType, providerId, snapshotKey, batchKey } =
    normalizeSwingScanParams(params);
  const scanning = inFlightSwingBatches.has(batchKey);
  const scanProgress = scanning ? (swingScanProgressMap.get(batchKey) ?? null) : null;

  const cached = swingCache.get(snapshotKey);
  const persisted =
    cached?.payload ??
    getSwingAlertSnapshot(snapshotKey, {
      watchlist: params.watchlist,
      timeframes: normalizedTfs,
      setupType,
    });

  const updatedAt = persisted?.updatedAt ?? null;
  const hasNewResult = Boolean(
    !scanning && persisted && (!params.since || persisted.updatedAt !== params.since)
  );

  let safePayload: SwingAlertsPayload | null = persisted;
  if (safePayload && providerId === 'yahoo' && safePayload.providerUsed !== 'yahoo') {
    safePayload = {
      ...safePayload,
      providerUsed: 'yahoo',
      batchQuoteMs: undefined,
      batchQuoteCount: undefined,
    };
  }

  return {
    scanning,
    scanProgress,
    hasNewResult,
    updatedAt,
    payload: safePayload
      ? {
          ...safePayload,
          scanning,
          scanProgress,
          isStaleSnapshot: scanning,
        }
      : null,
  };
}

function startBackgroundSwingScan(params: {
  watchlist: WatchlistKey;
  tfs: SwingTf[];
  normalizedTfs: string;
  capKey: string;
  providerId: string;
  forceRefresh: boolean;
  maxSymbols?: number;
  batchKey: string;
}): Promise<Record<SwingSetupFilter, SwingAlertsPayload>> {
  const existing = inFlightSwingBatches.get(params.batchKey);
  if (existing) return existing;

  const allSymbolsEstimate = getWatchlistSymbols(params.watchlist).length;
  swingScanProgressMap.set(params.batchKey, {
    processed: 0,
    total:
      params.maxSymbols && params.maxSymbols > 0
        ? Math.min(allSymbolsEstimate, params.maxSymbols)
        : allSymbolsEstimate,
    currentSymbol: null,
  });

  const job = executeSwingScanAllVariations({
    watchlist: params.watchlist,
    tfs: params.tfs,
    forceRefresh: params.forceRefresh,
    maxSymbols: params.maxSymbols,
    batchKey: params.batchKey,
  })
    .then((allPayloads) => {
      const now = Date.now();
      for (const variant of ALL_SWING_VARIANTS) {
        const p = allPayloads[variant];
        const key = buildSwingSnapshotKey(
          params.providerId,
          params.watchlist,
          params.normalizedTfs,
          variant,
          params.capKey
        );
        swingCache.set(key, { payload: p, scannedAt: now });
        saveSwingAlertSnapshot(key, p);
        if (p.providerUsed !== params.providerId) {
          const effKey = buildSwingSnapshotKey(
            p.providerUsed,
            params.watchlist,
            params.normalizedTfs,
            variant,
            params.capKey
          );
          swingCache.set(effKey, { payload: p, scannedAt: now });
          saveSwingAlertSnapshot(effKey, p);
        }
      }
      return allPayloads;
    })
    .catch((err) => {
      console.error(`[SwingTrades] Background single-pass scan error (${params.batchKey}):`, err);
      throw err;
    })
    .finally(() => {
      inFlightSwingBatches.delete(params.batchKey);
      swingScanProgressMap.delete(params.batchKey);
    });

  job.catch(() => null);
  inFlightSwingBatches.set(params.batchKey, job);
  return job;
}

export async function triggerSwingBackgroundWarmup(params?: {
  watchlist?: WatchlistKey;
  timeframes?: SwingTf[];
  forceRefresh?: boolean;
  staleAfterMs?: number;
}): Promise<void> {
  const watchlist: WatchlistKey = params?.watchlist ?? 'fno';
  const timeframes: SwingTf[] = params?.timeframes?.length ? params.timeframes : ['1D', '1W'];
  const staleAfterMs = params?.staleAfterMs ?? 15 * 60 * 1000;
  const { tfs, normalizedTfs, capKey, providerId, batchKey } = normalizeSwingScanParams({
    watchlist,
    timeframes,
    setupType: 'REVERSAL',
  });

  if (!params?.forceRefresh) {
    const needsScan = ALL_SWING_VARIANTS.some((variant) => {
      const key = buildSwingSnapshotKey(providerId, watchlist, normalizedTfs, variant, capKey);
      const age = getLatestSnapshotAgeMs({ kind: 'swing', key });
      return age === null || age > staleAfterMs;
    });
    if (!needsScan) return;
  }

  await startBackgroundSwingScan({
    watchlist,
    tfs,
    normalizedTfs,
    capKey,
    providerId,
    forceRefresh: Boolean(params?.forceRefresh),
    batchKey,
  }).catch(() => null);
}

export async function scanSwingAlerts(params: {
  watchlist: WatchlistKey;
  timeframes: SwingTf[];
  setupType?: SwingSetupFilter;
  forceRefresh?: boolean;
  maxSymbols?: number;
  poll?: boolean;
}): Promise<SwingAlertsPayload> {
  const { tfs, normalizedTfs, setupType, capKey, providerId, snapshotKey, batchKey } =
    normalizeSwingScanParams(params);

  if (params.poll) {
    const status = getSwingScanStatus(params);
    if (status.payload) return status.payload;
    return {
      watchlist: params.watchlist,
      timeframes: tfs,
      setupType,
      providerUsed: providerId,
      updatedAt: new Date().toISOString(),
      scannedSymbols: status.scanProgress?.processed ?? 0,
      totalSymbols: status.scanProgress?.total ?? 0,
      exhaustionBlockedCount: 0,
      pullbackCount: 0,
      reversalCount: 0,
      scanning: status.scanning,
      scanProgress: status.scanProgress,
      isStaleSnapshot: false,
      bullAlerts: [],
      bearAlerts: [],
    };
  }

  const cached = swingCache.get(snapshotKey);
  if (!params.forceRefresh && cached && Date.now() - cached.scannedAt < SWING_CACHE_TTL_MS) {
    const scanning = inFlightSwingBatches.has(batchKey);
    return {
      ...cached.payload,
      scanning,
      scanProgress: scanning ? (swingScanProgressMap.get(batchKey) ?? null) : null,
      isStaleSnapshot: false,
    };
  }

  let existingSnapshot =
    cached?.payload ??
    getSwingAlertSnapshot(snapshotKey, {
      watchlist: params.watchlist,
      timeframes: normalizedTfs,
      setupType,
    });

  if (existingSnapshot && providerId === 'yahoo' && existingSnapshot.providerUsed !== 'yahoo') {
    existingSnapshot = {
      ...existingSnapshot,
      providerUsed: 'yahoo',
      batchQuoteMs: undefined,
      batchQuoteCount: undefined,
    };
  }

  // Single-pass background scan populates REVERSAL, PULLBACK, and ALL simultaneously
  startBackgroundSwingScan({
    watchlist: params.watchlist,
    tfs,
    normalizedTfs,
    capKey,
    providerId,
    forceRefresh: Boolean(params.forceRefresh),
    maxSymbols: params.maxSymbols,
    batchKey,
  });

  const progress = swingScanProgressMap.get(batchKey) ?? {
    processed: 0,
    total: existingSnapshot?.totalSymbols ?? 0,
    currentSymbol: null,
  };

  if (existingSnapshot) {
    return {
      ...existingSnapshot,
      scanning: true,
      scanProgress: progress,
      isStaleSnapshot: true,
    };
  }

  return {
    watchlist: params.watchlist,
    timeframes: tfs,
    setupType,
    providerUsed: providerId,
    updatedAt: new Date().toISOString(),
    scannedSymbols: 0,
    totalSymbols: progress.total,
    exhaustionBlockedCount: 0,
    pullbackCount: 0,
    reversalCount: 0,
    scanning: true,
    scanProgress: progress,
    isStaleSnapshot: false,
    bullAlerts: [],
    bearAlerts: [],
  };
}

function computeLastSnapshot(candles: Candle[]): OscSnapshot | null {
  if (candles.length < 30) return null;
  const st = new IncrementalTsiWtState();
  let last: OscSnapshot | null = null;
  for (let i = 0; i < candles.length; i++) {
    last = st.commitBar(candles[i]);
  }
  return last;
}

function computeCausalLastSnapshot(
  baseCandles: Candle[],
  htfTf: CandleTf,
  htfCandles: Candle[]
): OscSnapshot | null {
  if (baseCandles.length < 30 || htfCandles.length < 15) return null;
  const tracker = new CausalHtfTracker(htfTf, htfCandles);
  let last: OscSnapshot | null = null;
  for (let i = 0; i < baseCandles.length; i++) {
    last = tracker.step(baseCandles[i]);
  }
  return last;
}

function countTradingDaysBetween(
  candles1D: Candle[],
  recDateKey: string,
  latestDateKey: string
): number {
  if (recDateKey === latestDateKey) return 1;
  let count = 0;
  for (let i = candles1D.length - 1; i >= 0; i--) {
    const d = getIstDateStr(candles1D[i].time);
    count++;
    if (d <= recDateKey) break;
    if (count >= 10) break;
  }
  return clamp(count, 1, 10);
}

async function executeSwingScanAllVariations(params: {
  watchlist: WatchlistKey;
  tfs: SwingTf[];
  forceRefresh: boolean;
  maxSymbols?: number;
  batchKey: string;
}): Promise<Record<SwingSetupFilter, SwingAlertsPayload>> {
  const { tfs, batchKey } = params;

  const activeProvider = getActiveDataProvider();
  let effectiveProviderId = activeProvider.id;
  let isUpstoxMode = effectiveProviderId === 'upstox_readonly';

  if (params.watchlist === 'all') {
    await ensureAllNseSymbols();
  }

  const allSymbols = getWatchlistSymbols(params.watchlist);
  const defaultCap =
    params.watchlist === 'nifty50' || params.watchlist === 'personal' || params.watchlist === 'fno'
      ? allSymbols.length
      : Math.min(allSymbols.length, 250);
  const scanLimit =
    params.maxSymbols && params.maxSymbols > 0
      ? Math.min(allSymbols.length, params.maxSymbols)
      : defaultCap;
  const symbols = allSymbols.slice(0, scanLimit);

  // Batch Upstox Full Market Quotes (includes NIFTY benchmark for 20-day RS)
  let quoteMap: Map<string, UpstoxFullMarketQuote> | null = null;
  let batchQuoteMs: number | undefined;
  let batchQuoteCount: number | undefined;
  let fallbackNotice: string | undefined;

  if (isUpstoxMode) {
    try {
      const batchSyms = symbols.includes('NIFTY') ? symbols : [...symbols, 'NIFTY'];
      const batch = await fetchUpstoxBatchFullMarketQuotes(batchSyms);
      quoteMap = batch.bySymbol;
      batchQuoteMs = batch.elapsedMs;
      batchQuoteCount = batch.count;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/401|unauthorized|invalid token/i.test(msg)) {
        isUpstoxMode = false;
        effectiveProviderId = 'yahoo';
        quoteMap = null;
        fallbackNotice =
          'Upstox token expired or rejected (401). Fell back cleanly to Yahoo Finance.';
      }
    }
  }

  const upstoxRateLimit = isUpstoxMode ? createRateLimiter(2.5) : null;

  // Load NIFTY 50 1D benchmark candles for 20-day Relative Strength (rs20dPct)
  let nifty20dPct: number | null = null;
  try {
    let niftyDaily = isUpstoxMode
      ? getProviderStoredCandles('NIFTY', '1D', undefined, undefined, 'upstox_readonly')
      : getStoredCandles('NIFTY', '1D');
    if (niftyDaily.length < 25) {
      if (upstoxRateLimit) await upstoxRateLimit();
      await fetchAndPersistCandles('NIFTY', '1D', false).catch(() => null);
      niftyDaily = isUpstoxMode
        ? getProviderStoredCandles('NIFTY', '1D', undefined, undefined, 'upstox_readonly')
        : getStoredCandles('NIFTY', '1D');
      if (niftyDaily.length < 25) {
        niftyDaily = getStoredCandles('NIFTY', '1D');
      }
    }
    if (isUpstoxMode && quoteMap?.has('NIFTY')) {
      niftyDaily = patchCandlesWithLiveQuote(niftyDaily, '1D', quoteMap.get('NIFTY'));
    }
    const ret = computeReturnPct(niftyDaily, 20);
    if (ret != null) nifty20dPct = r2(ret);
  } catch {
    nifty20dPct = null;
  }

  const need1H = tfs.includes('60m') || tfs.includes('1D');
  const activeTfSet = new Set<CandleTf>(tfs);

  async function loadCandlesForSwingSymbol(
    sym: string
  ): Promise<Partial<Record<CandleTf, Candle[]>>> {
    const needed: CandleTf[] = need1H ? ['60m', '1D', '1W', '1M'] : ['1D', '1W', '1M'];
    if (!isUpstoxMode) {
      for (const rtf of needed) {
        const minNeeded = rtf === '1M' ? 36 : rtf === '1W' ? 50 : rtf === '1D' ? 160 : 60;
        const existing = getStoredCandles(sym, rtf);
        const isPrimary = activeTfSet.has(rtf);
        const shouldRefresh =
          existing.length < minNeeded ||
          (params.forceRefresh &&
            (isPrimary || isCandleCacheStale(existing, rtf === '1D' ? 43200 : 86400)));
        if (shouldRefresh) {
          await fetchAndPersistCandles(sym, rtf, params.forceRefresh && isPrimary).catch(
            () => null
          );
        }
      }
      return {
        '60m': getStoredCandles(sym, '60m'),
        '1D': getStoredCandles(sym, '1D'),
        '1W': getStoredCandles(sym, '1W'),
        '1M': getStoredCandles(sym, '1M'),
      };
    }

    const quote = quoteMap?.get(sym);
    for (const rtf of needed) {
      const minNeeded = rtf === '1M' ? 36 : rtf === '1W' ? 40 : rtf === '1D' ? 120 : 50;
      const existing = getProviderStoredCandles(sym, rtf, undefined, undefined, 'upstox_readonly');
      if (existing.length < minNeeded) {
        if (rtf === '1M') continue; // 1M is silent optional context
        if (upstoxRateLimit) await upstoxRateLimit();
        await fetchAndPersistCandles(sym, rtf, false).catch(() => null);
      } else if (
        rtf === '60m' &&
        activeTfSet.has('60m') &&
        isMissingTodayIntradayBars(existing, '60m', quote)
      ) {
        if (upstoxRateLimit) await upstoxRateLimit();
        await fetchUpstoxIntradayToday(sym, '60m').catch(() => null);
      }
    }

    return {
      '60m': patchCandlesWithLiveQuote(
        getProviderStoredCandles(sym, '60m', undefined, undefined, 'upstox_readonly'),
        '60m',
        quote
      ),
      '1D': patchCandlesWithLiveQuote(
        getProviderStoredCandles(sym, '1D', undefined, undefined, 'upstox_readonly'),
        '1D',
        quote
      ),
      '1W': patchCandlesWithLiveQuote(
        getProviderStoredCandles(sym, '1W', undefined, undefined, 'upstox_readonly'),
        '1W',
        quote
      ),
      '1M': getProviderStoredCandles(sym, '1M', undefined, undefined, 'upstox_readonly'),
    };
  }

  const buckets: Record<
    SwingSetupFilter,
    {
      bullAlerts: SwingAlert[];
      bearAlerts: SwingAlert[];
      exhaustionBlockedCount: number;
      pullbackCount: number;
      reversalCount: number;
    }
  > = {
    REVERSAL: { bullAlerts: [], bearAlerts: [], exhaustionBlockedCount: 0, pullbackCount: 0, reversalCount: 0 },
    PULLBACK: { bullAlerts: [], bearAlerts: [], exhaustionBlockedCount: 0, pullbackCount: 0, reversalCount: 0 },
    ALL: { bullAlerts: [], bearAlerts: [], exhaustionBlockedCount: 0, pullbackCount: 0, reversalCount: 0 },
  };
  let scannedSymbols = 0;

  swingScanProgressMap.set(batchKey, {
    processed: 0,
    total: symbols.length,
    currentSymbol: symbols[0] ?? null,
  });

  let cursor = 0;
  const workers = Array.from({ length: Math.min(8, Math.max(1, symbols.length)) }, async () => {
    while (cursor < symbols.length) {
      const idx = cursor++;
      await new Promise<void>((resolve) => setImmediate(resolve));
      const sym = symbols[idx];
      try {
        const candlesByTf = await loadCandlesForSwingSymbol(sym);
        const c1D = candlesByTf['1D'] ?? [];
        const c1W = candlesByTf['1W'] ?? [];
        const c1H = candlesByTf['60m'] ?? [];
        let c1M = candlesByTf['1M'] ?? [];
        if (c1M.length < 36) {
          const fromW = deriveMonthlyFromCandles(c1W);
          const fromD = deriveMonthlyFromCandles(c1D);
          const derivedM = fromW.length >= fromD.length ? fromW : fromD;
          if (derivedM.length > c1M.length) c1M = derivedM;
        }

        if (c1D.length < 60 || c1W.length < 30) continue;

        const snap1D = computeLastSnapshot(c1D);
        const snap1W = computeCausalLastSnapshot(c1D, '1W', c1W) ?? computeLastSnapshot(c1W);
        if (!snap1D || !snap1W) continue;

        const has1M = c1M.length >= 36;
        const snap1M = has1M
          ? (computeCausalLastSnapshot(c1D, '1M', c1M) ?? computeLastSnapshot(c1M))
          : null;
        const snap1H = c1H.length >= 45 ? computeLastSnapshot(c1H) : null;

        const quote = isUpstoxMode ? quoteMap?.get(sym) : undefined;
        const ltp =
          quote && quote.lastPrice > 0 ? r2(quote.lastPrice) : r2(c1D[c1D.length - 1].close);
        if (!(ltp > 0)) continue;

        const sma50Val = computeSma(c1D, 50);
        const sma200Val = computeSma(c1D, 200);
        const aboveSma50 = sma50Val != null ? ltp > sma50Val : undefined;
        const aboveSma200 = sma200Val != null ? ltp > sma200Val : undefined;
        const smaStructureLabel = describeSmaStructure(aboveSma50, aboveSma200);

        const volRatio1D = computeVolumeRatio(c1D);
        const stock20dPct = computeReturnPct(c1D, 20);
        const rs20dPct =
          stock20dPct != null && nifty20dPct != null ? r2(stock20dPct - nifty20dPct) : undefined;

        const atr14Daily = computeAtr14(c1D, 14);
        const latest1DDateKey = getIstDateStr(c1D[c1D.length - 1].time);

        const mtfStack: MtfTfSlot[] = [
          ...(has1M && snap1M ? [buildMtfSlot('1M', snap1M)] : []),
          buildMtfSlot('1W', snap1W),
          buildMtfSlot('1D', snap1D),
          ...(snap1H ? [buildMtfSlot('60m', snap1H)] : []),
        ];

        for (const tf of tfs) {
          const ctfCandles = tf === '60m' ? c1H : tf === '1W' ? c1W : c1D;
          if (ctfCandles.length < 40) continue;

          const snapCtf = tf === '60m' ? snap1H : tf === '1W' ? snap1W : snap1D;
          const snapHtf = tf === '60m' ? snap1D : tf === '1W' ? (snap1M ?? snap1W) : snap1W;
          if (!snapCtf || !snapHtf) continue;

          const volRatio =
            tf === '60m' ? (computeVolumeRatio(c1H) ?? volRatio1D) : volRatio1D;

          const atr14 = atr14Daily ?? computeAtr14(ctfCandles, 14);

          // Evaluate all 3 variations (REVERSAL, PULLBACK, ALL) in one pass over the exact same candles
          for (const variant of ALL_SWING_VARIANTS) {
            const evalRes = evaluateSwingSetupOnSnapshots({
              tf,
              snap1H,
              snap1D,
              snap1W,
              snap1M,
              has1M,
              aboveSma50,
              aboveSma200,
              volRatio,
              rs20dPct,
              setupFilter: variant,
            });

            const bucket = buckets[variant];
            if (evalRes.blockedByExhaustion) {
              bucket.exhaustionBlockedCount++;
            }
            if (!evalRes.match) continue;

            const {
              direction,
              setupType: matchedType,
              swingScore,
              mtfScore,
              triggerBarsAgo,
              setupSummary,
            } = evalRes.match;

            const recIdx = Math.max(0, ctfCandles.length - 1 - triggerBarsAgo);
            const recCandle = ctfCandles[recIdx];
            const recTime = recCandle.time;
            const recDateKey = getIstDateStr(recTime);
            const recDateIst = formatSwingDateIst(recTime);

            const isCurrentTriggerBar = recIdx >= ctfCandles.length - 1;
            const recPriceRaw = isCurrentTriggerBar
              ? recCandle.open > 0
                ? recCandle.open
                : recIdx > 0 && ctfCandles[recIdx - 1].close > 0
                  ? ctfCandles[recIdx - 1].close
                  : recCandle.close
              : recCandle.close;
            const recPrice = r2(recPriceRaw);
            const changeSinceRecPct =
              recPriceRaw > 0 ? r2(((ltp - recPriceRaw) / recPriceRaw) * 100) : 0;

            const daysSinceTrigger =
              tf === '1D'
                ? clamp(triggerBarsAgo + 1, 1, 4)
                : tf === '60m'
                  ? clamp(countTradingDaysBetween(c1D, recDateKey, latest1DDateKey), 1, 4)
                  : clamp(triggerBarsAgo + 1, 1, 4);

            const recAgeLabel =
              tf === '1W'
                ? daysSinceTrigger <= 1
                  ? 'Wk 1 · Fresh'
                  : `Wk ${daysSinceTrigger}`
                : daysSinceTrigger <= 1
                  ? 'Day 1 · Fresh'
                  : `Day ${daysSinceTrigger}`;

            const risk =
              atr14 != null && atr14 > 0
                ? computeSwingAtrRiskLevels(ltp, direction, atr14)
                : null;

            const alert: SwingAlert = {
              id: `swing-${sym}-${tf}-${direction}-${matchedType}-${recTime}`,
              symbol: sym,
              timeframe: tf,
              direction,
              setupType: matchedType,
              setupRank: 0,
              swingScore,
              mtfScore,
              ltp,
              recTime,
              recDateIst,
              recDateKey,
              daysSinceTrigger,
              recAgeLabel,
              recPrice,
              changeSinceRecPct,
              ctfWt1: r2(snapCtf.wt1),
              ctfWt2: r2(snapCtf.wt2),
              ctfWtRegime: snapCtf.wtRegime as OscRegime,
              ctfWtBars: snapCtf.wtBars,
              ctfWtZone: classifyOscZone(snapCtf.wt1),
              ctfTsi: r2(snapCtf.scaledTsi),
              ctfTsiSig: r2(snapCtf.scaledTsiSig),
              ctfTsiRegime: snapCtf.tsiRegime as OscRegime,
              ctfTsiBars: snapCtf.tsiBars,
              ctfTsiZone: classifyOscZone(snapCtf.scaledTsi),
              htfWt1: r2(snapHtf.wt1),
              htfWt2: r2(snapHtf.wt2),
              htfWtRegime: snapHtf.wtRegime as OscRegime,
              htfWtBars: snapHtf.wtBars,
              htfWtSlope: snapHtf.wtSlope,
              htfWtZone: classifyOscZone(snapHtf.wt1),
              htfTsi: r2(snapHtf.scaledTsi),
              htfTsiSig: r2(snapHtf.scaledTsiSig),
              htfTsiRegime: snapHtf.tsiRegime as OscRegime,
              htfTsiBars: snapHtf.tsiBars,
              htfTsiSlope: snapHtf.tsiSlope,
              htfTsiZone: classifyOscZone(snapHtf.scaledTsi),
              mtfStack,
              sma50: sma50Val != null ? r2(sma50Val) : undefined,
              sma200: sma200Val != null ? r2(sma200Val) : undefined,
              aboveSma50,
              aboveSma200,
              smaStructureLabel,
              volRatio: volRatio ?? undefined,
              rs20dPct,
              atr14: atr14 != null ? r2(atr14) : undefined,
              stopLoss: risk?.stopLoss,
              targetPrice: risk?.targetPrice,
              riskReward: risk?.riskReward,
              setupSummary,
            };

            if (matchedType === 'PULLBACK') bucket.pullbackCount++;
            else bucket.reversalCount++;

            if (direction === 'BULL') bucket.bullAlerts.push(alert);
            else bucket.bearAlerts.push(alert);
          }
        }
      } catch {
        // continue on symbol error
      } finally {
        scannedSymbols++;
        swingScanProgressMap.set(batchKey, {
          processed: scannedSymbols,
          total: symbols.length,
          currentSymbol: sym,
        });
      }
    }
  });

  await Promise.all(workers);

  const rankSide = (list: SwingAlert[]) =>
    list
      .sort((a, b) => {
        if (b.swingScore !== a.swingScore) return b.swingScore - a.swingScore;
        if (a.daysSinceTrigger !== b.daysSinceTrigger) {
          return a.daysSinceTrigger - b.daysSinceTrigger;
        }
        if (b.mtfScore !== a.mtfScore) return b.mtfScore - a.mtfScore;
        return a.ctfWtBars - b.ctfWtBars;
      })
      .slice(0, 25)
      .map((item, idx) => ({ ...item, setupRank: idx + 1 }));

  const updatedAt = new Date().toISOString();
  const buildPayload = (variant: SwingSetupFilter): SwingAlertsPayload => {
    const b = buckets[variant];
    return {
      watchlist: params.watchlist,
      timeframes: tfs,
      setupType: variant,
      providerUsed: effectiveProviderId,
      updatedAt,
      scannedSymbols,
      totalSymbols: symbols.length,
      exhaustionBlockedCount: b.exhaustionBlockedCount,
      pullbackCount: b.pullbackCount,
      reversalCount: b.reversalCount,
      nifty20dPct,
      ...(fallbackNotice ? { fallbackNotice } : {}),
      ...(isUpstoxMode ? { batchQuoteMs, batchQuoteCount } : {}),
      scanning: false,
      scanProgress: null,
      isStaleSnapshot: false,
      bullAlerts: rankSide(b.bullAlerts),
      bearAlerts: rankSide(b.bearAlerts),
    };
  };

  return {
    REVERSAL: buildPayload('REVERSAL'),
    PULLBACK: buildPayload('PULLBACK'),
    ALL: buildPayload('ALL'),
  };
}
