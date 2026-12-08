import type { Candle, CandleTf } from '../../src/types/lab.ts';
import { getBrokerNseSymbol, normalizeNseCandles } from './nseSession.ts';
import { maskSecret, type DataFetchOptions, type ReadOnlyDataProvider } from './types.ts';

function formatDhanDate(unixSec: number, withTime: boolean): string {
  const d = new Date((unixSec + 19800) * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  const datePart = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  if (!withTime) return datePart;
  return `${datePart} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

// Server-side in-memory session credentials (never persisted to disk or returned to browser)
let runtimeDhanToken: string | null = null;
let runtimeDhanClientId: string | null = null;

function getEnvDhanToken(): string | undefined {
  const provider = (process.env.MARKET_DATA_PROVIDER || '').trim().toLowerCase();
  if (provider === 'dhan' && process.env.MARKET_DATA_ACCESS_TOKEN?.trim()) {
    return process.env.MARKET_DATA_ACCESS_TOKEN.trim();
  }
  return process.env.DHAN_ACCESS_TOKEN?.trim() || undefined;
}

function getDhanToken(): string | undefined {
  if (runtimeDhanToken) return runtimeDhanToken;
  return getEnvDhanToken();
}

function getDhanClientId(): string | undefined {
  if (runtimeDhanClientId) return runtimeDhanClientId;
  return process.env.DHAN_CLIENT_ID?.trim() || undefined;
}

export function setRuntimeDhanConfig(token: string | null, clientId?: string | null): void {
  const cleanedToken = token?.trim() ?? '';
  const cleanedClient = clientId?.trim() ?? '';
  runtimeDhanToken = cleanedToken.length > 0 ? cleanedToken : null;
  runtimeDhanClientId = cleanedClient.length > 0 ? cleanedClient : null;
}

export class DhanReadOnlyProvider implements ReadOnlyDataProvider {
  readonly id = 'dhan_readonly' as const;
  readonly name = 'DhanHQ Read-Only Historical Data';
  readonly isDefault = false;
  readonly supportedTfs: CandleTf[] = ['5m', '60m', '1D'];
  readonly envVars = ['MARKET_DATA_PROVIDER=dhan', 'MARKET_DATA_ACCESS_TOKEN', 'DHAN_CLIENT_ID'];
  readonly note =
    'Optional read-only DhanHQ Data API token (no trading/order permissions) for deep 5m NSE history.';

  private securityIdMap = new Map<string, string>();
  private masterLoadedAt = 0;

  isConfigured(): boolean {
    return Boolean(getDhanToken() && getDhanClientId());
  }

  getMaskedTokenHint(): string | null {
    return maskSecret(getDhanToken());
  }

  getTokenSource(): 'env' | 'session' | null {
    if (runtimeDhanToken && runtimeDhanClientId) return 'session';
    if (getEnvDhanToken() && process.env.DHAN_CLIENT_ID?.trim()) return 'env';
    return null;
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
    options?: DataFetchOptions
  ): Promise<Candle[]> {
    const clientId = getDhanClientId();
    const accessToken = getDhanToken();
    if (!clientId || !accessToken) {
      throw new Error('DhanHQ read-only market data token not configured');
    }

    await this.ensureSecurityMaster();
    const nseSym = getBrokerNseSymbol(symbol);
    const securityId = this.securityIdMap.get(nseSym);
    if (!securityId) return [];

    const nowSec = Math.floor(Date.now() / 1000);
    const toSec = options?.toSec ?? nowSec;
    const isIntraday = tf === '5m' || tf === '60m';
    const defaultSpanDays = tf === '5m' ? 180 : tf === '60m' ? 365 : 1825;
    const fromSec = options?.fromSec ?? toSec - defaultSpanDays * 86400;

    const url = isIntraday
      ? 'https://api.dhan.co/v2/charts/intraday'
      : 'https://api.dhan.co/v2/charts/historical';

    const intervalMap: Record<string, string> = {
      '5m': '5',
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
