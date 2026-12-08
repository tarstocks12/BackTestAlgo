import type {
  Candle,
  CandleTf,
  EquityPoint,
  HeatmapCell,
  HtfBacktestConfig,
  HtfBacktestProgress,
  HtfBacktestRunResult,
  HtfBacktestTrade,
  HtfSetupBlueprint,
  HtfSetupFilter,
  HtfSetupType,
  LiveReversalAlert,
  MtfTfSlot,
  OscZone,
  ScanTf,
  SignalDirection,
  WatchlistKey,
} from '../../src/types/lab.ts';
import {
  fetchAndPersistCandles,
  getActiveDataProvider,
  getProviderStoredCandles,
} from '../brokers/brokerManager.ts';
import {
  ensureAllNseSymbols,
  formatIstTimestamp,
  getWatchlistSymbols,
} from '../brokers/nseSession.ts';
import {
  CausalHtfTracker,
  classifyFreshness,
  classifyOscZone,
  getMappedHtf1,
  IncrementalTsiWtState,
  OSC_ZONES,
  type OscSnapshot,
} from '../indicators/tsiWaveTrendEngine.ts';
import {
  getLatestHtfBacktestRun,
  saveHtfBacktestRun,
} from '../storage/candleStore.ts';

function r2(v: number): number {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * All timeframes required for zero-lookahead causal HTF evaluation for a given CTF.
 * 1M is retained silently ONLY as the background Macro Gate when testing/scanning 1W.
 */
export function getHtfRequiredTfs(ctf: ScanTf): CandleTf[] {
  switch (ctf) {
    case '5m':
      return ['5m', '60m', '1D', '1W'];
    case '60m':
      return ['60m', '1D', '1W'];
    case '1D':
      return ['1D', '1W', '1M'];
    case '1W':
    default:
      return ['1W', '1M'];
  }
}

function isSwingTf(tf: ScanTf): boolean {
  return tf === '1D' || tf === '1W';
}

function maxHoldBarsForTf(tf: ScanTf): number {
  switch (tf) {
    case '5m':
      return 36;
    case '60m':
      return 24;
    case '1D':
      return 20;
    case '1W':
      return 16;
  }
}

function moveScaleForTf(tf: ScanTf): number {
  switch (tf) {
    case '5m':
      return 0.9;
    case '60m':
      return 2.2;
    case '1D':
      return 4.5;
    case '1W':
      return 9.0;
  }
}

export const PROVEN_MIN_SAMPLES = 20;
export const PROVEN_MIN_OOS_SAMPLES = 6;

function minSamplesForTf(_tf: ScanTf): number {
  return PROVEN_MIN_SAMPLES;
}

function originWt1(snap: OscSnapshot): number {
  return Number.isFinite(snap.wt1AtCross) ? snap.wt1AtCross : snap.wt1;
}

function zoneDist(a: OscZone, b: OscZone): number {
  return Math.abs(OSC_ZONES.indexOf(a) - OSC_ZONES.indexOf(b));
}

export function formatHtfRuleSummary(bp: HtfSetupBlueprint): string {
  const tier =
    bp.setupType === 'EARLY_TURN_1H'
      ? '1H EARLY TURN'
      : bp.setupType === 'INFLECTION'
        ? 'INFLECTION'
        : 'PULLBACK';
  return `${tier} · CTF ${bp.ctfWtZone} (${bp.ctfWtFreshness}) · HTF WT ${bp.htfWtZone}/${bp.htfWtRegime} · TSI ${bp.htfTsiZone}`;
}

/**
 * TSI Bullish OR narrowing its negative spread over the last 2 bars.
 */
export function isTsiBullOrNarrowing(snap: OscSnapshot): boolean {
  if (snap.tsiRegime === 'BULL') return true;
  if (!Number.isFinite(snap.tsiSpread) || snap.tsiSpread >= 0) return false;
  if (!Number.isFinite(snap.prevTsiSpread1)) return false;
  const narrowing1 = snap.tsiSpread > snap.prevTsiSpread1;
  const narrowing2 = !Number.isFinite(snap.prevTsiSpread2) || snap.prevTsiSpread1 >= snap.prevTsiSpread2;
  return narrowing1 && narrowing2;
}

/**
 * TSI Bearish OR narrowing its positive spread over the last 2 bars.
 */
export function isTsiBearOrNarrowing(snap: OscSnapshot): boolean {
  if (snap.tsiRegime === 'BEAR') return true;
  if (!Number.isFinite(snap.tsiSpread) || snap.tsiSpread <= 0) return false;
  if (!Number.isFinite(snap.prevTsiSpread1)) return false;
  const narrowing1 = snap.tsiSpread < snap.prevTsiSpread1;
  const narrowing2 = !Number.isFinite(snap.prevTsiSpread2) || snap.prevTsiSpread1 <= snap.prevTsiSpread2;
  return narrowing1 && narrowing2;
}

/**
 * Checks whether a Bearish 1D bar's WT or TSI spread (|val - sig|) is narrowing/flattening
 * over the last 2 daily bars (stabilizing for a Bullish 1H EARLY TURN).
 */
export function isDailyStabilizingBull(snap1D: OscSnapshot): boolean {
  const wtNarrowing =
    Number.isFinite(snap1D.wtSpread) &&
    snap1D.wtSpread < 0 &&
    Number.isFinite(snap1D.prevWtSpread1) &&
    snap1D.wtSpread >= snap1D.prevWtSpread1 &&
    (!Number.isFinite(snap1D.prevWtSpread2) ||
      snap1D.prevWtSpread1 >= snap1D.prevWtSpread2 ||
      Math.abs(snap1D.wtSpread) < Math.abs(snap1D.prevWtSpread1) * 0.92);

  const tsiNarrowing =
    Number.isFinite(snap1D.tsiSpread) &&
    snap1D.tsiSpread < 0 &&
    Number.isFinite(snap1D.prevTsiSpread1) &&
    snap1D.tsiSpread >= snap1D.prevTsiSpread1 &&
    (!Number.isFinite(snap1D.prevTsiSpread2) ||
      snap1D.prevTsiSpread1 >= snap1D.prevTsiSpread2 ||
      Math.abs(snap1D.tsiSpread) < Math.abs(snap1D.prevTsiSpread1) * 0.92);

  return wtNarrowing || tsiNarrowing;
}

/**
 * Checks whether a Bullish 1D bar's WT or TSI spread (|val - sig|) is narrowing/rolling over
 * over the last 2 daily bars (cooling for a Bearish 1H EARLY TURN).
 */
export function isDailyCoolingBear(snap1D: OscSnapshot): boolean {
  const wtNarrowing =
    Number.isFinite(snap1D.wtSpread) &&
    snap1D.wtSpread > 0 &&
    Number.isFinite(snap1D.prevWtSpread1) &&
    snap1D.wtSpread <= snap1D.prevWtSpread1 &&
    (!Number.isFinite(snap1D.prevWtSpread2) ||
      snap1D.prevWtSpread1 <= snap1D.prevWtSpread2 ||
      Math.abs(snap1D.wtSpread) < Math.abs(snap1D.prevWtSpread1) * 0.92);

  const tsiNarrowing =
    Number.isFinite(snap1D.tsiSpread) &&
    snap1D.tsiSpread > 0 &&
    Number.isFinite(snap1D.prevTsiSpread1) &&
    snap1D.tsiSpread <= snap1D.prevTsiSpread1 &&
    (!Number.isFinite(snap1D.prevTsiSpread2) ||
      snap1D.prevTsiSpread1 <= snap1D.prevTsiSpread2 ||
      Math.abs(snap1D.tsiSpread) < Math.abs(snap1D.prevTsiSpread1) * 0.92);

  return wtNarrowing || tsiNarrowing;
}

/**
 * Monday-Morning Weekly Flicker Guard:
 * On a forming causal 1W candle, require |wt1 - wt2| >= 1.0 before flipping regime;
 * otherwise retain the prior closed weekly bar's regime & bar count.
 */
function applyWeeklyFlickerGuard(snap: OscSnapshot, isFormingWeekly: boolean): OscSnapshot {
  if (!isFormingWeekly) return snap;
  if (!Number.isFinite(snap.wt1) || !Number.isFinite(snap.wt2)) return snap;
  const spread = Math.abs(snap.wt1 - snap.wt2);
  if (spread < 1.0 && snap.prevClosedWtRegime !== 'NEUTRAL') {
    return {
      ...snap,
      wtRegime: snap.prevClosedWtRegime,
      wtBars: snap.prevClosedWtBars,
    };
  }
  return snap;
}

/**
 * Checks whether 1H TSI is flattening / narrowing (not accelerating steeply against the turn).
 */
function is1hTsiFlatteningBull(snap1H: OscSnapshot): boolean {
  if (snap1H.tsiRegime === 'BULL') return true;
  if (isTsiBullOrNarrowing(snap1H)) return true;
  if (snap1H.tsiSlope === 'RISING' || snap1H.tsiSlope === 'FLAT') return true;
  if (
    Number.isFinite(snap1H.tsiSpread) &&
    Number.isFinite(snap1H.prevTsiSpread1) &&
    snap1H.tsiSpread >= snap1H.prevTsiSpread1
  ) {
    return true;
  }
  return false;
}

function is1hTsiFlatteningBear(snap1H: OscSnapshot): boolean {
  if (snap1H.tsiRegime === 'BEAR') return true;
  if (isTsiBearOrNarrowing(snap1H)) return true;
  if (snap1H.tsiSlope === 'FALLING' || snap1H.tsiSlope === 'FLAT') return true;
  if (
    Number.isFinite(snap1H.tsiSpread) &&
    Number.isFinite(snap1H.prevTsiSpread1) &&
    snap1H.tsiSpread <= snap1H.prevTsiSpread1
  ) {
    return true;
  }
  return false;
}

/**
 * Strict Macro Overbought / Oversold Exhaustion & Bridge Trap Guard.
 * HARD BLOCKS Bull when 1D WT > +35 OR 1D TSI > +35 OR 1W WT > +35 OR 1W TSI > +35 (and 1M > +35 on 1W).
 * HARD BLOCKS Bear when 1D WT < -35 OR 1D TSI < -35 OR 1W WT < -35 OR 1W TSI < -35 (and 1M < -35 on 1W).
 * Enforced BEFORE scoring/ranking on both historical backtests and latest-bar live picks.
 */
export function isBlockedByMacroExhaustion(params: {
  ctf: ScanTf;
  direction: SignalDirection;
  setupType: HtfSetupType;
  s1W: OscSnapshot | null;
  s1D: OscSnapshot | null;
  s1H: OscSnapshot | null;
  s1M: OscSnapshot | null;
  strictLive?: boolean;
}): boolean {
  const { ctf, direction, s1W, s1D, s1H, s1M } = params;
  const isBull = direction === 'BULL';

  if (isBull) {
    if (s1D && Number.isFinite(s1D.wt1) && (s1D.wt1 > 35 || s1D.scaledTsi > 35)) return true;
    if (s1W && Number.isFinite(s1W.wt1) && (s1W.wt1 > 35 || s1W.scaledTsi > 35)) return true;
    if (ctf === '1W' && s1M && Number.isFinite(s1M.wt1) && (s1M.wt1 > 35 || s1M.scaledTsi > 35)) {
      return true;
    }
    if (ctf === '5m' && s1H && Number.isFinite(s1H.wt1) && s1H.wt1 > 45 && s1H.wtSlope === 'FALLING') {
      return true;
    }
  } else {
    if (s1D && Number.isFinite(s1D.wt1) && (s1D.wt1 < -35 || s1D.scaledTsi < -35)) return true;
    if (s1W && Number.isFinite(s1W.wt1) && (s1W.wt1 < -35 || s1W.scaledTsi < -35)) return true;
    if (ctf === '1W' && s1M && Number.isFinite(s1M.wt1) && (s1M.wt1 < -35 || s1M.scaledTsi < -35)) {
      return true;
    }
    if (ctf === '5m' && s1H && Number.isFinite(s1H.wt1) && s1H.wt1 < -45 && s1H.wtSlope === 'RISING') {
      return true;
    }
  }

  return false;
}

function snapshotToSlot(
  tf: CandleTf,
  snap: OscSnapshot | null,
  available: boolean,
  direction?: SignalDirection
): MtfTfSlot {
  if (!snap || !available || !Number.isFinite(snap.wt1)) {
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
  const narrowing =
    direction === 'BEAR'
      ? (isTsiBearOrNarrowing(snap) && snap.tsiRegime !== 'BEAR') || isDailyCoolingBear(snap)
      : (isTsiBullOrNarrowing(snap) && snap.tsiRegime !== 'BULL') || isDailyStabilizingBull(snap);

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
    tsiSpreadNarrowing: narrowing,
    available: true,
  };
}

/**
 * Rescaled 4-Timeframe Cascading MTF Score (0-100, dynamically scaled to 100% without 15m):
 * - 5m : 1W TSI (35%) + 1D TSI/Bridge (25%) + 1H WT Bridge (25%) + 5m WT Trigger (15%) = 100%
 * - 1H : 1W TSI (40%) + 1D TSI/WT Bridge (30%) + 1H WT Trigger (30%) = 100%
 * - 1D : 1W TSI (55%) + 1D WT/TSI (45%) = 100%
 * - 1W : 1M Silent Gate or 1W Self-Headroom (50%) + 1W WT/TSI (50%) = 100%
 */
export function computeCascadingMtfScore(params: {
  ctf: ScanTf;
  direction: SignalDirection;
  setupType: HtfSetupType;
  snaps: Partial<Record<CandleTf, OscSnapshot | null>>;
  has1M: boolean;
}): number {
  const { ctf, direction, setupType, snaps, has1M } = params;
  const isBull = direction === 'BULL';

  const scoreMacroTide = (snap: OscSnapshot): number => {
    let pts = 0;
    const tsiAligned = snap.tsiRegime === direction;
    const wtAligned = snap.wtRegime === direction;

    // Macro Tide prioritizes TSI direction + early-cycle headroom
    if (tsiAligned) {
      pts += 40;
    } else if (setupType === 'INFLECTION') {
      const deepInflection = isBull ? snap.wt1 < -30 || snap.scaledTsi < -20 : snap.wt1 > 30 || snap.scaledTsi > 20;
      pts += deepInflection ? 34 : 14;
    } else if (isBull ? isTsiBullOrNarrowing(snap) : isTsiBearOrNarrowing(snap)) {
      pts += 22;
    } else {
      pts += 8;
    }

    // Early-cycle TSI & WT Headroom
    if (isBull) {
      if (snap.scaledTsi <= 10 && snap.wt1 < 25) pts += 30;
      else if (snap.wt1 >= -20 && snap.wt1 <= 35) pts += 22;
      else if (snap.wt1 < -20) pts += setupType === 'INFLECTION' ? 28 : 20;
      else if (snap.wt1 <= 45) pts += 8;
    } else {
      if (snap.scaledTsi >= -10 && snap.wt1 > -25) pts += 30;
      else if (snap.wt1 >= -35 && snap.wt1 <= 20) pts += 22;
      else if (snap.wt1 > 20) pts += setupType === 'INFLECTION' ? 28 : 20;
      else if (snap.wt1 >= -45) pts += 8;
    }

    // Fresh / mid-cycle regime bar count (1..8b = max)
    const activeBars = tsiAligned ? snap.tsiBars : snap.wtBars;
    if (tsiAligned || wtAligned) {
      if (activeBars >= 1 && activeBars <= 8) pts += 20;
      else if (activeBars <= 14) pts += 12;
      else pts += 5;
    } else if (setupType === 'INFLECTION') {
      pts += 12;
    }

    // WT confirmation bonus
    if (wtAligned) pts += 10;
    return clamp(pts, 0, 100);
  };

  const score1DBridgeOrEntry = (snap: OscSnapshot): number => {
    let pts = 0;
    if (setupType === 'EARLY_TURN_1H') {
      // Do NOT penalize 1D for opposite regime; reward cooled & stabilizing headroom
      const inSweetSpot = isBull ? snap.wt1 >= -45 && snap.wt1 <= -5 : snap.wt1 >= 5 && snap.wt1 <= 45;
      const cooled = isBull ? snap.wt1 <= 0 : snap.wt1 >= 0;
      const curving = isBull ? isDailyStabilizingBull(snap) : isDailyCoolingBear(snap);

      pts += inSweetSpot ? 55 : cooled ? 42 : 15;
      pts += curving ? 30 : 10;
      pts += snap.wtBars >= 3 ? 15 : 8;
      return clamp(pts, 0, 100);
    }

    if (ctf === '1D') {
      const aligned = snap.wtRegime === direction;
      pts += aligned ? (snap.wtBars <= 4 ? 55 : snap.wtBars <= 8 ? 30 : 10) : 5;
      if (isBull) pts += snap.wt1 <= -20 ? 30 : snap.wt1 <= -10 ? 24 : 12;
      else pts += snap.wt1 >= 20 ? 30 : snap.wt1 >= 10 ? 24 : 12;
      if (snap.tsiRegime === direction) pts += 15;
      else if (isBull ? isTsiBullOrNarrowing(snap) : isTsiBearOrNarrowing(snap)) pts += 10;
      return clamp(pts, 0, 100);
    }

    // 1D TSI/WT Bridge for 5m & 1H PULLBACK / INFLECTION
    const aligned = snap.wtRegime === direction;
    pts += aligned ? 40 : 10;
    if (isBull) {
      if (snap.wt1 >= -20 && snap.wt1 <= 35) pts += 25;
      else if (snap.wt1 < -20) pts += 20;
      else if (snap.wt1 <= 45) pts += 10;
      // Penalize violent extreme opposition on 1H bridge
      if (snap.wt1 > 45) pts = Math.max(0, pts - 30);
    } else {
      if (snap.wt1 >= -35 && snap.wt1 <= 20) pts += 25;
      else if (snap.wt1 > 20) pts += 20;
      else if (snap.wt1 >= -45) pts += 10;
      if (snap.wt1 < -45) pts = Math.max(0, pts - 30);
    }
    if (aligned) {
      if (snap.wtBars >= 1 && snap.wtBars <= 8) pts += 20;
      else if (snap.wtBars <= 14) pts += 12;
      else pts += 5;
    }
    if (snap.tsiRegime === direction) pts += 15;
    else if (isBull ? isTsiBullOrNarrowing(snap) : isTsiBearOrNarrowing(snap)) pts += 10;
    return clamp(pts, 0, 100);
  };

  const score1H = (snap: OscSnapshot): number => {
    let pts = 0;
    const wtFresh13 = snap.wtRegime === direction && snap.wtBars >= 1 && snap.wtBars <= 3;
    const tsiFlattening = isBull ? is1hTsiFlatteningBull(snap) : is1hTsiFlatteningBear(snap);
    const aligned = snap.wtRegime === direction;

    if (setupType === 'EARLY_TURN_1H') {
      if (wtFresh13 && tsiFlattening) pts += 60;
      else if (wtFresh13) pts += 48;
      else if (aligned && snap.wtBars <= 5) pts += 38;
      else if (aligned) pts += 28;
      else pts += 8;

      if (isBull) pts += snap.wt1 <= -20 ? 30 : snap.wt1 <= -15 ? 25 : snap.wt1 <= 25 ? 18 : 5;
      else pts += snap.wt1 >= 20 ? 30 : snap.wt1 >= 15 ? 25 : snap.wt1 >= -25 ? 18 : 5;
      if (snap.tsiRegime === direction) pts += 10;
      else if (tsiFlattening) pts += 6;
    } else {
      if (aligned) {
        if (snap.wtBars >= 1 && snap.wtBars <= 4) pts += 52;
        else if (snap.wtBars <= 8) pts += 40;
        else pts += 22;
      } else {
        pts += 12;
      }
      if (isBull) pts += snap.wt1 <= 25 ? 28 : snap.wt1 <= 38 ? 16 : 5;
      else pts += snap.wt1 >= -25 ? 28 : snap.wt1 >= -38 ? 16 : 5;
      if (snap.tsiRegime === direction) pts += 20;
      else if (tsiFlattening) pts += 12;
    }
    return clamp(pts, 0, 100);
  };

  const score5mTrigger = (snap: OscSnapshot): number => {
    let pts = 0;
    const aligned = snap.wtRegime === direction;
    if (aligned) {
      if (snap.wtBars >= 1 && snap.wtBars <= 4) pts += 55;
      else if (snap.wtBars <= 8) pts += 30;
      else pts += 10;
    } else {
      pts += 5;
    }

    if (isBull) {
      if (snap.wt1 <= -20) pts += 30;
      else if (snap.wt1 <= -15) pts += 25;
      else if (snap.wt1 <= 5) pts += 14;
    } else {
      if (snap.wt1 >= 20) pts += 30;
      else if (snap.wt1 >= 15) pts += 25;
      else if (snap.wt1 >= -5) pts += 14;
    }

    if (snap.tsiRegime === direction) pts += 15;
    else if (isBull ? isTsiBullOrNarrowing(snap) : isTsiBearOrNarrowing(snap)) pts += 10;
    return clamp(pts, 0, 100);
  };

  const score1WSelfHeadroom = (snap: OscSnapshot): number => {
    let pts = 0;
    if (isBull) {
      if (snap.wt1 <= -25) pts += 55;
      else if (snap.wt1 <= -15) pts += 45;
      else if (snap.wt1 <= 15) pts += 30;
      else pts += 10;
    } else {
      if (snap.wt1 >= 25) pts += 55;
      else if (snap.wt1 >= 15) pts += 45;
      else if (snap.wt1 >= -15) pts += 30;
      else pts += 10;
    }
    if (snap.tsiRegime === direction) pts += 25;
    else if (isBull ? isTsiBullOrNarrowing(snap) : isTsiBearOrNarrowing(snap)) pts += 18;
    if (snap.wtRegime === direction && snap.wtBars <= 4) pts += 20;
    else if (snap.wtRegime === direction && snap.wtBars <= 8) pts += 12;
    return clamp(pts, 0, 100);
  };

  let weightedSum = 0;
  let totalWeight = 0;
  const addPart = (weight: number, pts: number | null) => {
    if (pts === null) return;
    weightedSum += pts * weight;
    totalWeight += weight;
  };

  const s1M = has1M ? (snaps['1M'] ?? null) : null;
  const s1W = snaps['1W'] ?? null;
  const s1D = snaps['1D'] ?? null;
  const s1H = snaps['60m'] ?? null;
  const s5m = snaps['5m'] ?? null;

  if (ctf === '5m') {
    // 1W TSI (35%) + 1D TSI/Bridge (25%) + 1H WT Bridge (25%) + 5m WT Trigger (15%) = 100%
    addPart(0.35, s1W && Number.isFinite(s1W.wt1) ? scoreMacroTide(s1W) : null);
    addPart(0.25, s1D && Number.isFinite(s1D.wt1) ? score1DBridgeOrEntry(s1D) : null);
    addPart(0.25, s1H && Number.isFinite(s1H.wt1) ? score1H(s1H) : null);
    addPart(0.15, s5m && Number.isFinite(s5m.wt1) ? score5mTrigger(s5m) : null);
  } else if (ctf === '60m') {
    // 1W TSI (40%) + 1D TSI/WT Bridge (30%) + 1H WT Trigger (30%) = 100%
    addPart(0.40, s1W && Number.isFinite(s1W.wt1) ? scoreMacroTide(s1W) : null);
    addPart(0.30, s1D && Number.isFinite(s1D.wt1) ? score1DBridgeOrEntry(s1D) : null);
    addPart(0.30, s1H && Number.isFinite(s1H.wt1) ? score1H(s1H) : null);
  } else if (ctf === '1D') {
    // 1W TSI (55%) + 1D WT/TSI (45%) = 100%
    addPart(0.55, s1W && Number.isFinite(s1W.wt1) ? scoreMacroTide(s1W) : null);
    addPart(0.45, s1D && Number.isFinite(s1D.wt1) ? score1DBridgeOrEntry(s1D) : null);
  } else {
    // 1W: 1M Silent Gate or 1W Self-Headroom (50%) + 1W WT/TSI (50%) = 100%
    addPart(
      0.50,
      s1M && Number.isFinite(s1M.wt1)
        ? scoreMacroTide(s1M)
        : s1W && Number.isFinite(s1W.wt1)
          ? score1WSelfHeadroom(s1W)
          : null
    );
    addPart(0.50, s1W && Number.isFinite(s1W.wt1) ? score1WSelfHeadroom(s1W) : null);
  }

  let score = totalWeight > 0 ? weightedSum / totalWeight : 0;

  // Soft Warning Penalty: 1W WT in +35..+45 (Bull) or -45..-35 (Bear) subtracts 20 points from MTF Score
  if (s1W && Number.isFinite(s1W.wt1) && setupType !== 'INFLECTION') {
    if (isBull && s1W.wt1 >= 35 && s1W.wt1 <= 45) {
      score -= 20;
    } else if (!isBull && s1W.wt1 <= -35 && s1W.wt1 >= -45) {
      score -= 20;
    }
  }

  // Soft Bridge Warning on 1H charts if 1D WT opposes violently from extreme exhaustion
  if (ctf === '60m' && s1D && Number.isFinite(s1D.wt1) && setupType !== 'INFLECTION') {
    if (isBull && s1D.wtRegime === 'BEAR' && s1D.wt1 > 35) {
      score -= 12;
    } else if (!isBull && s1D.wtRegime === 'BULL' && s1D.wt1 < -35) {
      score -= 12;
    }
  }

  return Math.round(clamp(score, 0, 100));
}

export interface HtfTriggerEvaluation {
  direction: SignalDirection;
  setupType: HtfSetupType;
  mtfScore: number;
  mtfStack: MtfTfSlot[];
}

export interface HtfTriggerOutcome {
  trigger: HtfTriggerEvaluation | null;
  blockedByExhaustion: boolean;
  blockedDirection?: SignalDirection;
}

/**
 * Evaluates all 3 reversal tiers (PULLBACK, EARLY_TURN_1H, INFLECTION),
 * Monday-morning weekly flicker guard, and strict Macro Exhaustion Trap Guards.
 */
export function evaluateHtfTriggerDetailed(params: {
  ctf: ScanTf;
  snaps: Partial<Record<CandleTf, OscSnapshot | null>>;
  has1M: boolean;
  includeLowerStackForLive?: boolean;
  strictLive?: boolean;
}): HtfTriggerOutcome {
  const { ctf, snaps, has1M, strictLive } = params;
  const sCtf = snaps[ctf];
  if (!sCtf || !Number.isFinite(sCtf.wt1) || !Number.isFinite(sCtf.wt2)) {
    return { trigger: null, blockedByExhaustion: false };
  }

  const s1W = snaps['1W'] ?? null;
  const s1D = snaps['1D'] ?? null;
  const s1H = snaps['60m'] ?? null;
  const s1M = has1M ? (snaps['1M'] ?? null) : null;

  const maxFreshBars = strictLive ? 3 : 4;
  const ctfOrigin = originWt1(sCtf);

  // Entry timing uses fresh CTF WaveTrend cross (strictly 1..3b on live latest bar, 1..4b in historical scan)
  const freshBullWt =
    sCtf.wtRegime === 'BULL' &&
    sCtf.wtBars >= 1 &&
    sCtf.wtBars <= maxFreshBars &&
    (!strictLive || ((sCtf.wt1 <= -15 || ctfOrigin <= -15) && sCtf.wt1 <= 5));
  const freshBearWt =
    sCtf.wtRegime === 'BEAR' &&
    sCtf.wtBars >= 1 &&
    sCtf.wtBars <= maxFreshBars &&
    (!strictLive || ((sCtf.wt1 >= 15 || ctfOrigin >= 15) && sCtf.wt1 >= -5));

  if (!freshBullWt && !freshBearWt) {
    return { trigger: null, blockedByExhaustion: false };
  }

  const direction: SignalDirection = freshBullWt ? 'BULL' : 'BEAR';
  const isBull = direction === 'BULL';
  const fromOversold = sCtf.wt1 <= -15 || ctfOrigin <= -15;
  const fromOverbought = sCtf.wt1 >= 15 || ctfOrigin >= 15;

  let setupType: HtfSetupType | null = null;

  if (ctf === '5m' || ctf === '60m') {
    if (!s1W || !s1D || !s1H || !Number.isFinite(s1W.wt1) || !Number.isFinite(s1D.wt1)) {
      return { trigger: null, blockedByExhaustion: false };
    }

    // Block late CTF exhaustion (> +5 Bull / < -5 Bear)
    if (isBull && sCtf.wt1 > 5) return { trigger: null, blockedByExhaustion: false };
    if (!isBull && sCtf.wt1 < -5) return { trigger: null, blockedByExhaustion: false };

    if (isBull) {
      // TIER 1: PULLBACK Bull (1W & 1D aligned Bullish, CTF fresh Bull out of <= -15)
      const macroWtBull = s1W.wtRegime === 'BULL' && s1D.wtRegime === 'BULL';
      const macroTsiBull = isTsiBullOrNarrowing(s1W) && isTsiBullOrNarrowing(s1D);
      if (freshBullWt && macroWtBull && macroTsiBull && fromOversold) {
        setupType = 'PULLBACK';
      }

      // TIER 2: 1H EARLY TURN Bull (1W TSI <= +10 & 1W WT < +25; 1D cooled <= 0 & narrowing; 1H WT / 5m WT trigger + bridge)
      if (!setupType) {
        const weeklyEarlyHeadroom =
          s1W.tsiRegime === 'BULL' && s1W.scaledTsi <= 10 && s1W.wt1 < 25;
        const dailyDeadCatTrap = s1D.wtBars <= 2 && (s1D.prevClosedWt1 > 15 || s1D.wt1 > 15);
        const dailyCooledStabilizing =
          (s1D.wtRegime === 'BEAR' || s1D.tsiRegime === 'BEAR') &&
          s1D.wt1 <= 0 &&
          !dailyDeadCatTrap &&
          isDailyStabilizingBull(s1D);

        if (ctf === '60m') {
          const h1FromOs = s1H.wt1 <= -15 || originWt1(s1H) <= -15;
          const h1FreshWtTrigger =
            s1H.wtRegime === 'BULL' &&
            s1H.wtBars >= 1 &&
            s1H.wtBars <= 3 &&
            h1FromOs &&
            s1H.wt1 <= 5 &&
            is1hTsiFlatteningBull(s1H);
          if (weeklyEarlyHeadroom && dailyCooledStabilizing && h1FreshWtTrigger) {
            setupType = 'EARLY_TURN_1H';
          }
        } else {
          const ctf5mTrigger = freshBullWt && fromOversold;
          const h1BridgeAligned = s1H.wtRegime === 'BULL';
          if (weeklyEarlyHeadroom && dailyCooledStabilizing && ctf5mTrigger && h1BridgeAligned) {
            setupType = 'EARLY_TURN_1H';
          }
        }
      }

      // TIER 3: INFLECTION Bull (1W deeply oversold, 1D freshly crossed Bullish 1-4b, 1H/CTF Bullish)
      if (!setupType && freshBullWt) {
        const wDeepOs =
          s1W.wt1 < -30 ||
          (s1W.scaledTsi < -20 && (isTsiBullOrNarrowing(s1W) || s1W.tsiSlope === 'RISING'));
        const dFreshBull = s1D.wtRegime === 'BULL' && s1D.wtBars >= 1 && s1D.wtBars <= 4;
        const h1Bull = s1H.wtRegime === 'BULL' || s1H.tsiRegime === 'BULL';
        if (wDeepOs && dFreshBull && h1Bull) {
          setupType = 'INFLECTION';
        }
      }
    } else {
      // TIER 1: PULLBACK Bear
      const macroWtBear = s1W.wtRegime === 'BEAR' && s1D.wtRegime === 'BEAR';
      const macroTsiBear = isTsiBearOrNarrowing(s1W) && isTsiBearOrNarrowing(s1D);
      if (freshBearWt && macroWtBear && macroTsiBear && fromOverbought) {
        setupType = 'PULLBACK';
      }

      // TIER 2: 1H EARLY TURN Bear (Exact Mirror)
      if (!setupType) {
        const weeklyEarlyHeadroom =
          s1W.tsiRegime === 'BEAR' && s1W.scaledTsi >= -10 && s1W.wt1 > -25;
        const dailyRipTrap = s1D.wtBars <= 2 && (s1D.prevClosedWt1 < -15 || s1D.wt1 < -15);
        const dailyOverheatedCooling =
          (s1D.wtRegime === 'BULL' || s1D.tsiRegime === 'BULL') &&
          s1D.wt1 >= 0 &&
          !dailyRipTrap &&
          isDailyCoolingBear(s1D);

        if (ctf === '60m') {
          const h1FromOb = s1H.wt1 >= 15 || originWt1(s1H) >= 15;
          const h1FreshWtTrigger =
            s1H.wtRegime === 'BEAR' &&
            s1H.wtBars >= 1 &&
            s1H.wtBars <= 3 &&
            h1FromOb &&
            s1H.wt1 >= -5 &&
            is1hTsiFlatteningBear(s1H);
          if (weeklyEarlyHeadroom && dailyOverheatedCooling && h1FreshWtTrigger) {
            setupType = 'EARLY_TURN_1H';
          }
        } else {
          const ctf5mTrigger = freshBearWt && fromOverbought;
          const h1BridgeAligned = s1H.wtRegime === 'BEAR';
          if (weeklyEarlyHeadroom && dailyOverheatedCooling && ctf5mTrigger && h1BridgeAligned) {
            setupType = 'EARLY_TURN_1H';
          }
        }
      }

      // TIER 3: INFLECTION Bear
      if (!setupType && freshBearWt) {
        const wDeepOb =
          s1W.wt1 > 30 ||
          (s1W.scaledTsi > 20 && (isTsiBearOrNarrowing(s1W) || s1W.tsiSlope === 'FALLING'));
        const dFreshBear = s1D.wtRegime === 'BEAR' && s1D.wtBars >= 1 && s1D.wtBars <= 4;
        const h1Bear = s1H.wtRegime === 'BEAR' || s1H.tsiRegime === 'BEAR';
        if (wDeepOb && dFreshBear && h1Bear) {
          setupType = 'INFLECTION';
        }
      }
    }
  } else if (ctf === '1D') {
    if (!s1W || !Number.isFinite(s1W.wt1)) {
      return { trigger: null, blockedByExhaustion: false };
    }

    if (isBull) {
      if (sCtf.wt1 > 5) return { trigger: null, blockedByExhaustion: false };
      const mOk = !s1M || s1M.wtRegime === 'BULL' || isTsiBullOrNarrowing(s1M);
      if (s1W.wtRegime === 'BULL' && isTsiBullOrNarrowing(s1W) && mOk && fromOversold) {
        setupType = 'PULLBACK';
      } else {
        const wDeepOs =
          s1W.wt1 < -30 ||
          (s1W.scaledTsi < -20 && (isTsiBullOrNarrowing(s1W) || s1W.tsiSlope === 'RISING'));
        if (wDeepOs && (fromOversold || sCtf.wt1 <= -10 || sCtf.scaledTsi <= -10)) {
          setupType = 'INFLECTION';
        }
      }
    } else {
      if (sCtf.wt1 < -5) return { trigger: null, blockedByExhaustion: false };
      const mOk = !s1M || s1M.wtRegime === 'BEAR' || isTsiBearOrNarrowing(s1M);
      if (s1W.wtRegime === 'BEAR' && isTsiBearOrNarrowing(s1W) && mOk && fromOverbought) {
        setupType = 'PULLBACK';
      } else {
        const wDeepOb =
          s1W.wt1 > 30 ||
          (s1W.scaledTsi > 20 && (isTsiBearOrNarrowing(s1W) || s1W.tsiSlope === 'FALLING'));
        if (wDeepOb && (fromOverbought || sCtf.wt1 >= 10 || sCtf.scaledTsi >= 10)) {
          setupType = 'INFLECTION';
        }
      }
    }
  } else {
    // 1W: Gate silently by 1M when >= 52 monthly bars exist; otherwise fall back cleanly to 1W self-headroom
    if (isBull) {
      if (sCtf.wt1 > 5) return { trigger: null, blockedByExhaustion: false };
      if (s1M) {
        if (s1M.wtRegime === 'BULL' && isTsiBullOrNarrowing(s1M) && fromOversold) {
          setupType = 'PULLBACK';
        } else if (
          (s1M.wt1 < -30 ||
            (s1M.scaledTsi < -20 && (isTsiBullOrNarrowing(s1M) || s1M.tsiSlope === 'RISING'))) &&
          sCtf.wt1 <= 5
        ) {
          setupType = 'INFLECTION';
        }
      } else {
        if (sCtf.wt1 < -30 || ctfOrigin < -30) setupType = 'INFLECTION';
        else if (fromOversold && isTsiBullOrNarrowing(sCtf)) setupType = 'PULLBACK';
      }
    } else {
      if (sCtf.wt1 < -5) return { trigger: null, blockedByExhaustion: false };
      if (s1M) {
        if (s1M.wtRegime === 'BEAR' && isTsiBearOrNarrowing(s1M) && fromOverbought) {
          setupType = 'PULLBACK';
        } else if (
          (s1M.wt1 > 30 ||
            (s1M.scaledTsi > 20 && (isTsiBearOrNarrowing(s1M) || s1M.tsiSlope === 'FALLING'))) &&
          sCtf.wt1 >= -5
        ) {
          setupType = 'INFLECTION';
        }
      } else {
        if (sCtf.wt1 > 30 || ctfOrigin > 30) setupType = 'INFLECTION';
        else if (fromOverbought && isTsiBearOrNarrowing(sCtf)) setupType = 'PULLBACK';
      }
    }
  }

  if (!setupType) return { trigger: null, blockedByExhaustion: false };

  // STRICT +/-35 MACRO EXHAUSTION & BRIDGE TRAP GUARD BEFORE SCORING/RANKING
  if (
    isBlockedByMacroExhaustion({
      ctf,
      direction,
      setupType,
      s1W,
      s1D,
      s1H,
      s1M,
      strictLive,
    })
  ) {
    return { trigger: null, blockedByExhaustion: true, blockedDirection: direction };
  }

  const mtfScore = computeCascadingMtfScore({
    ctf,
    direction,
    setupType,
    snaps,
    has1M,
  });

  // Visible MTF Stack Strip strictly shows 1W · 1D · 1H · 5m (1M remains silent in backend gating)
  const stackTfs: CandleTf[] = params.includeLowerStackForLive
    ? ['1W', '1D', '60m', '5m']
    : ctf === '5m'
      ? ['1W', '1D', '60m', '5m']
      : ctf === '60m'
        ? ['1W', '1D', '60m']
        : ctf === '1D'
          ? ['1W', '1D']
          : ['1W'];

  const mtfStack: MtfTfSlot[] = stackTfs.map((tf) => {
    const sn = snaps[tf] ?? null;
    const avail = Boolean(sn && Number.isFinite(sn.wt1));
    return snapshotToSlot(tf, sn, avail, direction);
  });

  return {
    trigger: { direction, setupType, mtfScore, mtfStack },
    blockedByExhaustion: false,
  };
}

/**
 * Evaluates a symbol's latest closed/forming state across all timeframes for Live Alerts (HTF Backtest mode).
 */
export function evaluateLiveHtfForSymbol(params: {
  ctf: ScanTf;
  candlesByTf: Partial<Record<CandleTf, Candle[]>>;
}): {
  latestBarTime: number;
  latestClose: number;
  ctfSnap: OscSnapshot;
  htf1Snap: OscSnapshot;
  trigger: HtfTriggerEvaluation | null;
  blockedByExhaustion: boolean;
} | null {
  const { ctf, candlesByTf } = params;
  const ctfCandles = candlesByTf[ctf] ?? [];
  if (ctfCandles.length < 55) return null;

  const htf1Tf = getMappedHtf1(ctf);
  const ctfState = new IncrementalTsiWtState();
  const higherTfs: CandleTf[] = (['60m', '1D', '1W', '1M'] as CandleTf[]).filter(
    (tf) => tf !== ctf && (candlesByTf[tf]?.length ?? 0) >= 20
  );

  const tfRank: Record<CandleTf, number> = {
    '5m': 1,
    '60m': 2,
    '1D': 3,
    '1W': 4,
    '1M': 5,
  };

  const trackers = new Map<CandleTf, CausalHtfTracker>();
  for (const tf of higherTfs) {
    if (tfRank[tf] > tfRank[ctf]) {
      trackers.set(tf, new CausalHtfTracker(tf, candlesByTf[tf] ?? []));
    }
  }

  let latestCtfSnap: OscSnapshot | null = null;
  const latestSnaps: Partial<Record<CandleTf, OscSnapshot | null>> = {};

  for (let i = 0; i < ctfCandles.length; i++) {
    const bar = ctfCandles[i];
    latestCtfSnap = ctfState.commitBar(bar);
    latestSnaps[ctf] = latestCtfSnap;
    for (const [tf, tr] of trackers.entries()) {
      const snap = tr.step(bar);
      latestSnaps[tf] = tf === '1W' ? applyWeeklyFlickerGuard(snap, true) : snap;
    }
  }

  if (!latestCtfSnap || !Number.isFinite(latestCtfSnap.wt1)) return null;

  // Populate live lower TFs if available for the 1W -> 5m MTF stack display on Live Alerts
  for (const tf of ['5m', '60m'] as CandleTf[]) {
    if (tfRank[tf] < tfRank[ctf] && !latestSnaps[tf]) {
      const list = candlesByTf[tf] ?? [];
      if (list.length >= 45) {
        const st = new IncrementalTsiWtState();
        let last: OscSnapshot | null = null;
        for (const b of list) last = st.commitBar(b);
        if (last && Number.isFinite(last.wt1)) latestSnaps[tf] = last;
      }
    }
  }

  const s1M = latestSnaps['1M'] ?? null;
  const has1M = Boolean(s1M && s1M.committedBars >= 52 && Number.isFinite(s1M.scaledTsi));

  const outcome = evaluateHtfTriggerDetailed({
    ctf,
    snaps: latestSnaps,
    has1M,
    includeLowerStackForLive: true,
    strictLive: true,
  });

  const htf1Snap = latestSnaps[htf1Tf] ?? latestCtfSnap;
  const lastCandle = ctfCandles[ctfCandles.length - 1];

  return {
    latestBarTime: lastCandle.time,
    latestClose: lastCandle.close,
    ctfSnap: latestCtfSnap,
    htf1Snap,
    trigger: outcome.trigger,
    blockedByExhaustion: outcome.blockedByExhaustion,
  };
}

/**
 * Scores a live latest-bar state against a strictly proven HTF blueprint (N >= 20 && OOS >= 6).
 */
export function scoreHtfBlueprintMatch(
  bp: HtfSetupBlueprint,
  params: {
    ctfWtZone: OscZone;
    ctfWtBars: number;
    ctfTsiRegime: string;
    htfWtZone: OscZone;
    htfWtRegime: string;
    htfTsiZone: OscZone;
    htfTsiRegime: string;
  }
): number {
  if (bp.totalSamples < PROVEN_MIN_SAMPLES || bp.oosSamples < PROVEN_MIN_OOS_SAMPLES) return 0;

  const ctfDist = zoneDist(params.ctfWtZone, bp.ctfWtZone);
  if (ctfDist > 1) return 0;

  let pts = ctfDist === 0 ? 35 : 22;
  if (classifyFreshness(params.ctfWtBars) === bp.ctfWtFreshness) pts += 15;
  if (params.ctfTsiRegime === bp.ctfTsiRegime) pts += 10;

  const htfWtDist = zoneDist(params.htfWtZone, bp.htfWtZone);
  if (htfWtDist === 0) pts += 18;
  else if (htfWtDist === 1) pts += 9;

  if (params.htfWtRegime === bp.htfWtRegime) pts += 8;

  const htfTsiDist = zoneDist(params.htfTsiZone, bp.htfTsiZone);
  if (htfTsiDist === 0) pts += 10;
  else if (htfTsiDist === 1) pts += 5;

  if (params.htfTsiRegime === bp.htfTsiRegime) pts += 6;

  return r2(pts * 0.5 + bp.score * 0.5);
}

/**
 * Converts a passing strict latest-bar HTF evaluation into an actionable LiveReversalAlert
 * ONLY if it matches a historically proven setup rule (N >= 20 && OOS >= 6).
 */
export function buildLiveHtfPickFromEval(params: {
  symbol: string;
  ctf: ScanTf;
  evalRes: NonNullable<ReturnType<typeof evaluateLiveHtfForSymbol>>;
  provenBlueprints: HtfSetupBlueprint[];
}): LiveReversalAlert | null {
  const { symbol, ctf, evalRes, provenBlueprints } = params;
  if (evalRes.blockedByExhaustion || !evalRes.trigger) return null;

  const { ctfSnap, htf1Snap, trigger, latestBarTime, latestClose } = evalRes;
  const { direction, setupType, mtfScore, mtfStack } = trigger;

  const provenPool = provenBlueprints.filter(
    (bp) =>
      bp.direction === direction &&
      bp.setupType === setupType &&
      bp.totalSamples >= PROVEN_MIN_SAMPLES &&
      bp.oosSamples >= PROVEN_MIN_OOS_SAMPLES
  );
  if (provenPool.length === 0) return null;

  const ctfWtZone = classifyOscZone(ctfSnap.wt1);
  const ctfTsiZone = classifyOscZone(ctfSnap.scaledTsi);
  const htfWtZone = classifyOscZone(htf1Snap.wt1);
  const htfTsiZone = classifyOscZone(htf1Snap.scaledTsi);

  let bestBp: HtfSetupBlueprint | null = null;
  let bestMatch = 0;
  for (const bp of provenPool) {
    const m = scoreHtfBlueprintMatch(bp, {
      ctfWtZone,
      ctfWtBars: ctfSnap.wtBars,
      ctfTsiRegime: ctfSnap.tsiRegime,
      htfWtZone,
      htfWtRegime: htf1Snap.wtRegime,
      htfTsiZone,
      htfTsiRegime: htf1Snap.tsiRegime,
    });
    if (m > bestMatch) {
      bestMatch = m;
      bestBp = bp;
    }
  }

  if (!bestBp) return null;

  const empiricalScore = bestBp.empiricalScore;
  const totalScore = Math.round(clamp(0.6 * empiricalScore + 0.4 * mtfScore, 0, 100));
  const includeTime = ctf === '5m' || ctf === '60m';

  return {
    id: `htf_${symbol}_${ctf}_${setupType}_${direction}_${latestBarTime}`,
    source: 'htf',
    setupType,
    mtfScore,
    empiricalScore,
    mtfStack,
    symbol,
    timeframe: ctf,
    direction,
    setupRank: 0,
    setupScore: totalScore,
    setupId: bestBp.id,
    triggerTime: latestBarTime,
    triggerTimeIst: formatIstTimestamp(latestBarTime, includeTime),
    ltp: r2(latestClose),
    ctfWt1: r2(ctfSnap.wt1),
    ctfWt2: r2(ctfSnap.wt2),
    ctfWtRegime: ctfSnap.wtRegime,
    ctfWtBars: ctfSnap.wtBars,
    ctfWtZone,
    ctfTsi: r2(ctfSnap.scaledTsi),
    ctfTsiSig: r2(ctfSnap.scaledTsiSig),
    ctfTsiRegime: ctfSnap.tsiRegime,
    ctfTsiBars: ctfSnap.tsiBars,
    ctfTsiZone,
    htfWt1: r2(htf1Snap.wt1),
    htfWt2: r2(htf1Snap.wt2),
    htfWtRegime: htf1Snap.wtRegime,
    htfWtBars: htf1Snap.wtBars,
    htfWtSlope: htf1Snap.wtSlope,
    htfWtZone,
    htfTsi: r2(htf1Snap.scaledTsi),
    htfTsiSig: r2(htf1Snap.scaledTsiSig),
    htfTsiRegime: htf1Snap.tsiRegime,
    htfTsiBars: htf1Snap.tsiBars,
    htfTsiSlope: htf1Snap.tsiSlope,
    htfTsiZone,
    matchedRuleSummary: formatHtfRuleSummary(bestBp),
    proof: {
      oosWinRate: bestBp.oosWinRate,
      oosProfitFactor: bestBp.oosProfitFactor,
      oosAvgMovePct: bestBp.oosAvgMovePct,
      oosAvgMfePct: bestBp.oosAvgMfePct,
      oosAvgMaePct: bestBp.oosAvgMaePct,
      totalSamples: bestBp.totalSamples,
      oosSamples: bestBp.oosSamples,
      meetsMinSamples: true,
    },
  };
}

function computeStats(trades: HtfBacktestTrade[]) {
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
      avgMtfScore: 0,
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
  let sumMtf = 0;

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
    sumMtf += t.mtfScore;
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
    avgMtfScore: Math.round(sumMtf / n),
  };
}

