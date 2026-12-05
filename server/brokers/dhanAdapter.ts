import type { Candle, CandleTf } from '../../src/types/lab.ts';
import { getBrokerNseSymbol, normalizeNseCandles } from './nseSession.ts';
import { maskSecret, type BrokerDataProvider, type BrokerFetchOptions } from './types.ts';

function formatDhanDate(unixSec: number, withTime: boolean): string {
  const d = new Date((unixSec + 19800) * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  const datePart = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  if (!withTime) return datePart;
  return `${datePart} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

export class DhanHqProvider implements BrokerDataProvider {
  readonly id = 'dhan' as const;
  readonly name = 'DhanHQ v2';
  readonly isFallback = false;
  readonly envVars = ['DHAN_CLIENT_ID', 'DHAN_ACCESS_TOKEN'];
  readonly note = 'Uses DhanHQ v2 /charts/intraday and /charts/historical with NSE security ID master mapping.';

  private securityIdMap = new Map<string, string>();
  private masterLoadedAt = 0;

  isConfigured(): boolean {
    return Boolean(process.env.DHAN_CLIENT_ID?.trim() && process.env.DHAN_ACCESS_TOKEN?.trim());
  }

  getMaskedKeyHint(): string | null {
    return maskSecret(process.env.DHAN_CLIENT_ID);
  }

  private async ensureSecurityMaster(): Promise<void> {
    if (this.securityIdMap.size > 0 && Date.now() - this.masterLoadedAt < 12 * 3600 * 1000) {
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 14000);
    try {
      const res = await fetch('https://images.dhan.co/api-data/api-scrip-master.csv', {
        signal: controller.signal,
      });
      if (!res.ok) return;
      const csv = await res.text();
      const lines = csv.split(/\r?\n/);
      for (let i = 1; i < lines.length; i++) {
        const cols = lines[i].split(',');
        if (cols.length < 7) continue;
        const exch = cols[0]?.trim().toUpperCase();
        const seg = cols[1]?.trim().toUpperCase();
        const secId = cols[2]?.trim();
        const sym = cols[5]?.trim().toUpperCase();
        if (exch === 'NSE' && seg === 'E' && secId && sym) {
          this.securityIdMap.set(sym, secId);
        }
      }
      this.masterLoadedAt = Date.now();
    } finally {
      clearTimeout(timer);
    }
  }

  async fetchHistoricalCandles(
    symbol: string,
    tf: CandleTf,
    options?: BrokerFetchOptions
  ): Promise<Candle[]> {
    const clientId = process.env.DHAN_CLIENT_ID?.trim();
    const accessToken = process.env.DHAN_ACCESS_TOKEN?.trim();
    if (!clientId || !accessToken) {
      throw new Error('DhanHQ credentials not configured in server environment');
    }

    await this.ensureSecurityMaster();
    const nseSym = getBrokerNseSymbol(symbol);
    const securityId = this.securityIdMap.get(nseSym);
    if (!securityId) return [];

    const nowSec = Math.floor(Date.now() / 1000);
    const toSec = options?.toSec ?? nowSec;
    const isIntraday = tf === '1m' || tf === '5m' || tf === '15m' || tf === '60m';
    const defaultSpanDays = tf === '1m' ? 5 : tf === '5m' ? 30 : tf === '15m' ? 60 : tf === '60m' ? 90 : 500;
    const fromSec = options?.fromSec ?? toSec - defaultSpanDays * 86400;

    const url = isIntraday
      ? 'https://api.dhan.co/v2/charts/intraday'
      : 'https://api.dhan.co/v2/charts/historical';

    const intervalMap: Record<string, string> = {
      '1m': '1',
      '5m': '5',
      '15m': '15',
      '60m': '60',
    };

    const body = isIntraday
      ? {
          securityId,
          exchangeSegment: 'NSE_EQ',
          instrument: 'EQUITY',
          interval: intervalMap[tf],
          fromDate: formatDhanDate(fromSec, true),
          toDate: formatDhanDate(toSec, true),
        }
      : {
          securityId,
          exchangeSegment: 'NSE_EQ',
          instrument: 'EQUITY',
          expiryCode: 0,
          fromDate: formatDhanDate(fromSec, false),
          toDate: formatDhanDate(toSec, false),
        };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'access-token': accessToken,
          'client-id': clientId,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (res.status === 429) throw new Error('RATE_LIMIT_429');
      if (!res.ok) throw new Error(`DhanHQ API HTTP ${res.status}`);
      const json = (await res.json()) as {
        open?: number[];
        high?: number[];
        low?: number[];
        close?: number[];
        volume?: number[];
        timestamp?: number[];
      };
      const ts = json.timestamp ?? [];
      const parsed: Candle[] = [];
      for (let i = 0; i < ts.length; i++) {
        parsed.push({
          time: Math.floor(ts[i]),
          open: Number(json.open?.[i] ?? 0),
          high: Number(json.high?.[i] ?? 0),
          low: Number(json.low?.[i] ?? 0),
          close: Number(json.close?.[i] ?? 0),
          volume: Number(json.volume?.[i] ?? 0),
        });
      }
      return normalizeNseCandles(parsed, tf);
    } finally {
      clearTimeout(timer);
    }
  }
}
