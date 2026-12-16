import type {
  Candle,
  CandleTf,
  HtfSetupBlueprint,
  HtfSetupFilter,
  IntradayScanTf,
  IntradayTop3Alert,
  LayaCalibrationSummary,
  LiveAlertScanProgress,
  LiveAlertsPayload,
  LiveAlertSource,
  LiveReversalAlert,
  ScanTf,
  SetupBlueprint,
  WatchlistKey,
} from '../../src/types/lab.ts';
import {
  fetchAndPersistCandles,
  fetchUpstoxBatchFullMarketQuotes,
  fetchUpstoxIntradayToday,
  getActiveDataProvider,
  getProviderStoredCandles,
  getRequiredTfsForCtf,
} from '../brokers/brokerManager.ts';
import {
  ensureAllNseSymbols,
  getWatchlistSymbols,
} from '../brokers/nseSession.ts';
import type { UpstoxFullMarketQuote } from '../brokers/upstoxAdapter.ts';
import {
  buildLiveHtfPickFromEval,
  evaluateLiveHtfForSymbol,
  getHtfRequiredTfs,
  PROVEN_MIN_OOS_SAMPLES,
  PROVEN_MIN_SAMPLES,
  runHtfBacktest,
} from '../backtest/htfBacktestEngine.ts';
import {
  evaluateLiveExplorerForSymbol,
  EXPLORER_MIN_OOS_SAMPLES,
  EXPLORER_MIN_SAMPLES,
  runReversalBacktest,
} from '../backtest/reversalBacktestEngine.ts';
import {
  calibrateLayaFromWarehouse,
  evaluateLiveLayaForSymbol,
} from '../indicators/layaReversalEngine.ts';
import {
  applyUpstoxVolVwapAndAtr,
  createRateLimiter,
  isMissingTodayIntradayBars,
  patchCandlesWithLiveQuote,
} from '../indicators/upstoxEnrichment.ts';
import {
  evaluateLiveIntradayForSymbol,
  evaluateTop3IntradayBackfillForSymbol,
  getIntradayRequiredTfs,
  getProvenIntradayBlueprintsForLive,
  getTop3IntradayBlueprintsForAlerts,
  runIntradayBacktest,
} from '../backtest/intradayTop20Engine.ts';
import {
  getLatestSnapshotAgeMs,
  getLiveAlertSnapshot,
  getPersistedBlueprints,
  getPersistedHtfBlueprints,
  getPersistedIntradayBlueprints,
  getStoredCandles,
  saveIntradayTop3Alerts,
  saveLiveAlertSnapshot,
} from '../storage/candleStore.ts';

interface LiveCacheEntry {
  payload: LiveAlertsPayload;
  scannedAt: number;
  runSig: string;
}

interface SharedUpstoxQuoteBatch {
  bySymbol: Map<string, UpstoxFullMarketQuote>;
  elapsedMs: number;
  count: number;
  fetchedAt: number;
}

const LIVE_CACHE_TTL_MS = 90 * 1000;
const SHARED_QUOTE_BATCH_TTL_MS = 30 * 1000;
const liveCache = new Map<string, LiveCacheEntry>();
const inFlightScans = new Map<string, Promise<LiveAlertsPayload>>();
const scanProgressMap = new Map<string, LiveAlertScanProgress>();
const bootstrapInFlight = new Map<LiveAlertSource, Promise<void>>();
const sequentialLiveQueues = new Map<string, Promise<void>>();
const sharedQuoteBatchCache = new Map<string, SharedUpstoxQuoteBatch>();

async function ensureProvenBlueprintsReady(source: LiveAlertSource): Promise<void> {
  const existing = bootstrapInFlight.get(source);
  if (existing) return existing;

  const job = (async () => {
    if (source === 'intraday') {
      const bp5 = getPersistedIntradayBlueprints('5m').blueprints;
      const bp60 = getPersistedIntradayBlueprints('60m').blueprints;
      const bp1D = getPersistedIntradayBlueprints('1D').blueprints;
      if (bp5.length === 0 || bp60.length === 0 || bp1D.length === 0) {
        await runIntradayBacktest({
          watchlist: 'fno',
          timeframe: '5m',
          sessionWindow: 'ALL',
          holdExitMode: '12b',
          costBps: 6.5,
          maxSymbols: 45,
        });
      }
      return;
    } else if (source === 'explorer') {
      const persisted = filterProvenExplorer(getPersistedBlueprints().blueprints);
      if (persisted.length > 0) return;
      await runReversalBacktest({
        watchlist: 'fno',
        timeframe: '1D',
        lookbackDays: 1825,
        entryMode: 'next_open',
        costBps: 15,
        maxSymbols: 45,
      });
    } else {
      const persisted = filterProvenHtf(getPersistedHtfBlueprints().blueprints, 'ALL');
      if (persisted.length > 0) return;
      await runHtfBacktest({
        watchlist: 'fno',
        timeframe: '1D',
        setupFilter: 'ALL',
        lookbackDays: 1825,
        entryMode: 'next_open',
        costBps: 15,
        maxSymbols: 45,
      });
    }
  })()
    .catch((err) => {
      console.error(`[LiveAlerts] Auto-bootstrap ${source} backtest failed:`, err);
    })
    .finally(() => {
      bootstrapInFlight.delete(source);
    });

  bootstrapInFlight.set(source, job);
  return job;
}

function filterProvenHtf(bps: HtfSetupBlueprint[], setupFilter: HtfSetupFilter): HtfSetupBlueprint[] {
  return bps.filter(
    (bp) =>
      bp.totalSamples >= PROVEN_MIN_SAMPLES &&
      bp.oosSamples >= PROVEN_MIN_OOS_SAMPLES &&
      (setupFilter === 'ALL' || bp.setupType === setupFilter)
  );
}

