import crypto from 'crypto';
import type {
  BacktestConfig,
  BacktestProgress,
  BacktestRunResult,
  BacktestTrade,
  Candle,
  CandleTf,
  EquityPoint,
  FreshnessBucket,
  HeatmapCell,
  LiveReversalAlert,
  MtfTfSlot,
  OscRegime,
  OscZone,
  ScanTf,
  SetupBlueprint,
  SignalDirection,
  TsiWtBar,
  WatchlistKey,
} from '../../src/types/lab.ts';
import {
  fetchAndPersistCandles,
  getActiveDataProvider,
  getProviderStoredCandles,
  getRequiredTfsForCtf,
} from '../brokers/brokerManager.ts';
import {
  ensureAllNseSymbols,
  formatIstTimestamp,
  getIstDateKey,
  getWatchlistSymbols,
} from '../brokers/nseSession.ts';
import {
  CausalHtfTracker,
  classifyFreshness,
  computePureOscillatorSeries,
  getMappedHtf1,
  IncrementalTsiWtState,
  OSC_ZONES,
  type OscSnapshot,
} from '../indicators/tsiWaveTrendEngine.ts';
import {
  getLatestBacktestRun,
  saveBacktestRun,
} from '../storage/candleStore.ts';

export const EXPLORER_MIN_SAMPLES = 20;
export const EXPLORER_MIN_OOS_SAMPLES = 6;

function r2(v: number): number {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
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
  const out = new Array<number>(n).fill(0.8);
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
    out[i] = candles[i].close > 0 ? (atr / candles[i].close) * 100 : 0.8;
  }
  return out;
}

/**
 * Pure Bull/Bear Reversal Qualification — strictly eliminates Bull/Bear exhaustion misfires
 * and red-ribbon/green-ribbon contradictions:
 *
 * BULL REVERSAL:
 *  - MUST be in Bull WaveTrend regime right now (wt1 > wt2) AND freshly turned (1..3 bars)
 *  - Originating from oversold/depressed territory (wt1 <= -15 OR wt1AtCross <= -15)
 *  - STRICTLY BLOCK if wt1 > 5 OR htfWt1 > 35 OR htfTsi > 35
 *
 * BEAR REVERSAL:
 *  - MUST be in Bear WaveTrend regime right now (wt1 < wt2) AND freshly turned (1..3 bars)
 *  - Originating from overbought/elevated territory (wt1 >= +15 OR wt1AtCross >= +15)
 *  - STRICTLY BLOCK if wt1 < -5 OR htfWt1 < -35 OR htfTsi < -35
 */
export function evaluatePureReversalTrigger(bar: TsiWtBar): SignalDirection | null {
  const originWt = Number.isFinite(bar.wt1AtCross) ? (bar.wt1AtCross as number) : bar.wt1;

  const freshBullTurn = bar.wtRegime === 'BULL' && bar.ctfWtBars >= 1 && bar.ctfWtBars <= 3;
  if (
    freshBullTurn &&
    (bar.wt1 <= -15 || originWt <= -15) &&
    bar.wt1 <= 5 &&
    bar.htfWt1 <= 35 &&
    bar.htfTsi <= 35
  ) {
    return 'BULL';
  }

  const freshBearTurn = bar.wtRegime === 'BEAR' && bar.ctfWtBars >= 1 && bar.ctfWtBars <= 3;
  if (
    freshBearTurn &&
    (bar.wt1 >= 15 || originWt >= 15) &&
    bar.wt1 >= -5 &&
    bar.htfWt1 >= -35 &&
    bar.htfTsi >= -35
  ) {
    return 'BEAR';
  }

  return null;
}

function zoneDist(a: OscZone, b: OscZone): number {
  return Math.abs(OSC_ZONES.indexOf(a) - OSC_ZONES.indexOf(b));
}

export function formatExplorerRuleSummary(bp: SetupBlueprint): string {
  return `CTF ${bp.ctfWtZone} (${bp.ctfWtFreshness}) · HTF WT ${bp.htfWtZone}/${bp.htfWtRegime} · TSI ${bp.htfTsiZone}`;
}

/**
 * Matches a latest-bar pure oscillator state against a strictly proven blueprint (N >= 20 && OOS >= 6).
 */
export function scoreExplorerBlueprintMatch(bp: SetupBlueprint, bar: TsiWtBar): number {
  if (bp.totalSamples < EXPLORER_MIN_SAMPLES || bp.oosSamples < EXPLORER_MIN_OOS_SAMPLES) {
    return 0;
  }

  const ctfDist = zoneDist(bar.ctfWtZone, bp.ctfWtZone);
  if (ctfDist > 1) return 0;

  let matchPts = ctfDist === 0 ? 35 : 22;
  if (classifyFreshness(bar.ctfWtBars) === bp.ctfWtFreshness) matchPts += 15;
  if (bar.tsiRegime === bp.ctfTsiRegime) matchPts += 12;

  const htfWtDist = zoneDist(bar.htfWtZone, bp.htfWtZone);
  if (htfWtDist === 0) matchPts += 16;
  else if (htfWtDist === 1) matchPts += 8;

  if (bar.htfWtRegime === bp.htfWtRegime) matchPts += 8;

  const htfTsiDist = zoneDist(bar.htfTsiZone, bp.htfTsiZone);
  if (htfTsiDist === 0) matchPts += 10;
  else if (htfTsiDist === 1) matchPts += 5;

  if (bar.htfTsiRegime === bp.htfTsiRegime) matchPts += 6;

  return r2(matchPts * 0.5 + bp.score * 0.5);
}

