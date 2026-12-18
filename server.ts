import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type {
  AuditTf,
  BacktestConfig,
  CandleTf,
  ChartModalPayload,
  DataProviderId,
  HtfBacktestConfig,
  HtfSetupFilter,
  IntradayBacktestConfig,
  IntradayHoldExitMode,
  IntradayScanTf,
  IntradaySessionWindow,
  LiveAlertSource,
  ScanTf,
  SwingSetupFilter,
  SwingTf,
  WatchlistKey,
} from './src/types/lab.ts';
import {
  clearLiveAlertsCache,
  getLiveScanStatus,
  scanAllLiveVariationsInBackground,
  scanLiveReversalAlerts,
} from './server/alerts/liveAlertEngine.ts';
import {
  clearLiveAuditCache,
  getLiveAlertsAudit,
  warmLiveAuditsInBackground,
} from './server/alerts/liveAuditEngine.ts';
import {
  clearSwingAlertsCache,
  getSwingScanStatus,
  scanSwingAlerts,
  triggerSwingBackgroundWarmup,
} from './server/swing/swingAlertEngine.ts';
import {
  clearSwingAuditCache,
  getSwingAlertsAudit,
  warmSwingAuditsInBackground,
} from './server/swing/swingAuditEngine.ts';
import {
  getCachedOrPersistedHtfBacktest,
  getHtfBacktestProgress,
  runHtfBacktest,
  startHtfBacktestAsync,
} from './server/backtest/htfBacktestEngine.ts';
import {
  getBacktestProgress,
  getCachedOrPersistedBacktest,
  runReversalBacktest,
  startReversalBacktestAsync,
} from './server/backtest/reversalBacktestEngine.ts';
import {
  clearIntradayTop20Cache,
  getCachedOrPersistedIntradayBacktest,
  getIntradayBacktestProgress,
  getIntradayTop20Capture,
  getTop3IntradayLevels,
  runIntradayBacktest,
  startIntradayBacktestAsync,
} from './server/backtest/intradayTop20Engine.ts';
import {
  cancelBackfillJob,
  getBackfillStatus,
  startBackfillJob,
} from './server/brokers/backfillQueue.ts';
import {
  clearProviderRuntimeToken,
  configureProviderToken,
  fetchAndPersistCandles,
  fetchUpstoxFullMarketQuote,
  getActiveDataProvider,
  getDataFeedStatusPayload,
  getProviderStoredCandles,
  getRequiredTfsForCtf,
  setActiveDataProvider,
} from './server/brokers/brokerManager.ts';
import {
  ensureAllNseSymbols,
  getWatchlistCounts,
  getWatchlistSymbols,
  isAllNseLoaded,
  isValidSymbol,
} from './server/brokers/nseSession.ts';
import {
  computePureOscillatorSeries,
  getMappedHtf1,
} from './server/indicators/tsiWaveTrendEngine.ts';
import {
  computeAtr14,
  computeAtrRiskLevels,
  computeVolAndVwapMetrics,
} from './server/indicators/upstoxEnrichment.ts';
import {
  clearOiProfileCache,
  getOiProfileForSymbol,
  getOiProfilesBatch,
} from './server/indicators/oiProfileEngine.ts';
import {
  getCandleDb,
  getPersistedIntradayBlueprints,
  getRecentIntradayTop3Alerts,
  getStoredCandles,
  getWarehouseCoverage,
  purgeCandlesBySource,
} from './server/storage/candleStore.ts';
import { getWaveTrendDashboardData } from './server/niftyPulse/wavetrendService.ts';
import {
  ensureAllNseSymbols as ensureNiftyPulseAllNseSymbols,
  getScannerWatchlistCounts,
  getXtsiDashboardData,
  isAllNseLoaded as isNiftyPulseAllNseLoaded,
} from './server/niftyPulse/xtsiService.ts';
import type { UniverseFilter as NiftyPulseUniverseFilter } from './src/niftyPulse/types/market.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const VALID_WATCHLISTS = new Set<WatchlistKey>(['personal', 'fno', 'nifty50', 'nifty500', 'all']);
const NIFTY_PULSE_WATCHLISTS = new Set<NiftyPulseUniverseFilter>(['all', 'personal', 'fno', 'nifty50', 'nifty500']);
const VALID_SCAN_TFS = new Set<ScanTf>(['5m', '60m', '1D', '1W']);
const VALID_PROVIDERS = new Set<DataProviderId>(['yahoo', 'upstox_readonly', 'dhan_readonly']);

function parseWatchlist(val: unknown, fallback: WatchlistKey = 'fno'): WatchlistKey {
  const s = String(val ?? '').trim().toLowerCase() as WatchlistKey;
  return VALID_WATCHLISTS.has(s) ? s : fallback;
}

function parseScanTf(val: unknown, fallback: ScanTf = '5m'): ScanTf {
  const raw = String(val ?? '').trim();
  if (raw === '1H' || raw === '1h') return '60m';
  if (raw === '1d') return '1D';
  if (raw === '1w') return '1W';
  return VALID_SCAN_TFS.has(raw as ScanTf) ? (raw as ScanTf) : fallback;
}

function parseSetupFilter(val: unknown, fallback: HtfSetupFilter = 'PULLBACK'): HtfSetupFilter {
  const raw = String(val ?? '').trim().toUpperCase();
  if (raw === '1H_EARLY_TURN' || raw === 'EARLY_TURN_1H') return 'EARLY_TURN_1H';
  if (raw === 'ALL' || raw === 'PULLBACK' || raw === 'INFLECTION') return raw;
  return fallback;
}

