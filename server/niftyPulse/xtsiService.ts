import {
  FNO_WATCHLIST,
  FNO_WATCHLIST_SET,
  NIFTY50_WATCHLIST,
  NIFTY50_WATCHLIST_SET,
  NIFTY500_WATCHLIST,
  NIFTY500_WATCHLIST_SET,
  PERSONAL_WATCHLIST_143,
  PERSONAL_WATCHLIST_SET,
  normalizeCanonicalSymbol,
} from '../../src/niftyPulse/watchlists.ts';
import type {
  UniverseFilter,
  XtsiDashboardPayload,
  XtsiHtf,
  XtsiSymbolRow,
  XtsiTimeframe,
  XtsiTimeframeSignal,
} from '../../src/niftyPulse/types/market.ts';
import { evaluateLayaXtsiDecision } from './layaXtsiEngine.ts';
import { UNIVERSE, UNIVERSE_BY_SYMBOL } from './universe.ts';

export interface Candle {
  time: number; // Unix seconds
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export type FetchTf = '5m' | '1H' | '1D' | '1W';

const IST_OFFSET_SEC = 19800; // UTC+5:30

export const INDEX_SCALE_MAP: Record<string, number> = {
  NIFTY: 100,
  BANKNIFTY: 100,
  CNXFINANCE: 1000,
  FINNIFTY: 1000,
  NIFTYNXT50: 100,
};

// Renamed / live NSE ticker aliases on Yahoo Finance & TradingView
const YAHOO_SYMBOL_ALIASES: Record<string, string> = {
  ICICIPRULI: 'ICICILIFE.NS',
  ICICILIFE: 'ICICILIFE.NS',
  ZOMATO: 'ETERNAL.NS',
  MCDOWELL_N: 'UNITDSPR.NS',
  'MCDOWELL-N': 'UNITDSPR.NS',
  ADANITRANS: 'ADANIENSOL.NS',
  MINDTREE: 'LTIM.NS',
};

const TV_SYMBOL_ALIASES: Record<string, string> = {
  ICICIPRULI: 'ICICILIFE',
  ZOMATO: 'ETERNAL',
  MCDOWELL_N: 'UNITDSPR',
  'MCDOWELL-N': 'UNITDSPR',
  ADANITRANS: 'ADANIENSOL',
  MINDTREE: 'LTIM',
};

export function getYahooTicker(symbol: string): string {
  const clean = symbol.replace(/1!$/, '').trim().toUpperCase();
  if (clean === 'NIFTY') return 'NIFTYBEES.NS';
  if (clean === 'BANKNIFTY') return 'BANKBEES.NS';
  if (clean === 'CNXFINANCE' || clean === 'FINNIFTY') return 'BFSI.NS';
  // ^NSEMDCP50 provides full live 5m, 1H, 1D (2y), and 1W (5y) candles natively
  if (clean === 'NIFTY_MID_SELECT' || clean === 'MIDCPNIFTY') return '^NSEMDCP50';
  if (clean === 'NIFTYNXT50') return 'JUNIORBEES.NS';
  if (YAHOO_SYMBOL_ALIASES[clean]) return YAHOO_SYMBOL_ALIASES[clean];
  return `${clean.replace(/_/g, '-')}.NS`;
}

export function getTvSymbol(symbol: string): string {
  const clean = symbol.trim().toUpperCase();
  return TV_SYMBOL_ALIASES[clean] || symbol;
}

function getScaleFactor(symbol: string): number {
  const clean = symbol.replace(/1!$/, '').trim().toUpperCase();
  return INDEX_SCALE_MAP[clean] || 1;
}

export function getIstDateKey(unixSec: number): string {
  return new Date((unixSec + IST_OFFSET_SEC) * 1000).toISOString().slice(0, 10);
}

function getIstWeekKey(unixSec: number): string {
  const d = new Date((unixSec + IST_OFFSET_SEC) * 1000);
  const day = d.getUTCDay(); // 0=Sun..6=Sat
  const diffToMonday = day === 0 ? -6 : 1 - day;
  d.setUTCDate(d.getUTCDate() + diffToMonday);
  return d.toISOString().slice(0, 10);
}

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatIstTriggerLabel(unixSec: number, includeTime: boolean): string {
  if (!unixSec || !Number.isFinite(unixSec)) return '';
  const d = new Date((unixSec + IST_OFFSET_SEC) * 1000);
  const day = String(d.getUTCDate()).padStart(2, '0');
  const mon = SHORT_MONTHS[d.getUTCMonth()] || '';
  if (!includeTime) return `${day} ${mon}`;
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${day} ${mon} ${hh}:${mm}`;
}

// =========================================================================
// STRICT PINE SCRIPT v6 MATH (2x TSI WaveTrend)
// =========================================================================

/**
 * Exact Pine Script v6 ta.ema(source, length):
 * Seeds with SMA of the first `length` consecutive non-NaN values,
 * then applies alpha = 2 / (length + 1).
 */
function pineEMA(src: number[], len: number): number[] {
  const n = src.length;
  const out = new Array<number>(n).fill(NaN);
  if (n === 0 || len <= 0) return out;
  const k = 2 / (len + 1);
  let sum = 0;
  let count = 0;
  let seeded = false;

  for (let i = 0; i < n; i++) {
    const v = src[i];
    if (!Number.isFinite(v)) {
      if (!seeded) {
        sum = 0;
        count = 0;
      }
      continue;
    }
    if (!seeded) {
      sum += v;
      count++;
      if (count === len) {
        out[i] = sum / len;
        seeded = true;
      }
    } else {
      out[i] = v * k + out[i - 1] * (1 - k);
    }
  }
  return out;
}

/**
 * Exact Pine Script v6 ta.sma(source, length):
 * Returns NaN until `length` valid values exist in the rolling window.
 */
function pineSMA(src: number[], len: number): number[] {
  const n = src.length;
  const out = new Array<number>(n).fill(NaN);
  if (n === 0 || len <= 0) return out;

  for (let i = len - 1; i < n; i++) {
    let sum = 0;
    let valid = true;
    for (let j = i - len + 1; j <= i; j++) {
      const v = src[j];
      if (!Number.isFinite(v)) {
        valid = false;
        break;
      }
      sum += v;
    }
    if (valid) out[i] = sum / len;
  }
  return out;
}

/**
 * Exact Pine Script v6 wt_calc(chanLen=7, avgLen=18, sType="EMA"):
 *   ap = hlc3
 *   esa = ta.ema(ap, chanLen)
 *   d = ta.ema(math.abs(ap - esa), chanLen)
 *   ci = (ap - esa) / (0.015 * d)
 *   wt1 = ta.ema(ci, avgLen)
 *   wt2 = ta.sma(wt1, 4)
 */
export function calcWaveTrendPine(candles: Candle[], chanLen = 7, avgLen = 18) {
  const n = candles.length;
  const ap = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    ap[i] = (candles[i].high + candles[i].low + candles[i].close) / 3;
  }
  const esa = pineEMA(ap, chanLen);
  const absDiff = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    absDiff[i] = Number.isFinite(esa[i]) ? Math.abs(ap[i] - esa[i]) : NaN;
  }
  const d = pineEMA(absDiff, chanLen);
  const ci = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const denom = 0.015 * d[i];
    ci[i] = Number.isFinite(esa[i]) && Number.isFinite(denom) && denom !== 0
      ? (ap[i] - esa[i]) / denom
      : NaN;
  }
  const wt1 = pineEMA(ci, avgLen);
  const wt2 = pineSMA(wt1, 4);
  return { wt1, wt2, esa, d };
}

/**
 * Exact Pine Script v6 htf_tsi_calc():
 *   htf_r_tsi = ta.tsi(close, tsiShort=13, tsiLong=25) * 100
 *   htf_r_tsi_sig = ta.ema(htf_r_tsi, tsiSigLen=13)
 *   [htf_w1, htf_w2] = wt_calc(7, 18, "EMA")
 *   htf_s_ratio = wt_range / tsi_range (rolling 100-bar window)
 *   [htf_r_tsi * htf_s_ratio, htf_r_tsi_sig * htf_s_ratio]
 */
export function calcNormalizedTsiPine(
  candles: Candle[],
  tsiShort = 13,
  tsiLong = 25,
  tsiSigLen = 13,
  tsiNormLen = 100
) {
  const n = candles.length;
  const pc = new Array<number>(n).fill(NaN);
  const apc = new Array<number>(n).fill(NaN);
  for (let i = 1; i < n; i++) {
    const diff = candles[i].close - candles[i - 1].close;
    pc[i] = diff;
    apc[i] = Math.abs(diff);
  }

  // Pine Script ta.tsi(src, short=13, long=25) applies EMA(long=25) then EMA(short=13)
  const pcDouble = pineEMA(pineEMA(pc, tsiLong), tsiShort);
  const apcDouble = pineEMA(pineEMA(apc, tsiLong), tsiShort);

  const rawTsi = new Array<number>(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    const num = pcDouble[i];
    const den = apcDouble[i];
    if (Number.isFinite(num) && Number.isFinite(den) && den !== 0) {
      rawTsi[i] = (num / den) * 100;
    }
  }
  const rawTsiSig = pineEMA(rawTsi, tsiSigLen);

  const wt = calcWaveTrendPine(candles, 7, 18);
  const scaledTsi = new Array<number>(n).fill(NaN);
  const scaledTsiSig = new Array<number>(n).fill(NaN);

  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(rawTsi[i]) || !Number.isFinite(rawTsiSig[i])) continue;
    const start = Math.max(0, i - tsiNormLen + 1);
    let tMax = -Infinity;
    let tMin = Infinity;
    let wMax = -Infinity;
    let wMin = Infinity;
    for (let j = start; j <= i; j++) {
      const rt = rawTsi[j];
      const w1 = wt.wt1[j];
      if (Number.isFinite(rt)) {
        if (rt > tMax) tMax = rt;
        if (rt < tMin) tMin = rt;
      }
      if (Number.isFinite(w1)) {
        if (w1 > wMax) wMax = w1;
        if (w1 < wMin) wMin = w1;
      }
    }
    const tRange = tMax > tMin ? tMax - tMin : 1;
    const wRange = wMax > wMin ? wMax - wMin : 1;
    const scaleRatio = wRange / tRange;
    scaledTsi[i] = rawTsi[i] * scaleRatio;
    scaledTsiSig[i] = rawTsiSig[i] * scaleRatio;
  }

  return { rawTsi, rawTsiSig, scaledTsi, scaledTsiSig, wt };
}

function round2(v: number): number {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

/**
 * Exact Pine Script `request.security(..., htf_tf, ..., lookahead = barmerge.lookahead_on)`
 * bucket matcher mapping a CTF candle to its corresponding HTF candle.
 *
 * - 5m -> 1H: matches the 1H candle covering the 5m bar on the same IST trading date
 * - 1H -> 1D: matches the 1D candle with the same IST trading date
 * - 1D -> 1W: matches the 1W candle with the same IST Monday-start week
 */
function findFirstCtfIndexForHtfBar(
  ctf: XtsiTimeframe,
  ctfCandles: Candle[],
  htfCandles: Candle[],
  htfIdx: number
): number {
  if (ctfCandles.length === 0 || htfIdx < 0 || htfIdx >= htfCandles.length) return -1;
  const targetHtf = htfCandles[htfIdx];

  if (ctf === '1H') {
    // 1H -> 1D: exact IST trading date match (first 1H bar of that day, e.g., 09:15 IST)
    const targetDay = getIstDateKey(targetHtf.time);
    for (let i = 0; i < ctfCandles.length; i++) {
      if (getIstDateKey(ctfCandles[i].time) === targetDay) {
        return i;
      }
    }
    // If targetDay is before our fetched 1H history, return -1 so caller estimates accurately
    const firstCtfDay = getIstDateKey(ctfCandles[0].time);
    if (targetDay < firstCtfDay) return -1;
    // Otherwise find first 1H bar on or after targetDay
    for (let i = 0; i < ctfCandles.length; i++) {
      if (getIstDateKey(ctfCandles[i].time) >= targetDay) return i;
    }
    return -1;
  }

  if (ctf === '1D') {
    // 1D -> 1W: exact IST ISO Monday-start week match (first trading day of that week)
    const targetWeek = getIstWeekKey(targetHtf.time);
    for (let i = 0; i < ctfCandles.length; i++) {
      if (getIstWeekKey(ctfCandles[i].time) === targetWeek) {
        return i;
      }
    }
    const firstCtfWeek = getIstWeekKey(ctfCandles[0].time);
    if (targetWeek < firstCtfWeek) return -1;
    for (let i = 0; i < ctfCandles.length; i++) {
      if (getIstWeekKey(ctfCandles[i].time) >= targetWeek) return i;
    }
    return -1;
  }

  // 5m -> 1H: exact 1H window match on the same IST trading date
  const targetDay = getIstDateKey(targetHtf.time);
  const nextHtfTime =
    htfIdx + 1 < htfCandles.length && getIstDateKey(htfCandles[htfIdx + 1].time) === targetDay
      ? htfCandles[htfIdx + 1].time
      : targetHtf.time + 3600;

  for (let i = 0; i < ctfCandles.length; i++) {
    const c = ctfCandles[i];
    if (getIstDateKey(c.time) === targetDay && c.time >= targetHtf.time && c.time < nextHtfTime) {
      return i;
    }
  }
  if (targetHtf.time < ctfCandles[0].time) return -1;
  for (let i = 0; i < ctfCandles.length; i++) {
    if (ctfCandles[i].time >= targetHtf.time) return i;
  }
  return -1;
}

/**
 * Computes exact CTF bars elapsed since the HTF X TSI cross.
 * Never collapses stale/out-of-window crosses to `1B`.
 */
export function computeExactCtfBarsSinceCross(
  ctf: XtsiTimeframe,
  ctfCandles: Candle[],
  htfCandles: Candle[],
  crossHtfIdx: number,
  htfBarsSinceCross: number
): { ctfBars: number; crossTimestamp: number; crossDateIst: string } {
  const defaultBarsPerHtf = ctf === '5m' ? 12 : ctf === '1H' ? 7 : 5;
  const includeTime = ctf !== '1D';

  if (crossHtfIdx < 0 || crossHtfIdx >= htfCandles.length) {
    return { ctfBars: 0, crossTimestamp: 0, crossDateIst: '' };
  }

  const crossHtfCandle = htfCandles[crossHtfIdx];
  const lastHtfCandle = htfCandles[htfCandles.length - 1];

  // Guard against stale or empty CTF feed (e.g., if CTF ends >3 days before HTF)
  const ctfIsFresh =
    ctfCandles.length > 0 &&
    lastHtfCandle.time - ctfCandles[ctfCandles.length - 1].time <= 3 * 86400;

  if (ctfIsFresh) {
    const crossCtfIdx = findFirstCtfIndexForHtfBar(ctf, ctfCandles, htfCandles, crossHtfIdx);
    if (crossCtfIdx >= 0) {
      const triggerTs = ctfCandles[crossCtfIdx].time;
      return {
        ctfBars: ctfCandles.length - crossCtfIdx,
        crossTimestamp: triggerTs,
        crossDateIst: formatIstTriggerLabel(triggerTs, includeTime),
      };
    }

    // Cross occurred BEFORE the earliest fetched CTF candle:
    // Count exact CTF bars inside fetched window + estimate earlier HTF bars accurately
    const firstCtfTime = ctfCandles[0].time;
    if (crossHtfCandle.time < firstCtfTime) {
      let htfBarsBeforeCtfStart = 0;
      for (let j = crossHtfIdx; j < htfCandles.length; j++) {
        if (ctf === '1H') {
          if (getIstDateKey(htfCandles[j].time) < getIstDateKey(firstCtfTime)) {
            htfBarsBeforeCtfStart++;
          } else {
            break;
          }
        } else if (ctf === '1D') {
          if (getIstWeekKey(htfCandles[j].time) < getIstWeekKey(firstCtfTime)) {
            htfBarsBeforeCtfStart++;
          } else {
            break;
          }
        } else {
          if (htfCandles[j].time < firstCtfTime) {
            htfBarsBeforeCtfStart++;
          } else {
            break;
          }
        }
      }
      const estimatedTotal = ctfCandles.length + htfBarsBeforeCtfStart * defaultBarsPerHtf;
      return {
        ctfBars: Math.max(ctfCandles.length, estimatedTotal),
        crossTimestamp: crossHtfCandle.time,
        crossDateIst: formatIstTriggerLabel(crossHtfCandle.time, false),
      };
    }
  }

  // Fallback when CTF feed is unavailable/stale: scale from exact HTF bars (never return 1B!)
  const approxBars =
    htfBarsSinceCross <= 1
      ? 1
      : (htfBarsSinceCross - 1) * defaultBarsPerHtf + Math.ceil(defaultBarsPerHtf / 2);
  return {
    ctfBars: approxBars,
    crossTimestamp: crossHtfCandle.time,
    crossDateIst: formatIstTriggerLabel(crossHtfCandle.time, false),
  };
}

/**
 * Evaluates X TSI (HTF TSI Cross) strictly matching the pasted Pine script v6:
 * - 5m chart -> HTF is 1H
 * - 1H chart -> HTF is 1D
 * - 1D chart -> HTF is 1W
 */
function evaluateXtsiPair(
  ctf: XtsiTimeframe,
  htf: XtsiHtf,
  ctfCandles: Candle[],
  htfCandles: Candle[]
): XtsiTimeframeSignal {
  // Pine ta.tsi(13,25) + ta.ema(13) requires at least 50 bars to produce valid non-NaN signals
  if (htfCandles.length < 52) {
    return {
      ctf,
      htf,
      regime: 'NEUTRAL',
      isBull: false,
      isBear: false,
      freshCross: false,
      ctfBarsSinceCross: 0,
      htfBarsSinceCross: 0,
      crossTimestamp: 0,
      crossDateIst: '',
      scaledTsi: 0,
      scaledTsiSig: 0,
      rawTsi: 0,
      rawTsiSig: 0,
      ctfWt1: 0,
      ctfWt2: 0,
      isTb: false,
      isTs: false,
      isPxt: false,
      unavailable: true,
    };
  }

  const htfCalc = calcNormalizedTsiPine(htfCandles, 13, 25, 13, 100);
  const nHtf = htfCandles.length;
  const lastIdx = nHtf - 1;

  const curScaledTsi = htfCalc.scaledTsi[lastIdx];
  const curScaledSig = htfCalc.scaledTsiSig[lastIdx];
  const curRawTsi = htfCalc.rawTsi[lastIdx];
  const curRawSig = htfCalc.rawTsiSig[lastIdx];

  if (!Number.isFinite(curScaledTsi) || !Number.isFinite(curScaledSig)) {
    return {
      ctf,
      htf,
      regime: 'NEUTRAL',
      isBull: false,
      isBear: false,
      freshCross: false,
      ctfBarsSinceCross: 0,
      htfBarsSinceCross: 0,
      crossTimestamp: 0,
      crossDateIst: '',
      scaledTsi: 0,
      scaledTsiSig: 0,
      rawTsi: 0,
      rawTsiSig: 0,
      ctfWt1: 0,
      ctfWt2: 0,
      isTb: false,
      isTs: false,
      isPxt: false,
      unavailable: true,
    };
  }

  // Pine script:
  //   htf_tsi_bull = htf_scaled_tsi > htf_scaled_tsi_sig
  //   htf_tsi_bear = htf_scaled_tsi < htf_scaled_tsi_sig
  //   htf1_tsi_cross_up = ta.crossover(htf_scaled_tsi, htf_scaled_tsi_sig)
  //   htf1_tsi_cross_dn = ta.crossunder(htf_scaled_tsi, htf_scaled_tsi_sig)
  const isBull = curScaledTsi > curScaledSig;
  const isBear = curScaledTsi < curScaledSig;
  const regime: 'BULL' | 'BEAR' | 'NEUTRAL' = isBull ? 'BULL' : isBear ? 'BEAR' : 'NEUTRAL';

  let crossIdx = -1;
  if (isBull) {
    for (let k = lastIdx; k >= 1; k--) {
      const tNow = htfCalc.scaledTsi[k];
      const sNow = htfCalc.scaledTsiSig[k];
      const tPrev = htfCalc.scaledTsi[k - 1];
      const sPrev = htfCalc.scaledTsiSig[k - 1];
      if (!Number.isFinite(tNow) || !Number.isFinite(sNow) || !Number.isFinite(tPrev) || !Number.isFinite(sPrev)) {
        break;
      }
      if (tNow > sNow && tPrev <= sPrev) {
        crossIdx = k;
        break;
      }
    }
  } else if (isBear) {
    for (let k = lastIdx; k >= 1; k--) {
      const tNow = htfCalc.scaledTsi[k];
      const sNow = htfCalc.scaledTsiSig[k];
      const tPrev = htfCalc.scaledTsi[k - 1];
      const sPrev = htfCalc.scaledTsiSig[k - 1];
      if (!Number.isFinite(tNow) || !Number.isFinite(sNow) || !Number.isFinite(tPrev) || !Number.isFinite(sPrev)) {
        break;
      }
      if (tNow < sNow && tPrev >= sPrev) {
        crossIdx = k;
        break;
      }
    }
  }

  const htfBarsSinceCross = crossIdx !== -1 ? lastIdx - crossIdx + 1 : 0;
  const { ctfBars: ctfBarsSinceCross, crossTimestamp, crossDateIst } =
    computeExactCtfBarsSinceCross(ctf, ctfCandles, htfCandles, crossIdx, htfBarsSinceCross);

  // Compute CTF WaveTrend for TB/TS & PXT confluence (matching Pine script exactly)
  let ctfWt1 = 0;
  let ctfWt2 = 0;
  let isTb = false;
  let isTs = false;
  let isPxt = false;

  if (ctfCandles.length >= 35) {
    const ctfWt = calcWaveTrendPine(ctfCandles, 7, 18);
    const cLast = ctfCandles.length - 1;
    const cPrev = cLast - 1;
    if (
      Number.isFinite(ctfWt.wt1[cLast]) &&
      Number.isFinite(ctfWt.wt2[cLast]) &&
      Number.isFinite(ctfWt.wt1[cPrev]) &&
      Number.isFinite(ctfWt.wt2[cPrev])
    ) {
      ctfWt1 = ctfWt.wt1[cLast];
      ctfWt2 = ctfWt.wt2[cLast];
      const crossBull = ctfWt.wt1[cLast] > ctfWt.wt2[cLast] && ctfWt.wt1[cPrev] <= ctfWt.wt2[cPrev];
      const crossBear = ctfWt.wt1[cLast] < ctfWt.wt2[cLast] && ctfWt.wt1[cPrev] >= ctfWt.wt2[cPrev];
      // Pine: is_tb = htf_tsi_bull and cross_bull and (wt1 < -25)
      //       is_ts = htf_tsi_bear and cross_bear and (wt1 > 25)
      isTb = isBull && crossBull && ctfWt1 < -25;
      isTs = isBear && crossBear && ctfWt1 > 25;

      // Pine PXT: project_bg(htf_raw_tsi_bg * htf_s_ratio_bg, htf_esa_bg, htf_d_bg)
      const esaNow = htfCalc.wt.esa[lastIdx];
      const dNow = htfCalc.wt.d[lastIdx];
      const prevHtfIdx = Math.max(0, lastIdx - 1);
      const esaPrev = htfCalc.wt.esa[prevHtfIdx];
      const dPrev = htfCalc.wt.d[prevHtfIdx];
      const scaledPrev = htfCalc.scaledTsi[prevHtfIdx];
      if (
        Number.isFinite(esaNow) &&
        Number.isFinite(dNow) &&
        Number.isFinite(esaPrev) &&
        Number.isFinite(dPrev) &&
        Number.isFinite(scaledPrev)
      ) {
        const htfOverlayNow = esaNow + curScaledTsi * 0.015 * dNow;
        const htfOverlayPrev = esaPrev + scaledPrev * 0.015 * dPrev;
        const closeNow = ctfCandles[cLast].close;
        const closePrev = ctfCandles[cPrev].close;
        isPxt =
          (closeNow > htfOverlayNow && closePrev <= htfOverlayPrev) ||
          (closeNow < htfOverlayNow && closePrev >= htfOverlayPrev);
      }
    }
  }

  return {
    ctf,
    htf,
    regime,
    isBull,
    isBear,
    freshCross: htfBarsSinceCross === 1,
    ctfBarsSinceCross,
    htfBarsSinceCross,
    crossTimestamp,
    crossDateIst,
    scaledTsi: round2(curScaledTsi),
    scaledTsiSig: round2(curScaledSig),
    rawTsi: round2(curRawTsi),
    rawTsiSig: round2(curRawSig),
    ctfWt1: round2(ctfWt1),
    ctfWt2: round2(ctfWt2),
    isTb,
    isTs,
    isPxt,
  };
}

// =========================================================================
// YAHOO FINANCE MULTI-TIMEFRAME CANDLE FETCHER + IN-MEMORY CACHE
// =========================================================================

interface CandleCacheEntry {
  candles: Candle[];
  fetchedAt: number;
}

const candleCache = new Map<string, CandleCacheEntry>();
const symbolRowCache = new Map<string, { row: XtsiSymbolRow; fetchedAt: number }>();
const MAX_CANDLE_CACHE_ENTRIES = 600;

function setCandleCacheEntry(key: string, entry: CandleCacheEntry): void {
  if (candleCache.has(key)) {
    candleCache.delete(key);
  } else if (candleCache.size >= MAX_CANDLE_CACHE_ENTRIES) {
    const oldestKey = candleCache.keys().next().value;
    if (oldestKey !== undefined) candleCache.delete(oldestKey);
  }
  candleCache.set(key, entry);
}

const CANDLE_TTL: Record<FetchTf, number> = {
  '5m': 3 * 60 * 1000,
  '1H': 4 * 60 * 1000,
  '1D': 10 * 60 * 1000,
  '1W': 15 * 60 * 1000,
};

const ROW_TTL_MS = 3 * 60 * 1000;

export function clearSymbolCandleCache(symbol: string): void {
  const ticker = getYahooTicker(symbol);
  candleCache.delete(`${ticker}_5m`);
  candleCache.delete(`${ticker}_1H`);
  candleCache.delete(`${ticker}_1D`);
  candleCache.delete(`${ticker}_1W`);
}

/**
 * Deduplicates & aligns raw Yahoo Finance candles to exact NSE trading session buckets.
 * Fixes Yahoo Finance's live-market bug where an extra partial tick bar (e.g., 10:23/10:28
 * after 10:15 on 1H, or after 10:20/10:25 on 5m, or a duplicate weekly bar on 1W) gets
 * appended as a phantom bar, distorting WaveTrend/TSI EMAs and collapsing bar counts to 1B.
 */
export function normalizeNseCandles(raw: Candle[], tf: FetchTf): Candle[] {
  if (!raw.length) return [];
  const buckets = new Map<string, Candle>();

  for (const c of raw) {
    let key: string;
    let bucketTime = c.time;

    if (tf === '5m') {
      const istSec = c.time + IST_OFFSET_SEC;
      const dayStartIst = Math.floor(istSec / 86400) * 86400;
      const sessionOpenIst = dayStartIst + 9 * 3600 + 15 * 60;
      // Ignore pre-open ticks before 09:15 IST
      if (istSec < sessionOpenIst) continue;
      // NSE has 75 five-minute bars per day: 09:15 (slot 0) through 15:25 (slot 74)
      const slot = Math.min(74, Math.floor((istSec - sessionOpenIst) / 300));
      bucketTime = sessionOpenIst + slot * 300 - IST_OFFSET_SEC;
      key = String(bucketTime);
    } else if (tf === '1H') {
      const istSec = c.time + IST_OFFSET_SEC;
      const dayStartIst = Math.floor(istSec / 86400) * 86400;
      const sessionOpenIst = dayStartIst + 9 * 3600 + 15 * 60;
      if (istSec < sessionOpenIst) continue;
      // NSE has 7 hourly bars per day: 09:15, 10:15, 11:15, 12:15, 13:15, 14:15, 15:15
      const slot = Math.min(6, Math.floor((istSec - sessionOpenIst) / 3600));
      bucketTime = sessionOpenIst + slot * 3600 - IST_OFFSET_SEC;
      key = String(bucketTime);
    } else if (tf === '1D') {
      key = getIstDateKey(c.time);
      const dayStartIst = Math.floor((c.time + IST_OFFSET_SEC) / 86400) * 86400;
      bucketTime = dayStartIst + 9 * 3600 + 15 * 60 - IST_OFFSET_SEC;
    } else {
      key = getIstWeekKey(c.time);
      const mondayOpen = new Date(`${key}T09:15:00+05:30`);
      bucketTime = Math.floor(mondayOpen.getTime() / 1000);
    }

    const prev = buckets.get(key);
    if (!prev) {
      buckets.set(key, { ...c, time: bucketTime });
    } else {
      prev.high = Math.max(prev.high, c.high);
      prev.low = Math.min(prev.low, c.low);
      prev.close = c.close;
      prev.volume = Math.max(prev.volume, c.volume);
    }
  }

  return Array.from(buckets.values()).sort((a, b) => a.time - b.time);
}

export async function fetchYahooCandles(symbol: string, tf: FetchTf): Promise<Candle[]> {
  const ticker = getYahooTicker(symbol);
  const key = `${ticker}_${tf}`;
  const cached = candleCache.get(key);
  if (cached && Date.now() - cached.fetchedAt < CANDLE_TTL[tf]) {
    return cached.candles;
  }

  const params: Record<FetchTf, { interval: string; range: string }> = {
    '5m': { interval: '5m', range: '1mo' },
    '1H': { interval: '60m', range: '60d' },
    '1D': { interval: '1d', range: '2y' },
    '1W': { interval: '1wk', range: '5y' },
  };
  const { interval, range } = params[tf];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
      ticker
    )}?interval=${interval}&range=${range}`;
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      return cached?.candles || [];
    }
    const json: any = await res.json();
    const result = json?.chart?.result?.[0];
    const ts: number[] = result?.timestamp || [];
    const quote = result?.indicators?.quote?.[0] || {};
    const scale = getScaleFactor(symbol);

