import type {
  AuditTf,
  Candle,
  CandleTf,
  HtfSetupBlueprint,
  HtfSetupFilter,
  HtfSetupType,
  LayaCalibrationSummary,
  LiveAlertsAuditPayload,
  LiveAlertSource,
  LiveAuditDayEntry,
  LiveAuditPickRecord,
  SetupBlueprint,
  SignalDirection,
  TsiWtBar,
  WatchlistKey,
} from '../../src/types/lab.ts';
import {
  fetchAndPersistCandles,
  getActiveDataProvider,
  getProviderStoredCandles,
} from '../brokers/brokerManager.ts';
import { ensureAllNseSymbols, getWatchlistSymbols } from '../brokers/nseSession.ts';
import {
  computeCascadingMtfScore,
  evaluateHtfTriggerDetailed,
  isBlockedByMacroExhaustion,
  PROVEN_MIN_OOS_SAMPLES,
  PROVEN_MIN_SAMPLES,
  scoreHtfBlueprintMatch,
} from '../backtest/htfBacktestEngine.ts';
import {
  evaluatePureReversalTrigger,
  EXPLORER_MIN_OOS_SAMPLES,
  EXPLORER_MIN_SAMPLES,
  scoreExplorerBlueprintMatch,
} from '../backtest/reversalBacktestEngine.ts';
import {
  CausalHtfTracker,
  classifyOscZone,
  computePureOscillatorSeries,
  IncrementalTsiWtState,
  type OscSnapshot,
} from '../indicators/tsiWaveTrendEngine.ts';
import {
  calibrateLayaFromWarehouse,
  evaluateLayaReversal,
} from '../indicators/layaReversalEngine.ts';
import { computeAtrRiskLevels } from '../indicators/upstoxEnrichment.ts';
import {
  classifySessionWindow,
  computeSpreadVelocity,
  INTRADAY_MIN_OOS_SAMPLES,
  INTRADAY_MIN_SAMPLES,
  scoreIntradayBlueprintMatch,
} from '../backtest/intradayTop20Engine.ts';
import type { IntradayBlueprint } from '../../src/types/lab.ts';
import {
  getAuditSnapshot,
  getLatestSnapshotAgeMs,
  getPersistedBlueprints,
  getPersistedHtfBlueprints,
  getPersistedIntradayBlueprints,
  getStoredCandles,
  saveAuditSnapshot,
} from '../storage/candleStore.ts';

const AUDIT_TTL_MS = 15 * 60 * 1000; // 15 minutes per (provider, source, watchlist, setupFilter, auditTf)
const TARGET_AUDIT_DAYS = 30;
const PICKS_PER_SIDE = 20;

interface CachedAudit {
  payload: LiveAlertsAuditPayload;
  computedAt: number;
}

const auditCache = new Map<string, CachedAudit>();
const auditInFlight = new Map<string, Promise<LiveAlertsAuditPayload>>();

export function clearLiveAuditCache(): void {
  auditCache.clear();
}

