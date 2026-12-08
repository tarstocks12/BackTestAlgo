import type {
  Candle,
  CandleTf,
  LiveReversalAlert,
  SignalDirection,
} from '../../src/types/lab.ts';
import type { UpstoxFullMarketQuote } from '../brokers/upstoxAdapter.ts';

const IST_OFFSET_SEC = 19800; // UTC+5:30

function r2(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export function getIstDateStr(unixSec: number): string {
  const d = new Date((unixSec + IST_OFFSET_SEC) * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function getIstSessionOpenUnixSec(unixSec: number): number {
  const istMs = (unixSec + IST_OFFSET_SEC) * 1000;
  const d = new Date(istMs);
  const midnightUtcMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0);
  // 09:15 IST = midnight + 9h15m - 5h30m UTC
  return Math.floor(midnightUtcMs / 1000) - IST_OFFSET_SEC + 9 * 3600 + 15 * 60;
}

function getIstMondayOpenUnixSec(unixSec: number): number {
  const istMs = (unixSec + IST_OFFSET_SEC) * 1000;
  const d = new Date(istMs);
  const day = d.getUTCDay(); // 0=Sun..6=Sat
  const diffToMon = (day + 6) % 7;
  const monMidnightUtcMs = Date.UTC(
    d.getUTCFullYear(),
    d.getUTCMonth(),
    d.getUTCDate() - diffToMon,
    0,
    0,
    0
  );
  return Math.floor(monMidnightUtcMs / 1000) - IST_OFFSET_SEC + 9 * 3600 + 15 * 60;
}

function getQuoteTimestampSec(quote: UpstoxFullMarketQuote): number {
  if (quote.timestamp) {
    const num = Number(quote.timestamp);
    if (Number.isFinite(num) && num > 1e11) return Math.floor(num / 1000);
    if (Number.isFinite(num) && num > 1e9) return Math.floor(num);
    const parsed = new Date(quote.timestamp).getTime();
    if (Number.isFinite(parsed)) return Math.floor(parsed / 1000);
  }
  return Math.floor(Date.now() / 1000);
}

/**
 * Patches or appends today's forming candle (5m, 60m, 1D, 1W) from a live Upstox Full Market Quote
 * without modifying the original array in place. Strictly used in Upstox mode only.
 */
export function patchCandlesWithLiveQuote(
  candles: Candle[],
  tf: CandleTf,
  quote: UpstoxFullMarketQuote | undefined
): Candle[] {
  if (!quote || !Number.isFinite(quote.lastPrice) || quote.lastPrice <= 0) {
    return candles;
  }
  if (candles.length === 0) return candles;

  const ltp = quote.lastPrice;
  const qSec = getQuoteTimestampSec(quote);
  const sessionOpen = getIstSessionOpenUnixSec(qSec);
  const sessionClose = sessionOpen + 6 * 3600 + 15 * 60; // 15:30 IST
  const clampedSec = Math.max(sessionOpen, Math.min(qSec, sessionClose));

  let bucketTime = sessionOpen;
  if (tf === '5m') {
    const offset = Math.max(0, clampedSec - sessionOpen);
    bucketTime = sessionOpen + Math.floor(offset / 300) * 300;
  } else if (tf === '60m') {
    const offset = Math.max(0, clampedSec - sessionOpen);
    bucketTime = sessionOpen + Math.floor(offset / 3600) * 3600;
  } else if (tf === '1D') {
    bucketTime = sessionOpen;
  } else if (tf === '1W') {
    bucketTime = getIstMondayOpenUnixSec(qSec);
  } else {
    return candles;
  }

  const out = candles.slice();
  const last = out[out.length - 1];
  const lastDate = getIstDateStr(last.time);
  const quoteDate = getIstDateStr(qSec);

  if (tf === '1D') {
    const qOpen = quote.ohlc.open > 0 ? quote.ohlc.open : ltp;
    const qHigh = Math.max(quote.ohlc.high > 0 ? quote.ohlc.high : ltp, ltp);
    const qLow = Math.min(quote.ohlc.low > 0 ? quote.ohlc.low : ltp, ltp);
    const qVol = quote.volume > 0 ? quote.volume : last.volume;
    if (lastDate === quoteDate) {
      out[out.length - 1] = {
        time: last.time,
        open: qOpen,
        high: Math.max(last.high, qHigh),
        low: Math.min(last.low, qLow),
        close: ltp,
        volume: Math.max(last.volume, qVol),
      };
    } else if (bucketTime > last.time) {
      out.push({
        time: bucketTime,
        open: qOpen,
        high: qHigh,
        low: qLow,
        close: ltp,
        volume: qVol,
      });
    }
    return out;
  }

  if (tf === '1W') {
    const lastMon = getIstMondayOpenUnixSec(last.time);
    const qHigh = Math.max(quote.ohlc.high > 0 ? quote.ohlc.high : ltp, ltp);
    const qLow = Math.min(quote.ohlc.low > 0 ? quote.ohlc.low : ltp, ltp);
    if (lastMon === bucketTime) {
      out[out.length - 1] = {
        time: last.time,
        open: last.open,
        high: Math.max(last.high, qHigh),
        low: Math.min(last.low, qLow),
        close: ltp,
        volume: last.volume,
      };
    } else if (bucketTime > last.time) {
      out.push({
        time: bucketTime,
        open: quote.ohlc.open > 0 ? quote.ohlc.open : ltp,
        high: qHigh,
        low: qLow,
        close: ltp,
        volume: quote.volume > 0 ? quote.volume : 0,
      });
    }
    return out;
  }

  // Intraday 5m / 60m forming bucket
  if (last.time >= bucketTime) {
    out[out.length - 1] = {
      time: last.time,
      open: last.open,
      high: Math.max(last.high, ltp),
      low: Math.min(last.low, ltp),
      close: ltp,
      volume: last.volume,
    };
  } else {
    out.push({
      time: bucketTime,
      open: ltp,
      high: ltp,
      low: ltp,
      close: ltp,
      volume: 0,
    });
  }
  return out;
}

/**
 * Checks whether stored intraday candles are missing today's IST session bars
 * (used to selectively hydrate /v3/historical-candle/intraday without hammering Upstox).
 */
export function isMissingTodayIntradayBars(
  candles: Candle[],
  tf: CandleTf,
  quote?: UpstoxFullMarketQuote
): boolean {
  if (tf !== '5m' && tf !== '60m') return false;
  if (candles.length < 55) return true;
  const refSec = quote ? getQuoteTimestampSec(quote) : Math.floor(Date.now() / 1000);
  const todayStr = getIstDateStr(refSec);
  const last = candles[candles.length - 1];
  const lastStr = getIstDateStr(last.time);
  if (lastStr !== todayStr) return true;
  const staleGapSec = tf === '5m' ? 20 * 60 : 95 * 60;
  return refSec - last.time > staleGapSec;
}

/**
 * Standard Wilder ATR(14) computed on entry timeframe candles.
 */
export function computeAtr14(candles: Candle[], period = 14): number | null {
  if (candles.length < period + 2) return null;
  const trs: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const cur = candles[i];
    const prevClose = candles[i - 1].close;
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prevClose),
      Math.abs(cur.low - prevClose)
    );
    if (Number.isFinite(tr) && tr >= 0) trs.push(tr);
  }
  if (trs.length < period) return null;

  let atr = 0;
  for (let i = 0; i < period; i++) atr += trs[i];
  atr /= period;
  for (let i = period; i < trs.length; i++) {
    atr = (atr * (period - 1) + trs[i]) / period;
  }
  return Number.isFinite(atr) && atr > 0 ? atr : null;
}