    const rawOut: Candle[] = [];
    for (let i = 0; i < ts.length; i++) {
      const c = quote.close?.[i];
      const h = quote.high?.[i];
      const l = quote.low?.[i];
      const o = quote.open?.[i];
      if (c == null || h == null || l == null || o == null) continue;
      if (!Number.isFinite(c) || c <= 0) continue;
      rawOut.push({
        time: ts[i],
        open: o * scale,
        high: h * scale,
        low: l * scale,
        close: c * scale,
        volume: Number(quote.volume?.[i] || 0),
      });
    }

    const out = normalizeNseCandles(rawOut, tf);
    if (out.length >= 5) {
      setCandleCacheEntry(key, { candles: out, fetchedAt: Date.now() });
      return out;
    }
    return cached?.candles || [];
  } catch {
    return cached?.candles || [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * IST-safe live hourly bar stitching:
 * Updates the forming 1H candle (and fills any recent missing 1H slot) from live 5m candles
 * so `5m -> HTF 1H` stays 100% synced with live TradingView 1H bars.
 */
export function stitchLatestHourlyBar(hourlyCandles: Candle[], fiveMinCandles: Candle[]): Candle[] {
  if (!hourlyCandles.length || !fiveMinCandles.length) return hourlyCandles;

  const map = new Map<number, Candle>();
  for (const h of hourlyCandles) {
    map.set(h.time, { ...h });
  }

  const latest1HTime = hourlyCandles[hourlyCandles.length - 1].time;
  const bySlot = new Map<number, Candle[]>();
  for (const m of fiveMinCandles) {
    const istSec = m.time + IST_OFFSET_SEC;
    const dayStartIst = Math.floor(istSec / 86400) * 86400;
    const sessionOpenIst = dayStartIst + 9 * 3600 + 15 * 60;
    if (istSec < sessionOpenIst) continue;
    const slot = Math.min(6, Math.floor((istSec - sessionOpenIst) / 3600));
    const hourOpen = sessionOpenIst + slot * 3600 - IST_OFFSET_SEC;
    if (hourOpen >= latest1HTime - 3600) {
      const arr = bySlot.get(hourOpen) || [];
      arr.push(m);
      bySlot.set(hourOpen, arr);
    }
  }

  for (const [hourOpen, bars] of bySlot.entries()) {
    if (!bars.length) continue;
    const existing = map.get(hourOpen);
    const hi = Math.max(...bars.map((b) => b.high));
    const lo = Math.min(...bars.map((b) => b.low));
    const cl = bars[bars.length - 1].close;
    const vol = bars.reduce((a, b) => a + b.volume, 0);
    if (!existing || hourOpen >= latest1HTime) {
      map.set(hourOpen, {
        time: hourOpen,
        open: existing?.open ?? bars[0].open,
        high: existing ? Math.max(existing.high, hi) : hi,
        low: existing ? Math.min(existing.low, lo) : lo,
        close: cl,
        volume: existing ? Math.max(existing.volume, vol) : vol,
      });
    }
  }

  return Array.from(map.values()).sort((a, b) => a.time - b.time);
}

/**
 * IST-safe live daily bar stitching:
 * Backfills ANY missing recent trading day from 1H candles (preventing Yahoo's intermittent
 * missing-yesterday gap) and refreshes today's forming daily candle with live 1H OHLC.
 */
export function stitchLatestDailyBar(dailyCandles: Candle[], hourlyCandles: Candle[]): Candle[] {
  if (!dailyCandles.length || !hourlyCandles.length) return dailyCandles;

  const dailyByIstDay = new Map<string, Candle>();
  for (const d of dailyCandles) {
    dailyByIstDay.set(getIstDateKey(d.time), { ...d });
  }

  const hourlyByDay = new Map<string, Candle[]>();
  for (const h of hourlyCandles) {
    const dayKey = getIstDateKey(h.time);
    const arr = hourlyByDay.get(dayKey) || [];
    arr.push(h);
    hourlyByDay.set(dayKey, arr);
  }

  const allDailyKeys = Array.from(dailyByIstDay.keys()).sort();
  const latestRawDailyIst = allDailyKeys[allDailyKeys.length - 1] || '';

  for (const [dayKey, bars] of hourlyByDay.entries()) {
    if (!bars.length) continue;
    const existing = dailyByIstDay.get(dayKey);
    const high1h = Math.max(...bars.map((b) => b.high));
    const low1h = Math.min(...bars.map((b) => b.low));
    const close1h = bars[bars.length - 1].close;
    const vol1h = bars.reduce((a, b) => a + b.volume, 0);

    if (!existing) {
      // Backfill missing trading day (e.g., Yahoo dropping yesterday's 1D bar during live trading)
      dailyByIstDay.set(dayKey, {
        time: bars[0].time,
        open: bars[0].open,
        high: high1h,
        low: low1h,
        close: close1h,
        volume: vol1h,
      });
    } else if (dayKey >= latestRawDailyIst) {
      // Refresh latest forming trading day with live intraday high/low/close
      dailyByIstDay.set(dayKey, {
        ...existing,
        high: Math.max(existing.high, high1h),
        low: Math.min(existing.low, low1h),
        close: close1h,
        volume: Math.max(existing.volume, vol1h),
      });
    }
  }

  return Array.from(dailyByIstDay.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([, candle]) => candle);
}

/**
 * IST-safe live weekly bar stitching:
 * Reconstructs the latest 2 weekly bars directly from complete stitched 1D bars so weekly
 * open/high/low/close (and hlc3) match TradingView 100% without Yahoo's duplicate-week corruption.
 */
export function stitchLatestWeeklyBar(weeklyCandles: Candle[], dailyCandles: Candle[]): Candle[] {
  if (!weeklyCandles.length || !dailyCandles.length) return weeklyCandles;

  const weeklyByIstWeek = new Map<string, Candle>();
  for (const w of weeklyCandles) {
    weeklyByIstWeek.set(getIstWeekKey(w.time), { ...w });
  }

  const dailyByWeek = new Map<string, Candle[]>();
  for (const d of dailyCandles) {
    const wk = getIstWeekKey(d.time);
    const arr = dailyByWeek.get(wk) || [];
    arr.push(d);
    dailyByWeek.set(wk, arr);
  }

  const recentWeeks = Array.from(dailyByWeek.keys()).sort().slice(-2);
  for (const wk of recentWeeks) {
    const bars = dailyByWeek.get(wk);
    if (!bars || !bars.length) continue;
    const mondayOpen = new Date(`${wk}T09:15:00+05:30`);
    weeklyByIstWeek.set(wk, {
      time: Math.floor(mondayOpen.getTime() / 1000),
      open: bars[0].open,
      high: Math.max(...bars.map((b) => b.high)),
      low: Math.min(...bars.map((b) => b.low)),
      close: bars[bars.length - 1].close,
      volume: bars.reduce((a, b) => a + b.volume, 0),
    });
  }

  return Array.from(weeklyByIstWeek.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([, candle]) => candle);
}

async function computeSymbolXtsi(symbol: string, force = false): Promise<XtsiSymbolRow | null> {
  const cached = symbolRowCache.get(symbol);
  if (!force && cached && Date.now() - cached.fetchedAt < ROW_TTL_MS) {
    return cached.row;
  }

  const [c5m, c1HRaw, c1DRaw, c1WRaw] = await Promise.all([
    fetchYahooCandles(symbol, '5m'),
    fetchYahooCandles(symbol, '1H'),
    fetchYahooCandles(symbol, '1D'),
    fetchYahooCandles(symbol, '1W'),
  ]);

  const c1H = stitchLatestHourlyBar(c1HRaw, c5m);
  const c1D = stitchLatestDailyBar(c1DRaw, c1H);
  const c1W = stitchLatestWeeklyBar(c1WRaw, c1D);

  // Strictly match Pine Script v6 get_htf():
  // 5m -> 1H | 1H -> 1D | 1D -> 1W
  const tf5m = evaluateXtsiPair('5m', '1H', c5m, c1H);
  const tf1H = evaluateXtsiPair('1H', '1D', c1H, c1D);
  const tf1D = evaluateXtsiPair('1D', '1W', c1D, c1W);

  // Weighted TSI strength matching D4-TSI weights (5m: 1, 1H: 2, 1D: 5)
  const weights: Record<XtsiTimeframe, number> = { '5m': 1, '1H': 2, '1D': 5 };
  let netScore = 0;
  let totalWeight = 0;
  for (const [tf, sig] of [
    ['5m', tf5m],
    ['1H', tf1H],
    ['1D', tf1D],
  ] as const) {
    if (!sig.unavailable) {
      const w = weights[tf];
      totalWeight += w;
      if (sig.isBull) netScore += w;
      else if (sig.isBear) netScore -= w;
    }
  }

  const tsiStrength =
    totalWeight > 0 ? Math.round(((netScore + totalWeight) / (2 * totalWeight)) * 100) : 50;
  let tsiStrengthLabel: XtsiSymbolRow['tsiStrengthLabel'] = 'NEUTRAL';
  if (tsiStrength >= 80) tsiStrengthLabel = 'STRONG BULL';
  else if (tsiStrength >= 60) tsiStrengthLabel = 'BULL';
  else if (tsiStrength > 40) tsiStrengthLabel = 'NEUTRAL';
  else if (tsiStrength >= 20) tsiStrengthLabel = 'BEAR';
  else tsiStrengthLabel = 'STRONG BEAR';

  // Live LTP & 1D % change from stitched daily candles
  const lastD = c1D[c1D.length - 1];
  const prevD = c1D[c1D.length - 2];
  const ltp = lastD?.close || c1H[c1H.length - 1]?.close || 0;
  const prevClose = prevD?.close || lastD?.open || ltp;
  const perChange = prevClose > 0 ? round2(((ltp - prevClose) / prevClose) * 100) : 0;

  const lookupSym = symbol === 'BAJAJ_AUTO' ? 'BAJAJ-AUTO' : symbol;
  const meta = UNIVERSE_BY_SYMBOL.get(lookupSym) || UNIVERSE_BY_SYMBOL.get(symbol);

  const barCounts = [tf5m, tf1H, tf1D]
    .filter((t) => !t.unavailable && t.ctfBarsSinceCross > 0)
    .map((t) => t.ctfBarsSinceCross);
  const minCtfBars = barCounts.length ? Math.min(...barCounts) : 999;

  // Calibrated Laya System-1 Decision Engine
  const laya = evaluateLayaXtsiDecision(tf5m, tf1H, tf1D);

  const tvSym = getTvSymbol(symbol);

  const row: XtsiSymbolRow = {
    symbol,
    tvSymbol: tvSym !== symbol ? tvSym : undefined,
    name: meta?.name || symbol,
    sector:
      meta?.sector ||
      (INDEX_SCALE_MAP[symbol.replace(/1!$/, '')] || symbol.includes('MID')
        ? 'Index / Derivatives'
        : 'NSE Equity'),
    ltp: round2(ltp),
    perChange,
    isPersonal: PERSONAL_WATCHLIST_SET.has(symbol),
    isFnO: FNO_WATCHLIST_SET.has(symbol) || Boolean(meta?.isFnO),
    isNifty50: NIFTY50_WATCHLIST_SET.has(symbol) || Boolean(meta?.isNifty50),
    isNifty500: NIFTY500_WATCHLIST_SET.has(symbol) || Boolean(meta?.isNifty500),
    tsiStrength,
    tsiStrengthLabel,
    hasFreshXtsi: tf5m.freshCross || tf1H.freshCross || tf1D.freshCross,
    minCtfBars,
    laya,
    timeframes: {
      '5m': tf5m,
      '1H': tf1H,
      '1D': tf1D,
    },
  };

  symbolRowCache.set(symbol, { row, fetchedAt: Date.now() });
  return row;
}

const BASE_ALL_NSE_SYMBOLS: string[] = Array.from(
  new Set<string>([
    ...NIFTY50_WATCHLIST,
    ...PERSONAL_WATCHLIST_143,
    ...FNO_WATCHLIST,
    ...NIFTY500_WATCHLIST,
    ...UNIVERSE.map((u) => normalizeCanonicalSymbol(u.symbol)),
  ])
);

let allNseSymbolsCache: string[] = BASE_ALL_NSE_SYMBOLS;
let allNseFetchedAt = 0;
let allNseFetchPromise: Promise<string[]> | null = null;
const ALL_NSE_TTL_MS = 12 * 60 * 60 * 1000;

export async function ensureAllNseSymbols(): Promise<string[]> {
  if (allNseFetchedAt > 0 && Date.now() - allNseFetchedAt < ALL_NSE_TTL_MS && allNseSymbolsCache.length > 1000) {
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
      const lines = csv.trim().split(/\r?\n/).slice(1);
      const merged = new Set<string>(BASE_ALL_NSE_SYMBOLS);
      for (const line of lines) {
        const cols = line.split(',');
        const rawSym = (cols[0] || '').trim().toUpperCase();
        const series = (cols[2] || '').trim().toUpperCase();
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

export function getWatchlistSymbols(watchlist: UniverseFilter): string[] {
  switch (watchlist) {
    case 'personal':
      return PERSONAL_WATCHLIST_143;
    case 'nifty50':
      return NIFTY50_WATCHLIST;
    case 'fno':
      return FNO_WATCHLIST;
    case 'nifty500':
      return NIFTY500_WATCHLIST;
    case 'all':
    default:
      return allNseSymbolsCache;
  }
}

export function isAllNseLoaded(): boolean {
  return allNseFetchedAt > 0;
}

export function getScannerWatchlistCounts(): Record<UniverseFilter, number> {
  return {
    all: allNseSymbolsCache.length,
    personal: PERSONAL_WATCHLIST_143.length,
    fno: FNO_WATCHLIST.length,
    nifty50: NIFTY50_WATCHLIST.length,
    nifty500: NIFTY500_WATCHLIST.length,
  };
}

const activeScans = new Map<string, Promise<void>>();

function startBackgroundScan(watchlist: UniverseFilter, symbols: string[], force: boolean) {
  const key = watchlist;
  if (activeScans.has(key)) return;

  const toFetch = symbols.filter((s) => {
    if (force) return true;
    const c = symbolRowCache.get(s);
    return !c || Date.now() - c.fetchedAt >= ROW_TTL_MS;
  });

  if (toFetch.length === 0) return;

  const job = (async () => {
    let idx = 0;
    const concurrency = symbols.length > 300 ? 12 : 10;
    const workers = Array.from({ length: Math.min(concurrency, toFetch.length) }, async () => {
      while (idx < toFetch.length) {
        const sym = toFetch[idx++];
        await computeSymbolXtsi(sym, force).catch(() => null);
      }
    });
    await Promise.all(workers);
  })().finally(() => {
    activeScans.delete(key);
  });

  activeScans.set(key, job);
}

export async function getXtsiDashboardData(
  watchlist: UniverseFilter = 'personal',
  force = false
): Promise<XtsiDashboardPayload> {
  // Only fetch & compute the full All NSE directory when the user explicitly selects All NSE
  if (watchlist === 'all') {
    await ensureAllNseSymbols();
  }

  const symbols = getWatchlistSymbols(watchlist);

  if (force) {
    // Clear cached candles/rows for this watchlist when user clicks Rescan X TSI
    for (const sym of symbols) {
      symbolRowCache.delete(sym);
      const ticker = getYahooTicker(sym);
      candleCache.delete(`${ticker}_5m`);
      candleCache.delete(`${ticker}_1H`);
      candleCache.delete(`${ticker}_1D`);
      candleCache.delete(`${ticker}_1W`);
    }
  }

  // Warm the first 12 symbols in one fast parallel wave if cache is cold so UI renders in ~1s
  const cachedCount = symbols.filter((s) => symbolRowCache.has(s)).length;
  if (cachedCount < Math.min(10, symbols.length)) {
    const initialBatch = symbols.filter((s) => !symbolRowCache.has(s)).slice(0, 12);
    await Promise.all(
      initialBatch.map((sym) => computeSymbolXtsi(sym, false).catch(() => null))
    );
  }

  // Trigger non-blocking background scan for remaining symbols in the selected watchlist
  startBackgroundScan(watchlist, symbols, force);

  const rows: XtsiSymbolRow[] = [];
  for (const sym of symbols) {
    const c = symbolRowCache.get(sym);
    if (c) rows.push(c.row);
  }

  // Default order: freshest X TSI crosses first, then lowest bar count, then strongest TSI
  rows.sort((a, b) => {
    if (a.hasFreshXtsi !== b.hasFreshXtsi) return a.hasFreshXtsi ? -1 : 1;
    if (a.minCtfBars !== b.minCtfBars) return a.minCtfBars - b.minCtfBars;
    return b.tsiStrength - a.tsiStrength;
  });

  return {
    watchlist,
    updatedAt: new Date().toISOString(),
    totalSymbols: symbols.length,
    scannedCount: rows.length,
    scanning: activeScans.has(watchlist) || rows.length < symbols.length,
    allNseLoaded: isAllNseLoaded(),
    watchlistCounts: getScannerWatchlistCounts(),
    rows,
  };
}