function parseAlertSource(val: unknown): LiveAlertSource {
  const raw = String(val ?? 'intraday').trim().toLowerCase();
  if (raw === 'intraday') return 'intraday';
  if (raw === 'htf') return 'htf';
  if (raw === 'laya') return 'laya';
  return 'explorer';
}

function parseIntradayTf(val: unknown, fallback: IntradayScanTf = '5m'): IntradayScanTf {
  const raw = String(val ?? '').trim();
  if (raw === '1H' || raw === '1h' || raw === '60m') return '60m';
  if (raw === '1D' || raw === '1d') return '1D';
  if (raw === '5m' || raw === '5M') return '5m';
  return fallback;
}

function parseSessionWindow(
  val: unknown,
  fallback: IntradaySessionWindow = 'ALL'
): IntradaySessionWindow {
  const raw = String(val ?? '').trim().toUpperCase();
  if (raw === 'OPENING' || raw === 'MIDDAY' || raw === 'AFTERNOON' || raw === 'ALL') return raw;
  return fallback;
}

function parseHoldExitMode(
  val: unknown,
  fallback: IntradayHoldExitMode = '12b'
): IntradayHoldExitMode {
  const raw = String(val ?? '').trim().toLowerCase();
  if (raw === '6b' || raw === '12b' || raw === '24b' || raw === 'eod_1520') return raw;
  return fallback;
}

function parseAuditTf(val: unknown): AuditTf {
  const raw = String(val ?? '1D').trim();
  if (raw === '1H' || raw === '1h' || raw === '60m') return '60m';
  if (raw === '5m' || raw === '5M') return '5m';
  return '1D';
}

function parseSwingTf(val: unknown, fallback: SwingTf = '1D'): SwingTf {
  const raw = String(val ?? '').trim();
  if (raw === '1H' || raw === '1h' || raw === '60m') return '60m';
  if (raw === '1D' || raw === '1d') return '1D';
  if (raw === '1W' || raw === '1w') return '1W';
  return fallback;
}

function parseSwingSetupType(val: unknown, fallback: SwingSetupFilter = 'ALL'): SwingSetupFilter {
  const raw = String(val ?? '').trim().toUpperCase();
  if (raw === 'PULLBACK' || raw === 'REVERSAL' || raw === 'ALL') return raw;
  return fallback;
}

function defaultLookbackDays(tf: ScanTf): number {
  switch (tf) {
    case '5m':
      return 180;
    case '60m':
      return 365;
    case '1D':
      return 1825;
    case '1W':
      return 3650;
    default:
      return 180;
  }
}