export function computeAtrRiskLevels(
  entryPrice: number,
  direction: SignalDirection,
  atr14: number
): { stopLoss: number; targetPrice: number; riskReward: number } {
  const slDist = 1.2 * atr14;
  const tgtDist = 2.2 * atr14;
  const stopLoss =
    direction === 'BULL' ? Math.max(0.05, entryPrice - slDist) : entryPrice + slDist;
  const targetPrice =
    direction === 'BULL' ? entryPrice + tgtDist : Math.max(0.05, entryPrice - tgtDist);
  return {
    stopLoss: r2(stopLoss),
    targetPrice: r2(targetPrice),
    riskReward: r2(2.2 / 1.2), // 1.83
  };
}

/**
 * Computes cumulative session VWAP from 5m intraday candles when quote.averagePrice is unavailable.
 */
export function computeSessionVwapFrom5m(candles5m: Candle[]): number | null {
  if (!candles5m.length) return null;
  const lastDate = getIstDateStr(candles5m[candles5m.length - 1].time);
  let pvSum = 0;
  let volSum = 0;
  for (let i = candles5m.length - 1; i >= 0; i--) {
    const c = candles5m[i];
    if (getIstDateStr(c.time) !== lastDate) break;
    const v = c.volume > 0 ? c.volume : 0;
    if (v <= 0) continue;
    const tp = (c.high + c.low + c.close) / 3;
    pvSum += tp * v;
    volSum += v;
  }
  if (volSum <= 0) return null;
  return pvSum / volSum;
}

