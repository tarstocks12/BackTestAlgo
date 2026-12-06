import type {
  FundamentalMetrics,
  LayaAction,
  LayaConviction,
  LayaRegime,
  LayaSectorAction,
  LayaSectorDecision,
  LayaXtsiDecision,
  ScreenerTag,
  SectorBenchmark,
  StrengthBreakdown,
  TechnicalIndicators,
  WaveTrendTimeframeSignal,
  XtsiTimeframeSignal,
} from '../../src/niftyPulse/types/market.ts';

/**
 * Deterministic Laya System-1 Decision Engine (inspired by nandhakishorm/laya).
 *
 * Core Laya principles enforced across all dashboards:
 * 1. Typed decisions (STRONG LONG / LONG / STRONG SHORT / SHORT / ABSTAIN)
 * 2. Temperature-scaled calibrated probabilities (Follow-Through % & Trap Risk %)
 * 3. Honest ABSTAIN whenever trend/momentum conflict, price is chasing into
 *    exhaustion, or calibrated edge falls below decision threshold.
 */

const TEMP_CHOICE = 1.08;
const TEMP_NOUL = 1.12;

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function sigmoidWithTemp(logit: number, temp: number): number {
  const z = clamp(logit / Math.max(0.05, temp), -12, 12);
  return 1 / (1 + Math.exp(-z));
}

function softmaxWithTemp<T extends string>(
  logits: Record<T, number>,
  temp: number
): Record<T, number> {
  const keys = Object.keys(logits) as T[];
  const safeT = Math.max(0.05, temp);
  const scaled = keys.map((k) => logits[k] / safeT);
  const maxL = Math.max(...scaled);
  const exps = scaled.map((v) => Math.exp(v - maxL));
  const sum = exps.reduce((a, b) => a + b, 0) || 1;
  const out = {} as Record<T, number>;
  keys.forEach((k, i) => {
    out[k] = exps[i] / sum;
  });
  return out;
}

// =========================================================================
// 1. MULTI-TIMEFRAME X TSI DECISION EVALUATOR (X TSI Scanner Dashboard)
// =========================================================================

