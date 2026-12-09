import zlib from 'zlib';
import type { Candle, CandleTf } from '../../src/types/lab.ts';
import { getBrokerNseSymbol, normalizeNseCandles } from './nseSession.ts';
import { maskSecret, type DataFetchOptions, type ReadOnlyDataProvider } from './types.ts';

const UPSTOX_API_BASE = 'https://api.upstox.com';
const UPSTOX_INSTRUMENTS_URL =
  'https://assets.upstox.com/market-quote/instruments/exchange/NSE.json.gz';

const INDEX_KEY_MAP: Record<string, string> = {
  NIFTY: 'NSE_INDEX|Nifty 50',
  NIFTY50: 'NSE_INDEX|Nifty 50',
  'NIFTY 50': 'NSE_INDEX|Nifty 50',
  BANKNIFTY: 'NSE_INDEX|Nifty Bank',
  'NIFTY BANK': 'NSE_INDEX|Nifty Bank',
  FINNIFTY: 'NSE_INDEX|Nifty Fin Service',
  MIDCPNIFTY: 'NSE_INDEX|NIFTY MID SELECT',
  INDIAVIX: 'NSE_INDEX|India VIX',
  'INDIA VIX': 'NSE_INDEX|India VIX',
};

interface UpstoxV3TfSpec {
  unit: 'minutes' | 'hours' | 'days' | 'weeks' | 'months';
  interval: string;
  chunkDays: number;
  supportsIntraday: boolean;
}

const UPSTOX_V3_TF_MAP: Record<CandleTf, UpstoxV3TfSpec> = {
  '5m': { unit: 'minutes', interval: '5', chunkDays: 28, supportsIntraday: true },
  '60m': { unit: 'hours', interval: '1', chunkDays: 85, supportsIntraday: true },
  '1D': { unit: 'days', interval: '1', chunkDays: 3650, supportsIntraday: true },
  '1W': { unit: 'weeks', interval: '1', chunkDays: 3650, supportsIntraday: false },
  '1M': { unit: 'months', interval: '1', chunkDays: 5500, supportsIntraday: false },
};

export interface UpstoxFullMarketQuote {
  instrumentKey: string;
  symbol: string;
  lastPrice: number;
  ohlc: {
    open: number;
    high: number;
    low: number;
    close: number;
  };
  volume: number;
  averagePrice: number;
  netChange: number;
  timestamp: string | null;
}

export interface UpstoxOptionLegData {
  instrument_key?: string;
  market_data?: {
    ltp?: number;
    volume?: number;
    oi?: number;
    close_price?: number;
    bid_price?: number;
    ask_price?: number;
    prev_oi?: number;
  };
  option_greeks?: {
    vega?: number;
    theta?: number;
    gamma?: number;
    delta?: number;
    iv?: number;
    pop?: number;
  };
}

export interface UpstoxOptionChainStrikeRow {
  expiry?: string;
  pcr?: number;
  strike_price?: number;
  underlying_key?: string;
  underlying_spot_price?: number;
  call_options?: UpstoxOptionLegData;
  put_options?: UpstoxOptionLegData;
}

export interface UpstoxOptionChainFetchResult {
  instrumentKey: string;
  expiryDate: string;
  rows: UpstoxOptionChainStrikeRow[];
}

const OPTION_EXPIRY_TTL_MS = 12 * 3600 * 1000;
const OPTION_EXPIRY_NULL_TTL_MS = 60 * 1000; // Short negative TTL so transient empties self-heal
const OPTION_API_MIN_GAP_MS = 520; // <= ~1.92 req/s (safe under shared 2-app Upstox budget)

// Server-side in-memory session token (never persisted to disk or returned to browser)
let runtimeUpstoxToken: string | null = null;

