import {
  FNO_WATCHLIST,
  NIFTY50_WATCHLIST,
  NIFTY500_WATCHLIST,
  PERSONAL_WATCHLIST_143,
  normalizeCanonicalSymbol,
} from '../../src/data/watchlists.ts';
import type { Candle, CandleTf, WatchlistKey } from '../../src/types/lab.ts';

export const IST_OFFSET_SEC = 19800; // UTC+5:30

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const INDEX_SCALE_MAP: Record<string, number> = {
  NIFTY: 100,
  BANKNIFTY: 100,
  CNXFINANCE: 1000,
  FINNIFTY: 1000,
  NIFTYNXT50: 100,
};

const YAHOO_SYMBOL_ALIASES: Record<string, string> = {
  ICICIPRULI: 'ICICILIFE.NS',
  ICICILIFE: 'ICICILIFE.NS',
  ZOMATO: 'ETERNAL.NS',
  MCDOWELL_N: 'UNITDSPR.NS',
  'MCDOWELL-N': 'UNITDSPR.NS',
  ADANITRANS: 'ADANIENSOL.NS',
  MINDTREE: 'LTIM.NS',
  TATAMOTORS: 'TATAMOTORS.NS',
};

export function isValidSymbol(symbol: string): boolean {
  return /^[A-Z0-9&_!-]{1,24}$/.test(symbol.trim().toUpperCase());
}

export function getYahooTicker(symbol: string): string {
  const clean = symbol.replace(/1!$/, '').trim().toUpperCase();
  if (clean === 'NIFTY') return 'NIFTYBEES.NS';
  if (clean === 'BANKNIFTY') return 'BANKBEES.NS';
  if (clean === 'CNXFINANCE' || clean === 'FINNIFTY') return 'BFSI.NS';
  if (clean === 'NIFTY_MID_SELECT' || clean === 'MIDCPNIFTY') return '^NSEMDCP50';
  if (clean === 'NIFTYNXT50') return 'JUNIORBEES.NS';
  if (YAHOO_SYMBOL_ALIASES[clean]) return YAHOO_SYMBOL_ALIASES[clean];
  return `${clean.replace(/_/g, '-')}.NS`;
}

export function getBrokerNseSymbol(symbol: string): string {
  const clean = symbol.replace(/1!$/, '').trim().toUpperCase();
  if (clean === 'BAJAJ_AUTO') return 'BAJAJ-AUTO';
  if (clean === 'NAM_INDIA') return 'NAM-INDIA';
  return clean;
}

export function getScaleFactor(symbol: string): number {
  const clean = symbol.replace(/1!$/, '').trim().toUpperCase();
  return INDEX_SCALE_MAP[clean] || 1;
}

export function getIstDateKey(unixSec: number): string {
  return new Date((unixSec + IST_OFFSET_SEC) * 1000).toISOString().slice(0, 10);
}

export function getIstWeekKey(unixSec: number): string {
  const d = new Date((unixSec + IST_OFFSET_SEC) * 1000);
  const day = d.getUTCDay();
  const diffToMonday = day === 0 ? -6 : 1 - day;
  d.setUTCDate(d.getUTCDate() + diffToMonday);
  return d.toISOString().slice(0, 10);
}

export function getIstMonthKey(unixSec: number): string {
  return getIstDateKey(unixSec).slice(0, 7);
}

