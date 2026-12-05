import type {
  LiveAlertsPayload,
  LiveReversalAlert,
  ScanTf,
  SetupBlueprint,
  SignalDirection,
  SignalLabel,
  SmcBarFlags,
  TsiWtBar,
  WatchlistKey,
} from '../../src/types/lab.ts';
import {
  fetchAndPersistCandles,
  getActiveBroker,
  getRequiredTfsForCtf,
} from '../brokers/brokerManager.ts';
import {
  ensureAllNseSymbols,
  formatIstTimestamp,
  getWatchlistSymbols,
} from '../brokers/nseSession.ts';
import { evaluateLayaReversal } from '../indicators/layaReversalEngine.ts';
import { computeSmcTimeline } from '../indicators/smcEngine.ts';
import {
  classifyWtBucket,
  computeTsiWaveTrendSeries,
  getMappedHtfs,
  WT_BUCKETS,
} from '../indicators/tsiWaveTrendEngine.ts';
import {
  getPersistedBlueprints,
  getStoredCandles,
} from '../storage/candleStore.ts';

const BULL_SIGNALS = new Set<SignalLabel>([
  'B', '2XB', '4XB', '$2XB', '$4XB', 'HB', '$HB', 'H2XB',
  'SYNC_BULL', '+B2', '+B3', 'H-UP', 'TB', 'BB', 'POI_BULL', 'PXT_BULL', 'X_TSI_UP',
]);

const BEAR_SIGNALS = new Set<SignalLabel>([
  'S', '2XS', '4XS', '$2XS', '$4XS', 'HS', '$HS', 'H2XS',
  'SYNC_BEAR', '+S2', '+S3', 'H-DN', 'TS', 'SS', 'POI_BEAR', 'PXT_BEAR', 'X_TSI_DN',
]);