export function evaluateLayaXtsiDecision(
  tf5m: XtsiTimeframeSignal,
  tf1H: XtsiTimeframeSignal,
  tf1D: XtsiTimeframeSignal
): LayaXtsiDecision {
  const available = [tf5m, tf1H, tf1D].filter((s) => !s.unavailable);
  if (available.length === 0) {
    return {
      action: 'ABSTAIN',
      direction: 'NEUTRAL',
      regime: 'Chop / Abstain',
      conviction: 'Low',
      abstained: true,
      followThroughProb: 50,
      trapRisk: 75,
      confidence: 50,
      alignedTfs: 0,
      reason: 'Abstain: insufficient multi-timeframe candle history',
    };
  }

  const w5 = tf5m.unavailable ? 0 : 1.0;
  const w1h = tf1H.unavailable ? 0 : 2.5;
  const w1d = tf1D.unavailable ? 0 : 4.5;
  const totalW = w5 + w1h + w1d || 1;

  const sign = (s: XtsiTimeframeSignal) => (s.isBull ? 1 : s.isBear ? -1 : 0);
  const weightedDir = (w5 * sign(tf5m) + w1h * sign(tf1H) + w1d * sign(tf1D)) / totalW;

  const targetDir: 'BULL' | 'BEAR' | 'NEUTRAL' =
    weightedDir > 0.12 ? 'BULL' : weightedDir < -0.12 ? 'BEAR' : 'NEUTRAL';
  const isBull = targetDir === 'BULL';

  const alignedList = available.filter((s) =>
    isBull ? s.isBull : targetDir === 'BEAR' ? s.isBear : false
  );
  const alignedTfs = alignedList.length;

  const macroAligned =
    !tf1H.unavailable &&
    !tf1D.unavailable &&
    ((tf1H.isBull && tf1D.isBull) || (tf1H.isBear && tf1D.isBear));
  const macroConflict =
    !tf1H.unavailable &&
    !tf1D.unavailable &&
    ((tf1H.isBull && tf1D.isBear) || (tf1H.isBear && tf1D.isBull));

  const fresh1H = !tf1H.unavailable && tf1H.htfBarsSinceCross >= 1 && tf1H.htfBarsSinceCross <= 3;
  const fresh1D = !tf1D.unavailable && tf1D.htfBarsSinceCross >= 1 && tf1D.htfBarsSinceCross <= 2;
  const fresh5m = !tf5m.unavailable && tf5m.htfBarsSinceCross >= 1 && tf5m.htfBarsSinceCross <= 3;
  const anyFreshAligned = alignedList.some(
    (s) => s.htfBarsSinceCross >= 1 && s.htfBarsSinceCross <= 3
  );

  const aged1H = !tf1H.unavailable && tf1H.htfBarsSinceCross > 18;
  const aged1D = !tf1D.unavailable && tf1D.htfBarsSinceCross > 12;

  const primarySig = !tf1H.unavailable ? tf1H : tf1D;
  const macroSig = !tf1D.unavailable ? tf1D : tf1H;
  const osc1H = primarySig.scaledTsi;
  const osc1D = macroSig.scaledTsi;

  const deepReversalZone = isBull
    ? osc1H < -25 || osc1D < -25
    : targetDir === 'BEAR'
      ? osc1H > 25 || osc1D > 25
      : false;

  const favorableEntryZone = isBull
    ? osc1H < 15 && osc1D < 35
    : targetDir === 'BEAR'
      ? osc1H > -15 && osc1D > -35
      : false;

  const overextendedChase = isBull
    ? osc1H > 45 || (osc1H > 30 && aged1H)
    : targetDir === 'BEAR'
      ? osc1H < -45 || (osc1H < -30 && aged1H)
      : false;

  const pullbackTrigger =
    macroAligned &&
    ((isBull && (tf5m.isBear || tf1H.ctfWt1 < -15 || tf1H.isTb || tf5m.isTb)) ||
      (targetDir === 'BEAR' && (tf5m.isBull || tf1H.ctfWt1 > 15 || tf1H.isTs || tf5m.isTs)));

  const gap1H = Math.abs(primarySig.scaledTsi - primarySig.scaledTsiSig);
  const gap1D = Math.abs(macroSig.scaledTsi - macroSig.scaledTsiSig);
  const narrowChopGap = gap1H < 2.2 && gap1D < 2.5;

  const hasConfluenceAlert = alignedList.some(
    (s) => (isBull && s.isTb) || (!isBull && s.isTs) || s.isPxt
  );

  const regimeLogits: Record<LayaRegime, number> = {
    'Trend Continuation':
      -0.4 +
      (alignedTfs === 3 ? 1.55 : alignedTfs === 2 ? 0.55 : -0.8) +
      (macroAligned ? 0.95 : -0.75) +
      (anyFreshAligned ? 0.65 : 0) +
      (favorableEntryZone ? 0.5 : -0.3) -
      (overextendedChase ? 1.15 : 0) -
      (aged1H && aged1D ? 0.85 : 0) +
      (hasConfluenceAlert ? 0.35 : 0),

    'Pullback Entry':
      -0.55 +
      (macroAligned ? 1.15 : -1.0) +
      (pullbackTrigger ? 1.25 : -0.5) +
      (favorableEntryZone ? 0.45 : -0.35) +
      (hasConfluenceAlert ? 0.55 : 0) -
      (overextendedChase ? 0.7 : 0),

    'Reversal Turn':
      -0.65 +
      (deepReversalZone ? 1.35 : -0.95) +
      (fresh1H || fresh1D ? 1.1 : -0.45) +
      (fresh5m && alignedTfs >= 2 ? 0.45 : 0) +
      (hasConfluenceAlert ? 0.45 : 0) -
      (aged1H ? 0.8 : 0),

    'Chop / Abstain':
      -0.15 +
      (macroConflict ? 1.35 : -0.45) +
      (alignedTfs <= 1 ? 1.25 : 0) +
      (narrowChopGap ? 0.9 : 0) +
      (overextendedChase ? 0.95 : 0) +
      (aged1H && aged1D && !pullbackTrigger ? 0.85 : 0) -
      (alignedTfs === 3 && favorableEntryZone ? 1.05 : 0),
  };

  const regimeProbs = softmaxWithTemp(regimeLogits, TEMP_CHOICE);
  let bestRegime: LayaRegime = 'Chop / Abstain';
  let bestProb = -1;
  for (const r of Object.keys(regimeProbs) as LayaRegime[]) {
    if (regimeProbs[r] > bestProb) {
      bestProb = regimeProbs[r];
      bestRegime = r;
    }
  }

  const ftLogit =
    -0.2 +
    (alignedTfs === 3 ? 1.35 : alignedTfs === 2 ? 0.45 : -0.95) +
    (macroAligned ? 0.85 : -0.8) +
    (fresh1H ? 0.65 : 0) +
    (fresh1D ? 0.75 : 0) +
    (deepReversalZone && anyFreshAligned ? 0.55 : 0) +
    (favorableEntryZone ? 0.4 : -0.25) +
    (hasConfluenceAlert ? 0.4 : 0) -
    (overextendedChase ? 1.05 : 0) -
    (narrowChopGap ? 0.65 : 0) -
    (aged1H && aged1D ? 0.7 : 0);

  const trapLogit =
    -0.45 +
    (macroConflict ? 1.25 : -0.5) +
    (overextendedChase ? 1.25 : 0) +
    (narrowChopGap ? 0.85 : 0) +
    (aged1H && aged1D ? 0.7 : 0) +
    (alignedTfs <= 1 ? 0.9 : 0) -
    (alignedTfs === 3 && favorableEntryZone ? 1.0 : 0) -
    (deepReversalZone && (fresh1H || fresh1D) ? 0.65 : 0);

  const followThroughProb = Math.round(sigmoidWithTemp(ftLogit, TEMP_NOUL) * 100);
  const trapRisk = Math.round(sigmoidWithTemp(trapLogit, TEMP_NOUL) * 100);
  const confidence = Math.round(bestProb * 100);

  const shouldAbstain =
    targetDir === 'NEUTRAL' ||
    bestRegime === 'Chop / Abstain' ||
    trapRisk >= 56 ||
    followThroughProb < 54 ||
    (macroConflict && !(deepReversalZone && fresh1H));

  let action: LayaAction = 'ABSTAIN';
  let conviction: LayaConviction = 'Low';

  if (!shouldAbstain) {
    if (isBull) {
      action = followThroughProb >= 74 && trapRisk <= 32 ? 'STRONG LONG' : 'LONG';
    } else {
      action = followThroughProb >= 74 && trapRisk <= 32 ? 'STRONG SHORT' : 'SHORT';
    }

    if (followThroughProb >= 80 && trapRisk <= 25 && alignedTfs === 3) {
      conviction = 'Institutional';
    } else if (followThroughProb >= 70 && trapRisk <= 36) {
      conviction = 'High';
    } else if (followThroughProb >= 58) {
      conviction = 'Moderate';
    } else {
      conviction = 'Low';
    }
  } else {
    bestRegime = 'Chop / Abstain';
  }

  let reason: string;
  if (shouldAbstain) {
    if (macroConflict) {
      reason = `Abstain: 1H→1D (${tf1H.regime}) conflicts with 1D→1W (${tf1D.regime})`;
    } else if (overextendedChase) {
      reason = `Abstain: overextended OSC (${osc1H.toFixed(1)}) after ${primarySig.htfBarsSinceCross} HTF bars`;
    } else if (narrowChopGap) {
      reason = `Abstain: flat TSI/Signal spread — elevated whipsaw risk (${trapRisk}%)`;
    } else {
      reason = `Abstain: low follow-through edge (${followThroughProb}%) / trap risk ${trapRisk}%`;
    }
  } else {
    const dirWord = isBull ? 'Bull' : 'Bear';
    if (bestRegime === 'Reversal Turn') {
      reason = `${dirWord} turn from OSC ${osc1H.toFixed(1)} (${primarySig.htf}:${primarySig.htfBarsSinceCross}b, ${alignedTfs}/3 TF)`;
    } else if (bestRegime === 'Pullback Entry') {
      reason = `Macro 1H+1D ${dirWord} aligned · pullback entry (${followThroughProb}% FT)`;
    } else {
      reason = `${alignedTfs}/3 TFs aligned ${dirWord} · 1H→1D ${tf1H.htfBarsSinceCross}d / 1D→1W ${tf1D.htfBarsSinceCross}w`;
    }
  }

  return {
    action,
    direction: shouldAbstain ? 'NEUTRAL' : targetDir,
    regime: bestRegime,
    conviction,
    abstained: shouldAbstain,
    followThroughProb,
    trapRisk,
    confidence,
    alignedTfs,
    reason,
  };
}