export interface UpstoxVolVwapAtrMetrics {
  volRatio: number | null;
  vwap: number | null;
  vwapDistAtr: number | null;
  atr14: number | null;
}

export function computeVolAndVwapMetrics(
  entryCandles: Candle[],
  tf: CandleTf,
  quote?: UpstoxFullMarketQuote,
  intraday5mCandles?: Candle[]
): UpstoxVolVwapAtrMetrics {
  const atr14 = computeAtr14(entryCandles, 14);

  // Volume Surge Ratio: currentBar.volume / SMA20(volume)
  let volRatio: number | null = null;
  if (entryCandles.length >= 21) {
    const lastIdx = entryCandles.length - 1;
    // If latest forming intraday bar has 0 volume (just patched from quote), use latest completed bar
    const evalIdx =
      entryCandles[lastIdx].volume > 0
        ? lastIdx
        : lastIdx - 1;
    if (evalIdx >= 20) {
      let sumVol = 0;
      let countVol = 0;
      for (let i = evalIdx - 20; i < evalIdx; i++) {
        const v = entryCandles[i].volume;
        if (Number.isFinite(v) && v > 0) {
          sumVol += v;
          countVol++;
        }
      }
      const sma20 = countVol >= 10 ? sumVol / countVol : 0;
      const curVol = entryCandles[evalIdx].volume;
      if (sma20 > 0 && curVol > 0) {
        volRatio = r2(curVol / sma20);
      }
    }
  }

  // Live VWAP: prefer UpstoxFullMarketQuote.averagePrice, else cumulative 5m session VWAP
  let vwap: number | null = null;
  if (quote && Number.isFinite(quote.averagePrice) && quote.averagePrice > 0) {
    vwap = r2(quote.averagePrice);
  } else if (intraday5mCandles && intraday5mCandles.length > 0) {
    const calcVwap = computeSessionVwapFrom5m(intraday5mCandles);
    if (calcVwap && Number.isFinite(calcVwap) && calcVwap > 0) {
      vwap = r2(calcVwap);
    }
  } else if (tf === '5m') {
    const calcVwap = computeSessionVwapFrom5m(entryCandles);
    if (calcVwap && Number.isFinite(calcVwap) && calcVwap > 0) {
      vwap = r2(calcVwap);
    }
  }

  const ltp =
    quote && quote.lastPrice > 0
      ? quote.lastPrice
      : entryCandles.length > 0
        ? entryCandles[entryCandles.length - 1].close
        : 0;

  let vwapDistAtr: number | null = null;
  if (vwap && vwap > 0 && atr14 && atr14 > 0 && ltp > 0) {
    vwapDistAtr = r2((ltp - vwap) / atr14);
  }

  return {
    volRatio,
    vwap,
    vwapDistAtr,
    atr14: atr14 ? r2(atr14) : null,
  };
}

