import crypto from 'crypto';
import type { BackfillJobStatus, CandleTf, WatchlistKey } from '../../src/types/lab.ts';
import { fetchAndPersistCandles, getActiveBroker } from './brokerManager.ts';
import { ensureAllNseSymbols, getWatchlistSymbols } from './nseSession.ts';

const MIN_INTERVAL_MS = 380; // ~2.6 req/sec strict pacing
const MAX_RETRIES = 3;

let cancelRequested = false;

let jobStatus: BackfillJobStatus = {
  running: false,
  jobId: null,
  watchlist: 'nifty50',
  timeframes: ['5m', '60m', '1D'],
  broker: getActiveBroker().id,
  totalTasks: 0,
  completedTasks: 0,
  failedTasks: 0,
  candlesStored: 0,
  currentSymbol: null,
  currentTf: null,
  startedAt: null,
  finishedAt: null,
  lastError: null,
  rateBackoffCount: 0,
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function getBackfillStatus(): BackfillJobStatus {
  return { ...jobStatus };
}

export function cancelBackfillJob(): BackfillJobStatus {
  if (jobStatus.running) {
    cancelRequested = true;
  }
  return getBackfillStatus();
}

export async function startBackfillJob(params: {
  watchlist: WatchlistKey;
  timeframes: CandleTf[];
  forceRefresh?: boolean;
  maxSymbols?: number;
}): Promise<BackfillJobStatus> {
  if (jobStatus.running) {
    return getBackfillStatus();
  }

  if (params.watchlist === 'all') {
    await ensureAllNseSymbols();
  }

  const allSymbols = getWatchlistSymbols(params.watchlist);
  const symbols =
    params.maxSymbols && params.maxSymbols > 0
      ? allSymbols.slice(0, params.maxSymbols)
      : allSymbols;

  const tfs = params.timeframes.length ? params.timeframes : (['5m', '15m', '60m', '1D'] as CandleTf[]);
  const broker = getActiveBroker();

  cancelRequested = false;
  jobStatus = {
    running: true,
    jobId: crypto.randomUUID().slice(0, 8),
    watchlist: params.watchlist,
    timeframes: tfs,
    broker: broker.id,
    totalTasks: symbols.length * tfs.length,
    completedTasks: 0,
    failedTasks: 0,
    candlesStored: 0,
    currentSymbol: null,
    currentTf: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    lastError: null,
    rateBackoffCount: 0,
  };

  // Run asynchronous rate-limited queue in background without blocking HTTP response
  (async () => {
    let lastReqTs = 0;
    try {
      for (const sym of symbols) {
        if (cancelRequested) break;
        for (const tf of tfs) {
          if (cancelRequested) break;
          jobStatus.currentSymbol = sym;
          jobStatus.currentTf = tf;

          let attempt = 0;
          let succeeded = false;
          while (attempt < MAX_RETRIES && !cancelRequested) {
            const elapsed = Date.now() - lastReqTs;
            if (elapsed < MIN_INTERVAL_MS) {
              await sleep(MIN_INTERVAL_MS - elapsed);
            }
            lastReqTs = Date.now();

            try {
              const res = await fetchAndPersistCandles(sym, tf, Boolean(params.forceRefresh));
              jobStatus.candlesStored += res.fetchedCount;
              succeeded = true;
              break;
            } catch (err) {
              attempt++;
              const msg = err instanceof Error ? err.message : String(err);
              jobStatus.lastError = `${sym} (${tf}): ${msg}`;
              if (msg === 'RATE_LIMIT_429') {
                jobStatus.rateBackoffCount++;
                await sleep(1200 * Math.pow(2, attempt));
              } else {
                await sleep(500 * attempt);
              }
            }
          }

          if (!succeeded) {
            jobStatus.failedTasks++;
          }
          jobStatus.completedTasks++;
        }
      }
    } finally {
      jobStatus.running = false;
      jobStatus.currentSymbol = null;
      jobStatus.currentTf = null;
      jobStatus.finishedAt = new Date().toISOString();
    }
  })();

  return getBackfillStatus();
}