function computeEmpiricalScore(params: {
  oosWinRate: number;
  oosAvgMovePct: number;
  oosProfitFactor: number;
  totalSamples: number;
  tf: ScanTf;
}): number {
  const minN = minSamplesForTf(params.tf);
  const winPts = clamp((params.oosWinRate - 35) / 45, 0, 1) * 38;
  const moveScale = moveScaleForTf(params.tf);
  const movePts = clamp((params.oosAvgMovePct + moveScale * 0.15) / (moveScale * 1.15), 0, 1) * 24;
  const pfPts = clamp((params.oosProfitFactor - 0.7) / 2.2, 0, 1) * 22;
  const samplePts =
    params.totalSamples >= minN
      ? 13 + clamp((params.totalSamples - minN) / 35, 0, 1) * 3
      : (params.totalSamples / minN) * 11;

  return Math.round(clamp(winPts + movePts + pfPts + samplePts, 0, 100));
}

function buildHeatmap5x5(trades: HtfBacktestTrade[], direction: SignalDirection): HeatmapCell[] {
  const dirTrades = trades.filter((t) => t.direction === direction);
  const map = new Map<string, HtfBacktestTrade[]>();
  for (const t of dirTrades) {
    const key = `${t.htfWtZone}|${t.htfTsiZone}`;
    const arr = map.get(key);
    if (arr) arr.push(t);
    else map.set(key, [t]);
  }

  const cells: HeatmapCell[] = [];
  for (const htfWtZone of OSC_ZONES) {
    for (const htfTsiZone of OSC_ZONES) {
      const list = map.get(`${htfWtZone}|${htfTsiZone}`) || [];
      const st = computeStats(list);
      cells.push({
        htfWtZone,
        htfTsiZone,
        direction,
        samples: list.length,
        lowConfidence: list.length < 15,
        winRate: st.winRate,
        avgMovePct: st.avgMovePct,
        avgMfePct: st.avgMfePct,
        profitFactor: st.profitFactor,
      });
    }
  }
  return cells;
}

