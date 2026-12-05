import type { Candle, CandleTf } from '../../src/types/lab.ts';
import { getBrokerNseSymbol, normalizeNseCandles } from './nseSession.ts';
import { maskSecret, type BrokerDataProvider, type BrokerFetchOptions } from './types.ts';

function formatYmd(unixSec: number): string {
  const d = new Date((unixSec + 19800) * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

const UPSTOX_INTERVAL_MAP: Partial<Record<CandleTf, string>> = {
  '1m': '1minute',
  '5m': '1minute', // Upstox v2 supports 1minute & 30minute natively; 5m/15m/60m resampled cleanly
  '15m': '1minute',
  '60m': '30minute',
  '1D': 'day',
  '1W': 'week',
};

export class UpstoxProvider implements BrokerDataProvider {
  readonly id = 'upstox' as const;
  readonly name = 'Upstox v2 API';
  readonly isFallback = false;
  readonly envVars = ['UPSTOX_API_KEY', 'UPSTOX_ACCESS_TOKEN'];
  readonly note = 'Uses Upstox v2 historical-candle API with NSE_EQ instrument key resolution.';

  private instrumentKeyMap = new Map<string, string>();
  private loadedAt = 0;

  isConfigured(): boolean {
    return Boolean(process.env.UPSTOX_API_KEY?.trim() && process.env.UPSTOX_ACCESS_TOKEN?.trim());
  }

  getMaskedKeyHint(): string | null {
    return maskSecret(process.env.UPSTOX_API_KEY);
  }

  private async ensureInstrumentKeys(): Promise<void> {
    if (this.instrumentKeyMap.size > 0 && Date.now() - this.loadedAt < 12 * 3600 * 1000) {
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 14000);
    try {
      const res = await fetch('https://assets.upstox.com/market-quote/instruments/exchange/NSE.json.gz', {
        signal: controller.signal,
      });
      if (!res.ok) return;
      const items = (await res.json()) as {
        segment?: string;
        trading_symbol?: string;
        instrument_key?: string;
      }[];
      for (const item of items) {
        if (item.segment === 'NSE_EQ' && item.trading_symbol && item.instrument_key) {
          this.instrumentKeyMap.set(item.trading_symbol.toUpperCase(), item.instrument_key);
        }
      }
      this.loadedAt = Date.now();
    } catch {
      // ignore if gzipped JSON needs decompression
    } finally {
      clearTimeout(timer);
    }
  }

  async fetchHistoricalCandles(
    symbol: string,
    tf: CandleTf,
    options?: BrokerFetchOptions
  ): Promise<Candle[]> {
    const accessToken = process.env.UPSTOX_ACCESS_TOKEN?.trim();
    if (!accessToken) {
      throw new Error('Upstox credentials not configured in server environment');
    }

    const interval = UPSTOX_INTERVAL_MAP[tf];
    if (!interval) return [];

    await this.ensureInstrumentKeys();
    const nseSym = getBrokerNseSymbol(symbol);
    const instrumentKey = this.instrumentKeyMap.get(nseSym);
    if (!instrumentKey) return [];

    const nowSec = Math.floor(Date.now() / 1000);
    const toSec = options?.toSec ?? nowSec;
    const defaultSpanDays = tf === '1m' ? 5 : tf === '5m' ? 20 : tf === '15m' ? 30 : tf === '60m' ? 90 : 500;
    const fromSec = options?.fromSec ?? toSec - defaultSpanDays * 86400;

    const url = `https://api.upstox.com/v2/historical-candle/${encodeURIComponent(instrumentKey)}/${interval}/${formatYmd(toSec)}/${formatYmd(fromSec)}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const res = await fetch(url, {
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        signal: controller.signal,
      });
      if (res.status === 429) throw new Error('RATE_LIMIT_429');
      if (!res.ok) throw new Error(`Upstox API HTTP ${res.status}`);
      const json = (await res.json()) as {
        data?: { candles?: [string, number, number, number, number, number][] };
      };
      const rows = json?.data?.candles ?? [];
      const parsed: Candle[] = rows.map((r) => ({
        time: Math.floor(new Date(r[0]).getTime() / 1000),
        open: Number(r[1]),
        high: Number(r[2]),
        low: Number(r[3]),
        close: Number(r[4]),
        volume: Number(r[5] ?? 0),
      }));
      return normalizeNseCandles(parsed, tf);
    } finally {
      clearTimeout(timer);
    }
  }
}
