import type {
  Candle,
  CandleTf,
  HtfSetupBlueprint,
  LayaCalibrationSummary,
  LiveReversalAlert,
  MtfTfSlot,
  ScanTf,
  SignalDirection,
  WatchlistKey,
} from '../../src/types/lab.ts';
import { getProviderStoredCandles } from '../brokers/brokerManager.ts';
import { formatIstTimestamp, getWatchlistSymbols } from '../brokers/nseSession.ts';
import {
  formatHtfRuleSummary,
  isDailyCoolingBear,
  isDailyStabilizingBull,
  isTsiBearOrNarrowing,
  isTsiBullOrNarrowing,
  PROVEN_MIN_OOS_SAMPLES,
  PROVEN_MIN_SAMPLES,
  scoreHtfBlueprintMatch,
} from '../backtest/htfBacktestEngine.ts';
import { getMetaJson, setMetaJson } from '../storage/candleStore.ts';
import {
  CausalHtfTracker,
  classifyOscZone,
  getMappedHtf1,
  IncrementalTsiWtState,
  type OscSnapshot,
} from './tsiWaveTrendEngine.ts';
import { computeAtr14 } from './upstoxEnrichment.ts';

export type LayaValley =
  | 'BULL_REVERSAL'
  | 'BEAR_REVERSAL'
  | 'CHOP_CONFLICT'
  | 'EXHAUSTED_TRAP';

export interface LayaDecisionResult {
  choice: LayaValley;
  direction: SignalDirection | null;
  probabilities: Record<LayaValley, number>;
  answerConfidence: number; // calibrated max(p) in [0, 1] per laya/confidence.py
  predictionSet: LayaValley[]; // conformal set covering >= 90% (alpha = 0.10) mass
  abstain: boolean;
  unbound: boolean;
  route: 'auto' | 'review';
  blockedByExhaustion: boolean;
  followThroughProb: number; // 0-100
  trapRisk: number; // 0-100
  layaScore: number; // 0-100 composite ranking score
  mtfScore: number; // 0-100 macro-weighted alignment score
  regimeLabel: string;
  mtfStack: MtfTfSlot[];
}

export interface LayaEvalInput {
  ctf: ScanTf;
  snaps: Partial<Record<CandleTf, OscSnapshot | null>>;
  has1M: boolean;
  dailyMovePct?: number;
  strictLatestFresh?: boolean; // true on live latest bar & audit strict mode (requires 1-3b fresh turn)
  provenHtfBlueprints?: HtfSetupBlueprint[];
  // Upstox-only calibrated overrides (strictly undefined in Yahoo mode)
  calibratedTemperature?: number;
  calibratedConformalQuantile?: number;
}

const CONFORMAL_COVERAGE = 0.90; // alpha = 0.10
const MIN_ANSWER_CONFIDENCE = 0.58;
const MAX_TRAP_RISK = 45;
const MIN_FOLLOW_THROUGH = 54;
const SOFTMAX_TEMPERATURE = 0.34;