function modeValue<T>(items: T[], fallback: T): T {
  if (!items.length) return fallback;
  const counts = new Map<T, number>();
  for (const x of items) counts.set(x, (counts.get(x) ?? 0) + 1);
  let best = fallback;
  let bestCnt = -1;
  for (const [k, v] of counts.entries()) {
    if (v > bestCnt) {
      bestCnt = v;
      best = k;
    }
  }
  return best;
}

// Progress & Cache State
let htfProgressState: HtfBacktestProgress = {
  running: false,
  runId: null,
  watchlist: 'fno',
  timeframe: '1D',
  setupFilter: 'PULLBACK',
  totalSymbols: 0,
  processedSymbols: 0,
  currentSymbol: null,
  tradesFound: 0,
  stage: 'idle',
  message: 'Ready',
  startedAt: null,
  finishedAt: null,
};

let lastHtfResultMemory: HtfBacktestRunResult | null = null;
let activeHtfRunId: string | null = null;

export function getHtfBacktestProgress(): HtfBacktestProgress {
  return { ...htfProgressState };
}

export function getCachedOrPersistedHtfBacktest(
  timeframe?: ScanTf,
  watchlist?: WatchlistKey,
  setupFilter?: HtfSetupFilter
): HtfBacktestRunResult | null {
  if (
    lastHtfResultMemory &&
    (!timeframe || lastHtfResultMemory.config.timeframe === timeframe) &&
    (!watchlist || lastHtfResultMemory.config.watchlist === watchlist) &&
    (!setupFilter || lastHtfResultMemory.config.setupFilter === setupFilter)
  ) {
    return lastHtfResultMemory;
  }
  return getLatestHtfBacktestRun(timeframe, watchlist, setupFilter);
}