function snapToMtfSlot(tf: CandleTf, snap: OscSnapshot | null): MtfTfSlot {
  if (!snap || !Number.isFinite(snap.wt1)) {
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
    tsiSpreadNarrowing: false,
    available: true,
  };
}

/**
 * Evaluates a symbol strictly on its latest candle (lastBar) for Backtest Explorer / Live Alerts:
 * - Fresh 1..3b WT cross from <= -15 (Bull) or >= +15 (Bear)
 * - HARD BLOCKS Bull if 1D WT > +35 OR 1D TSI > +35 OR 1W WT > +35 OR 1W TSI > +35 (and 1M > +35 on 1W)
 * - HARD BLOCKS Bear if 1D WT < -35 OR 1D TSI < -35 OR 1W WT < -35 OR 1W TSI < -35 (and 1M < -35 on 1W)
 * - Builds exact live 1W · 1D · 1H · 5m MTF Stack Strip
 */
export function evaluateLiveExplorerForSymbol(params: {
  symbol: string;
  ctf: ScanTf;
  candlesByTf: Partial<Record<CandleTf, Candle[]>>;
  provenBlueprints: SetupBlueprint[];
}): {
  pick: LiveReversalAlert | null;
  blockedByExhaustion: boolean;
} {
  const { symbol, ctf, candlesByTf, provenBlueprints } = params;
  const ctfCandles = candlesByTf[ctf] ?? [];
  if (ctfCandles.length < 55) return { pick: null, blockedByExhaustion: false };

  const htf1Tf = getMappedHtf1(ctf);
  const htf1Candles = candlesByTf[htf1Tf] ?? [];

  const series = computePureOscillatorSeries({
    ctf,
    ctfCandles,
    htf1Candles,
  });
  if (series.length < 10) return { pick: null, blockedByExhaustion: false };

  const latestBar = series[series.length - 1];
  const direction = evaluatePureReversalTrigger(latestBar);
  if (!direction) return { pick: null, blockedByExhaustion: false };

  // Compute causal higher-TF & latest lower-TF snapshots for 1D/1W +/-35 guard + 1W · 1D · 1H · 5m stack
  const tfRank: Record<CandleTf, number> = { '5m': 1, '60m': 2, '1D': 3, '1W': 4, '1M': 5 };
  const snaps: Partial<Record<CandleTf, OscSnapshot | null>> = {};

  const higherTfs: CandleTf[] = (['60m', '1D', '1W', '1M'] as CandleTf[]).filter(
    (tf) => tfRank[tf] > tfRank[ctf] && (candlesByTf[tf]?.length ?? 0) >= 20
  );
  const trackers = new Map<CandleTf, CausalHtfTracker>();
  for (const tf of higherTfs) {
    trackers.set(tf, new CausalHtfTracker(tf, candlesByTf[tf] ?? []));
  }
  const ctfState = new IncrementalTsiWtState();
  for (let i = 0; i < ctfCandles.length; i++) {
    const bar = ctfCandles[i];
    snaps[ctf] = ctfState.commitBar(bar);
    for (const [tf, tr] of trackers.entries()) {
      snaps[tf] = tr.step(bar);
    }
  }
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

  const s1D = snaps['1D'] ?? null;
  const s1W = snaps['1W'] ?? null;
  const s1M = snaps['1M'] ?? null;

  // STRICT +/-35 EXHAUSTION GUARD ON LATEST CANDLE
  if (direction === 'BULL') {
    if (
      (s1D && Number.isFinite(s1D.wt1) && (s1D.wt1 > 35 || s1D.scaledTsi > 35)) ||
      (s1W && Number.isFinite(s1W.wt1) && (s1W.wt1 > 35 || s1W.scaledTsi > 35)) ||
      (ctf === '1W' && s1M && Number.isFinite(s1M.wt1) && (s1M.wt1 > 35 || s1M.scaledTsi > 35))
    ) {
      return { pick: null, blockedByExhaustion: true };
    }
  } else {
    if (
      (s1D && Number.isFinite(s1D.wt1) && (s1D.wt1 < -35 || s1D.scaledTsi < -35)) ||
      (s1W && Number.isFinite(s1W.wt1) && (s1W.wt1 < -35 || s1W.scaledTsi < -35)) ||
      (ctf === '1W' && s1M && Number.isFinite(s1M.wt1) && (s1M.wt1 < -35 || s1M.scaledTsi < -35))
    ) {
      return { pick: null, blockedByExhaustion: true };
    }
  }

  // Strictly match against proven blueprints (N >= 20 && OOS >= 6)
  const provenPool = provenBlueprints.filter(
    (bp) =>
      bp.direction === direction &&
      bp.totalSamples >= EXPLORER_MIN_SAMPLES &&
      bp.oosSamples >= EXPLORER_MIN_OOS_SAMPLES
  );
  if (provenPool.length === 0) return { pick: null, blockedByExhaustion: false };

  let bestBp: SetupBlueprint | null = null;
  let bestMatch = 0;
  for (const bp of provenPool) {
    const m = scoreExplorerBlueprintMatch(bp, latestBar);
    if (m > bestMatch) {
      bestMatch = m;
      bestBp = bp;
    }
  }
  if (!bestBp) return { pick: null, blockedByExhaustion: false };

  const mtfStack: MtfTfSlot[] = (['1W', '1D', '60m', '5m'] as CandleTf[]).map((tf) =>
    snapToMtfSlot(tf, snaps[tf] ?? null)
  );
  const freshnessBonus = latestBar.ctfWtBars === 1 ? 6 : latestBar.ctfWtBars === 2 ? 3 : 0;
  const liveScore = Math.round(clamp(bestBp.score * 0.75 + bestMatch * 0.25 + freshnessBonus, 0, 100));
  const includeTime = ctf === '5m' || ctf === '60m';

  return {
    blockedByExhaustion: false,
    pick: {
      id: `${symbol}_${ctf}_${direction}_${latestBar.time}`,
      source: 'explorer',
      mtfStack,
      symbol,
      timeframe: ctf,
      direction,
      setupRank: 0,
      setupScore: liveScore,
      setupId: bestBp.id,
      triggerTime: latestBar.time,
      triggerTimeIst: formatIstTimestamp(latestBar.time, includeTime),
      ltp: r2(latestBar.close),
      ctfWt1: latestBar.wt1,
      ctfWt2: latestBar.wt2,
      ctfWtRegime: latestBar.wtRegime,
      ctfWtBars: latestBar.ctfWtBars,
      ctfWtZone: latestBar.ctfWtZone,
      ctfTsi: latestBar.scaledTsi,
      ctfTsiSig: latestBar.scaledTsiSig,
      ctfTsiRegime: latestBar.tsiRegime,
      ctfTsiBars: latestBar.ctfTsiBars,
      ctfTsiZone: latestBar.ctfTsiZone,
      htfWt1: latestBar.htfWt1,
      htfWt2: latestBar.htfWt2,
      htfWtRegime: latestBar.htfWtRegime,
      htfWtBars: latestBar.htfWtBars,
      htfWtSlope: latestBar.htfWtSlope,
      htfWtZone: latestBar.htfWtZone,
      htfTsi: latestBar.htfTsi,
      htfTsiSig: latestBar.htfTsiSig,
      htfTsiRegime: latestBar.htfTsiRegime,
      htfTsiBars: latestBar.htfTsiBars,
      htfTsiSlope: latestBar.htfTsiSlope,
      htfTsiZone: latestBar.htfTsiZone,
      matchedRuleSummary: formatExplorerRuleSummary(bestBp),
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
    },
  };
}