// =========================================================================
// 1B. MULTI-TIMEFRAME WAVETREND DECISION EVALUATOR (WaveTrend Scanner)
// =========================================================================

export function evaluateLayaWaveTrendDecision(
  tf5m: WaveTrendTimeframeSignal,
  tf1H: WaveTrendTimeframeSignal,
  tf1D: WaveTrendTimeframeSignal
): LayaXtsiDecision {
  const available = [tf5m, tf1H, tf1D].filter((s) => !s.unavailable);
  if (available.length === 0) {
    return {
      action: 'ABSTAIN',
      direction: 'NEUTRAL',
      regime: 'Chop / Abstain',
      conviction: 'Low',
      abstained: true,
      followThroughProb: 50,
      trapRisk: 75,
      confidence: 50,
      alignedTfs: 0,
      reason: 'Abstain: insufficient multi-timeframe candle history',
    };
  }

  const w5 = tf5m.unavailable ? 0 : 1.0;
  const w1h = tf1H.unavailable ? 0 : 2.5;
  const w1d = tf1D.unavailable ? 0 : 4.5;
  const totalW = w5 + w1h + w1d || 1;

  const sign = (s: WaveTrendTimeframeSignal) => (s.isBull ? 1 : s.isBear ? -1 : 0);
  const weightedDir = (w5 * sign(tf5m) + w1h * sign(tf1H) + w1d * sign(tf1D)) / totalW;

  const targetDir: 'BULL' | 'BEAR' | 'NEUTRAL' =
    weightedDir > 0.12 ? 'BULL' : weightedDir < -0.12 ? 'BEAR' : 'NEUTRAL';
  const isBull = targetDir === 'BULL';

  const alignedList = available.filter((s) =>
    isBull ? s.isBull : targetDir === 'BEAR' ? s.isBear : false
  );
  const alignedTfs = alignedList.length;

  const macroAligned =
    !tf1H.unavailable &&
    !tf1D.unavailable &&
    ((tf1H.isBull && tf1D.isBull) || (tf1H.isBear && tf1D.isBear));
  const macroConflict =
    !tf1H.unavailable &&
    !tf1D.unavailable &&
    ((tf1H.isBull && tf1D.isBear) || (tf1H.isBear && tf1D.isBull));

  const fresh1H = !tf1H.unavailable && tf1H.htfBarsSinceCross >= 1 && tf1H.htfBarsSinceCross <= 3;
  const fresh1D = !tf1D.unavailable && tf1D.htfBarsSinceCross >= 1 && tf1D.htfBarsSinceCross <= 2;
  const fresh5m = !tf5m.unavailable && tf5m.htfBarsSinceCross >= 1 && tf5m.htfBarsSinceCross <= 3;
  const anyFreshAligned = alignedList.some(
    (s) => s.htfBarsSinceCross >= 1 && s.htfBarsSinceCross <= 3
  );

  const aged1H = !tf1H.unavailable && tf1H.htfBarsSinceCross > 16;
  const aged1D = !tf1D.unavailable && tf1D.htfBarsSinceCross > 10;

  const primarySig = !tf1H.unavailable ? tf1H : tf1D;
  const macroSig = !tf1D.unavailable ? tf1D : tf1H;
  const osc1H = primarySig.wt1;
  const osc1D = macroSig.wt1;

  // Pine OB/OS levels: ±53 (Level 2), ±60 (Level 1), TB/TS ±25, $HB/$HS ±28
  const deepReversalZone = isBull
    ? osc1H < -25 || osc1D < -25
    : targetDir === 'BEAR'
      ? osc1H > 25 || osc1D > 25
      : false;

  const favorableEntryZone = isBull
    ? osc1H < 20 && osc1D < 40
    : targetDir === 'BEAR'
      ? osc1H > -20 && osc1D > -40
      : false;

  const overextendedChase = isBull
    ? osc1H > 53 || (osc1H > 38 && aged1H)
    : targetDir === 'BEAR'
      ? osc1H < -53 || (osc1H < -38 && aged1H)
      : false;

  const pullbackTrigger =
    macroAligned &&
    ((isBull && (tf5m.isBear || tf1H.ctfWt1 < -15 || tf1H.isHUp || tf1H.isTb || tf5m.isTb)) ||
      (targetDir === 'BEAR' &&
        (tf5m.isBull || tf1H.ctfWt1 > 15 || tf1H.isHDn || tf1H.isTs || tf5m.isTs)));

  const gap1H = Math.abs(primarySig.wt1 - primarySig.wt2);
  const gap1D = Math.abs(macroSig.wt1 - macroSig.wt2);
  const narrowChopGap = gap1H < 2.0 && gap1D < 2.2;

  const hasConfluenceAlert = alignedList.some((s) =>
    isBull
      ? s.isTb || s.isHUp || s.isSyncBull || s.htfActiveState === 'H2XB' || s.htfActiveState === '$HB'
      : s.isTs || s.isHDn || s.isSyncBear || s.htfActiveState === 'H2XS' || s.htfActiveState === '$HS'
  );

  const regimeLogits: Record<LayaRegime, number> = {
    'Trend Continuation':
      -0.4 +
      (alignedTfs === 3 ? 1.55 : alignedTfs === 2 ? 0.55 : -0.8) +
      (macroAligned ? 0.95 : -0.75) +
      (anyFreshAligned ? 0.65 : 0) +
      (favorableEntryZone ? 0.5 : -0.3) -
      (overextendedChase ? 1.2 : 0) -
      (aged1H && aged1D ? 0.85 : 0) +
      (hasConfluenceAlert ? 0.4 : 0),

    'Pullback Entry':
      -0.55 +
      (macroAligned ? 1.15 : -1.0) +
      (pullbackTrigger ? 1.3 : -0.5) +
      (favorableEntryZone ? 0.45 : -0.35) +
      (hasConfluenceAlert ? 0.55 : 0) -
      (overextendedChase ? 0.75 : 0),

    'Reversal Turn':
      -0.65 +
      (deepReversalZone ? 1.35 : -0.95) +
      (fresh1H || fresh1D ? 1.1 : -0.45) +
      (fresh5m && alignedTfs >= 2 ? 0.45 : 0) +
      (hasConfluenceAlert ? 0.5 : 0) -
      (aged1H ? 0.8 : 0),

    'Chop / Abstain':
      -0.15 +
      (macroConflict ? 1.35 : -0.45) +
      (alignedTfs <= 1 ? 1.25 : 0) +
      (narrowChopGap ? 0.9 : 0) +
      (overextendedChase ? 1.0 : 0) +
      (aged1H && aged1D && !pullbackTrigger ? 0.85 : 0) -
      (alignedTfs === 3 && favorableEntryZone ? 1.05 : 0),
  };

  const regimeProbs = softmaxWithTemp(regimeLogits, TEMP_CHOICE);
  let bestRegime: LayaRegime = 'Chop / Abstain';
  let bestProb = -1;
  for (const r of Object.keys(regimeProbs) as LayaRegime[]) {
    if (regimeProbs[r] > bestProb) {
      bestProb = regimeProbs[r];
      bestRegime = r;
    }
  }

  const ftLogit =
    -0.2 +
    (alignedTfs === 3 ? 1.35 : alignedTfs === 2 ? 0.45 : -0.95) +
    (macroAligned ? 0.85 : -0.8) +
    (fresh1H ? 0.65 : 0) +
    (fresh1D ? 0.75 : 0) +
    (deepReversalZone && anyFreshAligned ? 0.55 : 0) +
    (favorableEntryZone ? 0.4 : -0.25) +
    (hasConfluenceAlert ? 0.45 : 0) -
    (overextendedChase ? 1.1 : 0) -
    (narrowChopGap ? 0.65 : 0) -
    (aged1H && aged1D ? 0.7 : 0);

  const trapLogit =
    -0.45 +
    (macroConflict ? 1.25 : -0.5) +
    (overextendedChase ? 1.3 : 0) +
    (narrowChopGap ? 0.85 : 0) +
    (aged1H && aged1D ? 0.7 : 0) +
    (alignedTfs <= 1 ? 0.9 : 0) -
    (alignedTfs === 3 && favorableEntryZone ? 1.0 : 0) -
    (deepReversalZone && (fresh1H || fresh1D) ? 0.65 : 0);

  const followThroughProb = Math.round(sigmoidWithTemp(ftLogit, TEMP_NOUL) * 100);
  const trapRisk = Math.round(sigmoidWithTemp(trapLogit, TEMP_NOUL) * 100);
  const confidence = Math.round(bestProb * 100);

  const shouldAbstain =
    targetDir === 'NEUTRAL' ||
    bestRegime === 'Chop / Abstain' ||
    trapRisk >= 56 ||
    followThroughProb < 54 ||
    (macroConflict && !(deepReversalZone && fresh1H));

  let action: LayaAction = 'ABSTAIN';
  let conviction: LayaConviction = 'Low';

  if (!shouldAbstain) {
    if (isBull) {
      action = followThroughProb >= 74 && trapRisk <= 32 ? 'STRONG LONG' : 'LONG';
    } else {
      action = followThroughProb >= 74 && trapRisk <= 32 ? 'STRONG SHORT' : 'SHORT';
    }

    if (followThroughProb >= 80 && trapRisk <= 25 && alignedTfs === 3) {
      conviction = 'Institutional';
    } else if (followThroughProb >= 70 && trapRisk <= 36) {
      conviction = 'High';
    } else if (followThroughProb >= 58) {
      conviction = 'Moderate';
    } else {
      conviction = 'Low';
    }
  } else {
    bestRegime = 'Chop / Abstain';
  }

  let reason: string;
  if (shouldAbstain) {
    if (macroConflict) {
      reason = `Abstain: 1H→1D WT (${tf1H.regime}) conflicts with 1D→1W WT (${tf1D.regime})`;
    } else if (overextendedChase) {
      reason = `Abstain: overextended WT (${osc1H.toFixed(1)}) after ${primarySig.htfBarsSinceCross} HTF bars`;
    } else if (narrowChopGap) {
      reason = `Abstain: flat WT1/WT2 spread — elevated whipsaw risk (${trapRisk}%)`;
    } else {
      reason = `Abstain: low follow-through edge (${followThroughProb}%) / trap risk ${trapRisk}%`;
    }
  } else {
    const dirWord = isBull ? 'Bull' : 'Bear';
    if (bestRegime === 'Reversal Turn') {
      reason = `${dirWord} WT turn from ${osc1H.toFixed(1)} (${primarySig.htf}:${primarySig.htfBarsSinceCross}b, ${alignedTfs}/3 TF)`;
    } else if (bestRegime === 'Pullback Entry') {
      reason = `Macro 1H+1D WT ${dirWord} aligned · pullback entry (${followThroughProb}% FT)`;
    } else {
      reason = `${alignedTfs}/3 WT TFs aligned ${dirWord} · 1H→1D ${tf1H.htfBarsSinceCross}d / 1D→1W ${tf1D.htfBarsSinceCross}w`;
    }
  }

  return {
    action,
    direction: shouldAbstain ? 'NEUTRAL' : targetDir,
    regime: bestRegime,
    conviction,
    abstained: shouldAbstain,
    followThroughProb,
    trapRisk,
    confidence,
    alignedTfs,
    reason,
  };
}

