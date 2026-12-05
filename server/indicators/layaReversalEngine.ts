import type {
  LayaAction,
  LayaConviction,
  LayaRegime,
  LayaReversalVerdict,
  SignalDirection,
  SmcBarFlags,
  TsiWtBar,
} from '../../src/types/lab.ts';

/**
 * Deterministic Laya System-1 Reversal Regime & Honest Abstain Engine
 * (adapted from Market-Lab-AI-Studio `src/laya.ts` and Nifty_Pulse `server/layaXtsiEngine.ts`).
 *
 * Evaluates 5 independent reversal pillars:
 *   1. CTF WaveTrend reversal positioning (not chased / overextended)
 *   2. HTF1 WaveTrend & HTF1 TSI positioning alignment
 *   3. Prior move / liquidity sweep qualification (true reversal vs mid-trend chop)
 *   4. SMC structure / zone confirmation (CHoCH, OB/FVG tap, VWAP reclaim, PDL/PDH sweep)
 *   5. Out-of-sample backtest blueprint edge (profit factor & win rate)
 */

const TEMP_CHOICE = 0.88;
const TEMP_NOUL = 0.95;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function sigmoidWithTemp(logit: number, temp: number): number {
  const z = clamp(logit / Math.max(0.05, temp), -12, 12);
  return 1 / (1 + Math.exp(-z));
}