function isSwingTf(tf: ScanTf): boolean {
  return tf === '1D' || tf === '1W';
}

function moveScaleForTf(tf: ScanTf): number {
  switch (tf) {
    case '5m':
      return 1.2;
    case '60m':
      return 2.6;
    case '1D':
      return 6.0;
    case '1W':
      return 12.0;
  }
}

function computeSetupScore(params: {
  tf: ScanTf;
  oosWinRate: number;
  oosAvgMovePct: number;
  oosProfitFactor: number;
  htfCorr: number;
  totalSamples: number;
}): number {
  const winPts = clamp((params.oosWinRate - 32) / 40, 0, 1) * 32;
  const moveScale = moveScaleForTf(params.tf);
  const movePts = clamp((params.oosAvgMovePct + moveScale * 0.15) / (moveScale * 1.15), 0, 1) * 22;
  const pfPts = clamp((params.oosProfitFactor - 0.7) / 2.2, 0, 1) * 20;
  const corrPts = clamp((params.htfCorr + 0.15) / 0.65, 0, 1) * 10;
  const samplePts =
    params.totalSamples >= 20
      ? 13 + clamp((params.totalSamples - 20) / 40, 0, 1) * 3
      : (params.totalSamples / 20) * 10;

  return Math.round(clamp(winPts + movePts + pfPts + corrPts + samplePts, 0, 100));
}

function computeStats(trades: BacktestTrade[]) {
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
  };
}

