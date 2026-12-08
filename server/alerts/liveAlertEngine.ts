import type {
  Candle,
  CandleTf,
  HtfSetupBlueprint,
  HtfSetupFilter,
  LayaCalibrationSummary,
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
  getPersistedBlueprints,
  getPersistedHtfBlueprints,
  getStoredCandles,
} from '../storage/candleStore.ts';

const liveCache = new Map<string, { payload: LiveAlertsPayload; scannedAt: number }>();
const bootstrapInFlight = new Map<LiveAlertSource, Promise<void>>();

async function ensureProvenBlueprintsReady(source: LiveAlertSource): Promise<void> {
  const existing = bootstrapInFlight.get(source);
  if (existing) return existing;

  const job = (async () => {
    if (source === 'explorer') {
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
}

export async function scanLiveReversalAlerts(params: {
  source?: LiveAlertSource;
  watchlist: WatchlistKey;
  timeframes: ScanTf[];
  setupFilter?: HtfSetupFilter;
  forceRefresh?: boolean;
  maxSymbols?: number;
}): Promise<LiveAlertsPayload> {
  const source: LiveAlertSource =
    params.source === 'htf' ? 'htf' : params.source === 'laya' ? 'laya' : 'explorer';
  const tfs: ScanTf[] = params.timeframes.length ? params.timeframes : ['5m', '60m', '1D', '1W'];
  const setupFilter: HtfSetupFilter = params.setupFilter ?? 'ALL';
  const capKey = params.maxSymbols && params.maxSymbols > 0 ? String(params.maxSymbols) : 'default';

  const activeProvider = getActiveDataProvider();
  let effectiveProviderId = activeProvider.id;
  let isUpstoxMode = effectiveProviderId === 'upstox_readonly';

  // Ensure real proven historical rules (N >= 20 && OOS >= 6) exist in SQLite on cold starts
  // (Laya Intel works out of the box from its own macro-weighted System-1 engine)
  if (source !== 'laya') {
    await ensureProvenBlueprintsReady(source);
  }

  const latestRunSig = tfs
    .map((tf) =>
      source === 'htf' || source === 'laya'
        ? getPersistedHtfBlueprints(tf, params.watchlist).runId ?? getPersistedHtfBlueprints(tf).runId ?? 'none'
        : getPersistedBlueprints(tf).runId ?? getPersistedBlueprints().runId ?? 'none'
    )
    .join(',');
  const cacheKey = `${effectiveProviderId}|${source}|${params.watchlist}|${tfs.join(',')}|${setupFilter}|${capKey}|${latestRunSig}`;

  const cached = liveCache.get(cacheKey);
  if (!params.forceRefresh && cached && Date.now() - cached.scannedAt < 90 * 1000) {
    return cached.payload;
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
      const batch = await fetchUpstoxBatchFullMarketQuotes(symbols);
      quoteMap = batch.bySymbol;
      batchQuoteMs = batch.elapsedMs;
      batchQuoteCount = batch.count;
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
      bullAlerts: rankLayaAlerts(bullAlerts),
      bearAlerts: rankLayaAlerts(bearAlerts),
    };

    liveCache.set(cacheKey, { payload, scannedAt: Date.now() });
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
      bullAlerts: rankHtfAlerts(bullAlerts),
      bearAlerts: rankHtfAlerts(bearAlerts),
    };

    if (effectiveRuleCount > 0) {
      liveCache.set(cacheKey, { payload, scannedAt: Date.now() });
    }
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
    bullAlerts: rankExplorerAlerts(bullAlerts),
    bearAlerts: rankExplorerAlerts(bearAlerts),
  };

  if (effectiveRuleCount > 0) {
    liveCache.set(cacheKey, { payload, scannedAt: Date.now() });
  }
  return payload;
}