function softmaxWithTemp<T extends string>(logits: Record<T, number>, temp: number): Record<T, number> {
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

export interface LayaEvalInput {
  direction: SignalDirection;
  bar: TsiWtBar;
  smc: SmcBarFlags | null;
  priorMovePct: number;
  barsAgo: number;
  oosWinRate: number;
  oosProfitFactor: number;
}

export function evaluateLayaReversal(input: LayaEvalInput): LayaReversalVerdict {
  const { direction, bar, smc, priorMovePct, barsAgo, oosWinRate, oosProfitFactor } = input;
  const isBull = direction === 'BULL';

  // Pillar 1: CTF WaveTrend reversal zone (favorable vs chased/overextended)
  const favorableCtfZone = isBull ? bar.wt1 <= -10 : bar.wt1 >= 10;
  const deepCtfZone = isBull ? bar.wt1 <= -35 : bar.wt1 >= 35;
  const chasedEntry = isBull ? bar.wt1 > 28 || barsAgo > 3 : bar.wt1 < -28 || barsAgo > 3;

  // Pillar 2: HTF1 TSI & HTF1 WT alignment
  const htfTsiAligned = isBull ? bar.htfTsiBull : bar.htfTsiBear;
  const htfWtAligned = isBull ? bar.htfWt1 > bar.htfWt2 : bar.htfWt1 < bar.htfWt2;
  const htfConflict = !htfTsiAligned && !htfWtAligned;
  const htfExhausted = isBull ? bar.htfWt1 > 45 : bar.htfWt1 < -45;

  // Pillar 3: True reversal qualification (prior move into exhaustion or liquidity sweep)
  const priorQual = isBull ? priorMovePct <= -0.35 : priorMovePct >= 0.35;
  const liqSweep = smc
    ? isBull
      ? smc.pdlSweep || smc.orLoSweep
      : smc.pdhSweep || smc.orHiSweep
    : false;
  const reversalQualified = priorQual || liqSweep;

  // Pillar 4: SMC confluence
  const smcChoch = smc ? (isBull ? smc.chochBull : smc.chochBear) : false;
  const smcConflict = smc ? (isBull ? smc.chochBear : smc.chochBull) : false;
  const smcZone = smc
    ? isBull
      ? smc.obTapBull || smc.fvgTapBull || smc.vwapReclaimBull
      : smc.obTapBear || smc.fvgTapBear || smc.vwapReclaimBear
    : false;
  const smcAligned = smcChoch || smcZone || liqSweep;

  // Pillar 5: Historical OOS blueprint proof
  const strongProof = oosProfitFactor >= 1.35 && oosWinRate >= 52;

  const pillarsAligned =
    (favorableCtfZone && !chasedEntry ? 1 : 0) +
    (htfTsiAligned || htfWtAligned ? 1 : 0) +
    (reversalQualified ? 1 : 0) +
    (smcAligned ? 1 : 0) +
    (strongProof ? 1 : 0);

  const regimeLogits: Record<LayaRegime, number> = {
    'Reversal Turn':
      -0.35 +
      (deepCtfZone ? 1.15 : favorableCtfZone ? 0.55 : -0.8) +
      (reversalQualified ? 0.85 : -0.65) +
      (smcChoch || liqSweep ? 0.95 : smcZone ? 0.45 : 0) +
      (htfTsiAligned ? 0.55 : -0.3) -
      (chasedEntry ? 1.55 : 0) -
      (htfExhausted ? 0.95 : 0),
    'Pullback Entry':
      -0.45 +
      (htfWtAligned && htfTsiAligned ? 0.95 : -0.5) +
      (smcZone ? 0.7 : 0) +
      (favorableCtfZone ? 0.45 : -0.4) -
      (chasedEntry ? 1.0 : 0),
    'Trend Continuation':
      -0.6 +
      (htfWtAligned && bar.hhtfBull === isBull ? 0.9 : -0.4) +
      (!deepCtfZone && !chasedEntry ? 0.4 : -0.3) -
      (liqSweep ? 0.35 : 0),
    'Chop / Abstain':
      -0.3 +
      (chasedEntry ? 1.65 : -0.35) +
      (htfExhausted ? 1.1 : 0) +
      (htfConflict ? 1.05 : -0.3) +
      (smcConflict ? 0.95 : 0) +
      (pillarsAligned <= 1 ? 1.2 : pillarsAligned === 2 ? 0.35 : -0.65),
  };

  const probs = softmaxWithTemp(regimeLogits, TEMP_CHOICE);
  let regime: LayaRegime = 'Chop / Abstain';
  let bestProb = -1;
  for (const key of Object.keys(probs) as LayaRegime[]) {
    if (probs[key] > bestProb) {
      bestProb = probs[key];
      regime = key;
    }
  }

  const ftLogit =
    -0.3 +
    (pillarsAligned >= 4 ? 1.1 : pillarsAligned === 3 ? 0.55 : -0.5) +
    (deepCtfZone ? 0.55 : favorableCtfZone ? 0.25 : -0.45) +
    (htfTsiAligned ? 0.45 : -0.4) +
    (smcAligned ? 0.45 : smcConflict ? -0.75 : 0) +
    (strongProof ? 0.5 : -0.25) -
    (chasedEntry ? 1.25 : 0) -
    (htfExhausted ? 0.8 : 0);

  const trapLogit =
    -0.55 +
    (chasedEntry ? 1.45 : -0.3) +
    (htfExhausted ? 1.05 : 0) +
    (htfConflict ? 0.95 : -0.35) +
    (smcConflict ? 0.9 : 0) +
    (!reversalQualified ? 0.65 : -0.25) +
    (pillarsAligned <= 1 ? 0.9 : pillarsAligned >= 4 ? -0.55 : 0);

  const followThroughProb = Math.round(sigmoidWithTemp(ftLogit, TEMP_NOUL) * 100);
  const trapRisk = Math.round(sigmoidWithTemp(trapLogit, TEMP_NOUL) * 100);
  const choiceConfidence = Math.round(bestProb * 100);

  const abstained =
    regime === 'Chop / Abstain' ||
    chasedEntry ||
    htfExhausted ||
    trapRisk >= 56 ||
    followThroughProb < 52 ||
    pillarsAligned <= 1;

  let action: LayaAction = 'ABSTAIN';
  let conviction: LayaConviction = 'Low';

  if (!abstained) {
    if (isBull) {
      action = followThroughProb >= 72 && trapRisk <= 34 ? 'STRONG LONG' : 'LONG';
    } else {
      action = followThroughProb >= 72 && trapRisk <= 34 ? 'STRONG SHORT' : 'SHORT';
    }

    if (followThroughProb >= 76 && trapRisk <= 30 && pillarsAligned >= 4) {
      conviction = 'Institutional';
    } else if (followThroughProb >= 66 && trapRisk <= 38) {
      conviction = 'High';
    } else if (followThroughProb >= 56) {
      conviction = 'Moderate';
    }
  }

  let reason: string;
  if (abstained) {
    if (chasedEntry) {
      reason = `Honest Abstain: entry chased/overextended (CTF WT ${bar.wt1.toFixed(1)}, ${barsAgo}b after trigger)`;
    } else if (htfExhausted) {
      reason = `Honest Abstain: HTF1 WaveTrend already exhausted (${bar.htfWt1.toFixed(1)})`;
    } else if (htfConflict) {
      reason = `Honest Abstain: HTF1 WT and HTF1 TSI oppose reversal direction`;
    } else {
      reason = `Honest Abstain: elevated trap risk (${trapRisk}%) or insufficient pillar alignment (${pillarsAligned}/5)`;
    }
  } else {
    const parts: string[] = [regime];
    if (deepCtfZone) parts.push(`deep WT ${bar.wt1.toFixed(0)}`);
    if (htfTsiAligned) parts.push('HTF1 TSI aligned');
    if (smcChoch) parts.push('SMC CHoCH');
    else if (liqSweep) parts.push('liquidity sweep');
    else if (smcZone) parts.push('OB/FVG/VWAP zone');
    reason = parts.join(' · ');
  }

  return {
    action,
    regime,
    conviction,
    followThroughProb,
    trapRisk,
    choiceConfidence,
    abstained,
    pillarsAligned,
    reason,
  };
}