/**
 * Enriches an Upstox LiveReversalAlert with Exchange Volume Surge, Live VWAP distance,
 * and ATR(14) Stop Loss / Target levels, plus clean conviction/trapRisk calibration.
 * STRICTLY invoked ONLY when activeProvider.id === 'upstox_readonly'.
 */
export function applyUpstoxVolVwapAndAtr(
  alert: LiveReversalAlert,
  candlesByTf: Partial<Record<CandleTf, Candle[]>>,
  quote?: UpstoxFullMarketQuote
): LiveReversalAlert {
  const entryCandles = candlesByTf[alert.timeframe] ?? [];
  const metrics = computeVolAndVwapMetrics(
    entryCandles,
    alert.timeframe,
    quote,
    candlesByTf['5m']
  );

  const isBull = alert.direction === 'BULL';
  let scoreDelta = 0;
  let ftDelta = 0;
  let trapDelta = 0;

  // Reward stopping/absorption volume; penalize ultra-thin volume
  if (metrics.volRatio != null) {
    if (metrics.volRatio >= 1.4) {
      scoreDelta += 4;
      ftDelta += 3;
      trapDelta -= 3;
    } else if (metrics.volRatio < 0.4) {
      scoreDelta -= 5;
      ftDelta -= 4;
      trapDelta += 10;
    }
  }

  // Reward VWAP mean-reversion room; penalize chasing > +1.5x ATR past VWAP
  if (metrics.vwapDistAtr != null) {
    if (isBull) {
      if (metrics.vwapDistAtr <= 0.35 && metrics.vwapDistAtr >= -2.5) {
        scoreDelta += 3;
        ftDelta += 3;
        trapDelta -= 3;
      } else if (metrics.vwapDistAtr > 1.5) {
        scoreDelta -= 7;
        ftDelta -= 6;
        trapDelta += 14;
      }
    } else {
      if (metrics.vwapDistAtr >= -0.35 && metrics.vwapDistAtr <= 2.5) {
        scoreDelta += 3;
        ftDelta += 3;
        trapDelta -= 3;
      } else if (metrics.vwapDistAtr < -1.5) {
        scoreDelta -= 7;
        ftDelta -= 6;
        trapDelta += 14;
      }
    }
  }

  const nextLtp = quote && quote.lastPrice > 0 ? r2(quote.lastPrice) : alert.ltp;
  const risk =
    metrics.atr14 != null && metrics.atr14 > 0
      ? computeAtrRiskLevels(nextLtp, alert.direction, metrics.atr14)
      : null;

  return {
    ...alert,
    ltp: nextLtp,
    setupScore: Math.round(clamp(alert.setupScore + scoreDelta, 10, 98)),
    layaFollowThrough:
      alert.layaFollowThrough != null
        ? Math.round(clamp(alert.layaFollowThrough + ftDelta, 8, 94))
        : undefined,
    layaTrapRisk:
      alert.layaTrapRisk != null
        ? Math.round(clamp(alert.layaTrapRisk + trapDelta, 4, 95))
        : undefined,
    volRatio: metrics.volRatio ?? undefined,
    vwap: metrics.vwap ?? undefined,
    vwapDistAtr: metrics.vwapDistAtr ?? undefined,
    atr14: metrics.atr14 ?? undefined,
    stopLoss: risk?.stopLoss,
    targetPrice: risk?.targetPrice,
    riskReward: risk?.riskReward,
  };
}

/**
 * Simple async pacing queue enforcing <= maxRps requests per second (default 2.5 req/s)
 * so Upstox intraday/historical fetches never trip 429 rate limits.
 */
export function createRateLimiter(maxRps = 2.5): () => Promise<void> {
  const minIntervalMs = Math.ceil(1000 / Math.max(0.5, maxRps));
  let nextSlot = Date.now();
  return async () => {
    const now = Date.now();
    const waitMs = Math.max(0, nextSlot - now);
    nextSlot = Math.max(now, nextSlot) + minIntervalMs;
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  };
}