function filterProvenExplorer(bps: SetupBlueprint[]): SetupBlueprint[] {
  return bps.filter(
    (bp) =>
      bp.totalSamples >= EXPLORER_MIN_SAMPLES &&
      bp.oosSamples >= EXPLORER_MIN_OOS_SAMPLES
  );
}

function isCandleCacheStale(candles: Candle[], maxAgeSec: number): boolean {
  if (candles.length === 0) return true;
  const latest = candles[candles.length - 1].time;
  return Math.floor(Date.now() / 1000) - latest > maxAgeSec;
}

export function clearLiveAlertsCache(): void {
  liveCache.clear();
  sharedQuoteBatchCache.clear();
}

function normalizeLiveScanParams(params: {
  source?: LiveAlertSource;
  watchlist: WatchlistKey;
  timeframes: ScanTf[];
  setupFilter?: HtfSetupFilter;
  maxSymbols?: number;
}) {
  const source: LiveAlertSource =
    params.source === 'intraday'
      ? 'intraday'
      : params.source === 'htf'
        ? 'htf'
        : params.source === 'laya'
          ? 'laya'
          : 'explorer';
  const tfs: ScanTf[] = params.timeframes.length ? params.timeframes : ['5m', '60m', '1D', '1W'];
  const setupFilter: HtfSetupFilter = params.setupFilter ?? 'ALL';
  const capKey = params.maxSymbols && params.maxSymbols > 0 ? String(params.maxSymbols) : 'default';
  const activeProvider = getActiveDataProvider();
  const providerId = activeProvider.id;
  const normalizedTfs = tfs.join(',');
  const snapshotKey = `${providerId}|${source}|${params.watchlist}|${normalizedTfs}|${setupFilter}|${capKey}`;
  return {
    source,
    tfs,
    normalizedTfs,
    setupFilter,
    capKey,
    providerId,
    snapshotKey,
  };
}

function computeBlueprintRunSig(
  source: LiveAlertSource,
  watchlist: WatchlistKey,
  tfs: ScanTf[]
): string {
  if (source === 'intraday') {
    const r5 = getPersistedIntradayBlueprints('5m', watchlist).runId ?? getPersistedIntradayBlueprints('5m').runId ?? 'none';
    const r60 = getPersistedIntradayBlueprints('60m', watchlist).runId ?? getPersistedIntradayBlueprints('60m').runId ?? 'none';
    const r1d = getPersistedIntradayBlueprints('1D', watchlist).runId ?? getPersistedIntradayBlueprints('1D').runId ?? 'none';
    return `${r5},${r60},${r1d}`;
  }
  return tfs
    .map((tf) =>
      source === 'htf' || source === 'laya'
        ? getPersistedHtfBlueprints(tf, watchlist).runId ?? getPersistedHtfBlueprints(tf).runId ?? 'none'
        : getPersistedBlueprints(tf).runId ?? getPersistedBlueprints().runId ?? 'none'
    )
    .join(',');
}

export interface LiveScanStatusPayload {
  scanning: boolean;
  scanProgress: LiveAlertScanProgress | null;
  hasNewResult: boolean;
  updatedAt: string | null;
  payload: LiveAlertsPayload | null;
}