/**
 * Starts an HTF backtest asynchronously without blocking the HTTP response.
 * If another run is in flight, cleanly supersedes it so switching timeframes and clicking
 * "Run HTF Backtest" always executes the newly requested configuration immediately.
 */
export function startHtfBacktestAsync(config: HtfBacktestConfig): HtfBacktestProgress {
  const runId = `htf_${config.watchlist}_${config.timeframe}_${config.setupFilter}_${Date.now()}`;
  activeHtfRunId = runId;
  const reqTfs = getHtfRequiredTfs(config.timeframe);
  const allSymbols = config.watchlist === 'all' ? [] : getWatchlistSymbols(config.watchlist);
  const defaultCap =
    config.watchlist === 'nifty50'
      ? allSymbols.length
      : config.watchlist === 'personal'
        ? allSymbols.length
        : Math.min(allSymbols.length, 150);
  const estTotal =
    config.maxSymbols && config.maxSymbols > 0
      ? Math.min(allSymbols.length || config.maxSymbols, config.maxSymbols)
      : defaultCap;

  htfProgressState = {
    running: true,
    runId,
    watchlist: config.watchlist,
    timeframe: config.timeframe,
    setupFilter: config.setupFilter,
    totalSymbols: estTotal,
    processedSymbols: 0,
    currentSymbol: null,
    tradesFound: 0,
    stage: 'fetching_candles',
    message: `Preparing ${estTotal || '...'} symbols (${config.timeframe} · ${reqTfs.join('/')})...`,
    startedAt: new Date().toISOString(),
    finishedAt: null,
  };

  setImmediate(() => {
    executeHtfBacktest(config, runId).catch(() => {
      // htfProgressState captures error cleanly when active
    });
  });

  return { ...htfProgressState };
}

