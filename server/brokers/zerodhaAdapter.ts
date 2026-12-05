import type { Candle, CandleTf } from '../../src/types/lab.ts';
import { getBrokerNseSymbol, normalizeNseCandles } from './nseSession.ts';
import { maskSecret, type BrokerDataProvider, type BrokerFetchOptions } from './types.ts';

const KITE_INTERVAL_MAP: Partial<Record<CandleTf, string>> = {
  '1m': 'minute',
  '5m': '5minute',
  '15m': '15minute',
  '60m': '60minute',
  '1D': 'day',
};

function formatKiteDate(unixSec: number): string {
  const d = new Date((unixSec + 19800) * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

export class ZerodhaKiteProvider implements BrokerDataProvider {
  readonly id = 'zerodha' as const;
  readonly name = 'Zerodha Kite Connect';
  readonly isFallback = false;
  readonly envVars = ['KITE_API_KEY', 'KITE_ACCESS_TOKEN'];
  readonly note = 'Uses Kite Connect v3 historical API with NSE instrument token auto-mapping.';

  private instrumentMap = new Map<string, string>();
  private instrumentLoadedAt = 0;

  isConfigured(): boolean {
    return Boolean(process.env.KITE_API_KEY?.trim() && process.env.KITE_ACCESS_TOKEN?.trim());
  }

  getMaskedKeyHint(): string | null {
    return maskSecret(process.env.KITE_API_KEY);
  }

  private async ensureInstruments(): Promise<void> {
    if (this.instrumentMap.size > 0 && Date.now() - this.instrumentLoadedAt < 12 * 3600 * 1000) {
      return;
    }
    const apiKey = process.env.KITE_API_KEY?.trim();
    const token = process.env.KITE_ACCESS_TOKEN?.trim();
    if (!apiKey || !token) return;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const res = await fetch('https://api.kite.trade/instruments/NSE', {
        headers: {
          'X-Kite-Version': '3',
          Authorization: `token ${apiKey}:${token}`,
        },
        signal: controller.signal,
      });
      if (!res.ok) return;
      const csv = await res.text();
      const lines = csv.split(/\r?\n/);
      for (let i = 1; i < lines.length; i++) {
        const cols = lines[i].split(',');
        if (cols.length < 4) continue;
        const instToken = cols[0]?.trim();
        const tradingSym = cols[2]?.replace(/"/g, '').trim().toUpperCase();
        if (instToken && tradingSym) {
          this.instrumentMap.set(tradingSym, instToken);
        }
      }
      this.instrumentLoadedAt = Date.now();
    } finally {
      clearTimeout(timer);
    }
  }

  async fetchHistoricalCandles(
    symbol: string,
    tf: CandleTf,
    options?: BrokerFetchOptions
  ): Promise<Candle[]> {
    const apiKey = process.env.KITE_API_KEY?.trim();
    const accessToken = process.env.KITE_ACCESS_TOKEN?.trim();
    if (!apiKey || !accessToken) {
      throw new Error('Zerodha Kite Connect credentials not configured in server environment');
    }

    const interval = KITE_INTERVAL_MAP[tf];
    if (!interval) return [];

    await this.ensureInstruments();
    const nseSym = getBrokerNseSymbol(symbol);
    const instrumentToken = this.instrumentMap.get(nseSym);
    if (!instrumentToken) return [];

    const nowSec = Math.floor(Date.now() / 1000);
    const defaultSpanDays = tf === '1m' ? 7 : tf === '5m' ? 30 : tf === '15m' ? 60 : tf === '60m' ? 90 : 500;
    const toSec = options?.toSec ?? nowSec;
    const fromSec = options?.fromSec ?? toSec - defaultSpanDays * 86400;

    const url = `https://api.kite.trade/instruments/historical/${encodeURIComponent(instrumentToken)}/${interval}?from=${encodeURIComponent(formatKiteDate(fromSec))}&to=${encodeURIComponent(formatKiteDate(toSec))}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const res = await fetch(url, {
        headers: {
          'X-Kite-Version': '3',
          Authorization: `token ${apiKey}:${accessToken}`,
        },
        signal: controller.signal,
      });
      if (res.status === 429) throw new Error('RATE_LIMIT_429');
      if (!res.ok) throw new Error(`Kite API HTTP ${res.status}`);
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