export function formatIstTimestamp(unixSec: number, includeTime = true): string {
  if (!unixSec || !Number.isFinite(unixSec)) return '';
  const d = new Date((unixSec + IST_OFFSET_SEC) * 1000);
  const day = String(d.getUTCDate()).padStart(2, '0');
  const mon = SHORT_MONTHS[d.getUTCMonth()] || '';
  if (!includeTime) return `${day} ${mon}`;
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${day} ${mon} ${hh}:${mm}`;
}

export function formatIstHm(unixSec: number): string {
  if (!unixSec || !Number.isFinite(unixSec)) return '';
  const d = new Date((unixSec + IST_OFFSET_SEC) * 1000);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/**
 * Aligns raw candles to exact NSE cash session buckets (09:15–15:30 IST):
 * - 1m: 375 bars/day (09:15 .. 15:29)
 * - 5m: 75 bars/day (09:15 .. 15:25)
 * - 15m: 25 bars/day (09:15 .. 15:15)
 * - 60m: 7 bars/day (09:15, 10:15, 11:15, 12:15, 13:15, 14:15, 15:15)
 * - 1D: IST calendar date anchored at 09:15 IST
 * - 1W: IST Monday-start week anchored at 09:15 IST
 * - 1M: IST calendar month anchored at 09:15 IST
 */
export function normalizeNseCandles(raw: Candle[], tf: CandleTf): Candle[] {
  if (!raw.length) return [];
  const buckets = new Map<string, Candle>();

  for (const c of raw) {
    if (
      !Number.isFinite(c.time) ||
      !Number.isFinite(c.open) ||
      !Number.isFinite(c.high) ||
      !Number.isFinite(c.low) ||
      !Number.isFinite(c.close) ||
      c.close <= 0
    ) {
      continue;
    }

    let key: string;
    let bucketTime = c.time;

    if (tf === '1m' || tf === '5m' || tf === '15m' || tf === '60m') {
      const istSec = c.time + IST_OFFSET_SEC;
      const dayStartIst = Math.floor(istSec / 86400) * 86400;
      const sessionOpenIst = dayStartIst + 9 * 3600 + 15 * 60;
      if (istSec < sessionOpenIst) continue;

      const stepSec = tf === '1m' ? 60 : tf === '5m' ? 300 : tf === '15m' ? 900 : 3600;
      const maxSlot = tf === '1m' ? 374 : tf === '5m' ? 74 : tf === '15m' ? 24 : 6;
      const slot = Math.min(maxSlot, Math.floor((istSec - sessionOpenIst) / stepSec));
      bucketTime = sessionOpenIst + slot * stepSec - IST_OFFSET_SEC;
      key = String(bucketTime);
    } else if (tf === '1D') {
      key = getIstDateKey(c.time);
      const dayStartIst = Math.floor((c.time + IST_OFFSET_SEC) / 86400) * 86400;
      bucketTime = dayStartIst + 9 * 3600 + 15 * 60 - IST_OFFSET_SEC;
    } else if (tf === '1W') {
      key = getIstWeekKey(c.time);
      const mondayOpen = new Date(`${key}T09:15:00+05:30`);
      bucketTime = Math.floor(mondayOpen.getTime() / 1000);
    } else {
      key = getIstMonthKey(c.time);
      const monthOpen = new Date(`${key}-01T09:15:00+05:30`);
      bucketTime = Math.floor(monthOpen.getTime() / 1000);
    }

    const prev = buckets.get(key);
    if (!prev) {
      buckets.set(key, {
        time: bucketTime,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: Number.isFinite(c.volume) ? c.volume : 0,
      });
    } else {
      prev.high = Math.max(prev.high, c.high);
      prev.low = Math.min(prev.low, c.low);
      prev.close = c.close;
      prev.volume = Math.max(prev.volume, Number.isFinite(c.volume) ? c.volume : 0);
    }
  }

  return Array.from(buckets.values()).sort((a, b) => a.time - b.time);
}

/**
 * Computes the NSE session bucket start timestamp (Unix sec) for any timestamp `t` in target timeframe `targetTf`.
 */
export function getBucketStartTime(unixSec: number, targetTf: CandleTf): number {
  if (targetTf === '1m' || targetTf === '5m' || targetTf === '15m' || targetTf === '60m') {
    const istSec = unixSec + IST_OFFSET_SEC;
    const dayStartIst = Math.floor(istSec / 86400) * 86400;
    const sessionOpenIst = dayStartIst + 9 * 3600 + 15 * 60;
    const stepSec = targetTf === '1m' ? 60 : targetTf === '5m' ? 300 : targetTf === '15m' ? 900 : 3600;
    const maxSlot = targetTf === '1m' ? 374 : targetTf === '5m' ? 74 : targetTf === '15m' ? 24 : 6;
    const slot = Math.max(0, Math.min(maxSlot, Math.floor((istSec - sessionOpenIst) / stepSec)));
    return sessionOpenIst + slot * stepSec - IST_OFFSET_SEC;
  }
  if (targetTf === '1D') {
    const dayStartIst = Math.floor((unixSec + IST_OFFSET_SEC) / 86400) * 86400;
    return dayStartIst + 9 * 3600 + 15 * 60 - IST_OFFSET_SEC;
  }
  if (targetTf === '1W') {
    const wk = getIstWeekKey(unixSec);
    return Math.floor(new Date(`${wk}T09:15:00+05:30`).getTime() / 1000);
  }
  const mk = getIstMonthKey(unixSec);
  return Math.floor(new Date(`${mk}-01T09:15:00+05:30`).getTime() / 1000);
}

export function buildMonthlyFromWeekly(weeklyCandles: Candle[]): Candle[] {
  if (!weeklyCandles.length) return [];
  const byMonth = new Map<string, Candle>();
  for (const w of weeklyCandles) {
    const monthKey = getIstMonthKey(w.time);
    const existing = byMonth.get(monthKey);
    if (!existing) {
      byMonth.set(monthKey, {
        ...w,
        time: Math.floor(new Date(`${monthKey}-01T09:15:00+05:30`).getTime() / 1000),
      });
    } else {
      existing.high = Math.max(existing.high, w.high);
      existing.low = Math.min(existing.low, w.low);
      existing.close = w.close;
      existing.volume += w.volume;
    }
  }
  return Array.from(byMonth.values()).sort((a, b) => a.time - b.time);
}

export function buildWeeklyFromDaily(dailyCandles: Candle[]): Candle[] {
  if (!dailyCandles.length) return [];
  const byWeek = new Map<string, Candle>();
  for (const d of dailyCandles) {
    const wk = getIstWeekKey(d.time);
    const existing = byWeek.get(wk);
    if (!existing) {
      byWeek.set(wk, {
        ...d,
        time: Math.floor(new Date(`${wk}T09:15:00+05:30`).getTime() / 1000),
      });
    } else {
      existing.high = Math.max(existing.high, d.high);
      existing.low = Math.min(existing.low, d.low);
      existing.close = d.close;
      existing.volume += d.volume;
    }
  }
  return Array.from(byWeek.values()).sort((a, b) => a.time - b.time);
}

// =========================================================================
// FULL NSE EQUITY DIRECTORY (for 'all' watchlist)
// =========================================================================

const BASE_ALL_NSE_SYMBOLS: string[] = Array.from(
  new Set([
    ...NIFTY500_WATCHLIST,
    ...FNO_WATCHLIST,
    ...PERSONAL_WATCHLIST_143,
    ...NIFTY50_WATCHLIST,
  ])
);

let allNseSymbolsCache: string[] = BASE_ALL_NSE_SYMBOLS;
let allNseFetchedAt = 0;
let allNseFetchPromise: Promise<string[]> | null = null;

export async function ensureAllNseSymbols(): Promise<string[]> {
  if (allNseFetchedAt > 0 && Date.now() - allNseFetchedAt < 6 * 3600 * 1000) {
    return allNseSymbolsCache;
  }
  if (allNseFetchPromise) return allNseFetchPromise;

  allNseFetchPromise = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);
    try {
      const res = await fetch('https://nsearchives.nseindia.com/content/equities/EQUITY_L.csv', {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          Accept: 'text/csv,text/plain,*/*',
        },
        signal: controller.signal,
      });
      if (!res.ok) return allNseSymbolsCache;
      const csv = await res.text();
      const lines = csv.split(/\r?\n/);
      const merged = new Set<string>(BASE_ALL_NSE_SYMBOLS);
      for (let i = 1; i < lines.length; i++) {
        const cols = lines[i].split(',');
        if (cols.length < 3) continue;
        const rawSym = cols[0]?.trim().toUpperCase();
        const series = cols[2]?.trim().toUpperCase();
        if (!rawSym || series !== 'EQ') continue;
        if (!/^[A-Z0-9&-]{1,24}$/.test(rawSym)) continue;
        merged.add(normalizeCanonicalSymbol(rawSym));
      }
      if (merged.size > BASE_ALL_NSE_SYMBOLS.length) {
        allNseSymbolsCache = Array.from(merged);
        allNseFetchedAt = Date.now();
      }
      return allNseSymbolsCache;
    } catch {
      return allNseSymbolsCache;
    } finally {
      clearTimeout(timer);
      allNseFetchPromise = null;
    }
  })();

  return allNseFetchPromise;
}

export function isAllNseLoaded(): boolean {
  return allNseFetchedAt > 0;
}

export function getWatchlistSymbols(watchlist: WatchlistKey): string[] {
  switch (watchlist) {
    case 'personal':
      return PERSONAL_WATCHLIST_143;
    case 'fno':
      return FNO_WATCHLIST;
    case 'nifty50':
      return NIFTY50_WATCHLIST;
    case 'nifty500':
      return NIFTY500_WATCHLIST;
    case 'all':
    default:
      return allNseSymbolsCache;
  }
}

export function getWatchlistCounts(): Record<WatchlistKey, number> {
  return {
    personal: PERSONAL_WATCHLIST_143.length,
    fno: FNO_WATCHLIST.length,
    nifty50: NIFTY50_WATCHLIST.length,
    nifty500: NIFTY500_WATCHLIST.length,
    all: allNseSymbolsCache.length,
  };
}