/**
 * Runs the zero-lookahead 3-tier multi-timeframe HTF Backtest synchronously (awaitable).
 */
export async function runHtfBacktest(config: HtfBacktestConfig): Promise<HtfBacktestRunResult> {
  const runId = `htf_${config.watchlist}_${config.timeframe}_${config.setupFilter}_${Date.now()}`;
  activeHtfRunId = runId;
  return executeHtfBacktest(config, runId);
}

async function executeHtfBacktest(
  config: HtfBacktestConfig,
  runId: string
): Promise<HtfBacktestRunResult> {
  const provider = getActiveDataProvider();
  const htf1Tf = getMappedHtf1(config.timeframe);
  const reqTfs = getHtfRequiredTfs(config.timeframe);

  if (config.watchlist === 'all') {
    await ensureAllNseSymbols();
    if (activeHtfRunId !== runId) {
      throw new Error('Superseded by newer HTF backtest run');
    }
  }

  const allSymbols = getWatchlistSymbols(config.watchlist);
  const defaultCap =
    config.watchlist === 'nifty50'
      ? allSymbols.length
      : config.watchlist === 'personal'
        ? allSymbols.length
        : Math.min(allSymbols.length, 150);
  const limit =
    config.maxSymbols && config.maxSymbols > 0
      ? Math.min(allSymbols.length, config.maxSymbols)
      : defaultCap;
  const symbols = allSymbols.slice(0, limit);

  htfProgressState = {
    running: true,
    runId,
    watchlist: config.watchlist,
    timeframe: config.timeframe,
    setupFilter: config.setupFilter,
    totalSymbols: symbols.length,
    processedSymbols: 0,
    currentSymbol: null,
    tradesFound: 0,
    stage: 'fetching_candles',
    message: `Preparing ${symbols.length} symbols (${config.timeframe} · ${reqTfs.join('/')})...`,
    startedAt: htfProgressState.runId === runId ? htfProgressState.startedAt : new Date().toISOString(),
    finishedAt: null,
  };

  try {
    const cutoffSec = Math.floor(Date.now() / 1000) - config.lookbackDays * 86400;
    const costRoundTripPct = (config.costBps * 2) / 100;
    const maxHold = maxHoldBarsForTf(config.timeframe);
    const includeTime = !isSwingTf(config.timeframe);

    const allTrades: HtfBacktestTrade[] = [];
    let totalBarsScanned = 0;
    let symbolsEvaluated = 0;
    let exhaustionBlockedCount = 0;

    const tfRank: Record<CandleTf, number> = {
      '5m': 1,
      '60m': 2,
      '1D': 3,
      '1W': 4,
      '1M': 5,
    };

    const higherTfsForCtf = reqTfs.filter((tf) => tfRank[tf] > tfRank[config.timeframe]);

    for (let sIdx = 0; sIdx < symbols.length; sIdx++) {
      if (activeHtfRunId !== runId) {
        throw new Error('Superseded by newer HTF backtest run');
      }
      if (sIdx > 0 && sIdx % 6 === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (activeHtfRunId !== runId) {
          throw new Error('Superseded by newer HTF backtest run');
        }
      }

      const sym = symbols[sIdx];
      htfProgressState.currentSymbol = sym;
      htfProgressState.processedSymbols = sIdx;
      htfProgressState.stage = 'simulating';
      htfProgressState.message = `Causal MTF simulation ${sym} (${sIdx + 1}/${symbols.length})...`;

      for (const rtf of reqTfs) {
        const minNeeded =
          rtf === '1M'
            ? 36
            : rtf === '1W'
              ? 60
              : rtf === '1D'
                ? 160
                : rtf === '60m'
                  ? 1200
                  : 1800;
        const existing = getProviderStoredCandles(sym, rtf);
        if (existing.length < minNeeded) {
          await fetchAndPersistCandles(sym, rtf, false).catch(() => null);
          if (activeHtfRunId !== runId) {
            throw new Error('Superseded by newer HTF backtest run');
          }
        }
      }

      const ctfCandles = getProviderStoredCandles(sym, config.timeframe);
      if (ctfCandles.length < 65) continue;

      const candleMap = new Map<number, number>();
      for (let i = 0; i < ctfCandles.length; i++) {
        candleMap.set(ctfCandles[i].time, i);
      }

      const atrArr = new Array<number>(ctfCandles.length).fill(0);
      for (let i = 1; i < ctfCandles.length; i++) {
        const c = ctfCandles[i];
        const prevClose = ctfCandles[i - 1].close;
        const tr = Math.max(c.high - c.low, Math.abs(c.high - prevClose), Math.abs(c.low - prevClose));
        atrArr[i] = i < 14 ? tr : (atrArr[i - 1] * 13 + tr) / 14;
      }

      const ctfState = new IncrementalTsiWtState();
      const trackers = new Map<CandleTf, CausalHtfTracker>();
      for (const htf of higherTfsForCtf) {
        const hist = getProviderStoredCandles(sym, htf);
        if (hist.length > 0) {
          trackers.set(htf, new CausalHtfTracker(htf, hist));
        }
      }

      interface CausalPoint {
        time: number;
        close: number;
        ctfSnap: OscSnapshot;
        htf1Snap: OscSnapshot;
        outcome: HtfTriggerOutcome;
      }

      const causalSeries: CausalPoint[] = [];

      for (let i = 0; i < ctfCandles.length; i++) {
        const bar = ctfCandles[i];
        const ctfSnap = ctfState.commitBar(bar);
        const snaps: Partial<Record<CandleTf, OscSnapshot | null>> = {
          [config.timeframe]: ctfSnap,
        };
        for (const [htf, tr] of trackers.entries()) {
          const snap = tr.step(bar);
          snaps[htf] = htf === '1W' ? applyWeeklyFlickerGuard(snap, true) : snap;
        }

        if (!Number.isFinite(ctfSnap.wt1) || !Number.isFinite(ctfSnap.wt2)) continue;

        const s1M = snaps['1M'] ?? null;
        const has1M = Boolean(s1M && s1M.committedBars >= 52 && Number.isFinite(s1M.scaledTsi));

        const outcome: HtfTriggerOutcome =
          bar.time >= cutoffSec
            ? evaluateHtfTriggerDetailed({
                ctf: config.timeframe,
                snaps,
                has1M,
              })
            : { trigger: null, blockedByExhaustion: false };

        const htf1Snap = snaps[htf1Tf] ?? ctfSnap;

        causalSeries.push({
          time: bar.time,
          close: bar.close,
          ctfSnap,
          htf1Snap,
          outcome,
        });
      }

      if (causalSeries.length < 25) continue;
      symbolsEvaluated++;
      totalBarsScanned += causalSeries.length;

      // Deduplicate strictly to 1 event per cross cycle per symbol (and deduplicate blocked exhaustion cycles)
      let lastCycleDir: SignalDirection | null = null;
      let lastBlockedCycleDir: SignalDirection | null = null;
      let lastTradeEntryIdx = -999;

      for (let idx = 1; idx < causalSeries.length - 6; idx++) {
        const pt = causalSeries[idx];
        const cIdx = candleMap.get(pt.time);
        if (cIdx === undefined) continue;

        if (lastCycleDir && pt.ctfSnap.wtRegime !== lastCycleDir) {
          lastCycleDir = null;
        }
        if (lastBlockedCycleDir && pt.ctfSnap.wtRegime !== lastBlockedCycleDir) {
          lastBlockedCycleDir = null;
        }

        if (pt.outcome.blockedByExhaustion) {
          const bDir = pt.outcome.blockedDirection ?? 'BULL';
          if (lastBlockedCycleDir !== bDir) {
            exhaustionBlockedCount++;
            lastBlockedCycleDir = bDir;
          }
          continue;
        }

        if (!pt.outcome.trigger) continue;
        const { direction, setupType, mtfScore, mtfStack } = pt.outcome.trigger;

        if (lastCycleDir === direction) continue;
        if (cIdx - lastTradeEntryIdx < 4) continue;

        const entryIdx = config.entryMode === 'next_open' ? cIdx + 1 : cIdx;
        if (entryIdx >= ctfCandles.length - 3) continue;

        const entryCandle = ctfCandles[entryIdx];
        const entryPrice = config.entryMode === 'next_open' ? entryCandle.open : entryCandle.close;
        if (!Number.isFinite(entryPrice) || entryPrice <= 0) continue;

        const atr = Math.max(atrArr[cIdx] || entryPrice * 0.005, entryPrice * 0.0025);
        const stopDist = atr * 1.6;
        const targetDist = atr * 3.0;
        const stopPrice = direction === 'BULL' ? entryPrice - stopDist : entryPrice + stopDist;
        const targetPrice = direction === 'BULL' ? entryPrice + targetDist : entryPrice - targetDist;

        let exitIdx = Math.min(entryIdx + maxHold, ctfCandles.length - 1);
        let exitPrice = ctfCandles[exitIdx].close;
        let maxFav = 0;
        let maxAdv = 0;

        for (let k = entryIdx + 1; k <= Math.min(entryIdx + maxHold, ctfCandles.length - 1); k++) {
          const bar = ctfCandles[k];
          if (direction === 'BULL') {
            const fav = ((bar.high - entryPrice) / entryPrice) * 100;
            const adv = ((entryPrice - bar.low) / entryPrice) * 100;
            if (fav > maxFav) maxFav = fav;
            if (adv > maxAdv) maxAdv = adv;

            if (bar.low <= stopPrice) {
              exitIdx = k;
              exitPrice = stopPrice;
              break;
            }
            if (bar.high >= targetPrice) {
              exitIdx = k;
              exitPrice = targetPrice;
              break;
            }
            const nextPt = causalSeries[idx + (k - cIdx)];
            if (nextPt && nextPt.ctfSnap.wt1 > 40 && nextPt.ctfSnap.wtRegime === 'BEAR') {
              exitIdx = k;
              exitPrice = bar.close;
              break;
            }
          } else {
            const fav = ((entryPrice - bar.low) / entryPrice) * 100;
            const adv = ((bar.high - entryPrice) / entryPrice) * 100;
            if (fav > maxFav) maxFav = fav;
            if (adv > maxAdv) maxAdv = adv;

            if (bar.high >= stopPrice) {
              exitIdx = k;
              exitPrice = stopPrice;
              break;
            }
            if (bar.low <= targetPrice) {
              exitIdx = k;
              exitPrice = targetPrice;
              break;
            }
            const nextPt = causalSeries[idx + (k - cIdx)];
            if (nextPt && nextPt.ctfSnap.wt1 < -40 && nextPt.ctfSnap.wtRegime === 'BULL') {
              exitIdx = k;
              exitPrice = bar.close;
              break;
            }
          }
        }

        const rawPct =
          direction === 'BULL'
            ? ((exitPrice - entryPrice) / entryPrice) * 100
            : ((entryPrice - exitPrice) / entryPrice) * 100;
        const netPct = rawPct - costRoundTripPct;
        const rMult = ((netPct / 100) * entryPrice) / stopDist;

        const retAt = (offset: number): number => {
          const k = Math.min(entryIdx + offset, ctfCandles.length - 1);
          const p = ctfCandles[k].close;
          const raw =
            direction === 'BULL'
              ? ((p - entryPrice) / entryPrice) * 100
              : ((entryPrice - p) / entryPrice) * 100;
          return r2(raw - costRoundTripPct);
        };

        const ctfWtZone = classifyOscZone(pt.ctfSnap.wt1);
        const ctfWtFresh = classifyFreshness(pt.ctfSnap.wtBars);
        const ctfTsiZone = classifyOscZone(pt.ctfSnap.scaledTsi);
        const htfWtZone = classifyOscZone(pt.htf1Snap.wt1);
        const htfTsiZone = classifyOscZone(pt.htf1Snap.scaledTsi);

        // Strictly separate PULLBACK, EARLY_TURN_1H, and INFLECTION in setupId!
        const setupId = `${direction}|${setupType}|${ctfWtZone}|${ctfWtFresh}|${htfWtZone}|${pt.htf1Snap.wtRegime}|${htfTsiZone}`;

        allTrades.push({
          id: `${sym}_${config.timeframe}_${setupType}_${pt.time}_${direction}`,
          symbol: sym,
          timeframe: config.timeframe,
          direction,
          setupType,
          setupId,
          setupScore: mtfScore,
          mtfScore,
          empiricalScore: 0,
          mtfStack,
          split: 'IS',
          signalTime: pt.time,
          signalTimeIst: formatIstTimestamp(pt.time, includeTime),
          entryTime: entryCandle.time,
          entryPrice: r2(entryPrice),
          exitTime: ctfCandles[exitIdx].time,
          exitPrice: r2(exitPrice),
          netPct: r2(netPct),
          rMultiple: r2(rMult),
          mfePct: r2(maxFav),
          maePct: r2(maxAdv),
          ret6Pct: retAt(6),
          ret12Pct: retAt(12),
          ret24Pct: retAt(24),
          ctfWt1: r2(pt.ctfSnap.wt1),
          ctfWt2: r2(pt.ctfSnap.wt2),
          ctfWtRegime: pt.ctfSnap.wtRegime,
          ctfWtBars: pt.ctfSnap.wtBars,
          ctfWtZone,
          ctfTsi: r2(pt.ctfSnap.scaledTsi),
          ctfTsiRegime: pt.ctfSnap.tsiRegime,
          ctfTsiBars: pt.ctfSnap.tsiBars,
          ctfTsiZone,
          htfWt1: r2(pt.htf1Snap.wt1),
          htfWtRegime: pt.htf1Snap.wtRegime,
          htfWtBars: pt.htf1Snap.wtBars,
          htfWtZone,
          htfTsi: r2(pt.htf1Snap.scaledTsi),
          htfTsiRegime: pt.htf1Snap.tsiRegime,
          htfTsiBars: pt.htf1Snap.tsiBars,
          htfTsiZone,
        });

        lastCycleDir = direction;
        lastTradeEntryIdx = entryIdx;
        htfProgressState.tradesFound = allTrades.length;
      }
    }

    htfProgressState.processedSymbols = symbols.length;
    htfProgressState.stage = 'ranking';
    htfProgressState.message = 'Scoring 60% Empirical + 40% Cascading MTF setups...';

    const pullbackTradesCount = allTrades.filter((t) => t.setupType === 'PULLBACK').length;
    const earlyTurnTradesCount = allTrades.filter((t) => t.setupType === 'EARLY_TURN_1H').length;
    const inflectionTradesCount = allTrades.filter((t) => t.setupType === 'INFLECTION').length;

    const scopedTrades =
      config.setupFilter === 'ALL'
        ? allTrades
        : allTrades.filter((t) => t.setupType === config.setupFilter);

    scopedTrades.sort((a, b) => a.signalTime - b.signalTime);

    const splitIdx = Math.floor(scopedTrades.length * 0.7);
    const isSplitCutoffTime =
      scopedTrades.length > 0
        ? scopedTrades[Math.min(splitIdx, scopedTrades.length - 1)].signalTime
        : Math.floor(Date.now() / 1000);

    for (let i = 0; i < scopedTrades.length; i++) {
      scopedTrades[i].split = i < splitIdx ? 'IS' : 'OOS';
    }

    const minN = minSamplesForTf(config.timeframe);

    const buildTop20 = (
      direction: SignalDirection
    ): { proven: HtfSetupBlueprint[]; rulesTested: number } => {
      const dirTrades = scopedTrades.filter((t) => t.direction === direction);
      const fineGroups = new Map<string, HtfBacktestTrade[]>();
      const macroGroups = new Map<string, HtfBacktestTrade[]>();

      for (const t of dirTrades) {
        const arr = fineGroups.get(t.setupId);
        if (arr) arr.push(t);
        else fineGroups.set(t.setupId, [t]);

        // Macro rule bucket (strictly preserves direction + setupType; aggregates freshness/HTF regime to reach N >= 20)
        const macroKey = `M|${t.direction}|${t.setupType}|${t.ctfWtZone}|${t.htfWtZone}|${t.htfTsiZone}`;
        const mArr = macroGroups.get(macroKey);
        if (mArr) mArr.push(t);
        else macroGroups.set(macroKey, [t]);
      }

      const candidates: { bp: HtfSetupBlueprint; dedupeKey: string }[] = [];

      const evaluateBucket = (setupId: string, list: HtfBacktestTrade[], isMacro: boolean) => {
        const isList = list.filter((t) => t.split === 'IS');
        const oosList = list.filter((t) => t.split === 'OOS');
        // STRICT PROVEN RULE GATE: Never rank N < 20 or OOS < 6 flukes
        if (list.length < minN || oosList.length < PROVEN_MIN_OOS_SAMPLES) return;

        const isStats = computeStats(isList);
        const oosStats = computeStats(oosList);
        const allStats = computeStats(list);
        const sample = list[0];

        const empiricalScore = computeEmpiricalScore({
          oosWinRate: oosStats.winRate,
          oosAvgMovePct: oosStats.avgMovePct,
          oosProfitFactor: oosStats.profitFactor,
          totalSamples: list.length,
          tf: config.timeframe,
        });

        const avgMtfScore = allStats.avgMtfScore;
        const totalScore = Math.round(clamp(0.6 * empiricalScore + 0.4 * avgMtfScore, 0, 100));

        const latestSorted = [...list].sort((a, b) => b.signalTime - a.signalTime);
        const repStack = latestSorted[0]?.mtfStack ?? [];
        const avgOf = (fn: (t: HtfBacktestTrade) => number) =>
          r2(list.reduce((s, t) => s + fn(t), 0) / list.length);

        const ctfWtFreshness = isMacro
          ? classifyFreshness(Math.max(1, Math.round(avgOf((t) => t.ctfWtBars))))
          : classifyFreshness(sample.ctfWtBars);
        const htfWtRegime = modeValue(
          list.map((t) => t.htfWtRegime),
          sample.htfWtRegime
        );

        const dedupeKey = `${sample.setupType}|${sample.ctfWtZone}|${sample.htfWtZone}|${htfWtRegime}|${sample.htfTsiZone}`;

        candidates.push({
          dedupeKey,
          bp: {
            id: setupId,
            rank: 0,
            score: totalScore,
            empiricalScore,
            mtfScore: avgMtfScore,
            direction,
            setupType: sample.setupType,
            timeframe: config.timeframe,
            watchlist: config.watchlist,
            ctfWtZone: sample.ctfWtZone,
            ctfWtFreshness,
            ctfTsiZone: modeValue(
              list.map((t) => t.ctfTsiZone),
              sample.ctfTsiZone
            ),
            ctfTsiRegime: modeValue(
              list.map((t) => t.ctfTsiRegime),
              sample.ctfTsiRegime
            ),
            ctfTsiFreshness: classifyFreshness(Math.max(1, Math.round(avgOf((t) => t.ctfTsiBars)))),
            htfWtZone: sample.htfWtZone,
            htfWtRegime,
            htfWtFreshness: classifyFreshness(Math.max(1, Math.round(avgOf((t) => t.htfWtBars)))),
            htfTsiZone: sample.htfTsiZone,
            htfTsiRegime: modeValue(
              list.map((t) => t.htfTsiRegime),
              sample.htfTsiRegime
            ),
            htfTsiFreshness: classifyFreshness(Math.max(1, Math.round(avgOf((t) => t.htfTsiBars)))),
            avgCtfWt: avgOf((t) => t.ctfWt1),
            avgCtfWtBars: avgOf((t) => t.ctfWtBars),
            avgCtfTsi: avgOf((t) => t.ctfTsi),
            avgHtfWt: avgOf((t) => t.htfWt1),
            avgHtfWtBars: avgOf((t) => t.htfWtBars),
            avgHtfTsi: avgOf((t) => t.htfTsi),
            avgHtfTsiBars: avgOf((t) => t.htfTsiBars),
            mtfStack: repStack,
            totalSamples: list.length,
            isSamples: isList.length,
            oosSamples: oosList.length,
            meetsMinSamples: true,
            oosWinRate: oosStats.winRate,
            oosProfitFactor: oosStats.profitFactor,
            oosExpectancyR: oosStats.expectancyR,
            oosAvgMovePct: oosStats.avgMovePct,
            oosAvgMfePct: oosStats.avgMfePct,
            oosAvgMaePct: oosStats.avgMaePct,
            isWinRate: isStats.winRate,
            avgRet6Pct: allStats.avgRet6,
            avgRet12Pct: allStats.avgRet12,
            avgRet24Pct: allStats.avgRet24,
            sampleSymbols: [],
          },
        });
      };

      for (const [setupId, list] of fineGroups.entries()) {
        evaluateBucket(setupId, list, false);
      }
      for (const [setupId, list] of macroGroups.entries()) {
        evaluateBucket(setupId, list, true);
      }

      candidates.sort((a, b) => {
        if (b.bp.score !== a.bp.score) return b.bp.score - a.bp.score;
        if (b.bp.oosWinRate !== a.bp.oosWinRate) return b.bp.oosWinRate - a.bp.oosWinRate;
        return b.bp.totalSamples - a.bp.totalSamples;
      });

      const selected: HtfSetupBlueprint[] = [];
      const seen = new Set<string>();
      for (const c of candidates) {
        if (selected.length >= 20) break;
        if (seen.has(c.dedupeKey)) continue;
        seen.add(c.dedupeKey);
        selected.push({ ...c.bp, rank: selected.length + 1 });
      }

      return { proven: selected, rulesTested: fineGroups.size };
    };

    const bullDiscovered = buildTop20('BULL');
    const bearDiscovered = buildTop20('BEAR');
    const top20Bull = bullDiscovered.proven;
    const top20Bear = bearDiscovered.proven;
    const allProvenBlueprints = [...top20Bull, ...top20Bear];
    const rulesTested = bullDiscovered.rulesTested + bearDiscovered.rulesTested;

    const bpMap = new Map<string, HtfSetupBlueprint>();
    for (const bp of allProvenBlueprints) bpMap.set(bp.id, bp);
    for (const t of scopedTrades) {
      const bp = bpMap.get(t.setupId);
      if (bp) {
        t.setupScore = bp.score;
        t.empiricalScore = bp.empiricalScore;
      } else {
        t.empiricalScore = 50;
        t.setupScore = Math.round(0.6 * 50 + 0.4 * t.mtfScore);
      }
    }

    // STRICT LATEST-BAR EVALUATION FOR ACTIONABLE TOP 20 LIVE STOCK PICKS (CURRENT / NEXT SESSION)
    htfProgressState.message = `Evaluating latest market candles across ${symbols.length} symbols against ${allProvenBlueprints.length} proven rules...`;
    const liveBullCandidates: LiveReversalAlert[] = [];
    const liveBearCandidates: LiveReversalAlert[] = [];
    let liveExhaustionBlockedCount = 0;

    for (let sIdx = 0; sIdx < symbols.length; sIdx++) {
      if (activeHtfRunId !== runId) {
        throw new Error('Superseded by newer HTF backtest run');
      }
      if (sIdx > 0 && sIdx % 16 === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      const sym = symbols[sIdx];
      const candlesByTf: Partial<Record<CandleTf, Candle[]>> = {
        '5m': getProviderStoredCandles(sym, '5m'),
        '60m': getProviderStoredCandles(sym, '60m'),
        '1D': getProviderStoredCandles(sym, '1D'),
        '1W': getProviderStoredCandles(sym, '1W'),
        '1M': getProviderStoredCandles(sym, '1M'),
      };
      const evalRes = evaluateLiveHtfForSymbol({ ctf: config.timeframe, candlesByTf });
      if (!evalRes) continue;
      if (evalRes.blockedByExhaustion) {
        liveExhaustionBlockedCount++;
        continue;
      }
      if (!evalRes.trigger) continue;
      if (config.setupFilter !== 'ALL' && evalRes.trigger.setupType !== config.setupFilter) {
        continue;
      }
      const pick = buildLiveHtfPickFromEval({
        symbol: sym,
        ctf: config.timeframe,
        evalRes,
        provenBlueprints: allProvenBlueprints,
      });
      if (!pick) continue;
      if (pick.direction === 'BULL') liveBullCandidates.push(pick);
      else liveBearCandidates.push(pick);
    }

    const rankLivePicks = (list: LiveReversalAlert[]) =>
      list
        .sort((a, b) => {
          if (b.setupScore !== a.setupScore) return b.setupScore - a.setupScore;
          if ((b.mtfScore ?? 0) !== (a.mtfScore ?? 0)) return (b.mtfScore ?? 0) - (a.mtfScore ?? 0);
          return a.ctfWtBars - b.ctfWtBars;
        })
        .slice(0, 20)
        .map((item, idx) => ({ ...item, setupRank: idx + 1 }));

    const liveTop20Bull = rankLivePicks(liveBullCandidates);
    const liveTop20Bear = rankLivePicks(liveBearCandidates);
    const liveScannedAt = new Date().toISOString();

    const equityCurve: EquityPoint[] = [];
    let cumPct = 0;
    let oosCumPct = 0;
    const stride = Math.max(1, Math.floor(scopedTrades.length / 260));
    for (let i = 0; i < scopedTrades.length; i++) {
      const t = scopedTrades[i];
      cumPct += t.netPct;
      if (t.split === 'OOS') oosCumPct += t.netPct;
      if (i % stride === 0 || i === scopedTrades.length - 1) {
        equityCurve.push({
          index: i + 1,
          time: t.signalTime,
          timeIst: t.signalTimeIst,
          equityPct: r2(cumPct),
          oosEquityPct: t.split === 'OOS' ? r2(oosCumPct) : null,
          split: t.split,
        });
      }
    }

    const overallStats = computeStats(scopedTrades);
    const oosTrades = scopedTrades.filter((t) => t.split === 'OOS');
    const oosStats = computeStats(oosTrades.length ? oosTrades : scopedTrades);
    const pbStats = computeStats(allTrades.filter((t) => t.setupType === 'PULLBACK'));
    const etStats = computeStats(allTrades.filter((t) => t.setupType === 'EARLY_TURN_1H'));
    const infStats = computeStats(allTrades.filter((t) => t.setupType === 'INFLECTION'));

    const bestBullWinRate =
      top20Bull.length > 0 ? Math.max(...top20Bull.map((b) => b.oosWinRate)) : 0;
    const bestBearWinRate =
      top20Bear.length > 0 ? Math.max(...top20Bear.map((b) => b.oosWinRate)) : 0;

    const result: HtfBacktestRunResult = {
      runId,
      config,
      createdAt: liveScannedAt,
      providerUsed: provider.id,
      symbolsEvaluated,
      totalBarsScanned,
      totalQualifiedTrades: scopedTrades.length,
      pullbackTradesCount,
      earlyTurnTradesCount,
      inflectionTradesCount,
      exhaustionBlockedCount,
      isSplitCutoffTime,
      isSplitCutoffIst: formatIstTimestamp(isSplitCutoffTime, includeTime),
      summary: {
        totalSetupsTested: scopedTrades.length,
        bestBullWinRate: r2(bestBullWinRate),
        bestBearWinRate: r2(bestBearWinRate),
        avgReversalMovePct: oosStats.avgMovePct,
        oosWinRate: oosStats.winRate,
        oosProfitFactor: oosStats.profitFactor,
        avgMtfScore: overallStats.avgMtfScore,
        pullbackWinRate: pbStats.winRate,
        earlyTurnWinRate: etStats.winRate,
        inflectionWinRate: infStats.winRate,
        rulesTested,
        provenRulesCount: allProvenBlueprints.length,
      },
      top20Bull,
      top20Bear,
      liveTop20Bull,
      liveTop20Bear,
      liveScannedAt,
      liveExhaustionBlockedCount,
      heatmapBull: buildHeatmap5x5(scopedTrades, 'BULL'),
      heatmapBear: buildHeatmap5x5(scopedTrades, 'BEAR'),
      equityCurve,
      trades: scopedTrades.slice(-600).reverse(),
    };

    if (activeHtfRunId !== runId) {
      throw new Error('Superseded by newer HTF backtest run');
    }

    lastHtfResultMemory = result;
    saveHtfBacktestRun(result);

    htfProgressState = {
      ...htfProgressState,
      running: false,
      stage: 'completed',
      currentSymbol: null,
      message: `Completed: ${allProvenBlueprints.length} proven rules (N>=20) · ${liveTop20Bull.length} Live Bull & ${liveTop20Bear.length} Live Bear picks on latest candle`,
      finishedAt: new Date().toISOString(),
    };

    return result;
  } catch (err) {
    if (activeHtfRunId === runId) {
      htfProgressState = {
        ...htfProgressState,
        running: false,
        stage: 'error',
        currentSymbol: null,
        message: err instanceof Error ? err.message : 'HTF backtest failed',
        finishedAt: new Date().toISOString(),
      };
    }
    throw err;
  }
}