// =========================================================================
// 2. STOCK-LEVEL LAYA DECISION EVALUATOR (Strength, Technical, Thematic, Drawer)
// =========================================================================

export interface LayaStockInput {
  perChange: number;
  perChange30d: number;
  technicals: TechnicalIndicators;
  fundamentals: FundamentalMetrics;
  benchmark: SectorBenchmark;
  strength: StrengthBreakdown;
  signals: ScreenerTag[];
  sectorReturn1D: number;
  sectorReturn1M: number;
  macroVix?: number;
  macroAdRatio?: number;
}

export function evaluateLayaStockDecision(input: LayaStockInput): LayaXtsiDecision {
  const {
    perChange,
    perChange30d,
    technicals: t,
    fundamentals: f,
    benchmark: b,
    strength,
    signals,
    sectorReturn1D,
    sectorReturn1M,
    macroVix = 14,
    macroAdRatio = 1.0,
  } = input;

  const sigIds = new Set(signals.map((s) => s.id));

  // Trend alignment across 50/200 DMA, MACD, RSI, and 30D momentum
  const goldenStructure = t.sma50 >= t.sma200;
  const priceAbove200 = t.isAboveSma200;
  const priceAbove50 = t.isAboveSma50;
  const macdBull = t.macdHistogram > 0 && t.macdHistogram >= t.prevMacdHistogram;
  const macdBear = t.macdHistogram < 0 && t.macdHistogram <= t.prevMacdHistogram;
  const rsiRising = t.rsi14 > t.prevRsi14;
  const volConfirmed = t.volumeRatio10d >= 1.25;
  const volShocker = sigIds.has('volume_shocker' as any) || sigIds.has('volume_shockers');

  const bullishDimensions =
    (priceAbove200 ? 1 : 0) +
    (priceAbove50 && goldenStructure ? 1 : 0) +
    (macdBull || sigIds.has('macd_bullish') ? 1 : 0);

  const bearishDimensions =
    (!priceAbove200 ? 1 : 0) +
    (!priceAbove50 && !goldenStructure ? 1 : 0) +
    (macdBear || sigIds.has('death_cross') ? 1 : 0);

  // Directional target
  let targetDir: 'BULL' | 'BEAR' | 'NEUTRAL' = 'NEUTRAL';
  if (strength.overall >= 56 || (bullishDimensions >= 2 && perChange30d >= 0) || sigIds.has('rsi_oversold')) {
    targetDir = 'BULL';
  } else if (strength.overall <= 43 || (bearishDimensions >= 2 && perChange30d < 0)) {
    targetDir = 'BEAR';
  } else if (perChange > 0.8 && macdBull) {
    targetDir = 'BULL';
  } else if (perChange < -0.8 && macdBear) {
    targetDir = 'BEAR';
  }

  const isBull = targetDir === 'BULL';
  const alignedTfs = isBull ? bullishDimensions : targetDir === 'BEAR' ? bearishDimensions : 0;

  // Fundamental quality cushion vs sector benchmark
  const fundSolid = f.roe >= b.roe * 0.9 && f.debtToEquity <= Math.max(1.2, b.debtToEquity * 1.2);
  const sectorTailwind = isBull
    ? sectorReturn1M > 0 || sectorReturn1D > 0.25
    : sectorReturn1M < 0 || sectorReturn1D < -0.25;

  // Exhaustion / chase trap detection
  const overextendedBull = isBull && (t.rsi14 > 78 || (perChange30d > 24 && t.rsi14 > 72 && !sigIds.has('bollinger_squeeze')));
  const overextendedBear = targetDir === 'BEAR' && (t.rsi14 < 23 || (perChange30d < -22 && t.rsi14 < 28));
  const overextended = overextendedBull || overextendedBear;

  // Pullback / rebound / breakout archetypes
  const isPullbackBounce =
    isBull &&
    priceAbove200 &&
    (sigIds.has('dma200_bounce') || (t.rsi14 >= 36 && t.rsi14 <= 54 && rsiRising));
  const isOversoldReversal =
    isBull && (sigIds.has('rsi_oversold') || (t.rsi14 < 35 && rsiRising && t.macdHistogram > t.prevMacdHistogram));
  const isOverboughtBreakdown =
    targetDir === 'BEAR' && t.rsi14 > 65 && !rsiRising && macdBear;
  const isBreakout =
    isBull && (sigIds.has('high_52w') || sigIds.has('ath') || sigIds.has('bollinger_squeeze'));

  // Trend vs short-term momentum conflict
  const trendConflict =
    (isBull && !priceAbove200 && !isOversoldReversal) ||
    (targetDir === 'BEAR' && priceAbove200 && !isOverboughtBreakdown);

  // Macro volatility & breadth adjustment
  const elevatedVix = macroVix >= 18;
  const breadthSupport = isBull ? macroAdRatio >= 1.05 : macroAdRatio <= 0.92;

  // 1. Laya 4-Regime Softmax Classifier
  const regimeLogits: Record<LayaRegime, number> = {
    'Trend Continuation':
      -0.35 +
      (alignedTfs === 3 ? 1.45 : alignedTfs === 2 ? 0.55 : -0.75) +
      (isBreakout ? 0.75 : 0) +
      (volConfirmed ? 0.45 : -0.25) +
      (sectorTailwind ? 0.4 : -0.3) +
      (fundSolid ? 0.25 : 0) -
      (overextended ? 1.15 : 0) -
      (trendConflict ? 0.9 : 0),

    'Pullback Entry':
      -0.55 +
      (isPullbackBounce ? 1.65 : -0.5) +
      (priceAbove200 && isBull ? 0.7 : -0.4) +
      (fundSolid ? 0.4 : 0) +
      (sectorTailwind ? 0.35 : 0) -
      (overextended ? 0.8 : 0),

    'Reversal Turn':
      -0.65 +
      (isOversoldReversal || isOverboughtBreakdown ? 1.75 : -0.75) +
      (volShocker || volConfirmed ? 0.55 : -0.2) +
      (fundSolid && isOversoldReversal ? 0.35 : 0),

    'Chop / Abstain':
      -0.1 +
      (trendConflict ? 1.25 : -0.4) +
      (alignedTfs <= 1 && !isOversoldReversal ? 1.1 : 0) +
      (overextended ? 1.05 : 0) +
      (Math.abs(t.macdHistogram) < 0.15 && t.rsi14 > 44 && t.rsi14 < 56 ? 0.85 : 0) +
      (elevatedVix && alignedTfs < 3 ? 0.45 : 0) -
      (alignedTfs === 3 && !overextended ? 1.05 : 0),
  };

  const regimeProbs = softmaxWithTemp(regimeLogits, TEMP_CHOICE);
  let bestRegime: LayaRegime = 'Chop / Abstain';
  let bestProb = -1;
  for (const r of Object.keys(regimeProbs) as LayaRegime[]) {
    if (regimeProbs[r] > bestProb) {
      bestProb = regimeProbs[r];
      bestRegime = r;
    }
  }

  // 2. Calibrated Follow-Through & Trap Risk
  const strengthEdge = isBull
    ? (strength.overall - 50) / 22
    : targetDir === 'BEAR'
      ? (50 - strength.overall) / 22
      : -0.5;

  const ftLogit =
    -0.15 +
    strengthEdge * 1.05 +
    (alignedTfs === 3 ? 1.0 : alignedTfs === 2 ? 0.4 : -0.7) +
    (volConfirmed ? 0.45 : -0.15) +
    (sectorTailwind ? 0.35 : -0.2) +
    (breadthSupport ? 0.2 : -0.15) +
    (isBreakout || isPullbackBounce || isOversoldReversal ? 0.45 : 0) -
    (overextended ? 1.1 : 0) -
    (trendConflict ? 0.85 : 0);

  const trapLogit =
    -0.45 +
    (trendConflict ? 1.15 : -0.4) +
    (overextended ? 1.35 : 0) +
    (alignedTfs <= 1 && !isOversoldReversal ? 0.85 : 0) +
    (elevatedVix ? 0.35 : 0) +
    (!volConfirmed && Math.abs(perChange) > 2.5 ? 0.45 : 0) -
    (alignedTfs === 3 && !overextended ? 0.9 : 0) -
    (fundSolid ? 0.25 : 0);

  const followThroughProb = Math.round(sigmoidWithTemp(ftLogit, TEMP_NOUL) * 100);
  const trapRisk = Math.round(sigmoidWithTemp(trapLogit, TEMP_NOUL) * 100);
  const confidence = Math.round(bestProb * 100);

  // 3. Honest Abstain Gate
  const shouldAbstain =
    targetDir === 'NEUTRAL' ||
    bestRegime === 'Chop / Abstain' ||
    trapRisk >= 56 ||
    followThroughProb < 55;

  let action: LayaAction = 'ABSTAIN';
  let conviction: LayaConviction = 'Low';

  if (!shouldAbstain) {
    if (isBull) {
      action = followThroughProb >= 74 && trapRisk <= 32 ? 'STRONG LONG' : 'LONG';
    } else {
      action = followThroughProb >= 74 && trapRisk <= 32 ? 'STRONG SHORT' : 'SHORT';
    }

    if (followThroughProb >= 80 && trapRisk <= 26 && alignedTfs === 3) {
      conviction = 'Institutional';
    } else if (followThroughProb >= 70 && trapRisk <= 36) {
      conviction = 'High';
    } else if (followThroughProb >= 58) {
      conviction = 'Moderate';
    } else {
      conviction = 'Low';
    }
  } else {
    bestRegime = 'Chop / Abstain';
  }

  let reason: string;
  if (shouldAbstain) {
    if (overextended) {
      reason = `Abstain: RSI ${t.rsi14.toFixed(0)} overextended (${perChange30d >= 0 ? '+' : ''}${perChange30d.toFixed(1)}% 30D) — high chase trap risk (${trapRisk}%)`;
    } else if (trendConflict) {
      reason = `Abstain: price vs 200-DMA conflicts with short-term momentum`;
    } else {
      reason = `Abstain: neutral technical structure (${followThroughProb}% FT / ${trapRisk}% trap)`;
    }
  } else if (bestRegime === 'Pullback Entry') {
    reason = `Uptrend above 200-DMA pulling back into support (RSI ${t.rsi14.toFixed(0)}, ${followThroughProb}% FT)`;
  } else if (bestRegime === 'Reversal Turn') {
    reason = `${isBull ? 'Oversold rebound' : 'Overbought turn'} at RSI ${t.rsi14.toFixed(0)} with ${t.volumeRatio10d.toFixed(1)}× volume`;
  } else {
    reason = `${alignedTfs}/3 trend pillars aligned · Strength ${strength.overall}/100 · ${t.volumeRatio10d.toFixed(1)}× vol`;
  }

  return {
    action,
    direction: shouldAbstain ? 'NEUTRAL' : targetDir,
    regime: bestRegime,
    conviction,
    abstained: shouldAbstain,
    followThroughProb,
    trapRisk,
    confidence,
    alignedTfs,
    reason,
  };
}