export function getLiveScanStatus(params: {
  source?: LiveAlertSource;
  watchlist: WatchlistKey;
  timeframes: ScanTf[];
  setupFilter?: HtfSetupFilter;
  maxSymbols?: number;
  since?: string | null;
}): LiveScanStatusPayload {
  const { source, normalizedTfs, providerId, snapshotKey } = normalizeLiveScanParams(params);
  const scanning = inFlightScans.has(snapshotKey);
  const scanProgress = scanning ? (scanProgressMap.get(snapshotKey) ?? null) : null;

  const cached = liveCache.get(snapshotKey);
  const persisted =
    cached?.payload ??
    getLiveAlertSnapshot(snapshotKey, {
      source,
      watchlist: params.watchlist,
      timeframes: normalizedTfs,
    });

  const updatedAt = persisted?.updatedAt ?? null;
  const hasNewResult = Boolean(
    !scanning && persisted && (!params.since || persisted.updatedAt !== params.since)
  );

  // Never leak Upstox-only telemetry if fallback snapshot came from another provider in Yahoo mode
  let safePayload: LiveAlertsPayload | null = persisted;
  if (safePayload && providerId === 'yahoo' && safePayload.providerUsed !== 'yahoo') {
    safePayload = {
      ...safePayload,
      providerUsed: 'yahoo',
      batchQuoteMs: undefined,
      batchQuoteCount: undefined,
      layaCalibration: undefined,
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

function startBackgroundLiveScan(params: {
  source: LiveAlertSource;
  watchlist: WatchlistKey;
  tfs: ScanTf[];
  setupFilter: HtfSetupFilter;
  forceRefresh: boolean;
  maxSymbols?: number;
  snapshotKey: string;
}): Promise<LiveAlertsPayload> {
  const existing = inFlightScans.get(params.snapshotKey);
  if (existing) return existing;

  const allSymbolsEstimate = getWatchlistSymbols(params.watchlist).length;
  scanProgressMap.set(params.snapshotKey, {
    processed: 0,
    total:
      params.maxSymbols && params.maxSymbols > 0
        ? Math.min(allSymbolsEstimate, params.maxSymbols)
        : allSymbolsEstimate,
    currentSymbol: null,
  });

  const job = executeLiveReversalScan(params)
    .then((payload) => {
      const runSig = computeBlueprintRunSig(params.source, params.watchlist, params.tfs);
      liveCache.set(params.snapshotKey, {
        payload,
        scannedAt: Date.now(),
        runSig,
      });
      if (
        params.source === 'laya' ||
        params.source === 'intraday' ||
        (payload.provenRuleCount ?? 0) > 0
      ) {
        saveLiveAlertSnapshot(params.snapshotKey, payload);
      }
      return payload;
    })
    .catch((err) => {
      console.error(`[LiveAlerts] Background scan error (${params.snapshotKey}):`, err);
      throw err;
    })
    .finally(() => {
      inFlightScans.delete(params.snapshotKey);
      scanProgressMap.delete(params.snapshotKey);
    });

  // Prevent unhandled rejection warnings when called fire-and-forget
  job.catch(() => null);
  inFlightScans.set(params.snapshotKey, job);
  return job;
}

function getSequentialEngineOrder(activeSource: LiveAlertSource): LiveAlertSource[] {
  if (activeSource === 'intraday') return ['intraday', 'explorer', 'htf', 'laya'];
  if (activeSource === 'explorer') return ['explorer', 'intraday', 'htf', 'laya'];
  if (activeSource === 'htf') return ['htf', 'intraday', 'laya', 'explorer'];
  return ['laya', 'intraday', 'explorer', 'htf'];
}

function scheduleRemainingLiveEnginesSequentially(params: {
  activeSource: LiveAlertSource;
  activeJob: Promise<LiveAlertsPayload>;
  watchlist: WatchlistKey;
  tfs: ScanTf[];
  setupFilter: HtfSetupFilter;
  forceRefresh: boolean;
  maxSymbols?: number;
  providerId: string;
  normalizedTfs: string;
  capKey: string;
}): void {
  const queueKey = `${params.providerId}|${params.watchlist}|${params.normalizedTfs}|${params.capKey}`;
  if (sequentialLiveQueues.has(queueKey)) return;

  const followUps = getSequentialEngineOrder(params.activeSource).slice(1);
  const chain = (async () => {
    await params.activeJob.catch(() => null);
    for (const nextSource of followUps) {
      const nextSetupFilter: HtfSetupFilter = nextSource === 'htf' ? params.setupFilter : 'ALL';
      const nextNorm = normalizeLiveScanParams({
        source: nextSource,
        watchlist: params.watchlist,
        timeframes: params.tfs,
        setupFilter: nextSetupFilter,
        maxSymbols: params.maxSymbols,
      });
      const cached = liveCache.get(nextNorm.snapshotKey);
      const runSig = computeBlueprintRunSig(nextSource, params.watchlist, nextNorm.tfs);
      if (
        !params.forceRefresh &&
        cached &&
        Date.now() - cached.scannedAt < LIVE_CACHE_TTL_MS &&
        cached.runSig === runSig
      ) {
        continue;
      }
      await startBackgroundLiveScan({
        source: nextSource,
        watchlist: params.watchlist,
        tfs: nextNorm.tfs,
        setupFilter: nextNorm.setupFilter,
        forceRefresh: params.forceRefresh,
        maxSymbols: params.maxSymbols,
        snapshotKey: nextNorm.snapshotKey,
      }).catch(() => null);
    }
  })()
    .catch(() => undefined)
    .finally(() => {
      sequentialLiveQueues.delete(queueKey);
    });

  sequentialLiveQueues.set(queueKey, chain);
}

export async function scanAllLiveVariationsInBackground(params?: {
  watchlist?: WatchlistKey;
  timeframes?: ScanTf[];
  activeSource?: LiveAlertSource;
  forceRefresh?: boolean;
  staleAfterMs?: number;
}): Promise<void> {
  const watchlist: WatchlistKey = params?.watchlist ?? 'fno';
  const timeframes: ScanTf[] = params?.timeframes?.length
    ? params.timeframes
    : ['5m', '60m', '1D', '1W'];
  const activeSource: LiveAlertSource = params?.activeSource ?? 'intraday';
  const staleAfterMs = params?.staleAfterMs ?? 15 * 60 * 1000;
  const order = getSequentialEngineOrder(activeSource);

  for (const engine of order) {
    const norm = normalizeLiveScanParams({
      source: engine,
      watchlist,
      timeframes,
      setupFilter: 'ALL',
    });
    if (!params?.forceRefresh) {
      const age = getLatestSnapshotAgeMs({ kind: 'live', key: norm.snapshotKey });
      if (age !== null && age <= staleAfterMs) continue;
    }
    await startBackgroundLiveScan({
      source: engine,
      watchlist,
      tfs: norm.tfs,
      setupFilter: 'ALL',
      forceRefresh: Boolean(params?.forceRefresh),
      snapshotKey: norm.snapshotKey,
    }).catch(() => null);
  }
}

export async function scanLiveReversalAlerts(params: {
  source?: LiveAlertSource;
  watchlist: WatchlistKey;
  timeframes: ScanTf[];
  setupFilter?: HtfSetupFilter;
  forceRefresh?: boolean;
  maxSymbols?: number;
  poll?: boolean;
}): Promise<LiveAlertsPayload> {
  const { source, tfs, normalizedTfs, setupFilter, providerId, snapshotKey } =
    normalizeLiveScanParams(params);

  // Lightweight poll mode never kicks off a new scan
  if (params.poll) {
    const status = getLiveScanStatus(params);
    if (status.payload) {
      return status.payload;
    }
    return {
      source,
      watchlist: params.watchlist,
      timeframes: tfs,
      setupFilter: source === 'htf' ? setupFilter : undefined,
      providerUsed: providerId,
      updatedAt: new Date().toISOString(),
      scannedSymbols: status.scanProgress?.processed ?? 0,
      totalSymbols: status.scanProgress?.total ?? 0,
      blueprintSourceRunId: null,
      scanning: status.scanning,
      scanProgress: status.scanProgress,
      isStaleSnapshot: false,
      bullAlerts: [],
      bearAlerts: [],
    };
  }

  const latestRunSig = computeBlueprintRunSig(source, params.watchlist, tfs);
  const cached = liveCache.get(snapshotKey);

  // 1. Fresh RAM cache (< 90s) when not force-refreshing
  if (
    !params.forceRefresh &&
    cached &&
    Date.now() - cached.scannedAt < LIVE_CACHE_TTL_MS &&
    cached.runSig === latestRunSig
  ) {
    const scanning = inFlightScans.has(snapshotKey);
    return {
      ...cached.payload,
      scanning,
      scanProgress: scanning ? (scanProgressMap.get(snapshotKey) ?? null) : null,
      isStaleSnapshot: false,
    };
  }

  // 2. Check last persisted SQLite snapshot (or stale RAM snapshot)
  let existingSnapshot =
    cached?.payload ??
    getLiveAlertSnapshot(snapshotKey, {
      source,
      watchlist: params.watchlist,
      timeframes: normalizedTfs,
    });

  if (existingSnapshot && providerId === 'yahoo' && existingSnapshot.providerUsed !== 'yahoo') {
    existingSnapshot = {
      ...existingSnapshot,
      providerUsed: 'yahoo',
      batchQuoteMs: undefined,
      batchQuoteCount: undefined,
      layaCalibration: undefined,
    };
  }

  // Kick off full scan asynchronously in the background (deduplicated per snapshotKey)
  // and chain remaining engines sequentially on the Node.js backend (explorer -> htf -> laya)
  const activeJob = startBackgroundLiveScan({
    source,
    watchlist: params.watchlist,
    tfs,
    setupFilter,
    forceRefresh: Boolean(params.forceRefresh),
    maxSymbols: params.maxSymbols,
    snapshotKey,
  });

  scheduleRemainingLiveEnginesSequentially({
    activeSource: source,
    activeJob,
    watchlist: params.watchlist,
    tfs,
    setupFilter,
    forceRefresh: Boolean(params.forceRefresh),
    maxSymbols: params.maxSymbols,
    providerId,
    normalizedTfs,
    capKey: params.maxSymbols && params.maxSymbols > 0 ? String(params.maxSymbols) : 'default',
  });

  const progress = scanProgressMap.get(snapshotKey) ?? {
    processed: 0,
    total: existingSnapshot?.totalSymbols ?? 0,
    currentSymbol: null,
  };

  // Return last scanned snapshot IMMEDIATELY while background scan runs
  if (existingSnapshot) {
    return {
      ...existingSnapshot,
      scanning: true,
      scanProgress: progress,
      isStaleSnapshot: true,
    };
  }

  // Cold database (no prior snapshot yet): return immediately with scanning=true so request never hangs
  return {
    source,
    watchlist: params.watchlist,
    timeframes: tfs,
    setupFilter: source === 'htf' ? setupFilter : undefined,
    providerUsed: providerId,
    updatedAt: new Date().toISOString(),
    scannedSymbols: 0,
    totalSymbols: progress.total,
    blueprintSourceRunId: null,
    scanning: true,
    scanProgress: progress,
    isStaleSnapshot: false,
    bullAlerts: [],
    bearAlerts: [],
  };
}

async function executeLiveReversalScan(params: {
  source: LiveAlertSource;
  watchlist: WatchlistKey;
  tfs: ScanTf[];
  setupFilter: HtfSetupFilter;
  forceRefresh: boolean;
  maxSymbols?: number;
  snapshotKey: string;
}): Promise<LiveAlertsPayload> {
  const { source, tfs, setupFilter, snapshotKey } = params;

  const activeProvider = getActiveDataProvider();
  let effectiveProviderId = activeProvider.id;
  let isUpstoxMode = effectiveProviderId === 'upstox_readonly';

  // Ensure real proven historical rules (N >= 20 && OOS >= 6) exist in SQLite on cold starts
  // (Laya Intel works out of the box from its own macro-weighted System-1 engine)
  if (source !== 'laya') {
    await ensureProvenBlueprintsReady(source);
  }

  if (params.watchlist === 'all') {
    await ensureAllNseSymbols();
  }

  const allSymbols = getWatchlistSymbols(params.watchlist);

  // Upstox mode scans all 225 F&O symbols across all 3 engines; Yahoo mode keeps exact existing caps untouched!
  let defaultCap: number;
  if (isUpstoxMode) {
    defaultCap =
      params.watchlist === 'nifty50' || params.watchlist === 'personal' || params.watchlist === 'fno'
        ? allSymbols.length
        : Math.min(allSymbols.length, 250);
  } else {
    defaultCap =
      source === 'laya'
        ? params.watchlist === 'nifty50' || params.watchlist === 'personal' || params.watchlist === 'fno'
          ? allSymbols.length
          : Math.min(allSymbols.length, 250)
        : params.watchlist === 'nifty50' || params.watchlist === 'personal'
          ? allSymbols.length
          : Math.min(allSymbols.length, 150);
  }

  const scanLimit =
    params.maxSymbols && params.maxSymbols > 0
      ? Math.min(allSymbols.length, params.maxSymbols)
      : defaultCap;
  let symbols = allSymbols.slice(0, scanLimit);

  // =========================================================================
  // PHASE 1 (UPSTOX-ONLY): BATCH FULL MARKET QUOTES + 401 SAFE FALLBACK
  // =========================================================================
  let quoteMap: Map<string, UpstoxFullMarketQuote> | null = null;
  let batchQuoteMs: number | undefined;
  let batchQuoteCount: number | undefined;
  let fallbackNotice: string | undefined;

  if (isUpstoxMode) {
    try {
      const quoteCacheKey = `${params.watchlist}|${symbols.length}`;
      const cachedBatch = sharedQuoteBatchCache.get(quoteCacheKey);
      if (
        !params.forceRefresh &&
        cachedBatch &&
        Date.now() - cachedBatch.fetchedAt < SHARED_QUOTE_BATCH_TTL_MS
      ) {
        quoteMap = cachedBatch.bySymbol;
        batchQuoteMs = cachedBatch.elapsedMs;
        batchQuoteCount = cachedBatch.count;
      } else {
        const batch = await fetchUpstoxBatchFullMarketQuotes(symbols);
        quoteMap = batch.bySymbol;
        batchQuoteMs = batch.elapsedMs;
        batchQuoteCount = batch.count;
        sharedQuoteBatchCache.set(quoteCacheKey, {
          bySymbol: batch.bySymbol,
          elapsedMs: batch.elapsedMs,
          count: batch.count,
          fetchedAt: Date.now(),
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/401|unauthorized|invalid token/i.test(msg)) {
        // Clean non-fatal fallback to Yahoo Finance exact code path!
        isUpstoxMode = false;
        effectiveProviderId = 'yahoo';
        quoteMap = null;
        fallbackNotice =
          'Upstox token expired or rejected (401). Fell back cleanly to Yahoo Finance.';
        // Restore Yahoo default cap if user did not pass explicit maxSymbols
        if (!params.maxSymbols) {
          const yahooCap =
            source === 'laya'
              ? params.watchlist === 'nifty50' || params.watchlist === 'personal' || params.watchlist === 'fno'
                ? allSymbols.length
                : Math.min(allSymbols.length, 250)
              : params.watchlist === 'nifty50' || params.watchlist === 'personal'
                ? allSymbols.length
                : Math.min(allSymbols.length, 150);
          symbols = allSymbols.slice(0, yahooCap);
        }
      }
    }
  }

  // Strictly paced <= 2.5 req/s rate limiter ONLY for Upstox intraday/historical gaps
  const upstoxRateLimit = isUpstoxMode ? createRateLimiter(2.5) : null;

  // Phase 2.3 (Upstox-only): Empirical Laya Calibration per (watchlist, tf)
  const layaCalibrationByTf = new Map<ScanTf, LayaCalibrationSummary>();
  let primaryLayaCalibration: LayaCalibrationSummary | null = null;
  if (isUpstoxMode && source === 'laya') {
    for (const tf of tfs) {
      const cal = calibrateLayaFromWarehouse(params.watchlist, tf, false);
      if (cal) {
        layaCalibrationByTf.set(tf, cal);
        if (!primaryLayaCalibration) primaryLayaCalibration = cal;
      }
    }
  }

  const bullAlerts: LiveReversalAlert[] = [];
  const bearAlerts: LiveReversalAlert[] = [];
  let scannedSymbols = 0;
  let exhaustionBlockedCount = 0;
  let abstainedCount = 0;
  let blueprintSourceRunId: string | null = null;

  scanProgressMap.set(snapshotKey, {
    processed: 0,
    total: symbols.length,
    currentSymbol: symbols[0] ?? null,
  });

  const activeTfSet = new Set<CandleTf>(tfs);

  /**
   * Loads symbol candles strictly isolated per provider:
   * - Yahoo mode: exact original logic unchanged.
   * - Upstox mode: reads ONLY 'upstox_readonly' candles, selectively hydrates missing
   *   today intraday bars (<= 2.5 req/s), and patches forming bars from batch Full Market Quote.
   */
  async function loadCandlesForSymbol(
    sym: string,
    neededSet: Set<CandleTf>
  ): Promise<Partial<Record<CandleTf, Candle[]>>> {
    if (!isUpstoxMode) {
      for (const rtf of neededSet) {
        const minNeeded = rtf === '1M' ? 36 : rtf === '1W' ? 60 : rtf === '1D' ? 160 : 75;
        const existing = getStoredCandles(sym, rtf);
        const isPrimary = activeTfSet.has(rtf);
        const shouldRefresh =
          existing.length < minNeeded ||
          (Boolean(params.forceRefresh) &&
            (isPrimary || isCandleCacheStale(existing, rtf === '1D' ? 43200 : 86400)));
        if (shouldRefresh) {
          await fetchAndPersistCandles(sym, rtf, Boolean(params.forceRefresh && isPrimary)).catch(
            () => null
          );
        }
      }
      return {
        '5m': getStoredCandles(sym, '5m'),
        '60m': getStoredCandles(sym, '60m'),
        '1D': getStoredCandles(sym, '1D'),
        '1W': getStoredCandles(sym, '1W'),
        '1M': getStoredCandles(sym, '1M'),
      };
    }

    // UPSTOX-ONLY ISOLATED PATH
    const quote = quoteMap?.get(sym);
    for (const rtf of neededSet) {
      const minNeeded = rtf === '1M' ? 36 : rtf === '1W' ? 40 : rtf === '1D' ? 120 : 60;
      const existing = getProviderStoredCandles(sym, rtf, undefined, undefined, 'upstox_readonly');

      if (existing.length < minNeeded) {
        if (upstoxRateLimit) await upstoxRateLimit();
        await fetchAndPersistCandles(sym, rtf, false).catch(() => null);
      } else if (
        (rtf === '5m' || rtf === '60m') &&
        activeTfSet.has(rtf) &&
        isMissingTodayIntradayBars(existing, rtf, quote)
      ) {
        // Only call /v3/historical-candle/intraday when today's completed intraday bars are missing
        if (upstoxRateLimit) await upstoxRateLimit();
        await fetchUpstoxIntradayToday(sym, rtf).catch(() => null);
      }
    }

    return {
      '5m': patchCandlesWithLiveQuote(
        getProviderStoredCandles(sym, '5m', undefined, undefined, 'upstox_readonly'),
        '5m',
        quote
      ),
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

  if (source === 'intraday') {
    const selectedIntradayTfs = tfs.filter(
      (tf): tf is IntradayScanTf => tf === '5m' || tf === '60m' || tf === '1D'
    );
    const intradayTfs: IntradayScanTf[] =
      selectedIntradayTfs.length > 0 ? selectedIntradayTfs : ['5m', '60m', '1D'];

    const bp5 = getProvenIntradayBlueprintsForLive('5m', params.watchlist);
    const bp60 = getProvenIntradayBlueprintsForLive('60m', params.watchlist);
    const bp1D = getProvenIntradayBlueprintsForLive('1D', params.watchlist);
    blueprintSourceRunId = bp5.runId ?? bp60.runId ?? bp1D.runId;
    const totalProvenRules =
      (intradayTfs.includes('5m') ? bp5.blueprints.length : 0) +
      (intradayTfs.includes('60m') ? bp60.blueprints.length : 0) +
      (intradayTfs.includes('1D') ? bp1D.blueprints.length : 0);

    const top3Config = getTop3IntradayBlueprintsForAlerts(params.watchlist);
    const top3AlertsToSave: IntradayTop3Alert[] = [];

    let cursor = 0;
    const workers = Array.from({ length: Math.min(8, Math.max(1, symbols.length)) }, async () => {
      while (cursor < symbols.length) {
        const idx = cursor++;
        await new Promise<void>((resolve) => setImmediate(resolve));
        const sym = symbols[idx];
        try {
          const neededSet = new Set<CandleTf>();
          for (const itf of intradayTfs) {
            for (const rtf of getIntradayRequiredTfs(itf)) neededSet.add(rtf);
          }

          const candlesByTf = await loadCandlesForSymbol(sym, neededSet);
          const quote = isUpstoxMode ? quoteMap?.get(sym) : undefined;

          for (const itf of intradayTfs) {
            const pool =
              itf === '5m'
                ? bp5.blueprints
                : itf === '60m'
                  ? bp60.blueprints
                  : bp1D.blueprints;
            const evalRes = evaluateLiveIntradayForSymbol({
              symbol: sym,
              ctf: itf,
              candlesByTf,
              provenBlueprints: pool,
            });
            if (evalRes.blockedByExhaustion) {
              exhaustionBlockedCount++;
            }
            if (evalRes.pick) {
              const finalPick = isUpstoxMode
                ? applyUpstoxVolVwapAndAtr(evalRes.pick, candlesByTf, quote)
                : evalRes.pick;

              if (finalPick.direction === 'BULL') bullAlerts.push(finalPick);
              else bearAlerts.push(finalPick);
            }

            // Backfill recent bars across session & recent days for Top-3 5m, 1H & 1D entry levels (strict HTF TSI gate)
            const top3Hits = evaluateTop3IntradayBackfillForSymbol({
              symbol: sym,
              ctf: itf,
              candlesByTf,
              top3Blueprints: top3Config.blueprintsByTf[itf],
              top3RankLookup: top3Config.rankLookupByTf[itf],
              providerUsed: effectiveProviderId,
            });
            if (top3Hits.length > 0) {
              top3AlertsToSave.push(...top3Hits);
            }
          }
        } catch {
          // continue on symbol error
        } finally {
          scannedSymbols++;
          scanProgressMap.set(snapshotKey, {
            processed: scannedSymbols,
            total: symbols.length,
            currentSymbol: sym,
          });
        }
      }
    });

    await Promise.all(workers);

    if (top3AlertsToSave.length > 0) {
      saveIntradayTop3Alerts(top3AlertsToSave);
    }

    const rankIntradayAlerts = (list: LiveReversalAlert[]) =>
      list
        .sort((a, b) => {
          if (b.setupScore !== a.setupScore) return b.setupScore - a.setupScore;
          if ((b.top20HitRate ?? 0) !== (a.top20HitRate ?? 0)) {
            return (b.top20HitRate ?? 0) - (a.top20HitRate ?? 0);
          }
          return a.ctfWtBars - b.ctfWtBars;
        })
        .slice(0, 20)
        .map((item, idx) => ({ ...item, setupRank: idx + 1 }));

    return {
      source: 'intraday',
      watchlist: params.watchlist,
      timeframes: tfs,
      providerUsed: effectiveProviderId,
      updatedAt: new Date().toISOString(),
      scannedSymbols,
      totalSymbols: symbols.length,
      blueprintSourceRunId,
      hasProvenBlueprints: totalProvenRules > 0,
      provenRuleCount: totalProvenRules,
      exhaustionBlockedCount,
      ...(fallbackNotice ? { fallbackNotice } : {}),
      ...(isUpstoxMode ? { batchQuoteMs, batchQuoteCount } : {}),
      scanning: false,
      scanProgress: null,
      isStaleSnapshot: false,
      bullAlerts: rankIntradayAlerts(bullAlerts),
      bearAlerts: rankIntradayAlerts(bearAlerts),
    };
  }

  if (source === 'laya') {
    const htfBpsByTf = new Map<ScanTf, HtfSetupBlueprint[]>();
    let totalProvenRules = 0;
    for (const tf of tfs) {
      const exact = getPersistedHtfBlueprints(tf, params.watchlist);
      let proven = filterProvenHtf(exact.blueprints, 'ALL');
      if (exact.runId && proven.length > 0 && !blueprintSourceRunId) {
        blueprintSourceRunId = exact.runId;
      }
      if (proven.length === 0) {
        const anyWl = getPersistedHtfBlueprints(tf);
        proven = filterProvenHtf(anyWl.blueprints, 'ALL');
        if (anyWl.runId && proven.length > 0 && !blueprintSourceRunId) {
          blueprintSourceRunId = anyWl.runId;
        }
      }
      htfBpsByTf.set(tf, proven);
      totalProvenRules += proven.length;
    }
    const fallbackAll = getPersistedHtfBlueprints();
    const fallbackProven = filterProvenHtf(fallbackAll.blueprints, 'ALL');
    if (!blueprintSourceRunId && fallbackProven.length > 0) {
      blueprintSourceRunId = fallbackAll.runId;
    }
    const effectiveRuleCount = totalProvenRules > 0 ? totalProvenRules : fallbackProven.length;

    let cursor = 0;
    const workers = Array.from({ length: Math.min(8, Math.max(1, symbols.length)) }, async () => {
      while (cursor < symbols.length) {
        const idx = cursor++;
        await new Promise<void>((resolve) => setImmediate(resolve));
        const sym = symbols[idx];
        try {
          const neededSet = new Set<CandleTf>();
          for (const tf of tfs) {
            for (const rtf of getHtfRequiredTfs(tf)) neededSet.add(rtf);
          }

          const candlesByTf = await loadCandlesForSymbol(sym, neededSet);
          const quote = isUpstoxMode ? quoteMap?.get(sym) : undefined;

          for (const tf of tfs) {
            const tfPool = htfBpsByTf.get(tf) ?? [];
            const provenPool = tfPool.length > 0 ? tfPool : fallbackProven;
            const evalRes = evaluateLiveLayaForSymbol({
              symbol: sym,
              ctf: tf,
              candlesByTf,
              provenHtfBlueprints: provenPool,
              calibration: isUpstoxMode ? (layaCalibrationByTf.get(tf) ?? null) : null,
            });
            if (evalRes.blockedByExhaustion) {
              exhaustionBlockedCount++;
            }
            if (evalRes.abstained || !evalRes.pick) {
              abstainedCount++;
              continue;
            }
            const finalPick = isUpstoxMode
              ? applyUpstoxVolVwapAndAtr(evalRes.pick, candlesByTf, quote)
              : evalRes.pick;

            if (finalPick.direction === 'BULL') bullAlerts.push(finalPick);
            else bearAlerts.push(finalPick);
          }
        } catch {
          // continue on symbol error
        } finally {
          scannedSymbols++;
          scanProgressMap.set(snapshotKey, {
            processed: scannedSymbols,
            total: symbols.length,
            currentSymbol: sym,
          });
        }
      }
    });

    await Promise.all(workers);

    const rankLayaAlerts = (list: LiveReversalAlert[]) =>
      list
        .sort((a, b) => {
          if (b.setupScore !== a.setupScore) return b.setupScore - a.setupScore;
          if ((b.layaConfidence ?? 0) !== (a.layaConfidence ?? 0)) {
            return (b.layaConfidence ?? 0) - (a.layaConfidence ?? 0);
          }
          const edgeA = (a.layaFollowThrough ?? 0) - (a.layaTrapRisk ?? 0);
          const edgeB = (b.layaFollowThrough ?? 0) - (b.layaTrapRisk ?? 0);
          if (edgeB !== edgeA) return edgeB - edgeA;
          return a.ctfWtBars - b.ctfWtBars;
        })
        .slice(0, 20)
        .map((item, idx) => ({ ...item, setupRank: idx + 1 }));

    const payload: LiveAlertsPayload = {
      source: 'laya',
      watchlist: params.watchlist,
      timeframes: tfs,
      providerUsed: effectiveProviderId,
      updatedAt: new Date().toISOString(),
      scannedSymbols,
      totalSymbols: symbols.length,
      blueprintSourceRunId,
      hasProvenBlueprints: true,
      provenRuleCount: effectiveRuleCount,
      exhaustionBlockedCount,
      abstainedCount,
      ...(fallbackNotice ? { fallbackNotice } : {}),
      ...(isUpstoxMode
        ? {
            batchQuoteMs,
            batchQuoteCount,
            layaCalibration: primaryLayaCalibration,
          }
        : {}),
      scanning: false,
      scanProgress: null,
      isStaleSnapshot: false,
      bullAlerts: rankLayaAlerts(bullAlerts),
      bearAlerts: rankLayaAlerts(bearAlerts),
    };

    return payload;
  }

  if (source === 'htf') {
    const htfBpsByTf = new Map<ScanTf, HtfSetupBlueprint[]>();
    let totalProvenRules = 0;

    for (const tf of tfs) {
      const exact = getPersistedHtfBlueprints(tf, params.watchlist);
      let proven = filterProvenHtf(exact.blueprints, setupFilter);
      if (exact.runId && proven.length > 0 && !blueprintSourceRunId) {
        blueprintSourceRunId = exact.runId;
      }
      if (proven.length === 0) {
        const anyWl = getPersistedHtfBlueprints(tf);
        proven = filterProvenHtf(anyWl.blueprints, setupFilter);
        if (anyWl.runId && proven.length > 0 && !blueprintSourceRunId) {
          blueprintSourceRunId = anyWl.runId;
        }
      }
      htfBpsByTf.set(tf, proven);
      totalProvenRules += proven.length;
    }

    const fallbackAll = getPersistedHtfBlueprints();
    const fallbackProven = filterProvenHtf(fallbackAll.blueprints, setupFilter);
    if (!blueprintSourceRunId && fallbackProven.length > 0) {
      blueprintSourceRunId = fallbackAll.runId;
    }
    const effectiveRuleCount = totalProvenRules > 0 ? totalProvenRules : fallbackProven.length;

    let cursor = 0;
    const workers = Array.from({ length: Math.min(6, Math.max(1, symbols.length)) }, async () => {
      while (cursor < symbols.length) {
        const idx = cursor++;
        await new Promise<void>((resolve) => setImmediate(resolve));
        const sym = symbols[idx];
        try {
          const neededSet = new Set<CandleTf>();
          for (const tf of tfs) {
            for (const rtf of getHtfRequiredTfs(tf)) neededSet.add(rtf);
          }

          const candlesByTf = await loadCandlesForSymbol(sym, neededSet);
          const quote = isUpstoxMode ? quoteMap?.get(sym) : undefined;

          for (const tf of tfs) {
            const evalRes = evaluateLiveHtfForSymbol({ ctf: tf, candlesByTf });
            if (!evalRes) continue;
            if (evalRes.blockedByExhaustion) {
              exhaustionBlockedCount++;
              continue;
            }
            if (!evalRes.trigger) continue;
            if (setupFilter !== 'ALL' && evalRes.trigger.setupType !== setupFilter) {
              continue;
            }

            const tfPool = htfBpsByTf.get(tf) ?? [];
            const provenPool = tfPool.length > 0 ? tfPool : fallbackProven;
            const pick = buildLiveHtfPickFromEval({
              symbol: sym,
              ctf: tf,
              evalRes,
              provenBlueprints: provenPool,
            });
            if (!pick) continue;

            const finalPick = isUpstoxMode
              ? applyUpstoxVolVwapAndAtr(pick, candlesByTf, quote)
              : pick;

            if (finalPick.direction === 'BULL') bullAlerts.push(finalPick);
            else bearAlerts.push(finalPick);
          }
        } catch {
          // continue on symbol error
        } finally {
          scannedSymbols++;
          scanProgressMap.set(snapshotKey, {
            processed: scannedSymbols,
            total: symbols.length,
            currentSymbol: sym,
          });
        }
      }
    });

    await Promise.all(workers);

    const rankHtfAlerts = (list: LiveReversalAlert[]) =>
      list
        .sort((a, b) => {
          if (b.setupScore !== a.setupScore) return b.setupScore - a.setupScore;
          if ((b.mtfScore ?? 0) !== (a.mtfScore ?? 0)) return (b.mtfScore ?? 0) - (a.mtfScore ?? 0);
          return a.ctfWtBars - b.ctfWtBars;
        })
        .slice(0, 20)
        .map((item, idx) => ({ ...item, setupRank: idx + 1 }));

    const payload: LiveAlertsPayload = {
      source: 'htf',
      watchlist: params.watchlist,
      timeframes: tfs,
      setupFilter,
      providerUsed: effectiveProviderId,
      updatedAt: new Date().toISOString(),
      scannedSymbols,
      totalSymbols: symbols.length,
      blueprintSourceRunId,
      hasProvenBlueprints: effectiveRuleCount > 0,
      provenRuleCount: effectiveRuleCount,
      exhaustionBlockedCount,
      ...(fallbackNotice ? { fallbackNotice } : {}),
      ...(isUpstoxMode ? { batchQuoteMs, batchQuoteCount } : {}),
      scanning: false,
      scanProgress: null,
      isStaleSnapshot: false,
      bullAlerts: rankHtfAlerts(bullAlerts),
      bearAlerts: rankHtfAlerts(bearAlerts),
    };

    return payload;
  }

  // =========================================================================
  // BACKTEST EXPLORER MODE (Strict Latest-Bar Evaluation + +/-35 Guard + Proven Rules N >= 20)
  // =========================================================================

  const blueprintsByTf = new Map<ScanTf, SetupBlueprint[]>();
  let totalProvenRules = 0;

  for (const tf of tfs) {
    const res = getPersistedBlueprints(tf);
    const proven = filterProvenExplorer(res.blueprints);
    if (res.runId && proven.length > 0 && !blueprintSourceRunId) {
      blueprintSourceRunId = res.runId;
    }
    blueprintsByTf.set(tf, proven);
    totalProvenRules += proven.length;
  }

  const fallbackAll = getPersistedBlueprints();
  const fallbackProven = filterProvenExplorer(fallbackAll.blueprints);
  if (!blueprintSourceRunId && fallbackProven.length > 0) {
    blueprintSourceRunId = fallbackAll.runId;
  }
  const effectiveRuleCount = totalProvenRules > 0 ? totalProvenRules : fallbackProven.length;

  let cursor = 0;
  const workers = Array.from({ length: Math.min(6, Math.max(1, symbols.length)) }, async () => {
    while (cursor < symbols.length) {
      const idx = cursor++;
      await new Promise<void>((resolve) => setImmediate(resolve));
      const sym = symbols[idx];
      try {
        const neededSet = new Set<CandleTf>(['1D', '1W']);
        for (const tf of tfs) {
          for (const rtf of getRequiredTfsForCtf(tf)) neededSet.add(rtf);
        }

        const candlesByTf = await loadCandlesForSymbol(sym, neededSet);
        const quote = isUpstoxMode ? quoteMap?.get(sym) : undefined;

        for (const tf of tfs) {
          const tfPool = blueprintsByTf.get(tf) ?? [];
          const provenPool = tfPool.length > 0 ? tfPool : fallbackProven;

          const evalRes = evaluateLiveExplorerForSymbol({
            symbol: sym,
            ctf: tf,
            candlesByTf,
            provenBlueprints: provenPool,
          });
          if (evalRes.blockedByExhaustion) {
            exhaustionBlockedCount++;
            continue;
          }
          if (!evalRes.pick) continue;

          const finalPick = isUpstoxMode
            ? applyUpstoxVolVwapAndAtr(evalRes.pick, candlesByTf, quote)
            : evalRes.pick;

          if (finalPick.direction === 'BULL') bullAlerts.push(finalPick);
          else bearAlerts.push(finalPick);
        }
      } catch {
        // continue on symbol error
      } finally {
        scannedSymbols++;
        scanProgressMap.set(snapshotKey, {
          processed: scannedSymbols,
          total: symbols.length,
          currentSymbol: sym,
        });
      }
    }
  });

  await Promise.all(workers);

  const rankExplorerAlerts = (list: LiveReversalAlert[]) =>
    list
      .sort((a, b) => {
        if (b.setupScore !== a.setupScore) return b.setupScore - a.setupScore;
        if (b.proof.oosWinRate !== a.proof.oosWinRate) return b.proof.oosWinRate - a.proof.oosWinRate;
        return a.ctfWtBars - b.ctfWtBars;
      })
      .slice(0, 20)
      .map((item, idx) => ({ ...item, setupRank: idx + 1 }));

  const payload: LiveAlertsPayload = {
    source: 'explorer',
    watchlist: params.watchlist,
    timeframes: tfs,
    providerUsed: effectiveProviderId,
    updatedAt: new Date().toISOString(),
    scannedSymbols,
    totalSymbols: symbols.length,
    blueprintSourceRunId,
    hasProvenBlueprints: effectiveRuleCount > 0,
    provenRuleCount: effectiveRuleCount,
    exhaustionBlockedCount,
    ...(fallbackNotice ? { fallbackNotice } : {}),
    ...(isUpstoxMode ? { batchQuoteMs, batchQuoteCount } : {}),
    scanning: false,
    scanProgress: null,
    isStaleSnapshot: false,
    bullAlerts: rankExplorerAlerts(bullAlerts),
    bearAlerts: rankExplorerAlerts(bearAlerts),
  };

  return payload;
}