async function createServer() {
  // Initialize SQLite schema immediately on boot
  getCandleDb();

  const app = express();
  app.use(express.json({ limit: '1mb' }));

  // =========================================================================
  // HEALTH & WATCHLIST DIRECTORY
  // =========================================================================

  app.get('/api/health', (_req, res) => {
    const cov = getWarehouseCoverage();
    const provider = getActiveDataProvider();
    res.json({
      ok: true,
      service: '2x TSI WaveTrend Reversal Lab',
      activeProvider: provider.id,
      deepIntradayEnabled: provider.id !== 'yahoo',
      supportedTimeframes: ['5m', '60m', '1D', '1W'],
      warehouse: {
        totalCandles: cov.totalCandles,
        totalSymbols: cov.totalSymbols,
        dbSizeKb: cov.dbSizeKb,
      },
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/watchlists', async (req, res) => {
    try {
      if (req.query.loadAll === '1' || req.query.watchlist === 'all') {
        await ensureAllNseSymbols();
      }
      const counts = getWatchlistCounts();
      const selected = req.query.watchlist ? parseWatchlist(req.query.watchlist) : null;
      res.json({
        counts,
        allNseLoaded: isAllNseLoaded(),
        watchlists: [
          { key: 'nifty50', label: 'Nifty 50', count: counts.nifty50 },
          { key: 'personal', label: 'Personal 143', count: counts.personal },
          { key: 'fno', label: 'NSE F&O', count: counts.fno },
          { key: 'nifty500', label: 'Nifty 500 + Indices', count: counts.nifty500 },
          { key: 'all', label: 'All NSE Directory', count: counts.all },
        ],
        symbols: selected ? getWatchlistSymbols(selected) : undefined,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to load watchlists' });
    }
  });

  // =========================================================================
  // MODULE 1: READ-ONLY DATA FEED & PERSISTENT SQLITE WAREHOUSE
  // =========================================================================

  const handleDataFeedStatus = (_req: express.Request, res: express.Response) => {
    res.json(getDataFeedStatusPayload());
  };

  const handleDataFeedSelect = (req: express.Request, res: express.Response) => {
    const rawId = String(req.body?.providerId ?? req.body?.brokerId ?? '')
      .trim()
      .toLowerCase() as DataProviderId;
    if (!VALID_PROVIDERS.has(rawId)) {
      res.status(400).json({
        error: 'Invalid providerId. Allowed: yahoo, upstox_readonly, dhan_readonly',
      });
      return;
    }
    const result = setActiveDataProvider(rawId);
    if (!result.ok) {
      res.status(400).json({ error: result.error, status: getDataFeedStatusPayload() });
      return;
    }
    clearLiveAlertsCache();
    clearLiveAuditCache();
    clearSwingAlertsCache();
    clearSwingAuditCache();
    clearOiProfileCache();
    clearIntradayTop20Cache();
    res.json({ ok: true, status: getDataFeedStatusPayload() });
  };

  app.get('/api/brokers/status', handleDataFeedStatus);
  app.get('/api/datafeed/status', handleDataFeedStatus);
  app.post('/api/brokers/select', handleDataFeedSelect);
  app.post('/api/datafeed/select', handleDataFeedSelect);

  app.post('/api/datafeed/configure', async (req, res) => {
    try {
      const rawId = String(req.body?.providerId ?? '')
        .trim()
        .toLowerCase();
      if (rawId !== 'upstox_readonly' && rawId !== 'dhan_readonly') {
        res.status(400).json({
          error: 'Invalid providerId. Allowed: upstox_readonly, dhan_readonly',
        });
        return;
      }
      const accessToken = typeof req.body?.accessToken === 'string' ? req.body.accessToken : '';
      const clientId = typeof req.body?.clientId === 'string' ? req.body.clientId : undefined;
      const activate = req.body?.activate !== false;
      const verify = req.body?.verify !== false;

      const result = await configureProviderToken({
        providerId: rawId,
        accessToken,
        clientId,
        activate,
        verify,
      });
      if (!result.ok) {
        res.status(400).json({ error: result.error, status: result.status });
        return;
      }
      clearLiveAlertsCache();
      clearLiveAuditCache();
      clearSwingAlertsCache();
      clearSwingAuditCache();
      clearOiProfileCache();
      clearIntradayTop20Cache();
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        ok: true,
        verifiedQuote: result.verifiedQuote ?? null,
        status: result.status,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to configure data provider token',
      });
    }
  });

  app.delete('/api/datafeed/configure', (req, res) => {
    const rawId = String(req.body?.providerId ?? req.query?.providerId ?? '')
      .trim()
      .toLowerCase();
    if (rawId !== 'upstox_readonly' && rawId !== 'dhan_readonly') {
      res.status(400).json({
        error: 'Invalid providerId. Allowed: upstox_readonly, dhan_readonly',
      });
      return;
    }
    const status = clearProviderRuntimeToken(rawId);
    clearLiveAlertsCache();
    clearLiveAuditCache();
    clearSwingAlertsCache();
    clearSwingAuditCache();
    clearOiProfileCache();
    clearIntradayTop20Cache();
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, status });
  });

  app.get('/api/datafeed/upstox/quote', async (req, res) => {
    try {
      const rawSym = String(req.query.symbol ?? 'NIFTY').trim();
      const target =
        rawSym.toUpperCase() === 'NIFTY' || rawSym.toUpperCase() === 'NIFTY 50'
          ? 'NSE_INDEX|Nifty 50'
          : isValidSymbol(rawSym.toUpperCase())
            ? rawSym.toUpperCase()
            : 'NSE_INDEX|Nifty 50';
      const quote = await fetchUpstoxFullMarketQuote(target);
      if (!quote) {
        res.status(404).json({ error: `No Upstox Full Market Quote returned for ${target}` });
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ok: true, quote });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to fetch Upstox Full Market Quote',
      });
    }
  });

  app.get('/api/warehouse/summary', (_req, res) => {
    const cov = getWarehouseCoverage();
    res.json({
      ...cov,
      watchlistCounts: getWatchlistCounts(),
      allNseLoaded: isAllNseLoaded(),
      backfill: getBackfillStatus(),
    });
  });

  app.get('/api/backfill/status', (_req, res) => {
    res.json(getBackfillStatus());
  });

  app.post('/api/backfill/start', async (req, res) => {
    try {
      const watchlist = parseWatchlist(req.body?.watchlist, 'fno');
      const rawTfs = Array.isArray(req.body?.timeframes)
        ? req.body.timeframes
        : ['5m', '60m', '1D', '1W'];
      const timeframes = rawTfs
        .map((t: unknown) => parseScanTf(t, '1D'))
        .filter((t: CandleTf, i: number, arr: CandleTf[]) => arr.indexOf(t) === i);

      const forceRefresh = Boolean(req.body?.forceRefresh);
      const maxSymbols =
        req.body?.maxSymbols != null ? Math.max(1, Math.min(2500, Number(req.body.maxSymbols))) : undefined;

      const status = await startBackfillJob({
        watchlist,
        timeframes: timeframes.length ? timeframes : ['5m', '60m', '1D', '1W'],
        forceRefresh,
        maxSymbols,
      });
      res.json(status);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Backfill start failed' });
    }
  });

  app.post('/api/backfill/cancel', (_req, res) => {
    res.json(cancelBackfillJob());
  });

  /**
   * PHASE 1.1 (STRICTLY UPSTOX-ONLY):
   * Parameterized purge of stale Yahoo Finance cached candles when Upstox Read-Only is active,
   * followed by an optional Upstox backfill job. Strictly rejected in Yahoo mode.
   */
  app.post('/api/warehouse/purge-yahoo', async (req, res) => {
    try {
      const provider = getActiveDataProvider();
      if (provider.id !== 'upstox_readonly') {
        res.status(400).json({
          error:
            'Purging Yahoo cache is only available when Upstox Read-Only Market Data is active.',
        });
        return;
      }

      const purged = purgeCandlesBySource('yahoo');
      clearLiveAlertsCache();
      clearLiveAuditCache();
      clearSwingAlertsCache();
      clearSwingAuditCache();
      clearIntradayTop20Cache();

      const shouldBackfill = req.body?.startBackfill !== false;
      let backfillStatus = getBackfillStatus();
      if (shouldBackfill) {
        const watchlist = parseWatchlist(req.body?.watchlist, 'fno');
        const rawTfs = Array.isArray(req.body?.timeframes)
          ? req.body.timeframes
          : ['5m', '60m', '1D', '1W'];
        const timeframes = rawTfs
          .map((t: unknown) => parseScanTf(t, '1D'))
          .filter((t: CandleTf, i: number, arr: CandleTf[]) => arr.indexOf(t) === i);
        const maxSymbols =
          req.body?.maxSymbols != null
            ? Math.max(1, Math.min(2500, Number(req.body.maxSymbols)))
            : undefined;

        backfillStatus = await startBackfillJob({
          watchlist,
          timeframes: timeframes.length ? timeframes : ['5m', '60m', '1D', '1W'],
          forceRefresh: true,
          maxSymbols,
        });
      }

      res.json({
        ok: true,
        deletedRows: purged.deletedRows,
        backfill: backfillStatus,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to purge Yahoo cache',
      });
    }
  });

  // =========================================================================
  // MODULE 3: PURE OSCILLATOR REVERSAL DISCOVERY BACKTEST ENGINE
  // =========================================================================

  app.get('/api/backtest/status', (_req, res) => {
    res.json(getBacktestProgress());
  });

  app.post('/api/backtest/run', async (req, res) => {
    try {
      const watchlist = parseWatchlist(req.body?.watchlist, 'fno');
      const timeframe = parseScanTf(req.body?.timeframe, '5m');
      const fallbackLookback = defaultLookbackDays(timeframe);
      const lookbackDays = Math.max(5, Math.min(5500, Number(req.body?.lookbackDays ?? fallbackLookback)));
      const entryMode = req.body?.entryMode === 'signal_close' ? 'signal_close' : 'next_open';
      const defaultCost = timeframe === '1D' || timeframe === '1W' ? 15 : 6.5;
      const costBps = Math.max(0, Math.min(50, Number(req.body?.costBps ?? defaultCost)));
      const maxSymbols =
        req.body?.maxSymbols != null && Number(req.body.maxSymbols) > 0
          ? Math.max(5, Math.min(600, Number(req.body.maxSymbols)))
          : undefined;
      const runAsync = Boolean(req.body?.async);

      const config: BacktestConfig = {
        watchlist,
        timeframe,
        lookbackDays,
        entryMode,
        costBps,
        maxSymbols,
      };

      if (runAsync) {
        const progress = startReversalBacktestAsync(config);
        res.status(202).json({ started: true, progress });
        return;
      }

      const result = await runReversalBacktest(config);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Backtest execution failed' });
    }
  });

  app.get('/api/backtest/top-setups', (req, res) => {
    const tf = req.query.timeframe ? parseScanTf(req.query.timeframe) : undefined;
    const wl = req.query.watchlist ? parseWatchlist(req.query.watchlist) : undefined;
    const latest = getCachedOrPersistedBacktest(tf, wl) || getCachedOrPersistedBacktest();
    if (!latest) {
      res.json({
        hasResult: false,
        progress: getBacktestProgress(),
        result: null,
      });
      return;
    }
    res.json({
      hasResult: true,
      progress: getBacktestProgress(),
      result: latest,
    });
  });

  // =========================================================================
  // MODULE 3B: MULTI-TIMEFRAME HTF BACKTEST ENGINE
  // =========================================================================

  app.get('/api/htf-backtest/status', (_req, res) => {
    res.json(getHtfBacktestProgress());
  });

  app.post('/api/htf-backtest/run', async (req, res) => {
    try {
      const watchlist = parseWatchlist(req.body?.watchlist, 'fno');
      const timeframe = parseScanTf(req.body?.timeframe, '1D');
      const setupFilter = parseSetupFilter(req.body?.setupFilter, 'PULLBACK');
      const fallbackLookback = defaultLookbackDays(timeframe);
      const lookbackDays = Math.max(5, Math.min(5500, Number(req.body?.lookbackDays ?? fallbackLookback)));
      const entryMode = req.body?.entryMode === 'signal_close' ? 'signal_close' : 'next_open';
      const defaultCost = timeframe === '1D' || timeframe === '1W' ? 15 : 6.5;
      const costBps = Math.max(0, Math.min(50, Number(req.body?.costBps ?? defaultCost)));
      const maxSymbols =
        req.body?.maxSymbols != null && Number(req.body.maxSymbols) > 0
          ? Math.max(5, Math.min(600, Number(req.body.maxSymbols)))
          : undefined;
      const runAsync = Boolean(req.body?.async);

      const config: HtfBacktestConfig = {
        watchlist,
        timeframe,
        setupFilter,
        lookbackDays,
        entryMode,
        costBps,
        maxSymbols,
      };

      if (runAsync) {
        const progress = startHtfBacktestAsync(config);
        res.status(202).json({ started: true, progress });
        return;
      }

      const result = await runHtfBacktest(config);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'HTF backtest execution failed' });
    }
  });

  app.get('/api/htf-backtest/results', (req, res) => {
    const tf = req.query.timeframe ? parseScanTf(req.query.timeframe) : undefined;
    const wl = req.query.watchlist ? parseWatchlist(req.query.watchlist) : undefined;
    const sf = req.query.setupFilter ? parseSetupFilter(req.query.setupFilter) : undefined;
    const latest =
      getCachedOrPersistedHtfBacktest(tf, wl, sf) ||
      getCachedOrPersistedHtfBacktest(tf, wl) ||
      getCachedOrPersistedHtfBacktest();
    if (!latest) {
      res.json({
        hasResult: false,
        progress: getHtfBacktestProgress(),
        result: null,
      });
      return;
    }
    res.json({
      hasResult: true,
      progress: getHtfBacktestProgress(),
      result: latest,
    });
  });

  // =========================================================================
  // MODULE 3C: 30-DAY TOP-20 DAILY PERFORMERS LEVEL CAPTURE & INTRADAY BACKTEST
  // =========================================================================

  app.get('/api/intraday-top20/capture', async (req, res) => {
    try {
      const watchlist = parseWatchlist(req.query.watchlist, 'fno');
      const forceRefresh = req.query.force === '1' || req.query.force === 'true';
      const maxSymbols = req.query.maxSymbols
        ? Math.max(5, Math.min(250, Number(req.query.maxSymbols)))
        : undefined;
      const payload = await getIntradayTop20Capture({
        watchlist,
        forceRefresh,
        maxSymbols,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json(payload);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Top-20 intraday level capture failed',
      });
    }
  });

  app.get('/api/intraday-backtest/status', (_req, res) => {
    res.json(getIntradayBacktestProgress());
  });

  app.post('/api/intraday-backtest/run', async (req, res) => {
    try {
      const watchlist = parseWatchlist(req.body?.watchlist, 'fno');
      const timeframe = parseIntradayTf(req.body?.timeframe, '5m');
      const sessionWindow = parseSessionWindow(req.body?.sessionWindow, 'ALL');
      const holdExitMode = parseHoldExitMode(req.body?.holdExitMode, '12b');
      const costBps = Math.max(0, Math.min(50, Number(req.body?.costBps ?? 6.5)));
      const maxSymbols =
        req.body?.maxSymbols != null && Number(req.body.maxSymbols) > 0
          ? Math.max(5, Math.min(600, Number(req.body.maxSymbols)))
          : undefined;
      const runAsync = Boolean(req.body?.async);

      const config: IntradayBacktestConfig = {
        watchlist,
        timeframe,
        sessionWindow,
        holdExitMode,
        costBps,
        maxSymbols,
      };

      if (runAsync) {
        const progress = startIntradayBacktestAsync(config);
        res.status(202).json({ started: true, progress });
        return;
      }

      const result = await runIntradayBacktest(config);
      res.json(result);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Intraday backtest execution failed',
      });
    }
  });

  app.get('/api/intraday-backtest/results', (req, res) => {
    const tf = req.query.timeframe ? parseIntradayTf(req.query.timeframe) : undefined;
    const wl = req.query.watchlist ? parseWatchlist(req.query.watchlist) : undefined;
    const sw = req.query.sessionWindow ? parseSessionWindow(req.query.sessionWindow) : undefined;
    const hm = req.query.holdExitMode ? parseHoldExitMode(req.query.holdExitMode) : undefined;

    const latest =
      getCachedOrPersistedIntradayBacktest(tf, wl, sw, hm) ||
      getCachedOrPersistedIntradayBacktest(tf, wl) ||
      getCachedOrPersistedIntradayBacktest();

    const resultsByTimeframe: Record<string, unknown> = {};
    for (const scanTf of ['5m', '60m', '1D'] as const) {
      const r =
        getCachedOrPersistedIntradayBacktest(scanTf, wl, sw, hm) ||
        getCachedOrPersistedIntradayBacktest(scanTf, wl) ||
        getCachedOrPersistedIntradayBacktest(scanTf);
      if (r) resultsByTimeframe[scanTf] = r;
    }

    if (!latest) {
      res.json({
        hasResult: false,
        progress: getIntradayBacktestProgress(),
        result: null,
        resultsByTimeframe,
      });
      return;
    }

    res.json({
      hasResult: true,
      progress: getIntradayBacktestProgress(),
      result: latest,
      resultsByTimeframe,
    });
  });

  app.get('/api/intraday-backtest/top3-levels', (req, res) => {
    try {
      const watchlist = parseWatchlist(req.query.watchlist, 'fno');
      const payload = getTop3IntradayLevels(watchlist);
      res.setHeader('Cache-Control', 'no-store');
      res.json(payload);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to load Top-3 intraday entry levels',
      });
    }
  });

  app.get('/api/intraday-backtest/alerts', (req, res) => {
    try {
      const rawLimit = Number(req.query.limit ?? 30);
      const limit = Number.isFinite(rawLimit)
        ? Math.max(1, Math.min(100, Math.floor(rawLimit)))
        : 30;
      const rawTf = String(req.query.timeframe ?? 'ALL').trim();
      const timeframeFilter: 'ALL' | '5m' | '60m' | '1D' =
        rawTf === '5m' || rawTf === '60m' || rawTf === '1D' ? rawTf : 'ALL';
      const rawConsec = String(req.query.consecutiveTf ?? 'NONE').trim();
      const consecutiveTfFilter: 'NONE' | 'ANY_PAIR' | '5M_1H' | '1H_1D' =
        rawConsec === 'ANY_PAIR' || rawConsec === '5M_1H' || rawConsec === '1H_1D'
          ? rawConsec
          : 'NONE';
      const { alerts, bullAlerts, bearAlerts, totalCount, countsByTf, countsByConsecutive } =
        getRecentIntradayTop3Alerts(limit, undefined, timeframeFilter, consecutiveTfFilter);
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        alerts,
        bullAlerts,
        bearAlerts,
        totalCount,
        perSideLimit: limit,
        timeframeFilter,
        consecutiveTfFilter,
        countsByTf,
        countsByConsecutive,
        updatedAt: new Date().toISOString(),
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to load Top-3 intraday alerts',
      });
    }
  });

  // =========================================================================
  // MODULE 4: LIVE REVERSAL ALERTS & CLEAN INTERACTIVE CHART DATA
  // =========================================================================

  app.get('/api/alerts/live/status', (req, res) => {
    try {
      const source = parseAlertSource(req.query.source);
      const watchlist = parseWatchlist(req.query.watchlist, 'fno');
      const setupFilter = req.query.setupFilter ? parseSetupFilter(req.query.setupFilter, 'ALL') : 'ALL';
      const rawTfStr = String(req.query.timeframes ?? '5m,60m,1D,1W');
      const timeframes = rawTfStr
        .split(',')
        .map((s) => parseScanTf(s.trim()))
        .filter((v, i, a) => a.indexOf(v) === i);
      const maxSymbols = req.query.maxSymbols
        ? Math.max(5, Math.min(250, Number(req.query.maxSymbols)))
        : undefined;
      const since = typeof req.query.since === 'string' && req.query.since.trim()
        ? req.query.since.trim()
        : null;

      const status = getLiveScanStatus({
        source,
        watchlist,
        timeframes: timeframes.length ? timeframes : ['5m'],
        setupFilter,
        maxSymbols,
        since,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json(status);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Live alert status check failed' });
    }
  });

  app.get('/api/alerts/live', async (req, res) => {
    try {
      const source = parseAlertSource(req.query.source);
      const watchlist = parseWatchlist(req.query.watchlist, 'fno');
      const setupFilter = req.query.setupFilter ? parseSetupFilter(req.query.setupFilter, 'ALL') : 'ALL';
      const rawTfStr = String(req.query.timeframes ?? '5m,60m,1D,1W');
      const timeframes = rawTfStr
        .split(',')
        .map((s) => parseScanTf(s.trim()))
        .filter((v, i, a) => a.indexOf(v) === i);
      const forceRefresh = req.query.force === '1' || req.query.force === 'true';
      const poll = req.query.poll === '1' || req.query.poll === 'true';
      const maxSymbols = req.query.maxSymbols
        ? Math.max(5, Math.min(250, Number(req.query.maxSymbols)))
        : undefined;

      const payload = await scanLiveReversalAlerts({
        source,
        watchlist,
        timeframes: timeframes.length ? timeframes : ['5m'],
        setupFilter,
        forceRefresh,
        maxSymbols,
        poll,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json(payload);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Live alert scan failed' });
    }
  });

  app.get('/api/alerts/audit', async (req, res) => {
    try {
      const source = parseAlertSource(req.query.source);
      const watchlist = parseWatchlist(req.query.watchlist, 'fno');
      const setupFilter = req.query.setupFilter ? parseSetupFilter(req.query.setupFilter, 'ALL') : 'ALL';
      const auditTf = parseAuditTf(req.query.auditTf);
      const forceRefresh = req.query.force === '1' || req.query.force === 'true';
      const maxSymbols = req.query.maxSymbols
        ? Math.max(5, Math.min(250, Number(req.query.maxSymbols)))
        : undefined;

      const payload = await getLiveAlertsAudit({
        source,
        watchlist,
        setupFilter,
        auditTf,
        forceRefresh,
        maxSymbols,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json(payload);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : '30-day audit failed' });
    }
  });

  // =========================================================================
  // MODULE 4B: SWING TRADES ENGINE (MULTI-DAY PULLBACK & REVERSAL SETUPS)
  // =========================================================================

  app.get('/api/swing/live/status', (req, res) => {
    try {
      const watchlist = parseWatchlist(req.query.watchlist, 'fno');
      const setupType = parseSwingSetupType(req.query.setupType, 'ALL');
      const rawTfStr = String(req.query.timeframes ?? '1D,1W');
      const timeframes = rawTfStr
        .split(',')
        .map((s) => parseSwingTf(s.trim(), '1D'))
        .filter((v, i, a) => a.indexOf(v) === i);
      const maxSymbols = req.query.maxSymbols
        ? Math.max(5, Math.min(250, Number(req.query.maxSymbols)))
        : undefined;
      const since =
        typeof req.query.since === 'string' && req.query.since.trim()
          ? req.query.since.trim()
          : null;

      const status = getSwingScanStatus({
        watchlist,
        timeframes: timeframes.length ? timeframes : ['1D', '1W'],
        setupType,
        maxSymbols,
        since,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json(status);
    } catch (err) {
      res
        .status(500)
        .json({ error: err instanceof Error ? err.message : 'Swing scan status check failed' });
    }
  });

  app.get('/api/swing/live', async (req, res) => {
    try {
      const watchlist = parseWatchlist(req.query.watchlist, 'fno');
      const setupType = parseSwingSetupType(req.query.setupType, 'ALL');
      const rawTfStr = String(req.query.timeframes ?? '1D,1W');
      const timeframes = rawTfStr
        .split(',')
        .map((s) => parseSwingTf(s.trim(), '1D'))
        .filter((v, i, a) => a.indexOf(v) === i);
      const forceRefresh = req.query.force === '1' || req.query.force === 'true';
      const poll = req.query.poll === '1' || req.query.poll === 'true';
      const maxSymbols = req.query.maxSymbols
        ? Math.max(5, Math.min(250, Number(req.query.maxSymbols)))
        : undefined;

      const payload = await scanSwingAlerts({
        watchlist,
        timeframes: timeframes.length ? timeframes : ['1D', '1W'],
        setupType,
        forceRefresh,
        maxSymbols,
        poll,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json(payload);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Swing trade scan failed' });
    }
  });

  app.get('/api/swing/audit', async (req, res) => {
    try {
      const watchlist = parseWatchlist(req.query.watchlist, 'fno');
      const setupType = parseSwingSetupType(req.query.setupType, 'ALL');
      const forceRefresh = req.query.force === '1' || req.query.force === 'true';
      const maxSymbols = req.query.maxSymbols
        ? Math.max(5, Math.min(250, Number(req.query.maxSymbols)))
        : undefined;

      const payload = await getSwingAlertsAudit({
        watchlist,
        setupType,
        forceRefresh,
        maxSymbols,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json(payload);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Swing 30-day audit failed' });
    }
  });

  // =========================================================================
  // MODULE 4C: UPSTOX-ONLY ON-DEMAND OPTION CHAIN OI PROFILE ENDPOINTS
  // =========================================================================

  app.get('/api/oi/profile/:symbol', async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      if (getActiveDataProvider().id !== 'upstox_readonly') {
        res.json({ enabled: false, profile: null });
        return;
      }
      const rawSym = String(req.params.symbol || '').trim().toUpperCase();
      if (!isValidSymbol(rawSym)) {
        res.status(400).json({ error: 'Invalid NSE symbol format' });
        return;
      }
      const rawAtr = req.query.atr14 != null ? Number(req.query.atr14) : undefined;
      const atr14 =
        rawAtr != null && Number.isFinite(rawAtr) && rawAtr > 0 ? rawAtr : undefined;
      const forceRefresh = req.query.force === '1' || req.query.force === 'true';

      const profile = await getOiProfileForSymbol(rawSym, { atr14, forceRefresh });
      res.json({ enabled: true, profile });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'OI profile fetch failed';
      if (msg === 'RATE_LIMIT_429') {
        res.status(429).json({ error: 'Upstox Option Chain rate limit reached; retry shortly.' });
        return;
      }
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/oi/batch', async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      if (getActiveDataProvider().id !== 'upstox_readonly') {
        res.json({
          enabled: false,
          profiles: {},
          fetchedCount: 0,
          cachedCount: 0,
          rateLimited: false,
        });
        return;
      }
      const rawList = Array.isArray(req.body?.symbols) ? req.body.symbols : [];
      const validSymbols: string[] = [];
      const seen = new Set<string>();
      for (const item of rawList) {
        if (typeof item !== 'string') continue;
        const sym = item.trim().toUpperCase();
        if (!sym || seen.has(sym) || !isValidSymbol(sym)) continue;
        seen.add(sym);
        validSymbols.push(sym);
        if (validSymbols.length >= 40) break;
      }

      const atrBySymbol: Record<string, number> = {};
      if (req.body?.atrBySymbol && typeof req.body.atrBySymbol === 'object') {
        for (const [k, v] of Object.entries(req.body.atrBySymbol as Record<string, unknown>)) {
          const sym = k.trim().toUpperCase();
          const num = Number(v);
          if (seen.has(sym) && Number.isFinite(num) && num > 0) {
            atrBySymbol[sym] = num;
          }
        }
      }

      const result = await getOiProfilesBatch(validSymbols, atrBySymbol);
      res.json({
        enabled: true,
        ...result,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Batch OI profile fetch failed',
      });
    }
  });

  app.get('/api/chart/:symbol', async (req, res) => {
    try {
      const rawSym = String(req.params.symbol || '').trim().toUpperCase();
      if (!isValidSymbol(rawSym)) {
        res.status(400).json({ error: 'Invalid NSE symbol format' });
        return;
      }
      const timeframe = parseScanTf(req.query.tf ?? req.query.timeframe, '5m');
      const htf1 = getMappedHtf1(timeframe);
      const reqTfs = getRequiredTfsForCtf(timeframe);
      const provider = getActiveDataProvider();
      const isUpstox = provider.id === 'upstox_readonly';

      const readSymCandles = (tf: CandleTf) =>
        isUpstox
          ? getProviderStoredCandles(rawSym, tf, undefined, undefined, 'upstox_readonly')
          : getStoredCandles(rawSym, tf);

      for (const tf of reqTfs) {
        const stored = readSymCandles(tf);
        const minBars = tf === '1M' ? 36 : tf === '1W' ? 60 : 70;
        if (stored.length < minBars) {
          await fetchAndPersistCandles(rawSym, tf, false).catch(() => null);
        }
      }

      const ctfCandles = readSymCandles(timeframe);
      if (ctfCandles.length < 30) {
        res.status(404).json({ error: `Insufficient ${timeframe} candle history stored for ${rawSym}` });
        return;
      }

      const htf1Candles = htf1 === timeframe ? ctfCandles : readSymCandles(htf1);

      const indicatorBars = computePureOscillatorSeries({
        ctf: timeframe,
        ctfCandles,
        htf1Candles,
      });

      // Limit chart window to latest 320 bars while preserving full indicator warmup
      const chartCandles = ctfCandles.slice(-320);
      const firstChartTime = chartCandles[0]?.time ?? 0;
      const chartIndicators = indicatorBars.filter((b) => b.time >= firstChartTime);

      // PHASE 2.4 / 2.5 (STRICTLY UPSTOX-ONLY): attach ATR(14) Stop/Target & Vol/VWAP levels
      let upstoxRiskLevels: ChartModalPayload['upstoxRiskLevels'];
      if (isUpstox && ctfCandles.length >= 16) {
        const lastClose = ctfCandles[ctfCandles.length - 1].close;
        const atr14 = computeAtr14(ctfCandles, 14);
        if (atr14 !== null && atr14 > 0 && lastClose > 0) {
          const bull = computeAtrRiskLevels(lastClose, 'BULL', atr14);
          const bear = computeAtrRiskLevels(lastClose, 'BEAR', atr14);
          const intraday5m =
            timeframe === '5m' ? ctfCandles : readSymCandles('5m');
          const volVwap = computeVolAndVwapMetrics(ctfCandles, timeframe, undefined, intraday5m);
          upstoxRiskLevels = {
            atr14: Math.round(atr14 * 100) / 100,
            stopLossBull: bull.stopLoss,
            targetBull: bull.targetPrice,
            stopLossBear: bear.stopLoss,
            targetBear: bear.targetPrice,
            riskReward: bull.riskReward,
            volRatio: volVwap.volRatio,
            vwapDistAtr: volVwap.vwapDistAtr,
          };
        }
      }

      const payload: ChartModalPayload = {
        symbol: rawSym,
        timeframe,
        htf1,
        providerUsed: provider.id,
        candles: chartCandles,
        indicatorBars: chartIndicators,
        tradeOverlay: null,
        ...(upstoxRiskLevels ? { upstoxRiskLevels } : {}),
      };
      res.json(payload);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to build chart data' });
    }
  });

  // =========================================================================
  // NIFTY_PULSE VERBATIM SCANNERS: X TSI SCANNER & WAVETREND SCANNER
  // =========================================================================

  app.get('/api/watchlists/counts', async (req, res) => {
    const includeAllNse = req.query.includeAllNse === '1' || req.query.includeAllNse === 'true';
    if (includeAllNse) {
      await ensureNiftyPulseAllNseSymbols().catch(() => null);
    }
    res.json({ counts: getScannerWatchlistCounts(), allNseLoaded: isNiftyPulseAllNseLoaded() });
  });

  app.get('/api/xtsi', async (req, res) => {
    const rawWl = String(req.query.watchlist || 'personal').toLowerCase() as NiftyPulseUniverseFilter;
    const watchlist: NiftyPulseUniverseFilter = NIFTY_PULSE_WATCHLISTS.has(rawWl) ? rawWl : 'personal';
    const force = req.query.refresh === '1' || req.query.refresh === 'true';
    try {
      const data = await getXtsiDashboardData(watchlist, force);
      res.setHeader('Cache-Control', 'no-store');
      res.json(data);
    } catch (err: any) {
      console.error('[API /xtsi] Error:', err?.message || err);
      res.status(502).json({
        error: 'Unable to compute X TSI signals right now. Please retry.',
      });
    }
  });

  app.get('/api/wavetrend', async (req, res) => {
    const rawWl = String(req.query.watchlist || 'personal').toLowerCase() as NiftyPulseUniverseFilter;
    const watchlist: NiftyPulseUniverseFilter = NIFTY_PULSE_WATCHLISTS.has(rawWl) ? rawWl : 'personal';
    const force = req.query.refresh === '1' || req.query.refresh === 'true';
    try {
      const data = await getWaveTrendDashboardData(watchlist, force);
      res.setHeader('Cache-Control', 'no-store');
      res.json(data);
    } catch (err: any) {
      console.error('[API /wavetrend] Error:', err?.message || err);
      res.status(502).json({
        error: 'Unable to compute WaveTrend signals right now. Please retry.',
      });
    }
  });

  // =========================================================================
  // VITE DEV MIDDLEWARE OR PRODUCTION STATIC ASSETS
  // =========================================================================

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  const PORT = Number(process.env.PORT) || 3000;
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[2x TSI WaveTrend Reversal Lab] listening on http://0.0.0.0:${PORT}`);

    // Non-blocking startup warm-up (2s after port binds):
    // Checks default F&O snapshots (>15 min stale or missing) and warms Swing Trades first, then Live Alerts.
    const STARTUP_STALE_MS = 15 * 60 * 1000;
    setTimeout(() => {
      void (async () => {
        try {
          if (
            getPersistedIntradayBlueprints('5m', 'fno').blueprints.length === 0 ||
            getPersistedIntradayBlueprints('60m', 'fno').blueprints.length === 0 ||
            getPersistedIntradayBlueprints('1D', 'fno').blueprints.length === 0
          ) {
            await runIntradayBacktest({
              watchlist: 'fno',
              timeframe: '5m',
              sessionWindow: 'ALL',
              holdExitMode: '12b',
              costBps: 6.5,
              maxSymbols: 45,
            }).catch(() => null);
          }
          await scanAllLiveVariationsInBackground({
            watchlist: 'fno',
            timeframes: ['5m', '60m', '1D', '1W'],
            activeSource: 'intraday',
            forceRefresh: false,
            staleAfterMs: STARTUP_STALE_MS,
          });
          await warmLiveAuditsInBackground({
            watchlist: 'fno',
            staleAfterMs: STARTUP_STALE_MS,
          });
          await getIntradayTop20Capture({
            watchlist: 'fno',
            forceRefresh: false,
          }).catch(() => null);
          await triggerSwingBackgroundWarmup({
            watchlist: 'fno',
            timeframes: ['1D', '1W'],
            forceRefresh: false,
            staleAfterMs: STARTUP_STALE_MS,
          });
          await warmSwingAuditsInBackground({
            watchlist: 'fno',
            staleAfterMs: STARTUP_STALE_MS,
          });
        } catch (err) {
          console.error('[StartupWarmup] Background warm-up error:', err);
        }
      })();
    }, 2000);
  });
}

createServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
