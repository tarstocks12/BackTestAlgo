import type { Candle, CandleTf } from '../../src/types/lab.ts';
import { getScaleFactor, getYahooTicker, normalizeNseCandles } from './nseSession.ts';
import type { DataFetchOptions, ReadOnlyDataProvider } from './types.ts';

const YAHOO_PARAMS: Record<CandleTf, { interval: string; range: string }> = {
  '5m': { interval: '5m', range: '60d' },
  '60m': { interval: '60m', range: '2y' },
  '1D': { interval: '1d', range: '5y' },
  '1W': { interval: '1wk', range: '10y' },
  '1M': { interval: '1mo', range: '15y' },
};

export class YahooDefaultProvider implements ReadOnlyDataProvider {
  readonly id = 'yahoo' as const;
  readonly name = 'Yahoo Finance (Zero-Setup Default)';
  readonly isDefault = true;
  readonly supportedTfs: CandleTf[] = ['5m', '60m', '1D', '1W'];
  readonly envVars: string[] = [];
  readonly note =
    'Zero-setup read-only NSE historical feed covering 5m, 1H, 1D (5y), and 1W (10y) with silent 1M macro gating for weekly scans.';

  isConfigured(): boolean {
    return true;
  }

  getMaskedTokenHint(): string | null {
    return 'No token required';
  }

  async fetchHistoricalCandles(
    symbol: string,
    tf: CandleTf,
    _options?: DataFetchOptions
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
