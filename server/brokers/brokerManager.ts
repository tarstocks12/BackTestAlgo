import type {
  Candle,
  CandleTf,
  DataFeedProviderStatus,
  DataFeedStatusPayload,
  DataProviderId,
  ScanTf,
} from '../../src/types/lab.ts';
import {
  getCandleCount,
  getLatestCandleTime,
  getStoredCandles,
  upsertCandles,
} from '../storage/candleStore.ts';
import { DhanReadOnlyProvider, setRuntimeDhanConfig } from './dhanAdapter.ts';
import { buildMonthlyFromDailyOrWeekly, buildWeeklyFromDaily } from './nseSession.ts';
import type { ReadOnlyDataProvider } from './types.ts';
import {
  setRuntimeUpstoxToken,
  UpstoxReadOnlyProvider,
  type UpstoxFullMarketQuote,
} from './upstoxAdapter.ts';
import { YahooDefaultProvider } from './yahooFallbackAdapter.ts';

const upstoxProvider = new UpstoxReadOnlyProvider();
const dhanProvider = new DhanReadOnlyProvider();

const providers: Record<DataProviderId, ReadOnlyDataProvider> = {
  yahoo: new YahooDefaultProvider(),
  upstox_readonly: upstoxProvider,
  dhan_readonly: dhanProvider,
};

function resolveInitialProvider(): DataProviderId {
  const pref = (process.env.MARKET_DATA_PROVIDER || '').trim().toLowerCase();
  if (pref === 'upstox' && providers.upstox_readonly.isConfigured()) return 'upstox_readonly';
  if (pref === 'dhan' && providers.dhan_readonly.isConfigured()) return 'dhan_readonly';
  if (providers.upstox_readonly.isConfigured()) return 'upstox_readonly';
  if (providers.dhan_readonly.isConfigured()) return 'dhan_readonly';
  return 'yahoo';
}

let activeProviderId: DataProviderId = resolveInitialProvider();

const lastFetchedAtMap = new Map<string, number>();

const FRESHNESS_TTL_MS: Record<CandleTf, number> = {
  '5m': 4 * 60 * 1000,
  '60m': 15 * 60 * 1000,
  '1D': 60 * 60 * 1000,
  '1W': 4 * 3600 * 1000,
  '1M': 12 * 3600 * 1000,
};

const MIN_BARS_REQUIRED: Record<CandleTf, number> = {
  '5m': 1800,
  '60m': 1200,
  '1D': 200,
  '1W': 80,
  '1M': 48,
};

export function getActiveDataProvider(): ReadOnlyDataProvider {
  if (!providers[activeProviderId].isConfigured()) {
    activeProviderId = 'yahoo';
  }
  return providers[activeProviderId];
}

export function setActiveDataProvider(
  id: DataProviderId
): { ok: boolean; error?: string; activeProvider: DataProviderId } {
  if (!(id in providers)) {
    return { ok: false, error: `Unknown data provider: ${id}`, activeProvider: activeProviderId };
  }
  if (!providers[id].isConfigured()) {
    return {
      ok: false,
      error: `${providers[id].name} is not configured in server .env (${providers[id].envVars.join(', ')})`,
      activeProvider: activeProviderId,
    };
  }
  activeProviderId = id;
  return { ok: true, activeProvider: activeProviderId };
}

export async function configureProviderToken(params: {
  providerId: 'upstox_readonly' | 'dhan_readonly';
  accessToken: string;
  clientId?: string;
  activate?: boolean;
  verify?: boolean;
}): Promise<{
  ok: boolean;
  error?: string;
  verifiedQuote?: UpstoxFullMarketQuote;
  status: DataFeedStatusPayload;
}> {
  const token = params.accessToken.trim();
  if (!token || token.length > 4096 || /[\r\n\x00-\x1f\x7f]/.test(token)) {
    return {
      ok: false,
      error: 'Invalid access token format. Paste a clean read-only token without line breaks.',
      status: getDataFeedStatusPayload(),
    };
  }

  if (params.providerId === 'upstox_readonly') {
    let verifiedQuote: UpstoxFullMarketQuote | undefined;
    if (params.verify !== false) {
      const check = await upstoxProvider.verifyTokenWithFullMarketQuote(token);
      if (!check.ok) {
        return {
          ok: false,
          error: check.error || 'Upstox Full Market Quote verification failed.',
          status: getDataFeedStatusPayload(),
        };
      }
      verifiedQuote = check.quote;
    }

    setRuntimeUpstoxToken(token);
    if (params.activate !== false) {
      activeProviderId = 'upstox_readonly';
    }
    return {
      ok: true,
      verifiedQuote,
      status: getDataFeedStatusPayload(),
    };
  }

  const clientId = (params.clientId ?? '').trim();
  if (!clientId || clientId.length > 128 || !/^[A-Za-z0-9_-]+$/.test(clientId)) {
    return {
      ok: false,
      error: 'Valid DhanHQ Client ID is required alongside the read-only access token.',
      status: getDataFeedStatusPayload(),
    };
  }

  setRuntimeDhanConfig(token, clientId);
  if (params.activate !== false) {
    activeProviderId = 'dhan_readonly';
  }
  return {
    ok: true,
    status: getDataFeedStatusPayload(),
  };
}