function buildHeatmap5x5(trades: BacktestTrade[], direction: SignalDirection): HeatmapCell[] {
  const dirTrades = trades.filter((t) => t.direction === direction);
  const map = new Map<string, BacktestTrade[]>();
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
  for (const x of items) {
    counts.set(x, (counts.get(x) ?? 0) + 1);
  }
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

function buildTop20Blueprints(
  trades: BacktestTrade[],
  direction: SignalDirection,
  config: BacktestConfig
): { proven: SetupBlueprint[]; rulesTested: number } {
  const dirTrades = trades.filter((t) => t.direction === direction);
  if (dirTrades.length === 0) return { proven: [], rulesTested: 0 };

  interface GroupBucket {
    signature: string;
    tier: 'FINE' | 'MACRO';
    ctfWtZone: OscZone;
    ctfWtFreshness: FreshnessBucket;
    ctfTsiZone: OscZone;
    ctfTsiRegime: OscRegime;
    ctfTsiFreshness: FreshnessBucket;
    htfWtZone: OscZone;
    htfWtRegime: OscRegime;
    htfWtFreshness: FreshnessBucket;
    htfTsiZone: OscZone;
    htfTsiRegime: OscRegime;
    htfTsiFreshness: FreshnessBucket;
    trades: BacktestTrade[];
  }

  const groups = new Map<string, GroupBucket>();

  const pushGroup = (sig: string, meta: Omit<GroupBucket, 'signature' | 'trades'>, t: BacktestTrade) => {
    const existing = groups.get(sig);
    if (existing) existing.trades.push(t);
    else groups.set(sig, { signature: sig, ...meta, trades: [t] });
  };

  for (const t of dirTrades) {
    const ctfWtF = classifyFreshness(t.ctfWtBars);
    const ctfTsiF = classifyFreshness(t.ctfTsiBars);
    const htfWtF = classifyFreshness(t.htfWtBars);
    const htfTsiF = classifyFreshness(t.htfTsiBars);

    // Fine pure-oscillator group: full 4-way matrix (CTF WT + CTF TSI + HTF WT + HTF TSI zones/regimes/freshness)
    const sigFine = [
      'F',
      t.ctfWtZone,
      ctfWtF,
      t.ctfTsiZone,
      t.ctfTsiRegime,
      t.htfWtZone,
      t.htfWtRegime,
      htfWtF,
      t.htfTsiZone,
      t.htfTsiRegime,
    ].join('|');

    pushGroup(
      sigFine,
      {
        tier: 'FINE',
        ctfWtZone: t.ctfWtZone,
        ctfWtFreshness: ctfWtF,
        ctfTsiZone: t.ctfTsiZone,
        ctfTsiRegime: t.ctfTsiRegime,
        ctfTsiFreshness: ctfTsiF,
        htfWtZone: t.htfWtZone,
        htfWtRegime: t.htfWtRegime,
        htfWtFreshness: htfWtF,
        htfTsiZone: t.htfTsiZone,
        htfTsiRegime: t.htfTsiRegime,
        htfTsiFreshness: htfTsiF,
      },
      t
    );

    // Macro high-sample group (ensures strong N >= 20 setups emerge reliably)
    const sigMacro = [
      'M',
      t.ctfWtZone,
      ctfWtF,
      t.ctfTsiRegime,
      t.htfWtZone,
      t.htfWtRegime,
      t.htfTsiZone,
      t.htfTsiRegime,
    ].join('|');

    pushGroup(
      sigMacro,
      {
        tier: 'MACRO',
        ctfWtZone: t.ctfWtZone,
        ctfWtFreshness: ctfWtF,
        ctfTsiZone: t.ctfTsiZone,
        ctfTsiRegime: t.ctfTsiRegime,
        ctfTsiFreshness: ctfTsiF,
        htfWtZone: t.htfWtZone,
        htfWtRegime: t.htfWtRegime,
        htfWtFreshness: htfWtF,
        htfTsiZone: t.htfTsiZone,
        htfTsiRegime: t.htfTsiRegime,
        htfTsiFreshness: htfTsiF,
      },
      t
    );
  }

  const candidates: { bp: SetupBlueprint; dedupeKey: string }[] = [];

  for (const g of groups.values()) {
    const isTrades = g.trades.filter((t) => t.split === 'IS');
    const oosTrades = g.trades.filter((t) => t.split === 'OOS');
    // STRICT PROVEN RULE GATE: Never rank N < 20 or OOS < 6 flukes
    if (g.trades.length < EXPLORER_MIN_SAMPLES || oosTrades.length < EXPLORER_MIN_OOS_SAMPLES) {
      continue;
    }

    const isSt = computeStats(isTrades);
    const oosSt = computeStats(oosTrades);
    const allSt = computeStats(g.trades);

    const htfVec = g.trades.map((tr) =>
      direction === 'BULL' ? -(tr.htfWt1 + tr.htfTsi) / 2 : (tr.htfWt1 + tr.htfTsi) / 2
    );
    const moveVec = g.trades.map((tr) => tr.netPct);
    const htfCorr = pearsonCorrelation(htfVec, moveVec);

    const score = computeSetupScore({
      tf: config.timeframe,
      oosWinRate: oosSt.winRate,
      oosAvgMovePct: oosSt.avgMovePct,
      oosProfitFactor: oosSt.profitFactor,
      htfCorr,
      totalSamples: g.trades.length,
    });

    const avg = (arr: number[]) => (arr.length ? r2(arr.reduce((a, b) => a + b, 0) / arr.length) : 0);

    const dominantCtfTsiZone = modeValue(
      g.trades.map((t) => t.ctfTsiZone),
      g.ctfTsiZone
    );
    const dominantCtfTsiF = modeValue(
      g.trades.map((t) => classifyFreshness(t.ctfTsiBars)),
      g.ctfTsiFreshness
    );
    const dominantHtfWtF = modeValue(
      g.trades.map((t) => classifyFreshness(t.htfWtBars)),
      g.htfWtFreshness
    );
    const dominantHtfTsiF = modeValue(
      g.trades.map((t) => classifyFreshness(t.htfTsiBars)),
      g.htfTsiFreshness
    );

    const dedupeKey = `${g.ctfWtZone}|${g.ctfWtFreshness}|${g.ctfTsiRegime}|${g.htfWtZone}|${g.htfWtRegime}|${g.htfTsiZone}|${g.htfTsiRegime}`;

    candidates.push({
      dedupeKey,
      bp: {
        id: `${direction.toLowerCase()}_${crypto.createHash('md5').update(g.signature).digest('hex').slice(0, 8)}`,
        rank: 0,
        score,
        direction,
        timeframe: config.timeframe,
        watchlist: config.watchlist,
        ctfWtZone: g.ctfWtZone,
        ctfWtFreshness: g.ctfWtFreshness,
        ctfTsiZone: dominantCtfTsiZone,
        ctfTsiRegime: g.ctfTsiRegime,
        ctfTsiFreshness: dominantCtfTsiF,
        htfWtZone: g.htfWtZone,
        htfWtRegime: g.htfWtRegime,
        htfWtFreshness: g.tier === 'FINE' ? g.htfWtFreshness : dominantHtfWtF,
        htfTsiZone: g.htfTsiZone,
        htfTsiRegime: g.htfTsiRegime,
        htfTsiFreshness: dominantHtfTsiF,
        avgCtfWt: avg(g.trades.map((t) => t.ctfWt1)),
        avgCtfWtBars: Math.max(1, Math.round(avg(g.trades.map((t) => t.ctfWtBars)))),
        avgCtfTsi: avg(g.trades.map((t) => t.ctfTsi)),
        avgHtfWt: avg(g.trades.map((t) => t.htfWt1)),
        avgHtfWtBars: Math.max(1, Math.round(avg(g.trades.map((t) => t.htfWtBars)))),
        avgHtfTsi: avg(g.trades.map((t) => t.htfTsi)),
        avgHtfTsiBars: Math.max(1, Math.round(avg(g.trades.map((t) => t.htfTsiBars)))),
        totalSamples: g.trades.length,
        isSamples: isTrades.length,
        oosSamples: oosTrades.length,
        meetsMinSamples: true,
        oosWinRate: oosSt.winRate,
        oosProfitFactor: oosSt.profitFactor,
        oosExpectancyR: oosSt.expectancyR,
        oosAvgMovePct: oosSt.avgMovePct,
        oosAvgMfePct: oosSt.avgMfePct,
        oosAvgMaePct: oosSt.avgMaePct,
        isWinRate: isSt.winRate,
        avgRet6Pct: allSt.avgRet6,
        avgRet12Pct: allSt.avgRet12,
        avgRet24Pct: allSt.avgRet24,
        htfPositionCorr: htfCorr,
        sampleSymbols: [],
      },
    });
  }

  candidates.sort((a, b) => {
    if (b.bp.score !== a.bp.score) return b.bp.score - a.bp.score;
    if (b.bp.oosWinRate !== a.bp.oosWinRate) return b.bp.oosWinRate - a.bp.oosWinRate;
    return b.bp.totalSamples - a.bp.totalSamples;
  });

  const selected: SetupBlueprint[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    if (selected.length >= 20) break;
    if (seen.has(c.dedupeKey)) continue;
    seen.add(c.dedupeKey);
    selected.push({ ...c.bp, rank: selected.length + 1 });
  }
  return { proven: selected, rulesTested: groups.size };
}

function simulateSymbol(
  symbol: string,
  config: BacktestConfig,
  ctfCandles: Candle[],
  htf1Candles: Candle[]
): { trades: BacktestTrade[]; barsScanned: number } {
  const minBars = 55;
  if (ctfCandles.length < minBars) return { trades: [], barsScanned: 0 };

  const cutoffSec = Math.floor(Date.now() / 1000) - config.lookbackDays * 86400;
  const series = computePureOscillatorSeries({
    ctf: config.timeframe,
    ctfCandles,
    htf1Candles,
  });
  if (series.length < 15) return { trades: [], barsScanned: 0 };

  const atrPctArr = computeAtr14Pct(ctfCandles);
  const idxByTime = new Map<number, number>();
  for (let i = 0; i < ctfCandles.length; i++) {
    idxByTime.set(ctfCandles[i].time, i);
  }

  const swing = isSwingTf(config.timeframe);
  const includeTime = !swing;
  const costFrac = Math.max(0, config.costBps) / 10000;
  const holdBars = swing ? 10 : 12;
  const maxScanHorizon = swing ? 20 : 24;

  const trades: BacktestTrade[] = [];
  let barsScanned = 0;

  // Strict 1-event-per-cross-cycle deduplication per direction
  let bullCycleLocked = false;
  let bearCycleLocked = false;
  let lastBullIdx = -999;
  let lastBearIdx = -999;

  for (let b = 0; b < series.length; b++) {
    const ind: TsiWtBar = series[b];
    const cIdx = idxByTime.get(ind.time);
    if (cIdx == null || cIdx < 14 || cIdx >= ctfCandles.length - 4) continue;

    // Unlock cycle only once BOTH oscillators leave the prior reversal cross regime
    if (bullCycleLocked && ind.wtRegime !== 'BULL' && ind.tsiRegime !== 'BULL') {
      bullCycleLocked = false;
    }
    if (bearCycleLocked && ind.wtRegime !== 'BEAR' && ind.tsiRegime !== 'BEAR') {
      bearCycleLocked = false;
    }

    if (ind.time < cutoffSec) continue;
    barsScanned++;

    const direction = evaluatePureReversalTrigger(ind);
    if (!direction) continue;

    if (direction === 'BULL') {
      if (bullCycleLocked || cIdx - lastBullIdx < 6) continue;
      bullCycleLocked = true;
      lastBullIdx = cIdx;
    } else {
      if (bearCycleLocked || cIdx - lastBearIdx < 6) continue;
      bearCycleLocked = true;
      lastBearIdx = cIdx;
    }

    const entryIdx = config.entryMode === 'next_open' ? cIdx + 1 : cIdx;
    const entryBar = ctfCandles[entryIdx];
    const entryPrice = config.entryMode === 'next_open' ? entryBar.open : entryBar.close;
    if (!Number.isFinite(entryPrice) || entryPrice <= 0) continue;

    const maxRiskCap = swing ? 8.0 : 2.2;
    const minRiskFloor = swing ? 1.2 : 0.35;
    const riskPct = clamp(atrPctArr[cIdx] * 1.25, minRiskFloor, maxRiskCap);

    const stopPrice =
      direction === 'BULL' ? entryPrice * (1 - riskPct / 100) : entryPrice * (1 + riskPct / 100);
    const targetPrice =
      direction === 'BULL'
        ? entryPrice * (1 + (riskPct * 2.4) / 100)
        : entryPrice * (1 - (riskPct * 2.4) / 100);

    const entryDay = getIstDateKey(entryBar.time);
    const maxExitIdx = Math.min(ctfCandles.length - 1, entryIdx + maxScanHorizon);

    let mfePct = 0;
    let maePct = 0;
    let exitIdx = Math.min(ctfCandles.length - 1, entryIdx + holdBars);
    let exitPrice = ctfCandles[exitIdx].close;
    let exited = false;

    for (let k = entryIdx; k <= maxExitIdx; k++) {
      const ck = ctfCandles[k];
      const sameDay = getIstDateKey(ck.time) === entryDay;

      const favPct =
        direction === 'BULL'
          ? ((ck.high - entryPrice) / entryPrice) * 100
          : ((entryPrice - ck.low) / entryPrice) * 100;
      const advPct =
        direction === 'BULL'
          ? ((entryPrice - ck.low) / entryPrice) * 100
          : ((ck.high - entryPrice) / entryPrice) * 100;

      if (k <= entryIdx + holdBars) {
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
          } else if (!swing && config.timeframe !== '60m' && !sameDay) {
            exitIdx = Math.max(entryIdx, k - 1);
            exitPrice = ctfCandles[exitIdx].close;
            exited = true;
          } else if (k === entryIdx + holdBars) {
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
          } else if (!swing && config.timeframe !== '60m' && !sameDay) {
            exitIdx = Math.max(entryIdx, k - 1);
            exitPrice = ctfCandles[exitIdx].close;
            exited = true;
          } else if (k === entryIdx + holdBars) {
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

    const calcHorizon = (offset: number) => {
      const hi = Math.min(ctfCandles.length - 1, entryIdx + offset);
      const px = ctfCandles[hi].close;
      const raw =
        direction === 'BULL'
          ? ((px - entryPrice) / entryPrice) * 100
          : ((entryPrice - px) / entryPrice) * 100;
      return r2(raw - costFrac * 100);
    };

    trades.push({
      id: `${symbol}_${ind.time}_${direction}`,
      symbol,
      timeframe: config.timeframe,
      direction,
      setupId: '',
      setupScore: 0,
      split: 'IS',
      signalTime: ind.time,
      signalTimeIst: formatIstTimestamp(ind.time, includeTime),
      entryTime: entryBar.time,
      entryPrice: r2(entryPrice),
      exitTime: ctfCandles[exitIdx].time,
      exitPrice: r2(exitPrice),
      netPct: r2(netPct),
      rMultiple: r2(rMultiple),
      mfePct: r2(mfePct),
      maePct: r2(maePct),
      ret6Pct: calcHorizon(6),
      ret12Pct: calcHorizon(12),
      ret24Pct: calcHorizon(24),
      ctfWt1: ind.wt1,
      ctfWt2: ind.wt2,
      ctfWtRegime: ind.wtRegime,
      ctfWtBars: ind.ctfWtBars,
      ctfWtZone: ind.ctfWtZone,
      ctfTsi: ind.scaledTsi,
      ctfTsiRegime: ind.tsiRegime,
      ctfTsiBars: ind.ctfTsiBars,
      ctfTsiZone: ind.ctfTsiZone,
      htfWt1: ind.htfWt1,
      htfWtRegime: ind.htfWtRegime,
      htfWtBars: ind.htfWtBars,
      htfWtZone: ind.htfWtZone,
      htfTsi: ind.htfTsi,
      htfTsiRegime: ind.htfTsiRegime,
      htfTsiBars: ind.htfTsiBars,
      htfTsiZone: ind.htfTsiZone,
    });
  }

  return { trades, barsScanned };
}

let progressState: BacktestProgress = {
  running: false,
  runId: null,
  watchlist: 'fno',
  timeframe: '5m',
  totalSymbols: 0,
  processedSymbols: 0,
  currentSymbol: null,
  tradesFound: 0,
  stage: 'idle',
  message: 'Ready to run pure reversal correlation scan',
  startedAt: null,
  finishedAt: null,
};

let latestResultCache: BacktestRunResult | null = null;
let activeBacktestRunId: string | null = null;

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

export function startReversalBacktestAsync(config: BacktestConfig): BacktestProgress {
  const runId = `bt_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
  activeBacktestRunId = runId;
  const allWatchlistSyms = config.watchlist === 'all' ? [] : getWatchlistSymbols(config.watchlist);
  const estTotal =
    config.maxSymbols && config.maxSymbols > 0
      ? Math.min(allWatchlistSyms.length || config.maxSymbols, config.maxSymbols)
      : allWatchlistSyms.length;

  progressState = {
    running: true,
    runId,
    watchlist: config.watchlist,
    timeframe: config.timeframe,
    totalSymbols: estTotal,
    processedSymbols: 0,
    currentSymbol: null,
    tradesFound: 0,
    stage: 'fetching_candles',
    message: `Preparing ${estTotal || '...'} symbols for ${config.timeframe} reversal scan...`,
    startedAt: new Date().toISOString(),
    finishedAt: null,
  };

  setImmediate(() => {
    executeReversalBacktest(config, runId).catch(() => {
      // progressState captures error cleanly when active
    });
  });

  return { ...progressState };
}

export async function runReversalBacktest(config: BacktestConfig): Promise<BacktestRunResult> {
  const runId = `bt_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
  activeBacktestRunId = runId;
  return executeReversalBacktest(config, runId);
}

async function executeReversalBacktest(
  config: BacktestConfig,
  runId: string
): Promise<BacktestRunResult> {
  const providerUsed = getActiveDataProvider().id;

  if (config.watchlist === 'all') {
    await ensureAllNseSymbols();
    if (activeBacktestRunId !== runId) {
      throw new Error('Superseded by newer backtest run');
    }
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
    message: `Loading SQLite warehouse & fetching ${config.timeframe} history for ${symbols.length} symbols...`,
    startedAt: progressState.runId === runId ? progressState.startedAt : new Date().toISOString(),
    finishedAt: null,
  };

  try {
    const reqTfSet = new Set<CandleTf>([...getRequiredTfsForCtf(config.timeframe), '1D', '1W']);
    const reqTfs = Array.from(reqTfSet);
    const htf1Tf = getMappedHtf1(config.timeframe);
    const minCtfBars = 60;

    const allTrades: BacktestTrade[] = [];
    let totalBarsScanned = 0;
    let symbolsEvaluated = 0;

    let cursor = 0;
    const workerCount = Math.min(4, Math.max(1, symbols.length));

    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < symbols.length) {
        if (activeBacktestRunId !== runId) return;
        const symIdx = cursor++;
        const sym = symbols[symIdx];
        if (symIdx > 0 && symIdx % 6 === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (activeBacktestRunId !== runId) return;
        }
        progressState.currentSymbol = sym;
        try {
          for (const tf of reqTfs) {
            const minNeeded =
              tf === '1M'
                ? 36
                : tf === '1W'
                  ? 60
                  : tf === '1D'
                    ? 160
                    : tf === '60m'
                      ? 1200
                      : 1800;
            const stored = getProviderStoredCandles(sym, tf);
            if (stored.length < minNeeded) {
              await fetchAndPersistCandles(sym, tf, false).catch(() => null);
              if (activeBacktestRunId !== runId) return;
            }
          }

          const ctfCandles = getProviderStoredCandles(sym, config.timeframe);
          const htf1Candles = getProviderStoredCandles(sym, htf1Tf);

          if (ctfCandles.length >= minCtfBars) {
            progressState.stage = 'simulating';
            progressState.message = `Correlating pure WT/TSI reversals on ${sym} (${progressState.processedSymbols + 1}/${symbols.length})...`;
            const sim = simulateSymbol(sym, config, ctfCandles, htf1Candles);
            totalBarsScanned += sim.barsScanned;
            if (sim.trades.length > 0) {
              allTrades.push(...sim.trades);
              progressState.tradesFound = allTrades.length;
            }
            symbolsEvaluated++;
          }
        } catch {
          // continue on symbol error
        } finally {
          if (activeBacktestRunId === runId) {
            progressState.processedSymbols++;
          }
        }
      }
    });

    await Promise.all(workers);
    if (activeBacktestRunId !== runId) {
      throw new Error('Superseded by newer backtest run');
    }

    progressState.stage = 'ranking';
    progressState.message = 'Scoring 70% IS / 30% OOS walk-forward setups and 5×5 HTF heatmap...';

    allTrades.sort((a, b) => a.signalTime - b.signalTime);
    const splitIdx = Math.floor(allTrades.length * 0.7);
    const isSplitCutoffTime =
      allTrades.length > 0 ? allTrades[Math.min(splitIdx, allTrades.length - 1)].signalTime : 0;

    for (let i = 0; i < allTrades.length; i++) {
      allTrades[i].split = i <= splitIdx ? 'IS' : 'OOS';
    }

    const bullDiscovered = buildTop20Blueprints(allTrades, 'BULL', config);
    const bearDiscovered = buildTop20Blueprints(allTrades, 'BEAR', config);
    const top20Bull = bullDiscovered.proven;
    const top20Bear = bearDiscovered.proven;
    const allProvenBlueprints = [...top20Bull, ...top20Bear];
    const rulesTested = bullDiscovered.rulesTested + bearDiscovered.rulesTested;

    const heatmapBull = buildHeatmap5x5(allTrades, 'BULL');
    const heatmapBear = buildHeatmap5x5(allTrades, 'BEAR');

    const overallSt = computeStats(allTrades);
    const bullSt = computeStats(allTrades.filter((t) => t.direction === 'BULL'));
    const bearSt = computeStats(allTrades.filter((t) => t.direction === 'BEAR'));
    const oosSt = computeStats(allTrades.filter((t) => t.split === 'OOS'));

    const bestBullRuleWinRate =
      top20Bull.length > 0 ? Math.max(...top20Bull.map((b) => b.oosWinRate)) : 0;
    const bestBearRuleWinRate =
      top20Bear.length > 0 ? Math.max(...top20Bear.map((b) => b.oosWinRate)) : 0;

    const htfVec = allTrades.map((t) =>
      t.direction === 'BULL' ? -(t.htfWt1 + t.htfTsi) / 2 : (t.htfWt1 + t.htfTsi) / 2
    );
    const retVec = allTrades.map((t) => t.netPct);
    const htfTsiWtCorrelation = pearsonCorrelation(htfVec, retVec);

    // Attach matched setupId & 0-100 score onto trades
    const bpMap = new Map<string, SetupBlueprint>();
    for (const bp of allProvenBlueprints) {
      const k = `${bp.direction}|${bp.ctfWtZone}|${bp.htfWtZone}|${bp.htfTsiZone}`;
      if (!bpMap.has(k)) bpMap.set(k, bp);
    }

    // STRICT LATEST-BAR EVALUATION FOR ACTIONABLE TOP 20 LIVE STOCK PICKS (CURRENT / NEXT SESSION)
    progressState.message = `Evaluating latest candles across ${symbols.length} symbols against ${allProvenBlueprints.length} proven rules...`;
    const liveBullCandidates: LiveReversalAlert[] = [];
    const liveBearCandidates: LiveReversalAlert[] = [];
    let liveExhaustionBlockedCount = 0;

    for (let sIdx = 0; sIdx < symbols.length; sIdx++) {
      if (activeBacktestRunId !== runId) {
        throw new Error('Superseded by newer backtest run');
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
      const evalRes = evaluateLiveExplorerForSymbol({
        symbol: sym,
        ctf: config.timeframe,
        candlesByTf,
        provenBlueprints: allProvenBlueprints,
      });
      if (evalRes.blockedByExhaustion) {
        liveExhaustionBlockedCount++;
        continue;
      }
      if (!evalRes.pick) continue;
      if (evalRes.pick.direction === 'BULL') liveBullCandidates.push(evalRes.pick);
      else liveBearCandidates.push(evalRes.pick);
    }

    const rankLivePicks = (list: LiveReversalAlert[]) =>
      list
        .sort((a, b) => {
          if (b.setupScore !== a.setupScore) return b.setupScore - a.setupScore;
          if (b.proof.oosWinRate !== a.proof.oosWinRate) return b.proof.oosWinRate - a.proof.oosWinRate;
          return a.ctfWtBars - b.ctfWtBars;
        })
        .slice(0, 20)
        .map((item, idx) => ({ ...item, setupRank: idx + 1 }));

    const liveTop20Bull = rankLivePicks(liveBullCandidates);
    const liveTop20Bear = rankLivePicks(liveBearCandidates);
    const liveScannedAt = new Date().toISOString();

    const equityCurve: EquityPoint[] = [];
    let cumEq = 0;
    let oosEq = 0;
    const step = Math.max(1, Math.floor(allTrades.length / 220));
    for (let i = 0; i < allTrades.length; i++) {
      const tr = allTrades[i];
      const matched = bpMap.get(`${tr.direction}|${tr.ctfWtZone}|${tr.htfWtZone}|${tr.htfTsiZone}`);
      if (matched) {
        tr.setupId = matched.id;
        tr.setupScore = matched.score;
      }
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

    const result: BacktestRunResult = {
      runId,
      config,
      createdAt: liveScannedAt,
      providerUsed,
      symbolsEvaluated,
      totalBarsScanned,
      totalQualifiedTrades: allTrades.length,
      isSplitCutoffTime,
      isSplitCutoffIst: formatIstTimestamp(isSplitCutoffTime, !isSwingTf(config.timeframe)),
      summary: {
        overallWinRate: overallSt.winRate,
        overallProfitFactor: overallSt.profitFactor,
        overallExpectancyR: overallSt.expectancyR,
        bullWinRate: bullSt.winRate,
        bearWinRate: bearSt.winRate,
        oosWinRate: oosSt.winRate,
        oosProfitFactor: oosSt.profitFactor,
        oosAvgMovePct: oosSt.avgMovePct,
        htfTsiWtCorrelation,
        minSampleThreshold: 20,
        rulesTested,
        provenRulesCount: allProvenBlueprints.length,
        bestBullRuleWinRate: r2(bestBullRuleWinRate),
        bestBearRuleWinRate: r2(bestBearRuleWinRate),
      },
      top20Bull,
      top20Bear,
      liveTop20Bull,
      liveTop20Bear,
      liveScannedAt,
      liveExhaustionBlockedCount,
      heatmapBull,
      heatmapBear,
      equityCurve,
      trades: allTrades.slice(-400).reverse(),
    };

    if (activeBacktestRunId !== runId) {
      throw new Error('Superseded by newer backtest run');
    }

    saveBacktestRun(result);
    latestResultCache = result;

    progressState = {
      ...progressState,
      running: false,
      stage: 'completed',
      currentSymbol: null,
      message: `Completed: ${allProvenBlueprints.length} proven rules (N>=20) · ${liveTop20Bull.length} Live Bull & ${liveTop20Bear.length} Live Bear picks on latest candle`,
      finishedAt: new Date().toISOString(),
    };

    return result;
  } catch (err) {
    if (activeBacktestRunId === runId) {
      const msg = err instanceof Error ? err.message : String(err);
      progressState = {
        ...progressState,
        running: false,
        stage: 'error',
        currentSymbol: null,
        message: `Backtest error: ${msg}`,
        finishedAt: new Date().toISOString(),
      };
    }
    throw err;
  }
}
