import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type {
  BacktestConfig,
  BrokerId,
  CandleTf,
  ChartModalPayload,
  ScanTf,
  WatchlistKey,
} from './src/types/lab.ts';
import { scanLiveReversalAlerts } from './server/alerts/liveAlertEngine.ts';
import {
  getBacktestProgress,
  getCachedOrPersistedBacktest,
  runReversalBacktest,
} from './server/backtest/reversalBacktestEngine.ts';
import {
  cancelBackfillJob,
  getBackfillStatus,
  startBackfillJob,
} from './server/brokers/backfillQueue.ts';
import {
  fetchAndPersistCandles,
  getActiveBroker,
  getBrokerStatusPayload,
  getRequiredTfsForCtf,
  setActiveBroker,
} from './server/brokers/brokerManager.ts';
import {
  ensureAllNseSymbols,
  getWatchlistCounts,
  getWatchlistSymbols,
  isAllNseLoaded,
  isValidSymbol,
} from './server/brokers/nseSession.ts';
import { readSmc } from './server/indicators/smcEngine.ts';
import {
  computeTsiWaveTrendSeries,
  getMappedHtfs,
} from './server/indicators/tsiWaveTrendEngine.ts';
import {
  getCandleDb,
  getStoredCandles,
  getWarehouseCoverage,
} from './server/storage/candleStore.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const VALID_WATCHLISTS = new Set<WatchlistKey>(['personal', 'fno', 'nifty50', 'nifty500', 'all']);
const VALID_SCAN_TFS = new Set<ScanTf>(['1m', '5m', '15m', '60m']);
const VALID_CANDLE_TFS = new Set<CandleTf>(['1m', '5m', '15m', '60m', '1D', '1W']);
const VALID_BROKERS = new Set<BrokerId>(['zerodha', 'dhan', 'upstox', 'yahoo_fallback']);

function parseWatchlist(val: unknown, fallback: WatchlistKey = 'nifty50'): WatchlistKey {
  const s = String(val ?? '').trim().toLowerCase() as WatchlistKey;
  return VALID_WATCHLISTS.has(s) ? s : fallback;
}