function r2(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function toIstDateKey(unixSec: number): string {
  return new Date(unixSec * 1000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

interface DailyEvalFrame {
  dateKey: string;
  close: number;
  bar: TsiWtBar | null;
  snap1D: OscSnapshot;
  snap1W: OscSnapshot;
  snap1M: OscSnapshot | null;
  has1M: boolean;
}

interface SymbolAuditSeries {
  symbol: string;
  frames: DailyEvalFrame[];
  indexByDate: Map<string, number>;
}

function buildSymbolAuditSeries(
  symbol: string,
  daily: Candle[],
  weekly: Candle[],
  monthly: Candle[]
): SymbolAuditSeries | null {
  if (daily.length < 75 || weekly.length < 40) return null;

  const oscBars = computePureOscillatorSeries({
    ctf: '1D',
    ctfCandles: daily,
    htf1Candles: weekly,
  });
  const oscByTime = new Map<number, TsiWtBar>();
  for (const b of oscBars) {
    oscByTime.set(b.time, b);
  }

  const state1D = new IncrementalTsiWtState();
  const tracker1W = new CausalHtfTracker('1W', weekly);
  const has1M = monthly.length >= 52;
  const tracker1M = has1M ? new CausalHtfTracker('1M', monthly) : null;

  const frames: DailyEvalFrame[] = [];
  const indexByDate = new Map<string, number>();

  for (let i = 0; i < daily.length; i++) {
    const c = daily[i];
    const snap1D = state1D.commitBar(c);
    const snap1W = tracker1W.step(c);
    const snap1M = tracker1M ? tracker1M.step(c) : null;
    const dateKey = toIstDateKey(c.time);

    frames.push({
      dateKey,
      close: c.close,
      bar: oscByTime.get(c.time) ?? null,
      snap1D,
      snap1W,
      snap1M,
      has1M,
    });
    indexByDate.set(dateKey, i);
  }

  return { symbol, frames, indexByDate };
}

interface ScoredCandidate {
  symbol: string;
  direction: SignalDirection;
  signalScore: number;
  mtfScore?: number;
  setupTier?: HtfSetupType | 'ALIGNED';
  strictTrigger: boolean;
  layaConfidence?: number;
  layaFollowThrough?: number;
  layaTrapRisk?: number;
  layaRoute?: 'auto' | 'review';
  layaPredictionSetSize?: number;
  layaRegimeLabel?: string;
  ctfWt1: number;
  ctfWtBars: number;
  ctfTsi: number;
  htfWt1: number;
  htfTsi: number;
  entryClose: number;
  outcomeClose: number;
  pnlPercent: number;
  directionalPnl: number;
  actualOutcome: boolean;
  spreadVelocity?: 'EXPANDING' | 'NARROWING' | 'FLAT';
  wtTsiSyncGap?: number;
  sessionBucket?: 'OPENING' | 'MIDDAY' | 'AFTERNOON';
}

/**
 * Independent Backtest Explorer EOD scoring on signal frame D[t-1].
 * Strictly uses Explorer's pure CTF (1D) + HTF1 (1W) EMA WaveTrend & Normalized TSI math,
 * hard +/-35 macro exhaustion guard, and Explorer's proven rules (N >= 20, OOS >= 6).
 */
function scoreExplorerCandidate(
  sym: string,
  sig: DailyEvalFrame,
  out: DailyEvalFrame,
  provenBlueprints: SetupBlueprint[]
): ScoredCandidate | null {
  const bar = sig.bar;
  if (!bar) return null;
  const rawMovePct = sig.close > 0 ? ((out.close - sig.close) / sig.close) * 100 : 0;
  // Corporate action / unadjusted split guard
  if (!Number.isFinite(rawMovePct) || Math.abs(rawMovePct) > 22) return null;

  // Unambiguous single direction from pure CTF WaveTrend regime
  if (bar.wtRegime === 'NEUTRAL') return null;
  const direction: SignalDirection = bar.wtRegime;
  const isBull = direction === 'BULL';

  // Hard +/-35 macro exhaustion guard on 1D & 1W WT/TSI
  if (
    isBull &&
    (bar.wt1 > 35 || bar.scaledTsi > 35 || bar.htfWt1 > 35 || bar.htfTsi > 35)
  ) {
    return null;
  }
  if (
    !isBull &&
    (bar.wt1 < -35 || bar.scaledTsi < -35 || bar.htfWt1 < -35 || bar.htfTsi < -35)
  ) {
    return null;
  }

  const strictDir = evaluatePureReversalTrigger(bar);
  const strictTrigger = strictDir === direction;

  // Score pure Explorer oscillator reversal conviction (0-100)
  let score = 35;

  // 1. Freshness of CTF WT cross (1-3b strongest, decays smoothly)
  if (bar.ctfWtBars >= 1 && bar.ctfWtBars <= 3) score += 22;
  else if (bar.ctfWtBars <= 6) score += 14;
  else if (bar.ctfWtBars <= 10) score += 7;

  // 2. Reversal zone depth (oversold rebound for Bull, overbought roll for Bear)
  if (isBull) {
    if (bar.wt1 <= -35) score += 18;
    else if (bar.wt1 <= -15) score += 14;
    else if (bar.wt1 <= 5) score += 8;
    else score += 2;
  } else {
    if (bar.wt1 >= 35) score += 18;
    else if (bar.wt1 >= 15) score += 14;
    else if (bar.wt1 >= -5) score += 8;
    else score += 2;
  }

  // 3. CTF TSI confirmation / narrowing
  if (bar.tsiRegime === direction) {
    score += bar.ctfTsiBars <= 5 ? 11 : 6;
  }

  // 4. HTF1 (1W) oscillator support without exhaustion
  if (bar.htfWtRegime === direction) score += 7;
  if (bar.htfTsiRegime === direction) score += 5;

  // 5. Proven Explorer blueprint empirical boost (strictly N >= 20 && OOS >= 6)
  if (provenBlueprints.length > 0) {
    let bestSim = 0;
    let bestBp: SetupBlueprint | null = null;
    for (const bp of provenBlueprints) {
      if (bp.direction !== direction) continue;
      const sim = scoreExplorerBlueprintMatch(bp, bar);
      if (sim > bestSim) {
        bestSim = sim;
        bestBp = bp;
      }
    }
    if (bestBp && bestSim >= 0.45) {
      score += Math.round((bestBp.score / 100) * 14 * bestSim);
    }
  }

  if (strictTrigger) score += 12;

  const finalScore = Math.round(clamp(score, 10, 99));
  const directionalPnl = isBull ? rawMovePct : -rawMovePct;
  const actualOutcome = isBull ? rawMovePct > 0 : rawMovePct < 0;

  return {
    symbol: sym,
    direction,
    signalScore: finalScore,
    strictTrigger,
    ctfWt1: r2(bar.wt1),
    ctfWtBars: bar.ctfWtBars,
    ctfTsi: r2(bar.scaledTsi),
    htfWt1: r2(bar.htfWt1),
    htfTsi: r2(bar.htfTsi),
    entryClose: r2(sig.close),
    outcomeClose: r2(out.close),
    pnlPercent: r2(rawMovePct),
    directionalPnl: r2(directionalPnl),
    actualOutcome,
  };
}

/**
 * Independent Intraday Backtest EOD scoring on signal frame D[t-1].
 * Applies pure CTF+HTF alignment, +/-35 exhaustion guard, Spread Velocity,
 * WT-TSI sync gap, and persisted Intraday blueprints.
 */
function scoreIntradayCandidate(
  sym: string,
  sig: DailyEvalFrame,
  out: DailyEvalFrame,
  provenBlueprints: IntradayBlueprint[]
): ScoredCandidate | null {
  const rawMovePct = sig.close > 0 ? ((out.close - sig.close) / sig.close) * 100 : 0;
  if (!Number.isFinite(rawMovePct) || Math.abs(rawMovePct) > 22) return null;

  const snap = sig.snap1D;
  const htf = sig.snap1W;
  if (snap.wtRegime === 'NEUTRAL') return null;
  const direction: SignalDirection = snap.wtRegime;
  const isBull = direction === 'BULL';

  if (
    isBull &&
    (snap.wt1 > 35 || snap.scaledTsi > 35 || htf.wt1 > 35 || htf.scaledTsi > 35)
  ) {
    return null;
  }
  if (
    !isBull &&
    (snap.wt1 < -35 || snap.scaledTsi < -35 || htf.wt1 < -35 || htf.scaledTsi < -35)
  ) {
    return null;
  }

  const freshWt = snap.wtBars >= 1 && snap.wtBars <= 3;
  const freshTsi = snap.tsiBars >= 1 && snap.tsiBars <= 3 && snap.tsiRegime === direction;
  const strictTrigger = freshWt || freshTsi;
  if (!strictTrigger) return null;
  if (isBull && snap.wt1 > 22) return null;
  if (!isBull && snap.wt1 < -22) return null;

  const spreadVel = computeSpreadVelocity(snap.wtSpread, snap.prevWtSpread1);
  const syncGap = Math.abs(snap.wtBars - snap.tsiBars);

  let score = 46;
  if (freshWt) score += snap.wtBars <= 2 ? 16 : 12;
  if (snap.tsiRegime === direction) score += snap.tsiBars <= 3 ? 11 : 6;
  if (htf.wtRegime === direction) score += 8;
  if (htf.tsiRegime === direction) score += 6;
  if (spreadVel === 'EXPANDING') score += 7;
  if (syncGap <= 2) score += 7;
  else if (syncGap <= 4) score += 4;
  if (isBull && snap.wt1 <= -20) score += 6;
  if (!isBull && snap.wt1 >= 20) score += 6;

  if (provenBlueprints.length > 0) {
    let bestSim = 0;
    let bestBp: IntradayBlueprint | null = null;
    for (const bp of provenBlueprints) {
      if (bp.direction !== direction) continue;
      const sim = scoreIntradayBlueprintMatch(bp, snap, htf, 'OPENING');
      if (sim > bestSim) {
        bestSim = sim;
        bestBp = bp;
      }
    }
    if (bestBp && bestSim >= 0.45) {
      score += Math.round((bestBp.score / 100) * 14 * bestSim);
    }
  }

  const finalScore = Math.round(clamp(score, 10, 99));
  const directionalPnl = isBull ? rawMovePct : -rawMovePct;
  const actualOutcome = isBull ? rawMovePct > 0 : rawMovePct < 0;

  return {
    symbol: sym,
    direction,
    signalScore: finalScore,
    strictTrigger,
    ctfWt1: r2(snap.wt1),
    ctfWtBars: snap.wtBars,
    ctfTsi: r2(snap.scaledTsi),
    htfWt1: r2(htf.wt1),
    htfTsi: r2(htf.scaledTsi),
    entryClose: r2(sig.close),
    outcomeClose: r2(out.close),
    pnlPercent: r2(rawMovePct),
    directionalPnl: r2(directionalPnl),
    actualOutcome,
    spreadVelocity: spreadVel,
    wtTsiSyncGap: syncGap,
  };
}

/**
 * Independent HTF Backtest EOD scoring on signal frame D[t-1].
 * Strictly uses HTF Backtest's cascading 1M -> 1W -> 1D MTF alignment,
 * 3-tier classification (PULLBACK / INFLECTION), hard +/-35 macro exhaustion guard,
 * and HTF Backtest's proven rules (N >= 20, OOS >= 6).
 */
function scoreHtfCandidate(
  sym: string,
  sig: DailyEvalFrame,
  out: DailyEvalFrame,
  setupFilter: HtfSetupFilter,
  provenBlueprints: HtfSetupBlueprint[]
): ScoredCandidate | null {
  const rawMovePct = sig.close > 0 ? ((out.close - sig.close) / sig.close) * 100 : 0;
  if (!Number.isFinite(rawMovePct) || Math.abs(rawMovePct) > 22) return null;

  const snaps: Partial<Record<CandleTf, OscSnapshot | null>> = {
    '1D': sig.snap1D,
    '1W': sig.snap1W,
    '1M': sig.snap1M,
  };

  // 1. Check strict HTF causal trigger first
  const trigDetail = evaluateHtfTriggerDetailed({
    ctf: '1D',
    snaps,
    has1M: sig.has1M,
    strictLive: true,
  });

  if (trigDetail.blockedByExhaustion) return null;

  let direction: SignalDirection;
  let setupTier: HtfSetupType;
  let strictTrigger = false;

  if (
    trigDetail.trigger &&
    (setupFilter === 'ALL' || trigDetail.trigger.setupType === setupFilter)
  ) {
    direction = trigDetail.trigger.direction;
    setupTier = trigDetail.trigger.setupType;
    strictTrigger = true;
  } else {
    // Macro-aligned HTF candidate (strictly obeying +/-35 macro exhaustion guard)
    if (sig.snap1D.wtRegime === 'NEUTRAL') return null;
    const dir1D: SignalDirection = sig.snap1D.wtRegime;
    const dir1W = sig.snap1W.tsiRegime;

    // Require macro-to-daily coherence or deep inflection zone
    const isBullDeepInflection =
      dir1D === 'BULL' &&
      (sig.snap1W.wt1 < -30 || sig.snap1W.scaledTsi < -20) &&
      sig.snap1D.wt1 <= -10;
    const isBearDeepInflection =
      dir1D === 'BEAR' &&
      (sig.snap1W.wt1 > 30 || sig.snap1W.scaledTsi > 20) &&
      sig.snap1D.wt1 >= 10;

    if (dir1W !== 'NEUTRAL' && dir1W === dir1D) {
      direction = dir1W;
      setupTier = 'PULLBACK';
    } else if (isBullDeepInflection) {
      direction = 'BULL';
      setupTier = 'INFLECTION';
    } else if (isBearDeepInflection) {
      direction = 'BEAR';
      setupTier = 'INFLECTION';
    } else {
      return null;
    }

    if (setupFilter !== 'ALL' && setupFilter !== 'EARLY_TURN_1H' && setupTier !== setupFilter) {
      return null;
    }

    // Hard +/-35 macro exhaustion guard
    if (
      isBlockedByMacroExhaustion({
        ctf: '1D',
        direction,
        setupType: setupTier,
        s1W: sig.snap1W,
        s1D: sig.snap1D,
        s1H: null,
        s1M: sig.has1M ? sig.snap1M : null,
        strictLive: true,
      })
    ) {
      return null;
    }
  }

  const mtfScore = computeCascadingMtfScore({
    ctf: '1D',
    direction,
    setupType: setupTier,
    snaps,
    has1M: sig.has1M,
  });

  // Match against strictly proven HTF blueprints (N >= 20 && OOS >= 6)
  const ctfWtZone = classifyOscZone(sig.snap1D.wt1);
  const htf1WtZone = classifyOscZone(sig.snap1W.wt1);
  const htf1TsiZone = classifyOscZone(sig.snap1W.scaledTsi);

  let empiricalBoost = 55;
  if (provenBlueprints.length > 0) {
    let bestMatchScore = 0;
    let bestBp: HtfSetupBlueprint | null = null;
    for (const bp of provenBlueprints) {
      if (bp.direction !== direction) continue;
      if (bp.setupType !== setupTier) continue;
      const matchScore = scoreHtfBlueprintMatch(bp, {
        ctfWtZone,
        ctfWtBars: sig.snap1D.wtBars,
        ctfTsiRegime: sig.snap1D.tsiRegime,
        htfWtZone: htf1WtZone,
        htfWtRegime: sig.snap1W.wtRegime,
        htfTsiZone: htf1TsiZone,
        htfTsiRegime: sig.snap1W.tsiRegime,
      });
      if (matchScore > bestMatchScore) {
        bestMatchScore = matchScore;
        bestBp = bp;
      }
    }
    if (bestBp && bestMatchScore >= 40) {
      empiricalBoost = bestBp.empiricalScore;
    }
  }

  const totalScore = Math.round(
    clamp(0.55 * mtfScore + 0.35 * empiricalBoost + (strictTrigger ? 14 : 0), 10, 99)
  );

  const isBull = direction === 'BULL';
  const directionalPnl = isBull ? rawMovePct : -rawMovePct;
  const actualOutcome = isBull ? rawMovePct > 0 : rawMovePct < 0;

  return {
    symbol: sym,
    direction,
    signalScore: totalScore,
    mtfScore: Math.round(mtfScore),
    setupTier,
    strictTrigger,
    ctfWt1: r2(sig.snap1D.wt1),
    ctfWtBars: sig.snap1D.wtBars,
    ctfTsi: r2(sig.snap1D.scaledTsi),
    htfWt1: r2(sig.snap1W.wt1),
    htfTsi: r2(sig.snap1W.scaledTsi),
    entryClose: r2(sig.close),
    outcomeClose: r2(out.close),
    pnlPercent: r2(rawMovePct),
    directionalPnl: r2(directionalPnl),
    actualOutcome,
  };
}

/**
 * Independent Laya Intel EOD scoring on signal frame D[t-1].
 * Causally evaluates evaluateLayaReversal() using 1D, 1W, and silent 1M (zero lookahead to D[t]).
 * Strictly keeps only non-abstained (!abstain && route === 'auto') macro-weighted setups.
 */
function scoreLayaCandidate(
  sym: string,
  prevSig: DailyEvalFrame | null,
  sig: DailyEvalFrame,
  out: DailyEvalFrame,
  provenHtfBlueprints: HtfSetupBlueprint[],
  calibration?: LayaCalibrationSummary | null
): { candidate: ScoredCandidate | null; abstained: boolean } {
  const rawMovePct = sig.close > 0 ? ((out.close - sig.close) / sig.close) * 100 : 0;
  if (!Number.isFinite(rawMovePct) || Math.abs(rawMovePct) > 22) {
    return { candidate: null, abstained: true };
  }

  const priorDailyMovePct =
    prevSig && prevSig.close > 0 ? ((sig.close - prevSig.close) / prevSig.close) * 100 : 0;

  const decision = evaluateLayaReversal({
    ctf: '1D',
    snaps: {
      '1D': sig.snap1D,
      '1W': sig.snap1W,
      '1M': sig.snap1M,
    },
    has1M: sig.has1M,
    dailyMovePct: priorDailyMovePct,
    strictLatestFresh: true,
    provenHtfBlueprints,
    calibratedTemperature: calibration?.temperature,
    calibratedConformalQuantile: calibration?.conformalQuantile,
  });

  if (decision.abstain || decision.unbound || decision.route !== 'auto' || !decision.direction) {
    return { candidate: null, abstained: true };
  }

  const isBull = decision.direction === 'BULL';
  const directionalPnl = isBull ? rawMovePct : -rawMovePct;
  const actualOutcome = isBull ? rawMovePct > 0 : rawMovePct < 0;

  return {
    abstained: false,
    candidate: {
      symbol: sym,
      direction: decision.direction,
      signalScore: decision.layaScore,
      mtfScore: decision.mtfScore,
      strictTrigger: true,
      layaConfidence: decision.answerConfidence,
      layaFollowThrough: decision.followThroughProb,
      layaTrapRisk: decision.trapRisk,
      layaRoute: decision.route,
      layaPredictionSetSize: decision.predictionSet.length,
      layaRegimeLabel: decision.regimeLabel,
      ctfWt1: r2(sig.snap1D.wt1),
      ctfWtBars: sig.snap1D.wtBars,
      ctfTsi: r2(sig.snap1D.scaledTsi),
      htfWt1: r2(sig.snap1W.wt1),
      htfTsi: r2(sig.snap1W.scaledTsi),
      entryClose: r2(sig.close),
      outcomeClose: r2(out.close),
      pnlPercent: r2(rawMovePct),
      directionalPnl: r2(directionalPnl),
      actualOutcome,
    },
  };
}

function rankAuditSide(list: ScoredCandidate[]): LiveAuditPickRecord[] {
  return list
    .sort((a, b) => {
      if (a.strictTrigger !== b.strictTrigger) return a.strictTrigger ? -1 : 1;
      if (b.signalScore !== a.signalScore) return b.signalScore - a.signalScore;
      if ((b.layaConfidence ?? 0) !== (a.layaConfidence ?? 0)) {
        return (b.layaConfidence ?? 0) - (a.layaConfidence ?? 0);
      }
      return a.ctfWtBars - b.ctfWtBars;
    })
    .slice(0, PICKS_PER_SIDE)
    .map((c, idx) => ({
      rank: idx + 1,
      symbol: c.symbol,
      prediction: c.direction,
      signalScore: c.signalScore,
      mtfScore: c.mtfScore,
      setupTier: c.setupTier,
      strictTrigger: c.strictTrigger,
      layaConfidence: c.layaConfidence,
      layaFollowThrough: c.layaFollowThrough,
      layaTrapRisk: c.layaTrapRisk,
      layaRoute: c.layaRoute,
      layaPredictionSetSize: c.layaPredictionSetSize,
      layaRegimeLabel: c.layaRegimeLabel,
      ctfWt1: c.ctfWt1,
      ctfWtBars: c.ctfWtBars,
      ctfTsi: c.ctfTsi,
      htfWt1: c.htfWt1,
      htfTsi: c.htfTsi,
      entryClose: c.entryClose,
      outcomeClose: c.outcomeClose,
      pnlPercent: c.pnlPercent,
      directionalPnl: c.directionalPnl,
      actualOutcome: c.actualOutcome,
      spreadVelocity: c.spreadVelocity,
      wtTsiSyncGap: c.wtTsiSyncGap,
      sessionBucket: c.sessionBucket,
    }));
}

export async function getLiveAlertsAudit(params: {
  source: LiveAlertSource;
  watchlist: WatchlistKey;
  setupFilter?: HtfSetupFilter;
  auditTf?: AuditTf;
  forceRefresh?: boolean;
  maxSymbols?: number;
}): Promise<LiveAlertsAuditPayload> {
  const source: LiveAlertSource =
    params.source === 'intraday'
      ? 'intraday'
      : params.source === 'htf'
        ? 'htf'
        : params.source === 'laya'
          ? 'laya'
          : 'explorer';
  const setupFilter: HtfSetupFilter = source === 'htf' ? (params.setupFilter ?? 'ALL') : 'ALL';

  const activeProvider = getActiveDataProvider();
  const isUpstox = activeProvider.id === 'upstox_readonly';

  // STRICT ISOLATION: Yahoo mode ALWAYS runs 1D audit unchanged; 1H/5m audit is Upstox-only
  const requestedTf: AuditTf =
    params.auditTf === '60m' || params.auditTf === '5m' ? params.auditTf : '1D';
  const effectiveAuditTf: AuditTf = isUpstox ? requestedTf : '1D';

  const latestRunId =
    source === 'intraday'
      ? getPersistedIntradayBlueprints(effectiveAuditTf === '5m' ? '5m' : '60m', params.watchlist).runId ??
        getPersistedIntradayBlueprints('5m').runId ??
        'none'
      : source === 'htf' || source === 'laya'
        ? getPersistedHtfBlueprints(effectiveAuditTf, params.watchlist).runId ??
          getPersistedHtfBlueprints('1D', params.watchlist).runId ??
          getPersistedHtfBlueprints('1D').runId ??
          'none'
        : getPersistedBlueprints(effectiveAuditTf).runId ??
          getPersistedBlueprints('1D').runId ??
          getPersistedBlueprints().runId ??
          'none';

  const capKey = params.maxSymbols && params.maxSymbols > 0 ? String(params.maxSymbols) : 'default';
  const cacheKey = `${activeProvider.id}|${source}|${params.watchlist}|${setupFilter}|${effectiveAuditTf}|${capKey}|${latestRunId}`;
  const auditVariant = `${source}|${setupFilter}|${effectiveAuditTf}`;
  const auditKey = `live|${source}|${params.watchlist}|${setupFilter}|${effectiveAuditTf}`;

  const cached = auditCache.get(cacheKey);
  if (!params.forceRefresh && cached && Date.now() - cached.computedAt < AUDIT_TTL_MS) {
    return cached.payload;
  }

  const persisted =
    !params.maxSymbols
      ? getAuditSnapshot<LiveAlertsAuditPayload>(auditKey, {
          engine: 'live',
          watchlist: params.watchlist,
          variant: auditVariant,
        })
      : null;

  const sanitizePersisted = (raw: LiveAlertsAuditPayload): LiveAlertsAuditPayload =>
    !isUpstox && raw.providerUsed === 'upstox_readonly'
      ? { ...raw, providerUsed: undefined, auditTf: undefined }
      : raw;

  if (!params.forceRefresh && persisted && persisted.provider === activeProvider.id) {
    const ageMs = Date.now() - Date.parse(persisted.updatedAt);
    if (Number.isFinite(ageMs) && ageMs < AUDIT_TTL_MS) {
      const clean = sanitizePersisted(persisted.payload);
      auditCache.set(cacheKey, { payload: clean, computedAt: Date.now() - Math.max(0, ageMs) });
      return clean;
    }
  }

  const startJob = () => {
    const existing = auditInFlight.get(cacheKey);
    if (existing) return existing;

    const job = (
      isUpstox && effectiveAuditTf !== '1D'
        ? computeIntradayUpstoxAudit({
            source,
            watchlist: params.watchlist,
            setupFilter,
            auditTf: effectiveAuditTf,
            forceRefresh: Boolean(params.forceRefresh),
            maxSymbols: params.maxSymbols,
          })
        : computeLiveAlertsAudit({
            source,
            watchlist: params.watchlist,
            setupFilter,
            forceRefresh: Boolean(params.forceRefresh),
            maxSymbols: params.maxSymbols,
            isUpstox,
          })
    )
      .then((payload) => {
        auditCache.set(cacheKey, { payload, computedAt: Date.now() });
        if (!params.maxSymbols) {
          saveAuditSnapshot(
            auditKey,
            {
              engine: 'live',
              watchlist: params.watchlist,
              variant: auditVariant,
              provider: activeProvider.id,
              updatedAt: payload.updatedAt,
            },
            payload
          );
        }
        return payload;
      })
      .finally(() => {
        auditInFlight.delete(cacheKey);
      });

    job.catch(() => null);
    auditInFlight.set(cacheKey, job);
    return job;
  };

  const bgJob = startJob();

  // Stale-While-Revalidate: return last persisted or cached 30-day audit IMMEDIATELY while recomputing in background
  const fallbackPayload = cached?.payload ?? (persisted ? sanitizePersisted(persisted.payload) : null);
  if (fallbackPayload) {
    return fallbackPayload;
  }

  return bgJob;
}

export async function warmLiveAuditsInBackground(params?: {
  watchlist?: WatchlistKey;
  staleAfterMs?: number;
}): Promise<void> {
  const watchlist: WatchlistKey = params?.watchlist ?? 'fno';
  const staleAfterMs = params?.staleAfterMs ?? AUDIT_TTL_MS;
  const engines: LiveAlertSource[] = ['intraday', 'explorer', 'htf', 'laya'];

  for (const engine of engines) {
    const auditKey = `live|${engine}|${watchlist}|ALL|1D`;
    const age = getLatestSnapshotAgeMs({ kind: 'audit', key: auditKey });
    if (age !== null && age < staleAfterMs) continue;
    await getLiveAlertsAudit({
      source: engine,
      watchlist,
      setupFilter: 'ALL',
      auditTf: '1D',
      forceRefresh: false,
    }).catch(() => null);
  }
}

async function computeLiveAlertsAudit(params: {
  source: LiveAlertSource;
  watchlist: WatchlistKey;
  setupFilter: HtfSetupFilter;
  forceRefresh: boolean;
  maxSymbols?: number;
  isUpstox: boolean;
}): Promise<LiveAlertsAuditPayload> {
  if (params.watchlist === 'all') {
    await ensureAllNseSymbols();
  }

  const allSymbols = getWatchlistSymbols(params.watchlist);
  const defaultCap = params.isUpstox
    ? params.watchlist === 'fno' || params.watchlist === 'nifty50' || params.watchlist === 'personal'
      ? allSymbols.length
      : Math.min(allSymbols.length, 225)
    : params.source === 'laya' && params.watchlist === 'fno'
      ? allSymbols.length
      : params.watchlist === 'nifty50' || params.watchlist === 'personal'
        ? allSymbols.length
        : Math.min(allSymbols.length, 110);
  const scanLimit =
    params.maxSymbols && params.maxSymbols > 0
      ? Math.min(allSymbols.length, params.maxSymbols)
      : defaultCap;
  const symbols = allSymbols.slice(0, scanLimit);

  // Load strictly proven blueprints for the selected engine ONLY (completely independent!)
  const provenHtf: HtfSetupBlueprint[] =
    params.source === 'htf' || params.source === 'laya'
      ? (
          getPersistedHtfBlueprints('1D', params.watchlist).blueprints.length > 0
            ? getPersistedHtfBlueprints('1D', params.watchlist).blueprints
            : getPersistedHtfBlueprints('1D').blueprints
        ).filter(
          (bp) =>
            bp.totalSamples >= PROVEN_MIN_SAMPLES &&
            bp.oosSamples >= PROVEN_MIN_OOS_SAMPLES &&
            (params.source === 'laya' || params.setupFilter === 'ALL' || bp.setupType === params.setupFilter)
        )
      : [];

  const provenExplorer: SetupBlueprint[] =
    params.source === 'explorer'
      ? (
          getPersistedBlueprints('1D').blueprints.length > 0
            ? getPersistedBlueprints('1D').blueprints
            : getPersistedBlueprints().blueprints
        ).filter(
          (bp) =>
            bp.totalSamples >= EXPLORER_MIN_SAMPLES &&
            bp.oosSamples >= EXPLORER_MIN_OOS_SAMPLES
        )
      : [];

  const provenIntraday: IntradayBlueprint[] =
    params.source === 'intraday'
      ? (
          getPersistedIntradayBlueprints('5m', params.watchlist).blueprints.length > 0
            ? getPersistedIntradayBlueprints('5m', params.watchlist).blueprints
            : getPersistedIntradayBlueprints('60m', params.watchlist).blueprints.length > 0
              ? getPersistedIntradayBlueprints('60m', params.watchlist).blueprints
              : getPersistedIntradayBlueprints().blueprints
        ).filter(
          (bp) =>
            bp.totalSamples >= INTRADAY_MIN_SAMPLES && bp.oosSamples >= INTRADAY_MIN_OOS_SAMPLES
        )
      : [];

  const provenRuleCount =
    params.source === 'intraday'
      ? provenIntraday.length
      : params.source === 'htf' || params.source === 'laya'
        ? provenHtf.length
        : provenExplorer.length;

  const readCandles = (sym: string, tf: CandleTf): Candle[] =>
    params.isUpstox
      ? getProviderStoredCandles(sym, tf, undefined, undefined, 'upstox_readonly')
      : getStoredCandles(sym, tf);

  // Hydrate daily + weekly (+ monthly for HTF & Laya) series cleanly from SQLite / active provider
  const seriesList: SymbolAuditSeries[] = [];
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(params.isUpstox ? 3 : 8, Math.max(1, symbols.length)) },
    async () => {
      while (cursor < symbols.length) {
        const idx = cursor++;
        await new Promise<void>((resolve) => setImmediate(resolve));
        const sym = symbols[idx];
        try {
          let daily = readCandles(sym, '1D');
          if (daily.length < 100 || params.forceRefresh) {
            await fetchAndPersistCandles(sym, '1D', params.forceRefresh).catch(() => null);
            daily = readCandles(sym, '1D');
          }
          let weekly = readCandles(sym, '1W');
          if (weekly.length < 45) {
            await fetchAndPersistCandles(sym, '1W', false).catch(() => null);
            weekly = readCandles(sym, '1W');
          }
          let monthly: Candle[] = [];
          if (params.source === 'htf' || params.source === 'laya') {
            monthly = readCandles(sym, '1M');
            if (monthly.length < 52 && !params.isUpstox) {
              await fetchAndPersistCandles(sym, '1M', false).catch(() => null);
              monthly = readCandles(sym, '1M');
            }
          }
          const built = buildSymbolAuditSeries(sym, daily, weekly, monthly);
          if (built) seriesList.push(built);
        } catch {
          // skip symbol errors
        }
      }
    }
  );

  await Promise.all(workers);

  // Upstox-only empirical Laya calibration on stored Upstox 1D history
  const layaCalibration =
    params.isUpstox && params.source === 'laya'
      ? calibrateLayaFromWarehouse(params.watchlist, '1D', params.forceRefresh)
      : null;

  // Discover canonical closed NSE trading calendar (dates present across >= 40% of audited symbols)
  const dateCounts = new Map<string, number>();
  for (const s of seriesList) {
    for (const d of s.indexByDate.keys()) {
      dateCounts.set(d, (dateCounts.get(d) ?? 0) + 1);
    }
  }
  const minCoverage = Math.max(3, Math.floor(seriesList.length * 0.4));
  const sortedDates = Array.from(dateCounts.entries())
    .filter(([, count]) => count >= minCoverage)
    .map(([d]) => d)
    .sort((a, b) => a.localeCompare(b));

  // Walk-forward over the previous 30 closed outcome trading sessions
  const entries: LiveAuditDayEntry[] = [];
  const totalDates = sortedDates.length;
  const startIdx = Math.max(1, totalDates - TARGET_AUDIT_DAYS);
  let totalAbstained = 0;

  for (let di = totalDates - 1; di >= startIdx; di--) {
    const outcomeDate = sortedDates[di];
    const signalDate = sortedDates[di - 1];

    const bullCands: ScoredCandidate[] = [];
    const bearCands: ScoredCandidate[] = [];

    for (const s of seriesList) {
      const sigIdx = s.indexByDate.get(signalDate);
      const outIdx = s.indexByDate.get(outcomeDate);
      if (sigIdx === undefined || outIdx === undefined || outIdx <= sigIdx) continue;
      if (sigIdx < 45) continue;

      const prevSigFrame = sigIdx > 0 ? s.frames[sigIdx - 1] : null;
      const sigFrame = s.frames[sigIdx];
      const outFrame = s.frames[outIdx];

      let scored: ScoredCandidate | null = null;
      if (params.source === 'intraday') {
        scored = scoreIntradayCandidate(s.symbol, sigFrame, outFrame, provenIntraday);
      } else if (params.source === 'laya') {
        const res = scoreLayaCandidate(
          s.symbol,
          prevSigFrame,
          sigFrame,
          outFrame,
          provenHtf,
          layaCalibration
        );
        if (res.abstained) totalAbstained++;
        scored = res.candidate;
      } else if (params.source === 'htf') {
        scored = scoreHtfCandidate(s.symbol, sigFrame, outFrame, params.setupFilter, provenHtf);
      } else {
        scored = scoreExplorerCandidate(s.symbol, sigFrame, outFrame, provenExplorer);
      }

      if (!scored) continue;
      if (scored.direction === 'BULL') bullCands.push(scored);
      else bearCands.push(scored);
    }

    const bullishPicks = rankAuditSide(bullCands);
    const bearishPicks = rankAuditSide(bearCands);

    if (bullishPicks.length > 0 || bearishPicks.length > 0 || params.source === 'laya') {
      entries.push({
        date: outcomeDate,
        signalDate,
        source: params.source,
        bullishPicks,
        bearishPicks,
      });
    }
  }

  return {
    source: params.source,
    watchlist: params.watchlist,
    setupFilter: params.source === 'htf' ? params.setupFilter : undefined,
    ...(params.isUpstox ? { auditTf: '1D' as AuditTf, providerUsed: 'upstox_readonly' as const } : {}),
    updatedAt: new Date().toISOString(),
    symbolsAudited: seriesList.length,
    daysAudited: entries.length,
    provenRuleCount,
    abstainedCount: params.source === 'laya' ? totalAbstained : undefined,
    entries,
  };
}

/**
 * PHASE 2.6 (STRICTLY UPSTOX-ONLY):
 * Causal intraday walk-forward 30-session audit on stored Upstox `60m` (1H) or `5m` candles.
 * Evaluates each symbol's strongest fresh trigger per IST session for the active engine
 * (Backtest Explorer, HTF Backtest, or calibrated Laya Intel) and grades forward via ATR(14)
 * (+2.2x ATR target before -1.2x ATR stop, fallback to horizon close).
 */
async function computeIntradayUpstoxAudit(params: {
  source: LiveAlertSource;
  watchlist: WatchlistKey;
  setupFilter: HtfSetupFilter;
  auditTf: '60m' | '5m';
  forceRefresh: boolean;
  maxSymbols?: number;
}): Promise<LiveAlertsAuditPayload> {
  if (params.watchlist === 'all') {
    await ensureAllNseSymbols();
  }

  const allSymbols = getWatchlistSymbols(params.watchlist);
  const defaultCap =
    params.watchlist === 'fno' || params.watchlist === 'nifty50' || params.watchlist === 'personal'
      ? allSymbols.length
      : Math.min(allSymbols.length, 225);
  const scanLimit =
    params.maxSymbols && params.maxSymbols > 0
      ? Math.min(allSymbols.length, params.maxSymbols)
      : defaultCap;
  const symbols = allSymbols.slice(0, scanLimit);

  const auditTf = params.auditTf;
  const horizonBars = auditTf === '60m' ? 6 : 12;

  const provenHtf: HtfSetupBlueprint[] =
    params.source === 'htf' || params.source === 'laya'
      ? (
          getPersistedHtfBlueprints(auditTf, params.watchlist).blueprints.length > 0
            ? getPersistedHtfBlueprints(auditTf, params.watchlist).blueprints
            : getPersistedHtfBlueprints('1D', params.watchlist).blueprints.length > 0
              ? getPersistedHtfBlueprints('1D', params.watchlist).blueprints
              : getPersistedHtfBlueprints('1D').blueprints
        ).filter(
          (bp) =>
            bp.totalSamples >= PROVEN_MIN_SAMPLES &&
            bp.oosSamples >= PROVEN_MIN_OOS_SAMPLES &&
            (params.source === 'laya' || params.setupFilter === 'ALL' || bp.setupType === params.setupFilter)
        )
      : [];

  const provenExplorer: SetupBlueprint[] =
    params.source === 'explorer'
      ? (
          getPersistedBlueprints(auditTf).blueprints.length > 0
            ? getPersistedBlueprints(auditTf).blueprints
            : getPersistedBlueprints('1D').blueprints.length > 0
              ? getPersistedBlueprints('1D').blueprints
              : getPersistedBlueprints().blueprints
        ).filter(
          (bp) =>
            bp.totalSamples >= EXPLORER_MIN_SAMPLES &&
            bp.oosSamples >= EXPLORER_MIN_OOS_SAMPLES
        )
      : [];

  const provenIntraday: IntradayBlueprint[] =
    params.source === 'intraday'
      ? (
          getPersistedIntradayBlueprints(auditTf, params.watchlist).blueprints.length > 0
            ? getPersistedIntradayBlueprints(auditTf, params.watchlist).blueprints
            : getPersistedIntradayBlueprints().blueprints
        ).filter(
          (bp) =>
            bp.totalSamples >= INTRADAY_MIN_SAMPLES && bp.oosSamples >= INTRADAY_MIN_OOS_SAMPLES
        )
      : [];

  const provenRuleCount =
    params.source === 'intraday'
      ? provenIntraday.length
      : params.source === 'htf' || params.source === 'laya'
        ? provenHtf.length
        : provenExplorer.length;

  const layaCalibration =
    params.source === 'laya'
      ? calibrateLayaFromWarehouse(params.watchlist, auditTf, params.forceRefresh)
      : null;

  // Map dateKey -> { bull: ScoredCandidate[], bear: ScoredCandidate[] }
  const sessionMap = new Map<string, { bull: ScoredCandidate[]; bear: ScoredCandidate[] }>();
  const dateCoverage = new Map<string, number>();
  let symbolsAudited = 0;
  let totalAbstained = 0;

  for (let sIdx = 0; sIdx < symbols.length; sIdx++) {
    if (sIdx > 0 && sIdx % 8 === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const sym = symbols[sIdx];
    const ctfCandles = getProviderStoredCandles(sym, auditTf, undefined, undefined, 'upstox_readonly');
    if (ctfCandles.length < 80) continue;

    const candles1H =
      auditTf === '5m'
        ? getProviderStoredCandles(sym, '60m', undefined, undefined, 'upstox_readonly')
        : ctfCandles;
    const candles1D = getProviderStoredCandles(sym, '1D', undefined, undefined, 'upstox_readonly');
    const candles1W = getProviderStoredCandles(sym, '1W', undefined, undefined, 'upstox_readonly');
    const candles1M = getProviderStoredCandles(sym, '1M', undefined, undefined, 'upstox_readonly');

    if (candles1D.length < 40 || candles1W.length < 25) continue;
    if (auditTf === '5m' && candles1H.length < 40) continue;

    symbolsAudited++;

    // Keep last ~35 sessions of intraday bars plus 60 warmup bars
    const uniqueDatesInSym = new Set<string>();
    const barDates = ctfCandles.map((c) => toIstDateKey(c.time));
    for (const d of barDates) uniqueDatesInSym.add(d);
    const orderedSymDates = Array.from(uniqueDatesInSym).sort((a, b) => a.localeCompare(b));
    const activeDates = new Set(orderedSymDates.slice(-TARGET_AUDIT_DAYS));
    for (const d of activeDates) {
      dateCoverage.set(d, (dateCoverage.get(d) ?? 0) + 1);
    }

    // Precompute Wilder ATR(14) causally over ctfCandles
    const atrArr = new Array<number>(ctfCandles.length).fill(0);
    for (let i = 1; i < ctfCandles.length; i++) {
      const c = ctfCandles[i];
      const pc = ctfCandles[i - 1].close;
      const tr = Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc));
      atrArr[i] = i < 14 ? tr : (atrArr[i - 1] * 13 + tr) / 14;
    }

    const ctfState = new IncrementalTsiWtState();
    const tracker1H = auditTf === '5m' ? new CausalHtfTracker('60m', candles1H) : null;
    const tracker1D = new CausalHtfTracker('1D', candles1D);
    const tracker1W = new CausalHtfTracker('1W', candles1W);
    const has1M = candles1M.length >= 52;
    const tracker1M = has1M ? new CausalHtfTracker('1M', candles1M) : null;

    const htf1Candles = auditTf === '5m' ? candles1H : candles1D;
    const oscSeries =
      params.source === 'explorer'
        ? computePureOscillatorSeries({
            ctf: auditTf,
            ctfCandles,
            htf1Candles,
          })
        : [];
    const oscByTime = new Map<number, TsiWtBar>();
    for (const b of oscSeries) oscByTime.set(b.time, b);

    // Track strongest candidate per IST date for this symbol
    const bestByDate = new Map<string, ScoredCandidate>();

    for (let i = 0; i < ctfCandles.length; i++) {
      const bar = ctfCandles[i];
      const snapCtf = ctfState.commitBar(bar);
      const snap1H = tracker1H ? tracker1H.step(bar) : snapCtf;
      const snap1D = tracker1D.step(bar);
      const snap1W = tracker1W.step(bar);
      const snap1M = tracker1M ? tracker1M.step(bar) : null;

      if (i < 50 || i + 1 >= ctfCandles.length) continue;
      const dateKey = barDates[i];
      if (!activeDates.has(dateKey)) continue;

      const atr14 = atrArr[i];
      if (!(atr14 > 0) || !(bar.close > 0)) continue;

      let direction: SignalDirection | null = null;
      let signalScore = 0;
      let mtfScore: number | undefined;
      let setupTier: HtfSetupType | 'ALIGNED' | undefined;
      let strictTrigger = false;
      let layaMeta: Partial<ScoredCandidate> = {};

      let extraMeta: Partial<ScoredCandidate> = {};

      if (params.source === 'intraday') {
        const htfSnap = auditTf === '5m' ? snap1H : snap1D;
        if (snapCtf.wtRegime === 'NEUTRAL') continue;
        const dir: SignalDirection = snapCtf.wtRegime;
        const isBull = dir === 'BULL';
        if (
          isBull &&
          (snapCtf.wt1 > 35 || snapCtf.scaledTsi > 35 || htfSnap.wt1 > 35 || htfSnap.scaledTsi > 35)
        ) {
          continue;
        }
        if (
          !isBull &&
          (snapCtf.wt1 < -35 || snapCtf.scaledTsi < -35 || htfSnap.wt1 < -35 || htfSnap.scaledTsi < -35)
        ) {
          continue;
        }
        const freshWt = snapCtf.wtBars >= 1 && snapCtf.wtBars <= 3;
        const freshTsi = snapCtf.tsiBars >= 1 && snapCtf.tsiBars <= 3 && snapCtf.tsiRegime === dir;
        if (!freshWt && !freshTsi) continue;
        if (isBull && snapCtf.wt1 > 22) continue;
        if (!isBull && snapCtf.wt1 < -22) continue;

        const spreadVel = computeSpreadVelocity(snapCtf.wtSpread, snapCtf.prevWtSpread1);
        const syncGap = Math.abs(snapCtf.wtBars - snapCtf.tsiBars);
        const sessionBucket = classifySessionWindow(bar.time);

        let sc = 46;
        if (freshWt) sc += snapCtf.wtBars <= 2 ? 16 : 12;
        if (snapCtf.tsiRegime === dir) sc += snapCtf.tsiBars <= 3 ? 11 : 6;
        if (htfSnap.wtRegime === dir) sc += 8;
        if (htfSnap.tsiRegime === dir) sc += 6;
        if (spreadVel === 'EXPANDING') sc += 7;
        if (syncGap <= 2) sc += 7;
        else if (syncGap <= 4) sc += 4;
        if (isBull && snapCtf.wt1 <= -20) sc += 6;
        if (!isBull && snapCtf.wt1 >= 20) sc += 6;

        if (provenIntraday.length > 0) {
          let bestSim = 0;
          let bestBp: IntradayBlueprint | null = null;
          for (const bp of provenIntraday) {
            if (bp.direction !== dir) continue;
            const sim = scoreIntradayBlueprintMatch(bp, snapCtf, htfSnap, sessionBucket);
            if (sim > bestSim) {
              bestSim = sim;
              bestBp = bp;
            }
          }
          if (bestBp && bestSim >= 0.45) {
            sc += Math.round((bestBp.score / 100) * 14 * bestSim);
          }
        }
        direction = dir;
        strictTrigger = true;
        signalScore = Math.round(clamp(sc, 10, 99));
        extraMeta = {
          spreadVelocity: spreadVel,
          wtTsiSyncGap: syncGap,
          sessionBucket,
        };
      } else if (params.source === 'laya') {
        const snaps: Partial<Record<CandleTf, OscSnapshot | null>> =
          auditTf === '5m'
            ? { '5m': snapCtf, '60m': snap1H, '1D': snap1D, '1W': snap1W, '1M': snap1M }
            : { '60m': snapCtf, '1D': snap1D, '1W': snap1W, '1M': snap1M };
        const dec = evaluateLayaReversal({
          ctf: auditTf,
          snaps,
          has1M,
          strictLatestFresh: true,
          provenHtfBlueprints: provenHtf,
          calibratedTemperature: layaCalibration?.temperature,
          calibratedConformalQuantile: layaCalibration?.conformalQuantile,
        });
        if (dec.abstain || dec.unbound || dec.route !== 'auto' || !dec.direction) {
          totalAbstained++;
          continue;
        }
        direction = dec.direction;
        signalScore = dec.layaScore;
        mtfScore = dec.mtfScore;
        strictTrigger = true;
        layaMeta = {
          layaConfidence: dec.answerConfidence,
          layaFollowThrough: dec.followThroughProb,
          layaTrapRisk: dec.trapRisk,
          layaRoute: dec.route,
          layaPredictionSetSize: dec.predictionSet.length,
          layaRegimeLabel: dec.regimeLabel,
        };
      } else if (params.source === 'htf') {
        const snaps: Partial<Record<CandleTf, OscSnapshot | null>> =
          auditTf === '5m'
            ? { '5m': snapCtf, '60m': snap1H, '1D': snap1D, '1W': snap1W, '1M': snap1M }
            : { '60m': snapCtf, '1D': snap1D, '1W': snap1W, '1M': snap1M };
        const detail = evaluateHtfTriggerDetailed({
          ctf: auditTf,
          snaps,
          has1M,
          strictLive: true,
        });
        if (detail.blockedByExhaustion || !detail.trigger) continue;
        if (params.setupFilter !== 'ALL' && detail.trigger.setupType !== params.setupFilter) continue;
        direction = detail.trigger.direction;
        setupTier = detail.trigger.setupType;
        strictTrigger = true;
        mtfScore = Math.round(
          computeCascadingMtfScore({
            ctf: auditTf,
            direction,
            setupType: setupTier,
            snaps,
            has1M,
          })
        );
        signalScore = Math.round(clamp(mtfScore * 0.72 + 24, 10, 99));
      } else {
        const oscBar = oscByTime.get(bar.time);
        if (!oscBar) continue;
        const trigDir = evaluatePureReversalTrigger(oscBar);
        if (!trigDir) continue;
        const isBull = trigDir === 'BULL';
        if (
          isBull &&
          (oscBar.wt1 > 35 || oscBar.scaledTsi > 35 || oscBar.htfWt1 > 35 || oscBar.htfTsi > 35)
        ) {
          continue;
        }
        if (
          !isBull &&
          (oscBar.wt1 < -35 || oscBar.scaledTsi < -35 || oscBar.htfWt1 < -35 || oscBar.htfTsi < -35)
        ) {
          continue;
        }
        direction = trigDir;
        strictTrigger = true;
        let sc = 48;
        if (oscBar.ctfWtBars <= 3) sc += 20;
        if (isBull ? oscBar.wt1 <= -35 : oscBar.wt1 >= 35) sc += 14;
        if (oscBar.tsiRegime === direction) sc += 8;
        if (oscBar.htfWtRegime === direction) sc += 6;
        if (provenExplorer.length > 0) {
          let bestSim = 0;
          let bestBp: SetupBlueprint | null = null;
          for (const bp of provenExplorer) {
            if (bp.direction !== direction) continue;
            const sim = scoreExplorerBlueprintMatch(bp, oscBar);
            if (sim > bestSim) {
              bestSim = sim;
              bestBp = bp;
            }
          }
          if (bestBp && bestSim >= 0.45) {
            sc += Math.round((bestBp.score / 100) * 12 * bestSim);
          }
        }
        signalScore = Math.round(clamp(sc, 10, 99));
      }

      if (!direction) continue;
      const existingBest = bestByDate.get(dateKey);
      if (existingBest && existingBest.signalScore >= signalScore) continue;

      // Grade forward using ATR(14) Target (+2.2x ATR) vs Stop (-1.2x ATR) over horizonBars
      const entryPrice = ctfCandles[i + 1].open > 0 ? ctfCandles[i + 1].open : bar.close;
      const risk = computeAtrRiskLevels(entryPrice, direction, atr14);
      const endIdx = Math.min(ctfCandles.length - 1, i + horizonBars);
      const isBull = direction === 'BULL';

      let exitPrice = ctfCandles[endIdx].close;
      let hitTarget = false;
      let hitStop = false;

      for (let j = i + 1; j <= endIdx; j++) {
        const fc = ctfCandles[j];
        if (isBull) {
          if (fc.low <= risk.stopLoss) {
            exitPrice = risk.stopLoss;
            hitStop = true;
            break;
          }
          if (fc.high >= risk.targetPrice) {
            exitPrice = risk.targetPrice;
            hitTarget = true;
            break;
          }
        } else {
          if (fc.high >= risk.stopLoss) {
            exitPrice = risk.stopLoss;
            hitStop = true;
            break;
          }
          if (fc.low <= risk.targetPrice) {
            exitPrice = risk.targetPrice;
            hitTarget = true;
            break;
          }
        }
      }

      const rawMovePct = entryPrice > 0 ? ((exitPrice - entryPrice) / entryPrice) * 100 : 0;
      if (!Number.isFinite(rawMovePct) || Math.abs(rawMovePct) > 22) continue;

      const directionalPnl = isBull ? rawMovePct : -rawMovePct;
      const actualOutcome = hitTarget ? true : hitStop ? false : directionalPnl > 0;

      const htfSnap = auditTf === '5m' ? snap1H : snap1D;
      bestByDate.set(dateKey, {
        symbol: sym,
        direction,
        signalScore,
        mtfScore,
        setupTier,
        strictTrigger,
        ...layaMeta,
        ...extraMeta,
        ctfWt1: r2(snapCtf.wt1),
        ctfWtBars: snapCtf.wtBars,
        ctfTsi: r2(snapCtf.scaledTsi),
        htfWt1: r2(htfSnap.wt1),
        htfTsi: r2(htfSnap.scaledTsi),
        entryClose: r2(entryPrice),
        outcomeClose: r2(exitPrice),
        pnlPercent: r2(rawMovePct),
        directionalPnl: r2(directionalPnl),
        actualOutcome,
      });
    }

    for (const [dateKey, cand] of bestByDate.entries()) {
      let bucket = sessionMap.get(dateKey);
      if (!bucket) {
        bucket = { bull: [], bear: [] };
        sessionMap.set(dateKey, bucket);
      }
      if (cand.direction === 'BULL') bucket.bull.push(cand);
      else bucket.bear.push(cand);
    }
  }

  const sortedDates = Array.from(dateCoverage.keys())
    .sort((a, b) => a.localeCompare(b))
    .slice(-TARGET_AUDIT_DAYS);

  const entries: LiveAuditDayEntry[] = [];
  for (let di = sortedDates.length - 1; di >= 0; di--) {
    const d = sortedDates[di];
    const bucket = sessionMap.get(d);
    const bullishPicks = bucket ? rankAuditSide(bucket.bull) : [];
    const bearishPicks = bucket ? rankAuditSide(bucket.bear) : [];
    if (bullishPicks.length > 0 || bearishPicks.length > 0 || params.source === 'laya') {
      entries.push({
        date: d,
        signalDate: d,
        source: params.source,
        bullishPicks,
        bearishPicks,
      });
    }
  }

  return {
    source: params.source,
    watchlist: params.watchlist,
    setupFilter: params.source === 'htf' ? params.setupFilter : undefined,
    auditTf,
    providerUsed: 'upstox_readonly',
    updatedAt: new Date().toISOString(),
    symbolsAudited,
    daysAudited: entries.length,
    provenRuleCount,
    abstainedCount: params.source === 'laya' ? totalAbstained : undefined,
    entries,
  };
}