function r2(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function r3(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : 0;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function originWt1(snap: OscSnapshot): number {
  return Number.isFinite(snap.wt1AtCross) ? snap.wt1AtCross : snap.wt1;
}

/**
 * Exact Macro-Heavy Timeframe Weightings per timeframe:
 * - 5m:  1W (38%) + 1D (30%) + 1H (20%) + 5m (12%)
 * - 1H:  1W (45%) + 1D (32%) + 1H (23%)
 * - 1D:  1W (60%) + 1D (40%)
 * - 1W:  1M Silent Macro Gate (50%) + 1W (50%)
 */
function getMacroWeights(ctf: ScanTf, has1M: boolean): Array<{ tf: CandleTf; weight: number }> {
  switch (ctf) {
    case '5m':
      return [
        { tf: '1W', weight: 0.38 },
        { tf: '1D', weight: 0.30 },
        { tf: '60m', weight: 0.20 },
        { tf: '5m', weight: 0.12 },
      ];
    case '60m':
      return [
        { tf: '1W', weight: 0.45 },
        { tf: '1D', weight: 0.32 },
        { tf: '60m', weight: 0.23 },
      ];
    case '1D':
      return [
        { tf: '1W', weight: 0.60 },
        { tf: '1D', weight: 0.40 },
      ];
    case '1W':
    default:
      if (has1M) {
        return [
          { tf: '1M', weight: 0.50 },
          { tf: '1W', weight: 0.50 },
        ];
      }
      return [{ tf: '1W', weight: 1.0 }];
  }
}

function buildMtfStack(snaps: Partial<Record<CandleTf, OscSnapshot | null>>): MtfTfSlot[] {
  const order: CandleTf[] = ['1W', '1D', '60m', '5m'];
  const slots: MtfTfSlot[] = [];
  for (const tf of order) {
    const s = snaps[tf];
    if (!s || !Number.isFinite(s.wt1)) {
      slots.push({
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
      });
      continue;
    }
    const narrowing =
      Number.isFinite(s.tsiSpread) &&
      Number.isFinite(s.prevTsiSpread1) &&
      Math.abs(s.tsiSpread) < Math.abs(s.prevTsiSpread1);
    slots.push({
      tf,
      wt1: r2(s.wt1),
      wt2: r2(s.wt2),
      wtRegime: s.wtRegime,
      wtBars: s.wtBars,
      tsi: r2(s.scaledTsi),
      tsiSig: r2(s.scaledTsiSig),
      tsiRegime: s.tsiRegime,
      tsiBars: s.tsiBars,
      tsiSpreadNarrowing: narrowing,
      available: true,
    });
  }
  return slots;
}

/**
 * Hard +/-35 macro exhaustion guard:
 * - Bull blocked if 1D WT/TSI > +35 OR 1W WT/TSI > +35 (or 1M > +35 on 1W)
 * - Bear blocked if 1D WT/TSI < -35 OR 1W WT/TSI < -35 (or 1M < -35 on 1W)
 */
function checkHardMacroExhaustion(
  ctf: ScanTf,
  dir: SignalDirection,
  snaps: Partial<Record<CandleTf, OscSnapshot | null>>,
  has1M: boolean
): boolean {
  const s1D = snaps['1D'] ?? null;
  const s1W = snaps['1W'] ?? null;
  const s1M = has1M ? (snaps['1M'] ?? null) : null;

  if (dir === 'BULL') {
    if (s1D && Number.isFinite(s1D.wt1) && (s1D.wt1 > 35 || s1D.scaledTsi > 35)) return true;
    if (s1W && Number.isFinite(s1W.wt1) && (s1W.wt1 > 35 || s1W.scaledTsi > 35)) return true;
    if (ctf === '1W' && s1M && Number.isFinite(s1M.wt1) && (s1M.wt1 > 35 || s1M.scaledTsi > 35)) {
      return true;
    }
    return false;
  }

  if (s1D && Number.isFinite(s1D.wt1) && (s1D.wt1 < -35 || s1D.scaledTsi < -35)) return true;
  if (s1W && Number.isFinite(s1W.wt1) && (s1W.wt1 < -35 || s1W.scaledTsi < -35)) return true;
  if (ctf === '1W' && s1M && Number.isFinite(s1M.wt1) && (s1M.wt1 < -35 || s1M.scaledTsi < -35)) {
    return true;
  }
  return false;
}

/**
 * Evaluates directional affinity [0, 1] for a macro timeframe (1M, 1W, 1D, or 1H bridge).
 * Heavily rewards TSI + WT alignment with unexhausted headroom, plus stabilizing / oversold inflection.
 */
function scoreMacroLayer(
  tf: CandleTf,
  snap: OscSnapshot,
  dir: SignalDirection,
  isBridge1DOnIntraday: boolean
): number {
  const isBull = dir === 'BULL';
  const wtVal = snap.wt1;
  const tsiVal = snap.scaledTsi;

  const tsiAligned = snap.tsiRegime === dir;
  const wtAligned = snap.wtRegime === dir;
  const tsiTurning = isBull ? isTsiBullOrNarrowing(snap) : isTsiBearOrNarrowing(snap);

  // Exhaustion proximity penalty: peaks smoothly as oscillator nears +/-35
  const extreme = isBull ? Math.max(wtVal, tsiVal) : Math.max(-wtVal, -tsiVal);
  let headroomFactor = 1.0;
  if (extreme > 35) headroomFactor = 0.0;
  else if (extreme > 28) headroomFactor = 0.45;
  else if (extreme > 20) headroomFactor = 0.78;
  else if (extreme <= 0) headroomFactor = 1.08; // early cycle / oversold headroom bonus

  let base = 0;

  if (tsiAligned && wtAligned) {
    // Classic aligned macro tide
    const freshBonus = snap.wtBars <= 6 ? 0.14 : snap.wtBars <= 14 ? 0.08 : 0.02;
    base = 0.86 + freshBonus;
  } else if (tsiAligned && !wtAligned) {
    // Macro TSI aligned while WT pulled back / cooling (prime pullback or 1H early turn)
    const cooledOk = isBull ? wtVal <= 5 : wtVal >= -5;
    base = cooledOk ? 0.82 : 0.62;
  } else if (!tsiAligned && wtAligned) {
    // WT turned ahead of TSI (inflection or early shift)
    base = tsiTurning ? 0.78 : 0.56;
  } else {
    // Neither TSI nor WT aligned yet: check for genuine deep inflection or 1D stabilizing bridge
    const deepInflection = isBull
      ? wtVal <= -30 || tsiVal <= -20
      : wtVal >= 30 || tsiVal >= 20;
    const stabilizingBridge =
      isBridge1DOnIntraday && (isBull ? isDailyStabilizingBull(snap) : isDailyCoolingBear(snap));

    if (stabilizingBridge && (isBull ? wtVal <= -10 : wtVal >= 10)) {
      base = 0.72;
    } else if (deepInflection && tsiTurning) {
      base = 0.68;
    } else if (deepInflection) {
      base = 0.46;
    } else {
      // Genuine macro headwind
      base = tf === '1W' || tf === '1M' ? 0.06 : 0.12;
    }
  }

  return clamp(base * headroomFactor, 0, 1.08);
}

/**
 * Evaluates entry timeframe trigger quality [0, 1.1] for fresh reversals (1-3b from <= -15 / >= +15).
 */
function scoreEntryLayer(
  snap: OscSnapshot,
  dir: SignalDirection,
  strictLatestFresh: boolean
): { score: number; freshTrigger: boolean; originDepth: number } {
  const isBull = dir === 'BULL';
  const aligned = snap.wtRegime === dir;
  const maxFresh = strictLatestFresh ? 3 : 4;
  const freshBars = aligned && snap.wtBars >= 1 && snap.wtBars <= maxFresh;

  const origin = originWt1(snap);
  const inZone = isBull
    ? origin <= -15 || snap.wt1 <= -15
    : origin >= 15 || snap.wt1 >= 15;
  const deepZone = isBull
    ? origin <= -30 || snap.wt1 <= -30
    : origin >= 30 || snap.wt1 >= 30;
  const midZone = isBull
    ? origin <= 0 && snap.wt1 <= 8
    : origin >= 0 && snap.wt1 >= -8;

  const tsiSupport = isBull ? isTsiBullOrNarrowing(snap) : isTsiBearOrNarrowing(snap);
  const spreadAbs = Number.isFinite(snap.wtSpread) ? Math.abs(snap.wtSpread) : 0;

  if (!aligned) {
    return { score: 0.05, freshTrigger: false, originDepth: 0 };
  }

  let s = 0;
  if (freshBars) {
    s = snap.wtBars === 1 ? 0.74 : snap.wtBars === 2 ? 0.70 : 0.64;
  } else if (snap.wtBars <= 6) {
    s = 0.34;
  } else {
    s = 0.14;
  }

  let originDepth = 0;
  if (deepZone) {
    s += 0.28;
    originDepth = 1.0;
  } else if (inZone) {
    s += 0.20;
    originDepth = 0.75;
  } else if (midZone) {
    s += 0.08;
    originDepth = 0.35;
  } else {
    s -= 0.18;
  }

  if (tsiSupport) s += 0.12;
  if (spreadAbs < 0.8) s -= 0.12;

  const freshTrigger = freshBars && (inZone || (midZone && tsiSupport));
  return { score: clamp(s, 0, 1.12), freshTrigger, originDepth };
}

function softmax4(
  logits: Record<LayaValley, number>,
  temperature: number
): Record<LayaValley, number> {
  const keys: LayaValley[] = ['BULL_REVERSAL', 'BEAR_REVERSAL', 'CHOP_CONFLICT', 'EXHAUSTED_TRAP'];
  const scaled = keys.map((k) => logits[k] / temperature);
  const maxVal = Math.max(...scaled);
  const exps = scaled.map((v) => Math.exp(v - maxVal));
  const sum = exps.reduce((a, b) => a + b, 0) || 1;
  return {
    BULL_REVERSAL: exps[0] / sum,
    BEAR_REVERSAL: exps[1] / sum,
    CHOP_CONFLICT: exps[2] / sum,
    EXHAUSTED_TRAP: exps[3] / sum,
  };
}

/**
 * Deterministic System-1 Laya Macro-Weighted Reversal Decision Engine.
 * Mirrors nandhakishorm/laya (laya/confidence.py):
 * - 4-valley settling with temperature-scaled softmax
 * - answer_confidence = max(p) (never entropy)
 * - Conformal prediction_set covering >= 90% (alpha = 0.10) mass
 * - Honest abstain, unbound anomaly guard, and 'auto' vs 'review' routing
 */
export function evaluateLayaReversal(input: LayaEvalInput): LayaDecisionResult {
  const { ctf, snaps, has1M, dailyMovePct, strictLatestFresh = true, provenHtfBlueprints } = input;
  const sCtf = snaps[ctf] ?? null;
  const s1D = snaps['1D'] ?? null;
  const s1W = snaps['1W'] ?? null;
  const s1H = snaps['60m'] ?? null;
  const s1M = has1M ? (snaps['1M'] ?? null) : null;
  const mtfStack = buildMtfStack(snaps);

  const defaultUnbound = (reason: LayaValley = 'CHOP_CONFLICT'): LayaDecisionResult => ({
    choice: reason,
    direction: null,
    probabilities: {
      BULL_REVERSAL: 0.1,
      BEAR_REVERSAL: 0.1,
      CHOP_CONFLICT: reason === 'CHOP_CONFLICT' ? 0.65 : 0.15,
      EXHAUSTED_TRAP: reason === 'EXHAUSTED_TRAP' ? 0.65 : 0.15,
    },
    answerConfidence: 0.65,
    predictionSet: [reason, 'CHOP_CONFLICT'].filter((v, i, a) => a.indexOf(v) === i) as LayaValley[],
    abstain: true,
    unbound: true,
    route: 'review',
    blockedByExhaustion: false,
    followThroughProb: 20,
    trapRisk: 75,
    layaScore: 0,
    mtfScore: 0,
    regimeLabel: 'Unbound',
    mtfStack,
  });

  // Unbound checks: insufficient oscillator history or extreme single-day anomaly (>15%)
  if (
    !sCtf ||
    !Number.isFinite(sCtf.wt1) ||
    !Number.isFinite(sCtf.wt2) ||
    !Number.isFinite(sCtf.scaledTsi) ||
    sCtf.committedBars < 35
  ) {
    return defaultUnbound('CHOP_CONFLICT');
  }

  if (ctf !== '1W' && (!s1W || !Number.isFinite(s1W.wt1))) {
    return defaultUnbound('CHOP_CONFLICT');
  }

  if (dailyMovePct !== undefined && Number.isFinite(dailyMovePct) && Math.abs(dailyMovePct) > 15) {
    return defaultUnbound('EXHAUSTED_TRAP');
  }

  const weights = getMacroWeights(ctf, Boolean(has1M && s1M && Number.isFinite(s1M.wt1)));

  // Score Bull and Bear macro-weighted energies
  const entryBull = scoreEntryLayer(sCtf, 'BULL', strictLatestFresh);
  const entryBear = scoreEntryLayer(sCtf, 'BEAR', strictLatestFresh);

  let bullWeighted = 0;
  let bearWeighted = 0;
  let totalW = 0;

  let macroBullSum = 0;
  let macroBearSum = 0;
  let macroWeightTotal = 0;

  for (const { tf, weight } of weights) {
    const snap = snaps[tf];
    if (!snap || !Number.isFinite(snap.wt1)) continue;
    totalW += weight;

    if (tf === ctf) {
      bullWeighted += weight * entryBull.score;
      bearWeighted += weight * entryBear.score;
    } else {
      const isBridge1D = tf === '1D' && (ctf === '5m' || ctf === '60m');
      const bLayer = scoreMacroLayer(tf, snap, 'BULL', isBridge1D);
      const rLayer = scoreMacroLayer(tf, snap, 'BEAR', isBridge1D);
      bullWeighted += weight * bLayer;
      bearWeighted += weight * rLayer;
      macroBullSum += weight * bLayer;
      macroBearSum += weight * rLayer;
      macroWeightTotal += weight;
    }
  }

  const normBull = totalW > 0 ? bullWeighted / totalW : 0;
  const normBear = totalW > 0 ? bearWeighted / totalW : 0;
  const macroBull = macroWeightTotal > 0 ? macroBullSum / macroWeightTotal : normBull;
  const macroBear = macroWeightTotal > 0 ? macroBearSum / macroWeightTotal : normBear;

  // Determine tentative active direction from CTF fresh regime
  const bullBlocked = checkHardMacroExhaustion(ctf, 'BULL', snaps, has1M);
  const bearBlocked = checkHardMacroExhaustion(ctf, 'BEAR', snaps, has1M);

  // Build 4 competing valley logits
  // 1. BULL_REVERSAL valley
  let zBull = normBull * 1.65 + (entryBull.freshTrigger ? 0.55 : -0.45);
  if (entryBull.freshTrigger && macroBull >= 0.62) zBull += 0.25;
  if (sCtf.wtRegime !== 'BULL') zBull -= 0.75;
  if (strictLatestFresh && sCtf.wtBars > 3) zBull -= 0.55;
  if (bullBlocked) zBull -= 1.25;

  // 2. BEAR_REVERSAL valley (exact mirror)
  let zBear = normBear * 1.65 + (entryBear.freshTrigger ? 0.55 : -0.45);
  if (entryBear.freshTrigger && macroBear >= 0.62) zBear += 0.25;
  if (sCtf.wtRegime !== 'BEAR') zBear -= 0.75;
  if (strictLatestFresh && sCtf.wtBars > 3) zBear -= 0.55;
  if (bearBlocked) zBear -= 1.25;

  // 3. CHOP_CONFLICT valley
  const ctfSpreadAbs = Number.isFinite(sCtf.wtSpread) ? Math.abs(sCtf.wtSpread) : 0;
  const macroDisagree =
    s1W &&
    s1D &&
    s1W.tsiRegime !== 'NEUTRAL' &&
    s1D.wtRegime !== 'NEUTRAL' &&
    s1W.tsiRegime !== s1D.wtRegime;
  const bullEarlyTurnBridge =
    (ctf === '5m' || ctf === '60m') &&
    s1W?.tsiRegime === 'BULL' &&
    !bullBlocked &&
    s1D != null &&
    (s1D.wtRegime === 'BULL' || isDailyStabilizingBull(s1D));
  const bearEarlyTurnBridge =
    (ctf === '5m' || ctf === '60m') &&
    s1W?.tsiRegime === 'BEAR' &&
    !bearBlocked &&
    s1D != null &&
    (s1D.wtRegime === 'BEAR' || isDailyCoolingBear(s1D));

  const bullInflectionOk =
    sCtf.wtRegime === 'BULL' &&
    s1W != null &&
    (s1W.wt1 <= -30 || s1W.scaledTsi <= -20);
  const bearInflectionOk =
    sCtf.wtRegime === 'BEAR' &&
    s1W != null &&
    (s1W.wt1 >= 30 || s1W.scaledTsi >= 20);

  let zChop = 0.72;
  if (ctfSpreadAbs < 1.5) zChop += 0.42;
  if (macroDisagree && !bullEarlyTurnBridge && !bearEarlyTurnBridge && !bullInflectionOk && !bearInflectionOk) {
    zChop += 0.52;
  }
  if (!entryBull.freshTrigger && !entryBear.freshTrigger) {
    zChop += 0.48;
  }
  const leadDirIsBull = zBull >= zBear;
  const leadMacro = leadDirIsBull ? macroBull : macroBear;
  if (leadMacro < 0.48) zChop += 0.44;
  else if (leadMacro >= 0.76) zChop -= 0.18;

  // 4. EXHAUSTED_TRAP valley
  const activeDir: SignalDirection = sCtf.wtRegime === 'BEAR' ? 'BEAR' : 'BULL';
  const activeBlocked = activeDir === 'BULL' ? bullBlocked : bearBlocked;
  const d1Extreme = s1D
    ? activeDir === 'BULL'
      ? Math.max(s1D.wt1, s1D.scaledTsi)
      : Math.max(-s1D.wt1, -s1D.scaledTsi)
    : 0;
  const w1Extreme = s1W
    ? activeDir === 'BULL'
      ? Math.max(s1W.wt1, s1W.scaledTsi)
      : Math.max(-s1W.wt1, -s1W.scaledTsi)
    : 0;
  const m1Extreme =
    ctf === '1W' && s1M
      ? activeDir === 'BULL'
        ? Math.max(s1M.wt1, s1M.scaledTsi)
        : Math.max(-s1M.wt1, -s1M.scaledTsi)
      : 0;
  const maxMacroExtreme = Math.max(d1Extreme, w1Extreme, m1Extreme);

  let zExhaust = 0.35;
  if (activeBlocked) zExhaust += 1.65;
  else if (maxMacroExtreme > 30) zExhaust += 0.95;
  else if (maxMacroExtreme > 24) zExhaust += 0.45;
  if (sCtf.wtBars > 4) zExhaust += 0.65;
  if (ctf === '5m' && s1H) {
    const h1Over =
      (activeDir === 'BULL' && s1H.wt1 > 42 && s1H.wtSlope === 'FALLING') ||
      (activeDir === 'BEAR' && s1H.wt1 < -42 && s1H.wtSlope === 'RISING');
    if (h1Over) zExhaust += 0.75;
  }

  const effectiveTemp =
    input.calibratedTemperature != null &&
    Number.isFinite(input.calibratedTemperature) &&
    input.calibratedTemperature > 0.05
      ? input.calibratedTemperature
      : SOFTMAX_TEMPERATURE;

  const probabilities = softmax4(
    {
      BULL_REVERSAL: zBull,
      BEAR_REVERSAL: zBear,
      CHOP_CONFLICT: zChop,
      EXHAUSTED_TRAP: zExhaust,
    },
    effectiveTemp
  );

  // Rank valleys descending by probability
  const rankedValleys = (
    Object.entries(probabilities) as Array<[LayaValley, number]>
  ).sort((a, b) => b[1] - a[1]);

  const choice = rankedValleys[0][0];
  const answerConfidence = r3(rankedValleys[0][1]); // strictly max(p), never entropy

  // Conformal prediction set:
  // - Yahoo mode: fixed cumulative >= 90% coverage mass (unchanged)
  // - Upstox mode (when calibratedConformalQuantile is provided): split-conformal threshold 1 - p <= q_hat
  const predictionSet: LayaValley[] = [];
  if (
    input.calibratedConformalQuantile != null &&
    Number.isFinite(input.calibratedConformalQuantile)
  ) {
    const qHat = clamp(input.calibratedConformalQuantile, 0.05, 0.95);
    for (const [valley, prob] of rankedValleys) {
      if (1 - prob <= qHat || predictionSet.length === 0) {
        predictionSet.push(valley);
      }
    }
  } else {
    let cumProb = 0;
    for (const [valley, prob] of rankedValleys) {
      predictionSet.push(valley);
      cumProb += prob;
      if (cumProb >= CONFORMAL_COVERAGE) break;
    }
  }

  const direction: SignalDirection | null =
    choice === 'BULL_REVERSAL' ? 'BULL' : choice === 'BEAR_REVERSAL' ? 'BEAR' : null;
  const blockedByExhaustion =
    (direction === 'BULL' && bullBlocked) ||
    (direction === 'BEAR' && bearBlocked) ||
    (direction === null && activeBlocked);

  const dirMacro = direction === 'BULL' ? macroBull : direction === 'BEAR' ? macroBear : 0;
  const dirEntry = direction === 'BULL' ? entryBull : direction === 'BEAR' ? entryBear : null;
  const dirWeighted = direction === 'BULL' ? normBull : direction === 'BEAR' ? normBear : 0;

  // Calibrated Follow-Through Probability (0-100) & Trap Risk (0-100)
  const exhaustionProxPenalty =
    maxMacroExtreme > 35 ? 36 : maxMacroExtreme > 28 ? 20 : maxMacroExtreme > 22 ? 10 : 0;
  const followThroughProb = Math.round(
    clamp(
      36 +
        32 * clamp(dirMacro, 0, 1) +
        12 * (dirEntry?.originDepth ?? 0) +
        11 * answerConfidence -
        exhaustionProxPenalty,
      8,
      91
    )
  );

  const trapRisk = Math.round(
    clamp(
      8 +
        82 * probabilities.EXHAUSTED_TRAP +
        48 * probabilities.CHOP_CONFLICT +
        (maxMacroExtreme > 30 ? 26 : maxMacroExtreme > 24 ? 14 : maxMacroExtreme > 16 ? 5 : 0) +
        (sCtf.wtBars > 4 ? 22 : sCtf.wtBars === 3 ? 4 : sCtf.wtBars === 4 ? 10 : 0) +
        (activeBlocked ? 38 : 0),
      6,
      94
    )
  );

  // Strict Laya abstention & routing rules
  const freshPass = direction === 'BULL' ? entryBull.freshTrigger : direction === 'BEAR' ? entryBear.freshTrigger : false;
  const abstain =
    choice === 'CHOP_CONFLICT' ||
    choice === 'EXHAUSTED_TRAP' ||
    predictionSet.length > 1 ||
    answerConfidence < MIN_ANSWER_CONFIDENCE ||
    trapRisk >= MAX_TRAP_RISK ||
    followThroughProb < MIN_FOLLOW_THROUGH ||
    blockedByExhaustion ||
    (strictLatestFresh && !freshPass);

  const route: 'auto' | 'review' = !abstain && predictionSet.length === 1 ? 'auto' : 'review';

  // Human-readable macro regime label
  let regimeLabel = 'Abstained';
  if (!abstain && direction) {
    if (ctf === '1W') {
      regimeLabel = has1M ? '1M-Gated Weekly' : 'Weekly Reversal';
    } else if ((ctf === '5m' || ctf === '60m') && (bullEarlyTurnBridge || bearEarlyTurnBridge) && s1D?.wtRegime !== direction) {
      regimeLabel = '1H Early Turn';
    } else if (
      (direction === 'BULL' && bullInflectionOk && s1W?.tsiRegime !== 'BULL') ||
      (direction === 'BEAR' && bearInflectionOk && s1W?.tsiRegime !== 'BEAR')
    ) {
      regimeLabel = 'Macro Inflection';
    } else {
      regimeLabel = 'Macro Pullback';
    }
  } else if (blockedByExhaustion || choice === 'EXHAUSTED_TRAP') {
    regimeLabel = 'Exhausted Trap';
  } else {
    regimeLabel = 'Chop Conflict';
  }

  // Optional empirical boost when matching persisted proven HTF blueprints (N >= 20 && OOS >= 6)
  let blueprintBoost = 0;
  if (!abstain && direction && provenHtfBlueprints && provenHtfBlueprints.length > 0 && s1W) {
    const ctfWtZone = classifyOscZone(sCtf.wt1);
    const htf1Snap = snaps[getMappedHtf1(ctf)] ?? s1W;
    const htfWtZone = classifyOscZone(htf1Snap.wt1);
    const htfTsiZone = classifyOscZone(htf1Snap.scaledTsi);
    let bestMatch = 0;
    for (const bp of provenHtfBlueprints) {
      if (bp.direction !== direction) continue;
      if (bp.totalSamples < PROVEN_MIN_SAMPLES || bp.oosSamples < PROVEN_MIN_OOS_SAMPLES) continue;
      const m = scoreHtfBlueprintMatch(bp, {
        ctfWtZone,
        ctfWtBars: sCtf.wtBars,
        ctfTsiRegime: sCtf.tsiRegime,
        htfWtZone,
        htfWtRegime: htf1Snap.wtRegime,
        htfTsiZone,
        htfTsiRegime: htf1Snap.tsiRegime,
      });
      if (m > bestMatch) bestMatch = m;
    }
    if (bestMatch >= 45) {
      blueprintBoost = Math.round(((bestMatch - 45) / 55) * 7);
    }
  }

  const mtfScore = Math.round(clamp(dirWeighted * 90, 0, 98));
  const edgeScore = clamp(followThroughProb - trapRisk, 0, 82) / 82;
  const layaScore = abstain
    ? Math.round(clamp(dirWeighted * 45, 0, 49))
    : Math.round(
        clamp(
          40 * clamp(dirWeighted, 0, 1) +
            22 * answerConfidence +
            29 * edgeScore +
            blueprintBoost,
          50,
          96
        )
      );

  return {
    choice,
    direction,
    probabilities: {
      BULL_REVERSAL: r3(probabilities.BULL_REVERSAL),
      BEAR_REVERSAL: r3(probabilities.BEAR_REVERSAL),
      CHOP_CONFLICT: r3(probabilities.CHOP_CONFLICT),
      EXHAUSTED_TRAP: r3(probabilities.EXHAUSTED_TRAP),
    },
    answerConfidence,
    predictionSet,
    abstain,
    unbound: false,
    route,
    blockedByExhaustion,
    followThroughProb,
    trapRisk,
    layaScore,
    mtfScore,
    regimeLabel,
    mtfStack,
  };
}

/**
 * Evaluates a symbol's latest causal candle for Laya Intel Live Alerts across a given CTF.
 * Returns either a non-abstained AUTO LiveReversalAlert or abstention/exhaustion telemetry.
 */
export function evaluateLiveLayaForSymbol(params: {
  symbol: string;
  ctf: ScanTf;
  candlesByTf: Partial<Record<CandleTf, Candle[]>>;
  provenHtfBlueprints?: HtfSetupBlueprint[];
  calibration?: LayaCalibrationSummary | null;
}): {
  pick: LiveReversalAlert | null;
  abstained: boolean;
  blockedByExhaustion: boolean;
} {
  const { symbol, ctf, candlesByTf, provenHtfBlueprints, calibration } = params;
  const ctfCandles = candlesByTf[ctf] ?? [];
  if (ctfCandles.length < 55) {
    return { pick: null, abstained: true, blockedByExhaustion: false };
  }

  const tfRank: Record<CandleTf, number> = { '5m': 1, '60m': 2, '1D': 3, '1W': 4, '1M': 5 };
  const higherTfs: CandleTf[] = (['60m', '1D', '1W', '1M'] as CandleTf[]).filter(
    (tf) => tfRank[tf] > tfRank[ctf] && (candlesByTf[tf]?.length ?? 0) >= 20
  );

  const trackers = new Map<CandleTf, CausalHtfTracker>();
  for (const tf of higherTfs) {
    trackers.set(tf, new CausalHtfTracker(tf, candlesByTf[tf] ?? []));
  }

  const ctfState = new IncrementalTsiWtState();
  const snaps: Partial<Record<CandleTf, OscSnapshot | null>> = {};
  for (let i = 0; i < ctfCandles.length; i++) {
    const bar = ctfCandles[i];
    snaps[ctf] = ctfState.commitBar(bar);
    for (const [tf, tr] of trackers.entries()) {
      snaps[tf] = tr.step(bar);
    }
  }

  // Hydrate lower TFs for full 1W · 1D · 1H · 5m MTF stack display
  for (const tf of ['5m', '60m', '1D', '1W'] as CandleTf[]) {
    if (!snaps[tf]) {
      const list = candlesByTf[tf] ?? [];
      if (list.length >= 45) {
        const st = new IncrementalTsiWtState();
        let last: OscSnapshot | null = null;
        for (const b of list) last = st.commitBar(b);
        if (last && Number.isFinite(last.wt1)) snaps[tf] = last;
      }
    }
  }

  const daily = candlesByTf['1D'] ?? [];
  let dailyMovePct = 0;
  if (daily.length >= 2 && daily[daily.length - 2].close > 0) {
    dailyMovePct =
      ((daily[daily.length - 1].close - daily[daily.length - 2].close) /
        daily[daily.length - 2].close) *
      100;
  }

  const has1M = (candlesByTf['1M']?.length ?? 0) >= 36;
  const decision = evaluateLayaReversal({
    ctf,
    snaps,
    has1M,
    dailyMovePct,
    strictLatestFresh: true,
    provenHtfBlueprints,
    calibratedTemperature: calibration?.temperature,
    calibratedConformalQuantile: calibration?.conformalQuantile,
  });

  if (decision.abstain || decision.unbound || decision.route !== 'auto' || !decision.direction) {
    return {
      pick: null,
      abstained: true,
      blockedByExhaustion: decision.blockedByExhaustion,
    };
  }

  const sCtf = snaps[ctf]!;
  const htf1Tf = getMappedHtf1(ctf);
  const sHtf1 = snaps[htf1Tf] ?? snaps['1W'] ?? sCtf;
  const latestBar = ctfCandles[ctfCandles.length - 1];
  const includeTime = ctf === '5m' || ctf === '60m';

  // Optional OOS proof from best matching persisted HTF blueprint (N >= 20) if available
  let matchedBp: HtfSetupBlueprint | null = null;
  if (provenHtfBlueprints && provenHtfBlueprints.length > 0) {
    const ctfWtZone = classifyOscZone(sCtf.wt1);
    const htfWtZone = classifyOscZone(sHtf1.wt1);
    const htfTsiZone = classifyOscZone(sHtf1.scaledTsi);
    let bestMatch = 0;
    for (const bp of provenHtfBlueprints) {
      if (bp.direction !== decision.direction) continue;
      if (bp.totalSamples < PROVEN_MIN_SAMPLES || bp.oosSamples < PROVEN_MIN_OOS_SAMPLES) continue;
      const m = scoreHtfBlueprintMatch(bp, {
        ctfWtZone,
        ctfWtBars: sCtf.wtBars,
        ctfTsiRegime: sCtf.tsiRegime,
        htfWtZone,
        htfWtRegime: sHtf1.wtRegime,
        htfTsiZone,
        htfTsiRegime: sHtf1.tsiRegime,
      });
      if (m > bestMatch) {
        bestMatch = m;
        matchedBp = bp;
      }
    }
  }

  const pick: LiveReversalAlert = {
    id: `laya_${symbol}_${ctf}_${decision.direction}_${latestBar.time}`,
    source: 'laya',
    mtfScore: decision.mtfScore,
    mtfStack: decision.mtfStack,
    symbol,
    timeframe: ctf,
    direction: decision.direction,
    setupRank: 0,
    setupScore: decision.layaScore,
    setupId: matchedBp?.id ?? `laya_${ctf}_${decision.regimeLabel.toLowerCase().replace(/\s+/g, '_')}`,
    triggerTime: latestBar.time,
    triggerTimeIst: formatIstTimestamp(latestBar.time, includeTime),
    ltp: r2(latestBar.close),
    ctfWt1: r2(sCtf.wt1),
    ctfWt2: r2(sCtf.wt2),
    ctfWtRegime: sCtf.wtRegime,
    ctfWtBars: sCtf.wtBars,
    ctfWtZone: classifyOscZone(sCtf.wt1),
    ctfTsi: r2(sCtf.scaledTsi),
    ctfTsiSig: r2(sCtf.scaledTsiSig),
    ctfTsiRegime: sCtf.tsiRegime,
    ctfTsiBars: sCtf.tsiBars,
    ctfTsiZone: classifyOscZone(sCtf.scaledTsi),
    htfWt1: r2(sHtf1.wt1),
    htfWt2: r2(sHtf1.wt2),
    htfWtRegime: sHtf1.wtRegime,
    htfWtBars: sHtf1.wtBars,
    htfWtSlope: sHtf1.wtSlope,
    htfWtZone: classifyOscZone(sHtf1.wt1),
    htfTsi: r2(sHtf1.scaledTsi),
    htfTsiSig: r2(sHtf1.scaledTsiSig),
    htfTsiRegime: sHtf1.tsiRegime,
    htfTsiBars: sHtf1.tsiBars,
    htfTsiSlope: sHtf1.tsiSlope,
    htfTsiZone: classifyOscZone(sHtf1.scaledTsi),
    layaConfidence: decision.answerConfidence,
    layaFollowThrough: decision.followThroughProb,
    layaTrapRisk: decision.trapRisk,
    layaRoute: decision.route,
    layaPredictionSetSize: decision.predictionSet.length,
    layaRegimeLabel: decision.regimeLabel,
    matchedRuleSummary: matchedBp
      ? formatHtfRuleSummary(matchedBp)
      : `${decision.regimeLabel} · Conf ${(decision.answerConfidence * 100).toFixed(0)}% · FT ${decision.followThroughProb}% / Trap ${decision.trapRisk}%`,
    proof: matchedBp
      ? {
          oosWinRate: matchedBp.oosWinRate,
          oosProfitFactor: matchedBp.oosProfitFactor,
          oosAvgMovePct: matchedBp.oosAvgMovePct,
          oosAvgMfePct: matchedBp.oosAvgMfePct,
          oosAvgMaePct: matchedBp.oosAvgMaePct,
          totalSamples: matchedBp.totalSamples,
          oosSamples: matchedBp.oosSamples,
          meetsMinSamples: true,
        }
      : {
          oosWinRate: decision.followThroughProb,
          oosProfitFactor: r2(decision.followThroughProb / Math.max(10, 100 - decision.followThroughProb)),
          oosAvgMovePct: 0,
          oosAvgMfePct: 0,
          oosAvgMaePct: 0,
          totalSamples: 0,
          oosSamples: 0,
          meetsMinSamples: false,
        },
  };

  return {
    pick,
    abstained: false,
    blockedByExhaustion: false,
  };
}

// =========================================================================
// PHASE 2 (UPSTOX-ONLY): EMPIRICAL LAYA CALIBRATION (70% FIT / 30% VAL)
// =========================================================================

const layaCalibrationMemCache = new Map<
  string,
  { summary: LayaCalibrationSummary; cachedAt: number }
>();
const CALIBRATION_TTL_MS = 30 * 60 * 1000;

interface CalSample {
  time: number;
  snaps: Partial<Record<CandleTf, OscSnapshot | null>>;
  has1M: boolean;
  trueValley: LayaValley;
  directionalHit: boolean;
}

function computeEceAndBrier(
  pairs: Array<{ conf: number; correct: boolean; pTrue: number }>
): { ece: number; brier: number } {
  if (pairs.length === 0) return { ece: 1, brier: 1 };
  const BINS = 10;
  const binCount = new Array<number>(BINS).fill(0);
  const binConf = new Array<number>(BINS).fill(0);
  const binAcc = new Array<number>(BINS).fill(0);
  let brierSum = 0;

  for (const item of pairs) {
    const bIdx = Math.min(BINS - 1, Math.max(0, Math.floor(item.conf * BINS)));
    binCount[bIdx]++;
    binConf[bIdx] += item.conf;
    binAcc[bIdx] += item.correct ? 1 : 0;
    const err = 1 - item.pTrue;
    brierSum += err * err;
  }

  let ece = 0;
  for (let b = 0; b < BINS; b++) {
    if (binCount[b] === 0) continue;
    const avgConf = binConf[b] / binCount[b];
    const avgAcc = binAcc[b] / binCount[b];
    ece += (binCount[b] / pairs.length) * Math.abs(avgAcc - avgConf);
  }
  return { ece, brier: brierSum / pairs.length };
}

/**
 * Empirically calibrates Laya's SOFTMAX_TEMPERATURE and 90% split-conformal quantile
 * strictly on stored Upstox ('upstox_readonly') candles using a chronological 70% Fit / 30% Val split.
 * NEVER called in Yahoo Finance mode.
 */
export function calibrateLayaFromWarehouse(
  watchlist: WatchlistKey,
  tf: ScanTf,
  forceRefresh = false
): LayaCalibrationSummary | null {
  const key = `${watchlist}|${tf}`;
  const metaKey = `laya_cal_upstox_${watchlist}_${tf}`;

  if (!forceRefresh) {
    const mem = layaCalibrationMemCache.get(key);
    if (mem && Date.now() - mem.cachedAt < CALIBRATION_TTL_MS) {
      return mem.summary;
    }
    const persisted = getMetaJson<LayaCalibrationSummary>(metaKey);
    if (
      persisted &&
      Date.now() - new Date(persisted.calibratedAt).getTime() < CALIBRATION_TTL_MS
    ) {
      layaCalibrationMemCache.set(key, { summary: persisted, cachedAt: Date.now() });
      return persisted;
    }
  }

  const allSymbols = getWatchlistSymbols(watchlist);
  const sampleSymbols = allSymbols.slice(0, Math.min(allSymbols.length, 60));
  const horizonBars = tf === '5m' ? 12 : tf === '60m' ? 6 : tf === '1D' ? 3 : 2;
  const tfRank: Record<CandleTf, number> = { '5m': 1, '60m': 2, '1D': 3, '1W': 4, '1M': 5 };

  const samples: CalSample[] = [];

  for (const sym of sampleSymbols) {
    const ctfCandles = getProviderStoredCandles(sym, tf, undefined, 450, 'upstox_readonly');
    if (ctfCandles.length < 75 + horizonBars) continue;

    const candlesByTf: Partial<Record<CandleTf, Candle[]>> = {
      [tf]: ctfCandles,
      '60m':
        tfRank['60m'] > tfRank[tf]
          ? getProviderStoredCandles(sym, '60m', undefined, undefined, 'upstox_readonly')
          : undefined,
      '1D':
        tfRank['1D'] > tfRank[tf]
          ? getProviderStoredCandles(sym, '1D', undefined, undefined, 'upstox_readonly')
          : undefined,
      '1W':
        tfRank['1W'] > tfRank[tf]
          ? getProviderStoredCandles(sym, '1W', undefined, undefined, 'upstox_readonly')
          : undefined,
      '1M': getProviderStoredCandles(sym, '1M', undefined, undefined, 'upstox_readonly'),
    };

    const higherTfs: CandleTf[] = (['60m', '1D', '1W', '1M'] as CandleTf[]).filter(
      (htf) => tfRank[htf] > tfRank[tf] && (candlesByTf[htf]?.length ?? 0) >= 20
    );
    const trackers = new Map<CandleTf, CausalHtfTracker>();
    for (const htf of higherTfs) {
      trackers.set(htf, new CausalHtfTracker(htf, candlesByTf[htf] ?? []));
    }

    const ctfState = new IncrementalTsiWtState();
    const has1M = (candlesByTf['1M']?.length ?? 0) >= 36;
    const maxEvalIdx = ctfCandles.length - horizonBars - 1;

    for (let i = 0; i <= maxEvalIdx; i++) {
      const bar = ctfCandles[i];
      const sCtf = ctfState.commitBar(bar);
      const stepSnaps: Partial<Record<CandleTf, OscSnapshot | null>> = { [tf]: sCtf };
      for (const [htf, tr] of trackers.entries()) {
        stepSnaps[htf] = tr.step(bar);
      }

      if (i < 55) continue;
      if (sCtf.wtRegime === 'NEUTRAL' || sCtf.wtBars < 1 || sCtf.wtBars > 3) continue;

      // Grade outcome over forward horizon (ATR target vs stop, fallback to horizon close)
      const entry = bar.close;
      if (!Number.isFinite(entry) || entry <= 0) continue;
      const atr = computeAtr14(ctfCandles.slice(Math.max(0, i - 25), i + 1), 14);
      const isBull = sCtf.wtRegime === 'BULL';
      const slDist = atr ? 1.2 * atr : entry * 0.015;
      const tgtDist = atr ? 2.2 * atr : entry * 0.025;

      let hitTarget = false;
      let hitStop = false;
      for (let h = 1; h <= horizonBars; h++) {
        const fb = ctfCandles[i + h];
        if (isBull) {
          if (fb.low <= entry - slDist) {
            hitStop = true;
            break;
          }
          if (fb.high >= entry + tgtDist) {
            hitTarget = true;
            break;
          }
        } else {
          if (fb.high >= entry + slDist) {
            hitStop = true;
            break;
          }
          if (fb.low <= entry - tgtDist) {
            hitTarget = true;
            break;
          }
        }
      }

      const endClose = ctfCandles[i + horizonBars].close;
      const rawPct = ((endClose - entry) / entry) * 100;
      if (!Number.isFinite(rawPct) || Math.abs(rawPct) > 20) continue;

      const directionalHit = hitTarget
        ? true
        : hitStop
          ? false
          : isBull
            ? rawPct > 0
            : rawPct < 0;

      const trueValley: LayaValley = directionalHit
        ? isBull
          ? 'BULL_REVERSAL'
          : 'BEAR_REVERSAL'
        : hitStop || (isBull ? rawPct < -1.0 : rawPct > 1.0)
          ? 'EXHAUSTED_TRAP'
          : 'CHOP_CONFLICT';

      // Snapshot shallow copies of OscSnapshot for calibration grid search
      const frozenSnaps: Partial<Record<CandleTf, OscSnapshot | null>> = {};
      for (const [k, v] of Object.entries(stepSnaps) as Array<[CandleTf, OscSnapshot | null]>) {
        frozenSnaps[k] = v ? { ...v } : null;
      }

      samples.push({
        time: bar.time,
        snaps: frozenSnaps,
        has1M,
        trueValley,
        directionalHit,
      });
    }
  }

  if (samples.length < 24) return null;

  // Strict chronological 70% Fit / 30% Held-Out Validation split
  samples.sort((a, b) => a.time - b.time);
  const splitIdx = Math.floor(samples.length * 0.7);
  const fitSet = samples.slice(0, splitIdx);
  const valSet = samples.slice(splitIdx);
  if (fitSet.length < 16 || valSet.length < 8) return null;

  const tempGrid = [0.22, 0.26, 0.30, 0.34, 0.40, 0.48, 0.58, 0.70, 0.85];
  let bestTemp = SOFTMAX_TEMPERATURE;
  let bestObjective = Number.POSITIVE_INFINITY;

  for (const temp of tempGrid) {
    const pairs: Array<{ conf: number; correct: boolean; pTrue: number }> = [];
    for (const s of fitSet) {
      const dec = evaluateLayaReversal({
        ctf: tf,
        snaps: s.snaps,
        has1M: s.has1M,
        strictLatestFresh: true,
        calibratedTemperature: temp,
      });
      const pTrue = dec.probabilities[s.trueValley] ?? 0.05;
      pairs.push({
        conf: dec.answerConfidence,
        correct: dec.choice === s.trueValley,
        pTrue,
      });
    }
    const { ece, brier } = computeEceAndBrier(pairs);
    const obj = ece + 0.5 * brier;
    if (obj < bestObjective) {
      bestObjective = obj;
      bestTemp = temp;
    }
  }

  // Fit 90% split-conformal nonconformity quantile on fitSet at bestTemp
  const nonconformities: number[] = [];
  for (const s of fitSet) {
    const dec = evaluateLayaReversal({
      ctf: tf,
      snaps: s.snaps,
      has1M: s.has1M,
      strictLatestFresh: true,
      calibratedTemperature: bestTemp,
    });
    const pTrue = dec.probabilities[s.trueValley] ?? 0.05;
    nonconformities.push(clamp(1 - pTrue, 0, 1));
  }
  nonconformities.sort((a, b) => a - b);
  const qIndex = Math.min(
    nonconformities.length - 1,
    Math.max(0, Math.ceil((nonconformities.length + 1) * CONFORMAL_COVERAGE) - 1)
  );
  const conformalQuantile = r3(clamp(nonconformities[qIndex] ?? 0.42, 0.15, 0.85));

  // Evaluate strictly on 30% held-out validation split
  const valPairs: Array<{ conf: number; correct: boolean; pTrue: number }> = [];
  let autoTotal = 0;
  let autoHits = 0;
  for (const s of valSet) {
    const dec = evaluateLayaReversal({
      ctf: tf,
      snaps: s.snaps,
      has1M: s.has1M,
      strictLatestFresh: true,
      calibratedTemperature: bestTemp,
      calibratedConformalQuantile: conformalQuantile,
    });
    const pTrue = dec.probabilities[s.trueValley] ?? 0.05;
    valPairs.push({
      conf: dec.answerConfidence,
      correct: dec.choice === s.trueValley,
      pTrue,
    });
    if (!dec.abstain && dec.route === 'auto' && dec.direction) {
      autoTotal++;
      if (s.directionalHit) autoHits++;
    }
  }

  const valMetrics = computeEceAndBrier(valPairs);
  const autoPrecisionPct =
    autoTotal > 0 ? r2((autoHits / autoTotal) * 100) : r2((1 - valMetrics.ece) * 100);

  const summary: LayaCalibrationSummary = {
    watchlist,
    timeframe: tf,
    temperature: bestTemp,
    conformalQuantile,
    ece: r3(valMetrics.ece),
    brierScore: r3(valMetrics.brier),
    autoPrecisionPct,
    fitSamples: fitSet.length,
    valSamples: valSet.length,
    calibratedAt: new Date().toISOString(),
  };

  layaCalibrationMemCache.set(key, { summary, cachedAt: Date.now() });
  setMetaJson(metaKey, summary);
  return summary;
}