export function clearProviderRuntimeToken(
  providerId: 'upstox_readonly' | 'dhan_readonly'
): DataFeedStatusPayload {
  if (providerId === 'upstox_readonly') {
    setRuntimeUpstoxToken(null);
  } else {
    setRuntimeDhanConfig(null, null);
  }
  if (!providers[activeProviderId].isConfigured()) {
    activeProviderId = 'yahoo';
  }
  return getDataFeedStatusPayload();
}

export async function fetchUpstoxFullMarketQuote(
  symbolOrKey: string
): Promise<UpstoxFullMarketQuote | null> {
  const quotes = await upstoxProvider.fetchFullMarketQuotes([symbolOrKey]);
  return Object.values(quotes)[0] ?? null;
}

export function getDataFeedStatusPayload(): DataFeedStatusPayload {
  const active = getActiveDataProvider();
  const list: DataFeedProviderStatus[] = (
    ['yahoo', 'upstox_readonly', 'dhan_readonly'] as DataProviderId[]
  ).map((id) => {
    const p = providers[id];
    return {
      id: p.id,
      name: p.name,
      configured: p.isConfigured(),
      active: p.id === active.id,
      isDefault: p.isDefault,
      supportedTfs: p.supportedTfs,
      envVars: p.envVars,
      maskedTokenHint: p.getMaskedTokenHint(),
      tokenSource: p.getTokenSource ? p.getTokenSource() : null,
      note: p.note,
    };
  });

  return {
    activeProvider: active.id,
    deepIntradayEnabled: active.id !== 'yahoo',
    providers: list,
    rateLimitRps: 2.5,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Fetches read-only historical candles and persists them into SQLite.
 * - 1H, 1D, 1W, and silent 1M seamlessly use Yahoo Finance (5y daily / 10y weekly / 15y monthly) by default.
 * - 5m uses the optional read-only Upstox/DhanHQ token when active, or Yahoo Finance seamlessly.
 */
export async function fetchAndPersistCandles(
  symbol: string,
  tf: CandleTf,
  forceRefresh = false
): Promise<{ candles: Candle[]; fetchedCount: number; source: DataProviderId }> {
  const preferred = getActiveDataProvider();
  // Use the active configured provider whenever it supports the requested timeframe,
  // with seamless automatic fallback to Yahoo Finance on empty/error.
  const useProvider: ReadOnlyDataProvider =
    preferred.isConfigured() && preferred.supportedTfs.includes(tf)
      ? preferred
      : providers.yahoo;

  const cacheKey = `${symbol}_${tf}`;
  const now = Date.now();
  const lastFetched = lastFetchedAtMap.get(cacheKey) ?? 0;
  const existingCount = getCandleCount(symbol, tf);

  if (!forceRefresh && existingCount > 0 && now - lastFetched < FRESHNESS_TTL_MS[tf]) {
    return {
      candles: getStoredCandles(symbol, tf),
      fetchedCount: 0,
      source: useProvider.id,
    };
  }

  const latestTime = getLatestCandleTime(symbol, tf);
  const fromSec =
    useProvider.id !== 'yahoo' && latestTime && existingCount >= MIN_BARS_REQUIRED[tf]
      ? latestTime - 3 * 86400
      : undefined;

  let fetched: Candle[] = [];
  let actualSource: DataProviderId = useProvider.id;

  try {
    fetched = await useProvider.fetchHistoricalCandles(symbol, tf, { fromSec });
  } catch (err) {
    if (err instanceof Error && err.message === 'RATE_LIMIT_429') {
      throw err;
    }
    if (useProvider.id !== 'yahoo') {
      fetched = await providers.yahoo.fetchHistoricalCandles(symbol, tf).catch(() => []);
      actualSource = 'yahoo';
    }
  }

  // If 1W or 1M returned insufficient bars, derive cleanly from stored/fetched 1D candles
  if (tf === '1W' && fetched.length < 40) {
    const daily = getStoredCandles(symbol, '1D');
    const dailySrc = daily.length >= 120 ? daily : (await fetchAndPersistCandles(symbol, '1D', false)).candles;
    if (dailySrc.length > 0) {
      const derived = buildWeeklyFromDaily(dailySrc);
      if (derived.length > fetched.length) fetched = derived;
    }
  } else if (tf === '1M' && fetched.length < 36) {
    const weekly = getStoredCandles(symbol, '1W');
    const weekSrc = weekly.length >= 80 ? weekly : (await fetchAndPersistCandles(symbol, '1W', false)).candles;
    if (weekSrc.length > 0) {
      const derived = buildMonthlyFromDailyOrWeekly(weekSrc);
      if (derived.length > fetched.length) fetched = derived;
    }
  }

  if (fetched.length > 0) {
    upsertCandles(symbol, tf, fetched, actualSource);
    lastFetchedAtMap.set(cacheKey, now);
  }

  return {
    candles: getStoredCandles(symbol, tf),
    fetchedCount: fetched.length,
    source: actualSource,
  };
}

/**
 * Required timeframes for every supported ScanTf:
 * - 5m  -> 5m, 60m (HTF1)
 * - 60m -> 60m, 1D (HTF1)
 * - 1D  -> 1D, 1W (HTF1)
 * - 1W  -> 1W, 1M (silent Macro Gate)
 */
export function getRequiredTfsForCtf(ctf: ScanTf): CandleTf[] {
  switch (ctf) {
    case '5m':
      return ['5m', '60m'];
    case '60m':
      return ['60m', '1D'];
    case '1D':
      return ['1D', '1W'];
    case '1W':
    default:
      return ['1W', '1M'];
  }
}