function r2(v: number): number {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

function bucketDistance(a: string, b: string): number {
  const ia = WT_BUCKETS.indexOf(a as (typeof WT_BUCKETS)[number]);
  const ib = WT_BUCKETS.indexOf(b as (typeof WT_BUCKETS)[number]);
  if (ia < 0 || ib < 0) return 3;
  return Math.abs(ia - ib);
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

function scoreBlueprintMatch(
  bp: SetupBlueprint,
  bar: TsiWtBar,
  direction: SignalDirection,
  smcTags: string[]
): number {
  let score = 0;
  if (bar.signals.includes(bp.trigger)) {
    score += 45;
  } else {
    return 0; // Must match the exact Pine Script trigger
  }

  const ctfBucket = classifyWtBucket(bar.wt1);
  const htfBucket = classifyWtBucket(bar.htfWt1);
  const ctfDist = bucketDistance(ctfBucket, bp.ctfWtBucket);
  if (ctfDist === 0) score += 22;
  else if (ctfDist === 1) score += 12;
  else return 0;

  const htfDist = bucketDistance(htfBucket, bp.htfWtBucket);
  if (htfDist === 0) score += 16;
  else if (htfDist === 1) score += 9;
  else if (htfDist === 2) score += 3;

  const htfTsiAligned = direction === 'BULL' ? bar.htfTsiBull : bar.htfTsiBear;
  if (htfTsiAligned === bp.htfTsiAligned) score += 12;

  if (bp.smcConfluence !== 'Any SMC' && bp.smcConfluence !== 'No SMC Filter') {
    const smcMatched = smcTags.some((t) => bp.smcConfluence.toLowerCase().includes(t.toLowerCase().split(' ')[0]));
    if (smcMatched) score += 10;
  }

  // Slight preference for higher-ranked OOS blueprints
  score += Math.max(0, (21 - bp.rank) * 0.4);
  return r2(score);
}

// Cache live scan snapshots per watchlist+tfKey
const liveCache = new Map<string, { payload: LiveAlertsPayload; scannedAt: number }>();
const activeScans = new Set<string>();

export async function scanLiveReversalAlerts(params: {
  watchlist: WatchlistKey;
  timeframes: ScanTf[];
  forceRefresh?: boolean;
  maxSymbols?: number;
}): Promise<LiveAlertsPayload> {
  const tfs: ScanTf[] = params.timeframes.length ? params.timeframes : ['5m', '15m'];
  const cacheKey = `${params.watchlist}|${tfs.join(',')}`;

  const cached = liveCache.get(cacheKey);
  if (!params.forceRefresh && cached && Date.now() - cached.scannedAt < 90 * 1000) {
    return cached.payload;
  }

  if (params.watchlist === 'all') {
    await ensureAllNseSymbols();
  }

  const allSymbols = getWatchlistSymbols(params.watchlist);
  const scanLimit = params.maxSymbols && params.maxSymbols > 0 ? params.maxSymbols : Math.min(allSymbols.length, 60);
  const symbols = allSymbols.slice(0, scanLimit);

  // Load persisted Top 20 Bull & Top 20 Bear blueprints per timeframe
  const blueprintsByTf = new Map<ScanTf, { bull: SetupBlueprint[]; bear: SetupBlueprint[] }>();
  let blueprintSourceRunId: string | null = null;

  for (const tf of tfs) {
    const res = getPersistedBlueprints(tf);
    if (res.runId && !blueprintSourceRunId) blueprintSourceRunId = res.runId;
    blueprintsByTf.set(tf, {
      bull: res.blueprints.filter((b) => b.direction === 'BULL'),
      bear: res.blueprints.filter((b) => b.direction === 'BEAR'),
    });
  }

  // If no blueprints exist for a requested tf, fall back to any persisted blueprints across all TFs
  const fallbackAll = getPersistedBlueprints();
  if (!blueprintSourceRunId) blueprintSourceRunId = fallbackAll.runId;
  const fallbackBull = fallbackAll.blueprints.filter((b) => b.direction === 'BULL');
  const fallbackBear = fallbackAll.blueprints.filter((b) => b.direction === 'BEAR');

  const broker = getActiveBroker();
  activeScans.add(cacheKey);

  const bullAlerts: LiveReversalAlert[] = [];
  const bearAlerts: LiveReversalAlert[] = [];
  let scannedSymbols = 0;

  try {
    let cursor = 0;
    const workers = Array.from({ length: Math.min(4, Math.max(1, symbols.length)) }, async () => {
      while (cursor < symbols.length) {
        const sym = symbols[cursor++];
        try {
          for (const tf of tfs) {
            const reqTfs = getRequiredTfsForCtf(tf);
            const { htf1, hhtf } = getMappedHtfs(tf);

            for (const rtf of reqTfs) {
              const existing = getStoredCandles(sym, rtf);
              if (params.forceRefresh || existing.length < 70) {
                await fetchAndPersistCandles(sym, rtf, Boolean(params.forceRefresh)).catch(() => null);
              }
            }

            const ctfCandles = getStoredCandles(sym, tf);
            if (ctfCandles.length < 60) continue;

            const htf1Candles = getStoredCandles(sym, htf1);
            const hhtfCandles = getStoredCandles(sym, hhtf);
            const candles5m = tf === '1m' ? getStoredCandles(sym, '5m') : [];
            const candles15m = tf === '1m' || tf === '5m' ? getStoredCandles(sym, '15m') : [];

            const series = computeTsiWaveTrendSeries({
              ctf: tf,
              ctfCandles,
              htf1Candles,
              hhtfCandles,
              candles5m,
              candles15m,
            });
            if (series.length < 15) continue;

            const smcMap = computeSmcTimeline(ctfCandles, 2);
            const latestCandle = ctfCandles[ctfCandles.length - 1];

            // Inspect the most recent 6 bars for fresh live reversal triggers
            const windowStart = Math.max(10, series.length - 6);
            const tfBps = blueprintsByTf.get(tf);
            const bullBps = tfBps && tfBps.bull.length > 0 ? tfBps.bull : fallbackBull;
            const bearBps = tfBps && tfBps.bear.length > 0 ? tfBps.bear : fallbackBear;

            let bestBull: LiveReversalAlert | null = null;
            let bestBear: LiveReversalAlert | null = null;

            for (let sIdx = series.length - 1; sIdx >= windowStart; sIdx--) {
              const bar = series[sIdx];
              if (bar.signals.length === 0) continue;

              const barsAgo = series.length - 1 - sIdx;
              const cIdx = ctfCandles.findIndex((c) => c.time === bar.time);
              if (cIdx < 8) continue;

              const priorMovePct =
                ctfCandles[cIdx - 8].close > 0
                  ? ((ctfCandles[cIdx].close - ctfCandles[cIdx - 8].close) / ctfCandles[cIdx - 8].close) * 100
                  : 0;

              const smc = smcMap.get(bar.time) ?? null;

              for (const direction of ['BULL', 'BEAR'] as SignalDirection[]) {
                const isBull = direction === 'BULL';
                const dirSignals = bar.signals.filter((s) => (isBull ? BULL_SIGNALS.has(s) : BEAR_SIGNALS.has(s)));
                if (dirSignals.length === 0) continue;

                // Reversal qualifier check
                let reversalQualifier = '';
                if (isBull) {
                  if (smc?.pdlSweep) reversalQualifier = 'PDL Liquidity Sweep';
                  else if (smc?.orLoSweep) reversalQualifier = 'OR-Low Sweep';
                  else if (priorMovePct <= -0.25) reversalQualifier = `Prior Drop ${r2(priorMovePct)}%`;
                  else if (bar.wt1 <= -25) reversalQualifier = `Deep Oversold WT ${bar.wt1}`;
                  else continue;
                } else {
                  if (smc?.pdhSweep) reversalQualifier = 'PDH Liquidity Sweep';
                  else if (smc?.orHiSweep) reversalQualifier = 'OR-High Sweep';
                  else if (priorMovePct >= 0.25) reversalQualifier = `Prior Rally +${r2(priorMovePct)}%`;
                  else if (bar.wt1 >= 25) reversalQualifier = `Deep Overbought WT ${bar.wt1}`;
                  else continue;
                }

                const smcTags = getDirectionalSmcTags(direction, smc);
                const candidates = isBull ? bullBps : bearBps;

                // Find best matching backtested blueprint (#1..#20)
                let matchedBp: SetupBlueprint | null = null;
                let bestScore = 0;

                for (const bp of candidates) {
                  const sc = scoreBlueprintMatch(bp, bar, direction, smcTags);
                  if (sc > bestScore) {
                    bestScore = sc;
                    matchedBp = bp;
                  }
                }

                // If no persisted backtest run exists yet, build a clean unranked live match on primary Pine reversal signals
                const fallbackSig = dirSignals[0];
                const proof = matchedBp
                  ? {
                      oosWinRate: matchedBp.oosWinRate,
                      oosProfitFactor: matchedBp.oosProfitFactor,
                      oosExpectancyR: matchedBp.oosExpectancyR,
                      oosAvgMovePct: matchedBp.oosAvgMovePct,
                      oosAvgMfePct: matchedBp.oosAvgMfePct,
                      oosAvgMaePct: matchedBp.oosAvgMaePct,
                      totalSamples: matchedBp.totalSamples,
                      oosSamples: matchedBp.oosSamples,
                      meetsMinSamples: matchedBp.meetsMinSamples,
                    }
                  : {
                      oosWinRate: 0,
                      oosProfitFactor: 0,
                      oosExpectancyR: 0,
                      oosAvgMovePct: 0,
                      oosAvgMfePct: 0,
                      oosAvgMaePct: 0,
                      totalSamples: 0,
                      oosSamples: 0,
                      meetsMinSamples: false,
                    };

                if (candidates.length > 0 && !matchedBp) {
                  // Only surface live signals that genuinely match one of the Top 20 backtested blueprints when blueprints exist
                  continue;
                }

                const laya = evaluateLayaReversal({
                  direction,
                  bar,
                  smc,
                  priorMovePct,
                  barsAgo,
                  oosWinRate: proof.oosWinRate || 55,
                  oosProfitFactor: proof.oosProfitFactor || 1.35,
                });

                const alert: LiveReversalAlert = {
                  id: `${sym}_${tf}_${direction}_${bar.time}_${matchedBp?.trigger ?? fallbackSig}`,
                  symbol: sym,
                  timeframe: tf,
                  direction,
                  setupRank: matchedBp?.rank ?? 0,
                  setupId: matchedBp?.id ?? 'unranked',
                  setupName:
                    matchedBp?.name ??
                    `${fallbackSig} · CTF WT [${classifyWtBucket(bar.wt1)}] · HTF WT [${classifyWtBucket(bar.htfWt1)}]`,
                  trigger: matchedBp?.trigger ?? fallbackSig,
                  triggerTime: bar.time,
                  triggerTimeIst: formatIstTimestamp(bar.time, true),
                  barsAgo,
                  ltp: r2(latestCandle.close),
                  priorMovePct: r2(priorMovePct),
                  reversalQualifier,
                  ctfWt1: bar.wt1,
                  ctfWt2: bar.wt2,
                  ctfWtBucket: classifyWtBucket(bar.wt1),
                  htfWt1: bar.htfWt1,
                  htfWt2: bar.htfWt2,
                  htfWtBucket: classifyWtBucket(bar.htfWt1),
                  htfActiveState: bar.htfActiveState,
                  hhtfBull: bar.hhtfBull,
                  ctfTsi: bar.scaledTsi,
                  htfTsi: bar.htfScaledTsi,
                  htfTsiSig: bar.htfScaledTsiSig,
                  htfTsiBucket: classifyWtBucket(bar.htfScaledTsi),
                  extraTsi5m: bar.extraTsi5m,
                  extraTsi15m: bar.extraTsi15m,
                  smcTags,
                  vwap: smc?.vwap ?? null,
                  proof,
                  laya,
                  matchScore: matchedBp ? bestScore : r2(50 - barsAgo * 5 + smcTags.length * 6),
                };

                if (isBull) {
                  if (!bestBull || alert.matchScore > bestBull.matchScore) bestBull = alert;
                } else {
                  if (!bestBear || alert.matchScore > bestBear.matchScore) bestBear = alert;
                }
              }
            }

            if (bestBull) bullAlerts.push(bestBull);
            if (bestBear) bearAlerts.push(bestBear);
          }
        } catch {
          // continue scanning
        } finally {
          scannedSymbols++;
        }
      }
    });

    await Promise.all(workers);

    const sortAlerts = (list: LiveReversalAlert[]) =>
      list
        .sort((a, b) => {
          // Non-abstained high-conviction alerts first, then freshest bar, then blueprint rank & match score
          if (a.laya.abstained !== b.laya.abstained) return a.laya.abstained ? 1 : -1;
          if (a.barsAgo !== b.barsAgo) return a.barsAgo - b.barsAgo;
          if (a.setupRank > 0 && b.setupRank > 0 && a.setupRank !== b.setupRank) {
            return a.setupRank - b.setupRank;
          }
          return b.matchScore - a.matchScore;
        })
        .slice(0, 20);

    const payload: LiveAlertsPayload = {
      watchlist: params.watchlist,
      timeframes: tfs,
      brokerUsed: broker.id,
      updatedAt: new Date().toISOString(),
      scanning: false,
      scannedSymbols,
      totalSymbols: symbols.length,
      blueprintSourceRunId,
      bullAlerts: sortAlerts(bullAlerts),
      bearAlerts: sortAlerts(bearAlerts),
    };

    liveCache.set(cacheKey, { payload, scannedAt: Date.now() });
    return payload;
  } finally {
    activeScans.delete(cacheKey);
  }
}