function formatYmd(unixSec: number): string {
  const d = new Date((unixSec + 19800) * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function getEnvUpstoxToken(): string | undefined {
  const provider = (process.env.MARKET_DATA_PROVIDER || '').trim().toLowerCase();
  if (provider === 'upstox' && process.env.MARKET_DATA_ACCESS_TOKEN?.trim()) {
    return process.env.MARKET_DATA_ACCESS_TOKEN.trim();
  }
  return process.env.UPSTOX_ACCESS_TOKEN?.trim() || undefined;
}

export function getUpstoxToken(): string | undefined {
  if (runtimeUpstoxToken) return runtimeUpstoxToken;
  return getEnvUpstoxToken();
}

export function getUpstoxTokenSource(): 'env' | 'session' | null {
  if (runtimeUpstoxToken) return 'session';
  if (getEnvUpstoxToken()) return 'env';
  return null;
}

export function setRuntimeUpstoxToken(token: string | null): void {
  const cleaned = token?.trim() ?? '';
  runtimeUpstoxToken = cleaned.length > 0 ? cleaned : null;
}

function buildUpstoxHeaders(accessToken: string): Record<string, string> {
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${accessToken}`,
  };
}

function parseUpstoxCandleRows(rows: unknown): Candle[] {
  if (!Array.isArray(rows)) return [];
  const out: Candle[] = [];
  for (const r of rows) {
    if (!Array.isArray(r) || r.length < 5) continue;
    const tsMs = new Date(String(r[0])).getTime();
    if (!Number.isFinite(tsMs)) continue;
    const open = Number(r[1]);
    const high = Number(r[2]);
    const low = Number(r[3]);
    const close = Number(r[4]);
    const volume = Number(r[5] ?? 0);
    if (!Number.isFinite(open) || !Number.isFinite(close) || close <= 0) continue;
    out.push({
      time: Math.floor(tsMs / 1000),
      open,
      high: Number.isFinite(high) ? high : Math.max(open, close),
      low: Number.isFinite(low) ? low : Math.min(open, close),
      close,
      volume: Number.isFinite(volume) ? volume : 0,
    });
  }
  return out;
}

export class UpstoxReadOnlyProvider implements ReadOnlyDataProvider {
  readonly id = 'upstox_readonly' as const;
  readonly name = 'Upstox Read-Only Market Data';
  readonly isDefault = false;
  readonly supportedTfs: CandleTf[] = ['5m', '60m', '1D', '1W'];
  readonly envVars = ['MARKET_DATA_PROVIDER=upstox', 'MARKET_DATA_ACCESS_TOKEN'];
  readonly note =
    'Read-only Upstox Data API (Full Market Quote v2 + Historical & Intraday Candles v3, zero order permissions) for deep 5m/1H/1D/1W NSE data.';

  private instrumentKeyMap = new Map<string, string>();
  private masterOptionExpiryMap = new Map<string, string>();
  private loadedAt = 0;
  private loadingPromise: Promise<void> | null = null;

  private optionExpiryCache = new Map<string, { expiryDate: string | null; cachedAt: number }>();
  private optionExpiryInFlight = new Map<string, Promise<string | null>>();
  private optionRateTail: Promise<void> = Promise.resolve();
  private lastOptionApiCallAt = 0;

  isConfigured(): boolean {
    return Boolean(getUpstoxToken());
  }

  clearOptionCaches(): void {
    this.optionExpiryCache.clear();
  }

  private async throttleOptionApi(): Promise<void> {
    const prev = this.optionRateTail;
    let release!: () => void;
    this.optionRateTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      const waitMs = Math.max(0, this.lastOptionApiCallAt + OPTION_API_MIN_GAP_MS - Date.now());
      if (waitMs > 0) {
        await new Promise((r) => setTimeout(r, waitMs));
      }
      this.lastOptionApiCallAt = Date.now();
    } finally {
      release();
    }
  }

  getMaskedTokenHint(): string | null {
    return maskSecret(getUpstoxToken());
  }

  getTokenSource(): 'env' | 'session' | null {
    return getUpstoxTokenSource();
  }

  private async ensureInstrumentKeys(): Promise<void> {
    if (this.instrumentKeyMap.size > 0 && Date.now() - this.loadedAt < 12 * 3600 * 1000) {
      return;
    }
    if (this.loadingPromise) {
      return this.loadingPromise;
    }

    this.loadingPromise = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 16000);
      try {
        const res = await fetch(UPSTOX_INSTRUMENTS_URL, {
          signal: controller.signal,
        });
        if (!res.ok) return;
        const rawBuf = Buffer.from(await res.arrayBuffer());
        const isGzip = rawBuf.length >= 2 && rawBuf[0] === 0x1f && rawBuf[1] === 0x8b;
        const jsonText = isGzip
          ? zlib.gunzipSync(rawBuf).toString('utf8')
          : rawBuf.toString('utf8');

        const items = JSON.parse(jsonText) as {
          segment?: string;
          instrument_type?: string;
          trading_symbol?: string;
          name?: string;
          instrument_key?: string;
          underlying_key?: string;
          asset_key?: string;
          expiry?: number | string;
        }[];

        const todayIst = formatYmd(Math.floor(Date.now() / 1000));
        const expiryByUnderlying = new Map<string, string>();

        for (const item of items) {
          if (item.instrument_key) {
            if (item.segment === 'NSE_EQ' && item.trading_symbol) {
              this.instrumentKeyMap.set(item.trading_symbol.toUpperCase(), item.instrument_key);
            } else if (item.segment === 'NSE_INDEX') {
              if (item.trading_symbol) {
                this.instrumentKeyMap.set(item.trading_symbol.toUpperCase(), item.instrument_key);
              }
              if (item.name) {
                this.instrumentKeyMap.set(item.name.toUpperCase(), item.instrument_key);
              }
            }
          }

          if (
            item.segment === 'NSE_FO' &&
            (item.instrument_type === 'CE' || item.instrument_type === 'PE') &&
            item.expiry != null
          ) {
            const uKey = item.underlying_key || item.asset_key;
            if (!uKey) continue;
            let expYmd = '';
            if (typeof item.expiry === 'number' && Number.isFinite(item.expiry)) {
              expYmd = formatYmd(Math.floor(item.expiry / 1000));
            } else {
              const s = String(item.expiry).trim().slice(0, 10);
              if (/^\d{4}-\d{2}-\d{2}$/.test(s)) expYmd = s;
            }
            if (expYmd && expYmd >= todayIst) {
              const prev = expiryByUnderlying.get(uKey);
              if (!prev || expYmd < prev) {
                expiryByUnderlying.set(uKey, expYmd);
              }
            }
          }
        }
        this.masterOptionExpiryMap = expiryByUnderlying;
        this.loadedAt = Date.now();
      } catch {
        // Fallback silently if Upstox instrument asset download is temporarily unreachable
      } finally {
        clearTimeout(timer);
        this.loadingPromise = null;
      }
    })();

    return this.loadingPromise;
  }

  async resolveInstrumentKey(symbolOrKey: string): Promise<string | null> {
    const raw = symbolOrKey.trim();
    if (!raw) return null;
    if (raw.startsWith('NSE_EQ|') || raw.startsWith('NSE_INDEX|')) {
      return raw;
    }
    const upper = raw.toUpperCase();
    if (INDEX_KEY_MAP[upper]) return INDEX_KEY_MAP[upper];

    await this.ensureInstrumentKeys();
    const nseSym = getBrokerNseSymbol(upper);
    return this.instrumentKeyMap.get(nseSym) ?? this.instrumentKeyMap.get(upper) ?? null;
  }

  /**
   * Upstox Full Market Quotes API (read-only)
   * Docs: https://upstox.com/developer/api-documentation/get-full-market-quote
   * Endpoint: GET https://api.upstox.com/v2/market-quote/quotes?instrument_key=...
   */
  async fetchFullMarketQuotes(
    symbolsOrKeys: string[],
    tokenOverride?: string
  ): Promise<Record<string, UpstoxFullMarketQuote>> {
    const accessToken = tokenOverride?.trim() || getUpstoxToken();
    if (!accessToken) {
      throw new Error('Upstox read-only market data token not configured');
    }

    const resolvedKeys: string[] = [];
    for (const item of symbolsOrKeys.slice(0, 500)) {
      const key = await this.resolveInstrumentKey(item);
      if (key && !resolvedKeys.includes(key)) {
        resolvedKeys.push(key);
      }
    }
    if (resolvedKeys.length === 0) {
      return {};
    }

    const params = new URLSearchParams({
      instrument_key: resolvedKeys.join(','),
    });
    const url = `${UPSTOX_API_BASE}/v2/market-quote/quotes?${params.toString()}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: buildUpstoxHeaders(accessToken),
        signal: controller.signal,
      });
      if (res.status === 429) throw new Error('RATE_LIMIT_429');

      const json = (await res.json().catch(() => null)) as {
        status?: string;
        errors?: { errorCode?: string; message?: string }[];
        data?: Record<
          string,
          {
            ohlc?: { open?: number; high?: number; low?: number; close?: number };
            last_price?: number;
            volume?: number;
            average_price?: number;
            net_change?: number;
            symbol?: string;
            instrument_token?: string;
            timestamp?: string;
          }
        >;
      } | null;

      if (!res.ok) {
        const apiMsg = json?.errors?.[0]?.message;
        if (res.status === 401) {
          throw new Error(apiMsg || 'Upstox token rejected (401 Unauthorized — token expired or invalid)');
        }
        throw new Error(apiMsg || `Upstox Full Market Quote HTTP ${res.status}`);
      }

      const quotes: Record<string, UpstoxFullMarketQuote> = {};
      const dataMap = json?.data ?? {};
      for (const [respKey, q] of Object.entries(dataMap)) {
        if (!q) continue;
        quotes[respKey] = {
          instrumentKey: q.instrument_token || respKey.replace(':', '|'),
          symbol: q.symbol || respKey,
          lastPrice: Number(q.last_price ?? 0),
          ohlc: {
            open: Number(q.ohlc?.open ?? 0),
            high: Number(q.ohlc?.high ?? 0),
            low: Number(q.ohlc?.low ?? 0),
            close: Number(q.ohlc?.close ?? 0),
          },
          volume: Number(q.volume ?? 0),
          averagePrice: Number(q.average_price ?? 0),
          netChange: Number(q.net_change ?? 0),
          timestamp: q.timestamp ? String(q.timestamp) : null,
        };
      }
      return quotes;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Verifies a read-only Upstox access token live via Full Market Quote (NSE_INDEX|Nifty 50).
   */
  async verifyTokenWithFullMarketQuote(
    tokenOverride?: string
  ): Promise<{ ok: boolean; quote?: UpstoxFullMarketQuote; error?: string }> {
    try {
      const quotes = await this.fetchFullMarketQuotes(['NSE_INDEX|Nifty 50'], tokenOverride);
      const first = Object.values(quotes)[0];
      if (!first) {
        return { ok: false, error: 'Upstox responded without Nifty 50 quote payload' };
      }
      return { ok: true, quote: first };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Upstox Full Market Quote check failed',
      };
    }
  }

  /**
   * Fetches the nearest active option expiry date (YYYY-MM-DD >= today IST) for an instrument key.
   * Cached in RAM for 12 hours per instrument key and throttled under <= 2 req/s.
   * Endpoint: GET https://api.upstox.com/v2/option/contract?instrument_key=...
   */
  async fetchOptionContractsExpiry(
    instrumentKey: string,
    forceRefresh = false
  ): Promise<string | null> {
    const accessToken = getUpstoxToken();
    if (!accessToken) {
      throw new Error('Upstox read-only market data token not configured');
    }
    const key = instrumentKey.trim();
    if (!key) return null;

    const cached = this.optionExpiryCache.get(key);
    const todayIst = formatYmd(Math.floor(Date.now() / 1000));
    if (!forceRefresh && cached) {
      const ttl = cached.expiryDate === null ? OPTION_EXPIRY_NULL_TTL_MS : OPTION_EXPIRY_TTL_MS;
      if (
        Date.now() - cached.cachedAt < ttl &&
        (cached.expiryDate === null || cached.expiryDate >= todayIst)
      ) {
        return cached.expiryDate;
      }
    }

    const existing = this.optionExpiryInFlight.get(key);
    if (existing) return existing;

    const job = (async (): Promise<string | null> => {
      await this.throttleOptionApi();
      const params = new URLSearchParams({ instrument_key: key });
      const url = `${UPSTOX_API_BASE}/v2/option/contract?${params.toString()}`;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 14000);
      try {
        const res = await fetch(url, {
          method: 'GET',
          headers: buildUpstoxHeaders(accessToken),
          signal: controller.signal,
        });
        if (res.status === 429) throw new Error('RATE_LIMIT_429');

        const json = (await res.json().catch(() => null)) as {
          status?: string;
          errors?: { errorCode?: string; message?: string }[];
          data?: { expiry?: string; expiry_date?: string }[];
        } | null;

        if (!res.ok) {
          if (res.status === 401) {
            throw new Error(
              json?.errors?.[0]?.message || 'Upstox token rejected (401 Unauthorized)'
            );
          }
          const masterFallback = this.masterOptionExpiryMap.get(key) ?? null;
          if (masterFallback && masterFallback >= todayIst) {
            this.optionExpiryCache.set(key, { expiryDate: masterFallback, cachedAt: Date.now() });
            return masterFallback;
          }
          // 400/404 for non-F&O cash stocks without option contracts -> short negative cache
          if (res.status === 400 || res.status === 404) {
            this.optionExpiryCache.set(key, { expiryDate: null, cachedAt: Date.now() });
            return null;
          }
          throw new Error(json?.errors?.[0]?.message || `Upstox Option Contract HTTP ${res.status}`);
        }

        const rows = Array.isArray(json?.data) ? json.data : [];
        const validExpiries = new Set<string>();
        for (const item of rows) {
          const rawExp = String(item?.expiry ?? item?.expiry_date ?? '').trim();
          if (/^\d{4}-\d{2}-\d{2}$/.test(rawExp) && rawExp >= todayIst) {
            validExpiries.add(rawExp);
          }
        }
        const sorted = Array.from(validExpiries).sort();
        const masterFallback = this.masterOptionExpiryMap.get(key) ?? null;
        const nearest =
          sorted[0] ?? (masterFallback && masterFallback >= todayIst ? masterFallback : null);
        this.optionExpiryCache.set(key, { expiryDate: nearest, cachedAt: Date.now() });
        return nearest;
      } finally {
        clearTimeout(timer);
      }
    })().finally(() => {
      this.optionExpiryInFlight.delete(key);
    });

    this.optionExpiryInFlight.set(key, job);
    return job;
  }

  /**
   * Fetches Upstox Option Chain rows for a single symbol/key & expiry date.
   * Respects shared <= 2 req/s throttling and RATE_LIMIT_429 propagation.
   * Endpoint: GET https://api.upstox.com/v2/option/chain?instrument_key=...&expiry_date=...
   */
  async fetchOptionChain(
    symbolOrKey: string,
    expiryDate?: string,
    forceRefresh = false
  ): Promise<UpstoxOptionChainFetchResult | null> {
    const accessToken = getUpstoxToken();
    if (!accessToken) {
      throw new Error('Upstox read-only market data token not configured');
    }

    const instrumentKey = await this.resolveInstrumentKey(symbolOrKey);
    if (!instrumentKey) return null;

    const resolvedExpiry =
      expiryDate && /^\d{4}-\d{2}-\d{2}$/.test(expiryDate.trim())
        ? expiryDate.trim()
        : await this.fetchOptionContractsExpiry(instrumentKey, forceRefresh);

    if (!resolvedExpiry) return null;

    await this.throttleOptionApi();
    const params = new URLSearchParams({
      instrument_key: instrumentKey,
      expiry_date: resolvedExpiry,
    });
    const url = `${UPSTOX_API_BASE}/v2/option/chain?${params.toString()}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 14000);
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: buildUpstoxHeaders(accessToken),
        signal: controller.signal,
      });
      if (res.status === 429) throw new Error('RATE_LIMIT_429');

      const json = (await res.json().catch(() => null)) as {
        status?: string;
        errors?: { errorCode?: string; message?: string }[];
        data?: UpstoxOptionChainStrikeRow[];
      } | null;

      if (!res.ok) {
        if (res.status === 401) {
          throw new Error(
            json?.errors?.[0]?.message || 'Upstox token rejected (401 Unauthorized)'
          );
        }
        if (res.status === 400 || res.status === 404) {
          return null;
        }
        throw new Error(json?.errors?.[0]?.message || `Upstox Option Chain HTTP ${res.status}`);
      }

      const rows = Array.isArray(json?.data) ? json.data : [];
      if (rows.length === 0) return null;

      return {
        instrumentKey,
        expiryDate: resolvedExpiry,
        rows,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchV3CandleWindow(
    instrumentKey: string,
    spec: UpstoxV3TfSpec,
    fromSec: number,
    toSec: number,
    accessToken: string
  ): Promise<Candle[]> {
    const url =
      `${UPSTOX_API_BASE}/v3/historical-candle/` +
      `${encodeURIComponent(instrumentKey)}/${spec.unit}/${spec.interval}/` +
      `${formatYmd(toSec)}/${formatYmd(fromSec)}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: buildUpstoxHeaders(accessToken),
        signal: controller.signal,
      });
      if (res.status === 429) throw new Error('RATE_LIMIT_429');
      if (!res.ok) throw new Error(`Upstox Historical V3 HTTP ${res.status}`);
      const json = (await res.json()) as {
        data?: { candles?: unknown };
      };
      return parseUpstoxCandleRows(json?.data?.candles);
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchV3IntradayCandles(
    instrumentKey: string,
    spec: UpstoxV3TfSpec,
    accessToken: string
  ): Promise<Candle[]> {
    if (!spec.supportsIntraday) return [];
    const url =
      `${UPSTOX_API_BASE}/v3/historical-candle/intraday/` +
      `${encodeURIComponent(instrumentKey)}/${spec.unit}/${spec.interval}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: buildUpstoxHeaders(accessToken),
        signal: controller.signal,
      });
      if (!res.ok) return [];
      const json = (await res.json()) as {
        data?: { candles?: unknown };
      };
      return parseUpstoxCandleRows(json?.data?.candles);
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  async fetchIntradayCandlesForToday(symbol: string, tf: CandleTf): Promise<Candle[]> {
    const accessToken = getUpstoxToken();
    if (!accessToken) {
      throw new Error('Upstox read-only market data token not configured');
    }
    const spec = UPSTOX_V3_TF_MAP[tf];
    if (!spec || !spec.supportsIntraday) return [];
    const instrumentKey = await this.resolveInstrumentKey(symbol);
    if (!instrumentKey) return [];
    const intraday = await this.fetchV3IntradayCandles(instrumentKey, spec, accessToken);
    return normalizeNseCandles(intraday, tf);
  }

  async fetchHistoricalCandles(
    symbol: string,
    tf: CandleTf,
    options?: DataFetchOptions
  ): Promise<Candle[]> {
    const accessToken = getUpstoxToken();
    if (!accessToken) {
      throw new Error('Upstox read-only market data token not configured');
    }

    const spec = UPSTOX_V3_TF_MAP[tf];
    if (!spec) return [];

    const instrumentKey = await this.resolveInstrumentKey(symbol);
    if (!instrumentKey) return [];

    const nowSec = Math.floor(Date.now() / 1000);
    const toSec = options?.toSec ?? nowSec;
    const defaultSpanDays = tf === '5m' ? 120 : tf === '60m' ? 340 : tf === '1D' ? 1825 : 3650;
    const fromSec = options?.fromSec ?? toSec - defaultSpanDays * 86400;

    // Respect Upstox V3 max retrieval windows per request (1 month for 5m, 1 quarter for 1H)
    const chunkSec = spec.chunkDays * 86400;
    const allCandles: Candle[] = [];

    let cursorTo = toSec;
    let maxChunks = tf === '5m' ? 6 : tf === '60m' ? 5 : 2;
    while (cursorTo > fromSec && maxChunks > 0) {
      const cursorFrom = Math.max(fromSec, cursorTo - chunkSec);
      const chunk = await this.fetchV3CandleWindow(
        instrumentKey,
        spec,
        cursorFrom,
        cursorTo,
        accessToken
      );
      allCandles.push(...chunk);
      cursorTo = cursorFrom - 86400;
      maxChunks--;
    }

    // Merge current session intraday V3 candles when querying up to now
    if (!options?.toSec || Math.abs(nowSec - options.toSec) < 86400) {
      const intraday = await this.fetchV3IntradayCandles(instrumentKey, spec, accessToken);
      allCandles.push(...intraday);
    }

    return normalizeNseCandles(allCandles, tf);
  }
}