// =========================================================================
// 3. SECTOR ROTATION LAYA EVALUATOR (Sector Rotation Dashboard)
// =========================================================================

export interface LayaSectorInput {
  quadrant: 'Leading' | 'Improving' | 'Weakening' | 'Lagging';
  change1D: number;
  return1W: number;
  return1M: number;
  relativeStrengthVsNifty: number;
  advancingCount: number;
  decliningCount: number;
  constituentLongRatio: number; // 0..1 of constituents rated LONG/STRONG LONG
  constituentShortRatio: number; // 0..1 of constituents rated SHORT/STRONG SHORT
}

export function evaluateLayaSectorDecision(input: LayaSectorInput): LayaSectorDecision {
  const {
    quadrant,
    change1D,
    return1W,
    return1M,
    relativeStrengthVsNifty: rs,
    advancingCount,
    decliningCount,
    constituentLongRatio,
    constituentShortRatio,
  } = input;

  const totalBreadth = Math.max(1, advancingCount + decliningCount);
  const advRatio = advancingCount / totalBreadth;

  const isPositivePhase = quadrant === 'Leading' || quadrant === 'Improving';
  const isNegativePhase = quadrant === 'Lagging' || quadrant === 'Weakening';

  const ftLogit =
    (quadrant === 'Leading' ? 1.25 : quadrant === 'Improving' ? 0.55 : quadrant === 'Lagging' ? 0.9 : -0.35) +
    clamp(Math.abs(rs) / 4, 0, 1.2) +
    (isPositivePhase ? (advRatio - 0.5) * 1.4 + constituentLongRatio * 0.9 : (0.5 - advRatio) * 1.4 + constituentShortRatio * 0.9) +
    (isPositivePhase && return1W > 0 && change1D >= 0 ? 0.45 : 0) +
    (isNegativePhase && return1W < 0 && change1D <= 0 ? 0.45 : 0) -
    (quadrant === 'Weakening' ? 0.8 : 0);

  const trapLogit =
    -0.4 +
    (quadrant === 'Weakening' ? 1.15 : 0) +
    (quadrant === 'Leading' && return1M > 14 ? 0.7 : 0) +
    (Math.abs(rs) < 0.8 ? 0.85 : -0.35) +
    (advRatio > 0.38 && advRatio < 0.62 ? 0.65 : -0.35);

  const followThroughProb = Math.round(sigmoidWithTemp(ftLogit, TEMP_NOUL) * 100);
  const trapRisk = Math.round(sigmoidWithTemp(trapLogit, TEMP_NOUL) * 100);

  const shouldAbstain =
    (quadrant === 'Weakening' && return1W > -1.5) ||
    trapRisk >= 58 ||
    followThroughProb < 54;

  let action: LayaSectorAction = 'ABSTAIN';
  let regime: LayaRegime = 'Chop / Abstain';
  let conviction: LayaConviction = 'Low';

  if (!shouldAbstain) {
    if (quadrant === 'Leading') {
      action = followThroughProb >= 72 && trapRisk <= 35 ? 'OVERWEIGHT' : 'ACCUMULATE';
      regime = 'Trend Continuation';
    } else if (quadrant === 'Improving') {
      action = 'ACCUMULATE';
      regime = 'Reversal Turn';
    } else if (quadrant === 'Lagging') {
      action = followThroughProb >= 70 && trapRisk <= 38 ? 'AVOID' : 'UNDERWEIGHT';
      regime = 'Trend Continuation';
    } else {
      action = 'UNDERWEIGHT';
      regime = 'Pullback Entry';
    }

    conviction =
      followThroughProb >= 78 && trapRisk <= 30
        ? 'Institutional'
        : followThroughProb >= 68
          ? 'High'
          : 'Moderate';
  }

  const reason = shouldAbstain
    ? `Abstain: ${quadrant} phase with mixed internal breadth (${advancingCount}A/${decliningCount}D) and RS ${rs >= 0 ? '+' : ''}${rs.toFixed(1)}%`
    : `${action}: ${quadrant} sector (RS ${rs >= 0 ? '+' : ''}${rs.toFixed(1)}% vs N50 · ${advancingCount}A/${decliningCount}D · ${followThroughProb}% FT)`;

  return {
    action,
    regime,
    conviction,
    abstained: shouldAbstain,
    followThroughProb,
    trapRisk,
    reason,
  };
}
