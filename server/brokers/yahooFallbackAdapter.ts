import type { Candle, CandleTf } from '../../src/types/lab.ts';
import { getScaleFactor, getYahooTicker, normalizeNseCandles } from './nseSession.ts';
import type { BrokerDataProvider, BrokerFetchOptions } from './types.ts';

const YAHOO_PARAMS: Record<CandleTf, { interval: string; range: string }> = {
  '1m': { interval: '1m', range: '7d' },
  '5m': { interval: '5m', range: '1mo' },
  '15m': { interval: '15m', range: '60d' },
  '60m': { interval: '60m', range: '60d' },
  '1D': { interval: '1d', range: '2y' },
  '1W': { interval: '1wk', range: '5y' },
  '1M': { interval: '1mo', range: '10y' },
};

export class YahooFallbackProvider implements BrokerDataProvider {
  readonly id = 'yahoo_fallback' as const;
  readonly name = 'Yahoo Finance Fallback (Testing Only)';
  readonly isFallback = true;
  readonly envVars = [];
  readonly note =
    'Testing fallback using real delayed/live NSE Yahoo Finance candles (zero synthetic data). Configure Zerodha, DhanHQ, or Upstox in .env for production broker feeds.';

  isConfigured(): boolean {
    return true;
  }

  getMaskedKeyHint(): string | null {
    return 'Public NSE Chart Feed';
  }

  async fetchHistoricalCandles(
    symbol: string,
    tf: CandleTf,
    _options?: BrokerFetchOptions
  ): Promise<Candle[]> {
    const ticker = getYahooTicker(symbol);
    const scale = getScaleFactor(symbol);
    const { interval, range } = YAHOO_PARAMS[tf];

    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
      ticker
    )}?interval=${interval}&range=${range}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          Accept: 'application/json',
        },
        signal: controller.signal,
      });

      if (res.status === 429) {
        throw new Error('RATE_LIMIT_429');
      }
      if (!res.ok) {
        return [];
      }

      const json = (await res.json()) as {
        chart?: {
          result?: {
            timestamp?: number[];
            indicators?: {
              quote?: {
                open?: (number | null)[];
                high?: (number | null)[];
                low?: (number | null)[];
                close?: (number | null)[];
                volume?: (number | null)[];
              }[];
            };
          }[];
        };
      };

      const result = json?.chart?.result?.[0];
      const timestamps = result?.timestamp;
      const quote = result?.indicators?.quote?.[0];
      if (!timestamps || !quote || timestamps.length === 0) {
        return [];
      }

      const raw: Candle[] = [];
      for (let i = 0; i < timestamps.length; i++) {
        const t = timestamps[i];
        const o = quote.open?.[i];
        const h = quote.high?.[i];
        const l = quote.low?.[i];
        const c = quote.close?.[i];
        const v = quote.volume?.[i] ?? 0;
        if (
          t == null ||
          o == null ||
          h == null ||
          l == null ||
          c == null ||
          !Number.isFinite(o) ||
          !Number.isFinite(h) ||
          !Number.isFinite(l) ||
          !Number.isFinite(c) ||
          c <= 0
        ) {
          continue;
        }
        raw.push({
          time: Math.floor(t),
          open: o * scale,
          high: h * scale,
          low: l * scale,
          close: c * scale,
          volume: Number.isFinite(v) ? Number(v) : 0,
        });
      }

      return normalizeNseCandles(raw, tf);
    } finally {
      clearTimeout(timer);
    }
  }
}