function parseScanTf(val: unknown, fallback: ScanTf = '5m'): ScanTf {
  const s = String(val ?? '').trim();
  if (s === '1H') return '60m';
  return VALID_SCAN_TFS.has(s as ScanTf) ? (s as ScanTf) : fallback;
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
    const broker = getActiveBroker();
    res.json({
      ok: true,
      service: '2x TSI WaveTrend Reversal Lab',
      activeBroker: broker.id,
      usingFallback: broker.isFallback,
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
  // MODULE 1: BROKER ADAPTERS & PERSISTENT SQLITE WAREHOUSE
  // =========================================================================

  app.get('/api/brokers/status', (_req, res) => {
    res.json(getBrokerStatusPayload());
  });

  app.post('/api/brokers/select', (req, res) => {
    const brokerId = String(req.body?.brokerId ?? '').trim().toLowerCase() as BrokerId;
    if (!VALID_BROKERS.has(brokerId)) {
      res.status(400).json({ error: 'Invalid brokerId. Allowed: zerodha, dhan, upstox, yahoo_fallback' });
      return;
    }
    const result = setActiveBroker(brokerId);
    if (!result.ok) {
      res.status(400).json({ error: result.error, status: getBrokerStatusPayload() });
      return;
    }
    res.json({ ok: true, status: getBrokerStatusPayload() });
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
      const watchlist = parseWatchlist(req.body?.watchlist, 'nifty50');
      const rawTfs = Array.isArray(req.body?.timeframes) ? req.body.timeframes : ['5m', '15m', '60m', '1D'];
      const timeframes = rawTfs
        .map((t: unknown) => (t === '1H' ? '60m' : String(t)))
        .filter((t: string): t is CandleTf => VALID_CANDLE_TFS.has(t as CandleTf));

      const forceRefresh = Boolean(req.body?.forceRefresh);
      const maxSymbols =
        req.body?.maxSymbols != null ? Math.max(1, Math.min(2500, Number(req.body.maxSymbols))) : undefined;

      const status = await startBackfillJob({
        watchlist,
        timeframes: timeframes.length ? timeframes : ['5m', '60m', '1D'],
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

  // =========================================================================
  // MODULE 3: REVERSAL DISCOVERY BACKTEST ENGINE
  // =========================================================================

  app.get('/api/backtest/status', (_req, res) => {
    res.json(getBacktestProgress());
  });

  app.post('/api/backtest/run', async (req, res) => {
    try {
      const watchlist = parseWatchlist(req.body?.watchlist, 'nifty50');
      const timeframe = parseScanTf(req.body?.timeframe, '5m');
      const lookbackDays = Math.max(3, Math.min(365, Number(req.body?.lookbackDays ?? 30)));
      const requireSmc = Boolean(req.body?.requireSmc);
      const entryMode = req.body?.entryMode === 'signal_close' ? 'signal_close' : 'next_open';
      const costBps = Math.max(0, Math.min(50, Number(req.body?.costBps ?? 6.5)));
      const maxSymbols =
        req.body?.maxSymbols != null && Number(req.body.maxSymbols) > 0
          ? Math.max(5, Math.min(600, Number(req.body.maxSymbols)))
          : undefined;
      const runAsync = Boolean(req.body?.async);

      const config: BacktestConfig = {
        watchlist,
        timeframe,
        lookbackDays,
        requireSmc,
        entryMode,
        costBps,
        maxSymbols,
      };

      if (getBacktestProgress().running) {
        res.status(202).json({ started: false, alreadyRunning: true, progress: getBacktestProgress() });
        return;
      }

      if (runAsync) {
        runReversalBacktest(config).catch(() => {
          // progressState captures error cleanly
        });
        res.status(202).json({ started: true, progress: getBacktestProgress() });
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
  // MODULE 4: LIVE REVERSAL ALERTS & INTERACTIVE CHART MODAL DATA
  // =========================================================================

  app.get('/api/alerts/live', async (req, res) => {
    try {
      const watchlist = parseWatchlist(req.query.watchlist, 'nifty50');
      const rawTfStr = String(req.query.timeframes ?? '5m,15m');
      const timeframes = rawTfStr
        .split(',')
        .map((s) => parseScanTf(s.trim()))
        .filter((v, i, a) => a.indexOf(v) === i);
      const forceRefresh = req.query.force === '1' || req.query.force === 'true';
      const maxSymbols = req.query.maxSymbols
        ? Math.max(5, Math.min(250, Number(req.query.maxSymbols)))
        : undefined;

      const payload = await scanLiveReversalAlerts({
        watchlist,
        timeframes: timeframes.length ? timeframes : ['5m'],
        forceRefresh,
        maxSymbols,
      });
      res.json(payload);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Live alert scan failed' });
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
      const { htf1, hhtf } = getMappedHtfs(timeframe);
      const reqTfs = getRequiredTfsForCtf(timeframe);

      for (const tf of reqTfs) {
        const stored = getStoredCandles(rawSym, tf);
        if (stored.length < 70) {
          await fetchAndPersistCandles(rawSym, tf, false).catch(() => null);
        }
      }

      const ctfCandles = getStoredCandles(rawSym, timeframe);
      if (ctfCandles.length < 30) {
        res.status(404).json({ error: `Insufficient ${timeframe} candle history stored for ${rawSym}` });
        return;
      }

      const htf1Candles = getStoredCandles(rawSym, htf1);
      const hhtfCandles = getStoredCandles(rawSym, hhtf);
      const candles5m = timeframe === '1m' ? getStoredCandles(rawSym, '5m') : [];
      const candles15m =
        timeframe === '1m' || timeframe === '5m' ? getStoredCandles(rawSym, '15m') : [];

      const indicatorBars = computeTsiWaveTrendSeries({
        ctf: timeframe,
        ctfCandles,
        htf1Candles,
        hhtfCandles,
        candles5m,
        candles15m,
      });

      // Limit chart window to latest 320 bars for crisp rendering while preserving full indicator warmup
      const chartCandles = ctfCandles.slice(-320);
      const firstChartTime = chartCandles[0]?.time ?? 0;
      const chartIndicators = indicatorBars.filter((b) => b.time >= firstChartTime);

      // Compute PDH/PDL from 1D candles if available
      const dailyCandles = getStoredCandles(rawSym, '1D');
      let dailyLevels: { pdh: number; pdl: number } | null = null;
      if (dailyCandles.length >= 2) {
        const prevDay = dailyCandles[dailyCandles.length - 2];
        dailyLevels = { pdh: prevDay.high, pdl: prevDay.low };
      }
      const smc = readSmc(chartCandles, 2, dailyLevels);

      const payload: ChartModalPayload = {
        symbol: rawSym,
        timeframe,
        htf1,
        hhtf,
        brokerUsed: getActiveBroker().id,
        candles: chartCandles,
        indicatorBars: chartIndicators,
        smc,
        tradeOverlay: null,
      };
      res.json(payload);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to build chart data' });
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
  });
}

createServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
