import type {
  BrokerId,
  BrokerProviderStatus,
  BrokerStatusPayload,
  Candle,
  CandleTf,
} from '../../src/types/lab.ts';
import {
  getCandleCount,
  getLatestCandleTime,
  getStoredCandles,
  upsertCandles,
} from '../storage/candleStore.ts';
import { DhanHqProvider } from './dhanAdapter.ts';
import { buildMonthlyFromWeekly, buildWeeklyFromDaily } from './nseSession.ts';
import type { BrokerDataProvider } from './types.ts';
import { UpstoxProvider } from './upstoxAdapter.ts';
import { YahooFallbackProvider } from './yahooFallbackAdapter.ts';
import { ZerodhaKiteProvider } from './zerodhaAdapter.ts';

const providers: Record<BrokerId, BrokerDataProvider> = {
  zerodha: new ZerodhaKiteProvider(),
  dhan: new DhanHqProvider(),
  upstox: new UpstoxProvider(),
  yahoo_fallback: new YahooFallbackProvider(),
};

function resolveInitialBroker(): BrokerId {
  const envPref = (process.env.ACTIVE_BROKER || '').trim().toLowerCase() as BrokerId;
  if (envPref && envPref in providers && providers[envPref].isConfigured()) {
    return envPref;
  }
  for (const id of ['zerodha', 'dhan', 'upstox'] as BrokerId[]) {
    if (providers[id].isConfigured()) return id;
  }
  return 'yahoo_fallback';
}

let activeBrokerId: BrokerId = resolveInitialBroker();

// Track last fetch timestamps per symbol+tf in memory so repeated requests don't re-hit network
const lastFetchedAtMap = new Map<string, number>();

const FRESHNESS_TTL_MS: Record<CandleTf, number> = {
  '1m': 2 * 60 * 1000,
  '5m': 4 * 60 * 1000,
  '15m': 8 * 60 * 1000,
  '60m': 15 * 60 * 1000,
  '1D': 60 * 60 * 1000,
  '1W': 4 * 3600 * 1000,
  '1M': 12 * 3600 * 1000,
};

const MIN_BARS_REQUIRED: Record<CandleTf, number> = {
  '1m': 150,
  '5m': 150,
  '15m': 120,
  '60m': 80,
  '1D': 120,
  '1W': 60,
  '1M': 24,
};

export function getActiveBroker(): BrokerDataProvider {
  if (!providers[activeBrokerId].isConfigured()) {
    activeBrokerId = 'yahoo_fallback';
  }
  return providers[activeBrokerId];
}

export function setActiveBroker(id: BrokerId): { ok: boolean; error?: string; activeBroker: BrokerId } {
  if (!(id in providers)) {
    return { ok: false, error: `Unknown broker: ${id}`, activeBroker: activeBrokerId };
  }
  if (!providers[id].isConfigured()) {
    return {
      ok: false,
      error: `${providers[id].name} is not configured in server .env (${providers[id].envVars.join(', ')})`,
      activeBroker: activeBrokerId,
    };
  }
  activeBrokerId = id;
  return { ok: true, activeBroker: activeBrokerId };
}

export function getBrokerStatusPayload(): BrokerStatusPayload {
  const active = getActiveBroker();
  const list: BrokerProviderStatus[] = (['zerodha', 'dhan', 'upstox', 'yahoo_fallback'] as BrokerId[]).map(
    (id) => {
      const p = providers[id];
      return {
        id: p.id,
        name: p.name,
        configured: p.isConfigured(),
        active: p.id === active.id,
        isFallback: p.isFallback,
        envVars: p.envVars,
        maskedKeyHint: p.getMaskedKeyHint(),
        note: p.note,
      };
    }
  );

  return {
    activeBroker: active.id,
    usingFallback: active.isFallback,
    providers: list,
    rateLimitRps: 2.5,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Fetches candles from the active broker (incremental if history exists) and persists them to SQLite.
 * Returns the full stored candle series for the symbol & timeframe.
 */
export async function fetchAndPersistCandles(
  symbol: string,
  tf: CandleTf,
  forceRefresh = false
): Promise<{ candles: Candle[]; fetchedCount: number; source: BrokerId }> {
  const broker = getActiveBroker();
  const cacheKey = `${symbol}_${tf}`;
  const now = Date.now();
  const lastFetched = lastFetchedAtMap.get(cacheKey) ?? 0;
  const existingCount = getCandleCount(symbol, tf);

  if (!forceRefresh && existingCount >= MIN_BARS_REQUIRED[tf] && now - lastFetched < FRESHNESS_TTL_MS[tf]) {
    return {
      candles: getStoredCandles(symbol, tf),
      fetchedCount: 0,
      source: broker.id,
    };
  }

  // Synthesize 1M from 1W or 1W from 1D if needed without extra broker request
  if (tf === '1M') {
    const weekly = await fetchAndPersistCandles(symbol, '1W', forceRefresh);
    const monthly = buildMonthlyFromWeekly(weekly.candles);
    if (monthly.length > 0) {
      upsertCandles(symbol, '1M', monthly, broker.id);
      lastFetchedAtMap.set(cacheKey, now);
    }
    return { candles: monthly, fetchedCount: monthly.length, source: broker.id };
  }

  const latestTime = getLatestCandleTime(symbol, tf);
  // If we already have substantial history and a real broker supports fromSec, fetch incrementally with 3-day overlap
  const fromSec =
    !broker.isFallback && latestTime && existingCount >= MIN_BARS_REQUIRED[tf]
      ? latestTime - 3 * 86400
      : undefined;

  let fetched: Candle[] = [];
  try {
    fetched = await broker.fetchHistoricalCandles(symbol, tf, { fromSec });
  } catch (err) {
    // Re-throw rate limit so BackfillQueue can apply exponential backoff
    if (err instanceof Error && err.message === 'RATE_LIMIT_429') {
      throw err;
    }
    // If real broker errors on a weekly fetch, derive 1W from 1D
    if (tf === '1W') {
      const daily = getStoredCandles(symbol, '1D');
      if (daily.length > 0) {
        fetched = buildWeeklyFromDaily(daily);
      }
    }
  }

  if (fetched.length > 0) {
    upsertCandles(symbol, tf, fetched, broker.id);
    lastFetchedAtMap.set(cacheKey, now);
  } else if (tf === '1W') {
    const daily = getStoredCandles(symbol, '1D');
    if (daily.length > 0) {
      const derived = buildWeeklyFromDaily(daily);
      upsertCandles(symbol, '1W', derived, broker.id);
      lastFetchedAtMap.set(cacheKey, now);
      return { candles: derived, fetchedCount: derived.length, source: broker.id };
    }
  }

  return {
    candles: getStoredCandles(symbol, tf),
    fetchedCount: fetched.length,
    source: broker.id,
  };
}

/**
 * Ensures all required timeframes for a given CTF scan exist in SQLite:
 * - 1m  -> 1m, 5m, 15m, 60m, 1D
 * - 5m  -> 5m, 15m, 60m, 1D
 * - 15m -> 15m, 1D, 1W
 * - 60m -> 60m, 1D, 1W
 */
export function getRequiredTfsForCtf(ctf: '1m' | '5m' | '15m' | '60m'): CandleTf[] {
  if (ctf === '1m') return ['1m', '5m', '15m', '60m', '1D'];
  if (ctf === '5m') return ['5m', '15m', '60m', '1D'];
  if (ctf === '15m') return ['15m', '1D', '1W'];
  return ['60m', '1D', '1W'];
}
