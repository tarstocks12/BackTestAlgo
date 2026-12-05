import type {
  Candle,
  SmcBarFlags,
  SmcRead,
  SmcStructEvent,
  SmcZone,
} from '../../src/types/lab.ts';
import { formatIstHm, getIstDateKey } from '../brokers/nseSession.ts';

function r2(x: number): number {
  return Number.isFinite(x) ? Math.round(x * 100) / 100 : 0;
}

export interface DailyLevels {
  pdh: number;
  pdl: number;
}

/**
 * Pure TypeScript Smart Money Concepts engine adapted from Market-Lab-AI-Studio (`src/smc.ts`).
 * Computes swing structure (CHoCH / BOS), active Order Blocks, Fair Value Gaps,
 * intraday VWAP & buyer volume %, PDH / PDL & Opening Range sweeps, and chart overlays.
 */
export function readSmc(candles: Candle[], w = 2, daily?: DailyLevels | null): SmcRead | null {
  if (!candles || candles.length < Math.max(12, 2 * w + 3)) return null;
  const n = candles.length;
  const lastCandle = candles[n - 1];
  const price = lastCandle.close;
  const todayStr = getIstDateKey(lastCandle.time);
  const todayCandles = candles.filter((c) => getIstDateKey(c.time) === todayStr);
  const firstTodayTime = todayCandles.length ? todayCandles[0].time : candles[0].time;

  // 1. Confirmed fractal swing highs & lows (confirmed at i + w)
  const sh: { i: number; px: number; time: number }[] = [];
  const sl: { i: number; px: number; time: number }[] = [];
  for (let i = w; i < n - w; i++) {
    let isH = true;
    let isL = true;
    for (let k = i - w; k <= i + w; k++) {
      if (k === i) continue;
      if (candles[k].high >= candles[i].high) isH = false;
      if (candles[k].low <= candles[i].low) isL = false;
    }
    if (isH) sh.push({ i, px: candles[i].high, time: candles[i].time });
    if (isL) sl.push({ i, px: candles[i].low, time: candles[i].time });
  }

  // 2. BOS & CHoCH structure breaks
  const structEvents: SmcStructEvent[] = [];
  let trend: 'bull' | 'bear' | null = null;
  let lastH: { i: number; px: number } | null = null;
  let lastL: { i: number; px: number } | null = null;
  let hiPtr = 0;
  let loPtr = 0;
  let brokenH = -1;
  let brokenL = -1;
  const obsRaw: { i: number; time: number; dir: 1 | -1; lo: number; hi: number }[] = [];

  for (let i = 0; i < n; i++) {
    while (hiPtr < sh.length && sh[hiPtr].i + w <= i) {
      lastH = sh[hiPtr++];
    }
    while (loPtr < sl.length && sl[loPtr].i + w <= i) {
      lastL = sl[loPtr++];
    }
    const c = candles[i];
    if (lastH && brokenH !== lastH.i && c.close > lastH.px) {
      const type: 'BOS' | 'CHoCH' = trend === 'bear' ? 'CHoCH' : 'BOS';
      trend = 'bull';
      brokenH = lastH.i;
      structEvents.push({ time: c.time, type, dir: 'bull', level: r2(lastH.px) });
      for (let j = i - 1; j >= Math.max(0, i - 8); j--) {
        if (candles[j].close < candles[j].open) {
          obsRaw.push({
            i: j,
            time: candles[j].time,
            dir: 1,
            lo: r2(candles[j].low),
            hi: r2(candles[j].high),
          });
          break;
        }
      }
    } else if (lastL && brokenL !== lastL.i && c.close < lastL.px) {
      const type: 'BOS' | 'CHoCH' = trend === 'bull' ? 'CHoCH' : 'BOS';
      trend = 'bear';
      brokenL = lastL.i;
      structEvents.push({ time: c.time, type, dir: 'bear', level: r2(lastL.px) });
      for (let j = i - 1; j >= Math.max(0, i - 8); j--) {
        if (candles[j].close > candles[j].open) {
          obsRaw.push({
            i: j,
            time: candles[j].time,
            dir: -1,
            lo: r2(candles[j].low),
            hi: r2(candles[j].high),
          });
          break;
        }
      }
    }
  }

  // Filter active order blocks
  const obs: SmcZone[] = [];
  for (const ob of obsRaw.slice(-16)) {
    let invalidated = false;
    let tested = false;
    for (let k = ob.i + 2; k < n; k++) {
      const ck = candles[k];
      if (ob.dir > 0) {
        if (ck.close < ob.lo) {
          invalidated = true;
          break;
        }
        if (ck.low <= ob.hi) tested = true;
      } else {
        if (ck.close > ob.hi) {
          invalidated = true;
          break;
        }
        if (ck.high >= ob.lo) tested = true;
      }
    }
    if (!invalidated) {
      const mid = (ob.lo + ob.hi) / 2;
      obs.push({
        time: ob.time,
        dir: ob.dir,
        lo: ob.lo,
        hi: ob.hi,
        tested,
        dist_pct: r2((mid / price - 1) * 100),
      });
    }
  }
  const activeObs = obs.slice(-6);

  // 3. Fair Value Gaps (3-bar imbalances)
  const fvgs: SmcZone[] = [];
  const startFvg = Math.max(2, n - 120);
  for (let i = startFvg; i < n; i++) {
    const c0 = candles[i - 2];
    const c2 = candles[i];
    if (c2.low > c0.high && (c2.low - c0.high) / price > 0.0008) {
      const lo = r2(c0.high);
      const hi = r2(c2.low);
      let status = 'open';
      for (let k = i + 1; k < n; k++) {
        if (candles[k].low <= lo) {
          status = 'filled';
          break;
        }
        if (candles[k].low <= hi) status = 'part-filled';
      }
      if (status !== 'filled') {
        fvgs.push({
          time: candles[i - 1].time,
          dir: 1,
          lo,
          hi,
          status,
          dist_pct: r2(((lo + hi) / 2 / price - 1) * 100),
        });
      }
    } else if (c2.high < c0.low && (c0.low - c2.high) / price > 0.0008) {
      const lo = r2(c2.high);
      const hi = r2(c0.low);
      let status = 'open';
      for (let k = i + 1; k < n; k++) {
        if (candles[k].high >= hi) {
          status = 'filled';
          break;
        }
        if (candles[k].high >= lo) status = 'part-filled';
      }
      if (status !== 'filled') {
        fvgs.push({
          time: candles[i - 1].time,
          dir: -1,
          lo,
          hi,
          status,
          dist_pct: r2(((lo + hi) / 2 / price - 1) * 100),
        });
      }
    }
  }
  const activeFvgs = fvgs.slice(-8);

  // 4. Intraday VWAP & buyers % (for all sessions so chart VWAP line stays continuous per day)
  const vwapArr: { time: number; value: number }[] = [];
  let curDay = '';
  let cumPV = 0;
  let cumV = 0;
  let upVolToday = 0;
  let totVolToday = 0;

  for (const c of candles) {
    const dKey = getIstDateKey(c.time);
    if (dKey !== curDay) {
      curDay = dKey;
      cumPV = 0;
      cumV = 0;
    }
    const vol = c.volume || 1;
    const tp = (c.high + c.low + c.close) / 3;
    cumPV += tp * vol;
    cumV += vol;
    if (dKey === todayStr) {
      totVolToday += vol;
      if (c.close >= c.open) upVolToday += vol;
    }
    if (cumV > 0) {
      vwapArr.push({ time: c.time, value: r2(cumPV / cumV) });
    }
  }
  const vwapVal = vwapArr.length ? vwapArr[vwapArr.length - 1].value : null;
  const buyersPct = totVolToday > 0 ? Math.round((upVolToday / totVolToday) * 100) : null;

  // 5. Liquidity: PDH, PDL, Opening Range (first 3 bars of today), Sweeps
  let pdh: number | null = daily ? r2(daily.pdh) : null;
  let pdl: number | null = daily ? r2(daily.pdl) : null;
  if (pdh == null) {
    const prevCandles = candles.filter((c) => getIstDateKey(c.time) !== todayStr);
    if (prevCandles.length) {
      const prevDay = getIstDateKey(prevCandles[prevCandles.length - 1].time);
      const pd = prevCandles.filter((c) => getIstDateKey(c.time) === prevDay);
      pdh = r2(Math.max(...pd.map((c) => c.high)));
      pdl = r2(Math.min(...pd.map((c) => c.low)));
    }
  }

  const orBars = todayCandles.slice(0, 3);
  const orHi = orBars.length ? r2(Math.max(...orBars.map((c) => c.high))) : null;
  const orLo = orBars.length ? r2(Math.min(...orBars.map((c) => c.low))) : null;
  const todayHi = todayCandles.length ? Math.max(...todayCandles.map((c) => c.high)) : price;
  const todayLo = todayCandles.length ? Math.min(...todayCandles.map((c) => c.low)) : price;
  const swept: string[] = [];
  if (pdh != null && todayHi > pdh) swept.push('PDH');
  if (pdl != null && todayLo < pdl) swept.push('PDL');
  if (orHi != null && todayHi > orHi) swept.push('OR_HI');
  if (orLo != null && todayLo < orLo) swept.push('OR_LO');

  // 6. Event timeline for today
  const todayStruct = structEvents.filter((e) => e.time >= firstTodayTime);
  const lastEv = structEvents.length ? structEvents[structEvents.length - 1] : null;
  const timeline: { time: string; text: string }[] = todayStruct.slice(-10).map((e) => ({
    time: formatIstHm(e.time),
    text: `${e.type} ${e.dir === 'bull' ? 'up' : 'down'} @ ${e.level}`,
  }));
  if (swept.length && todayCandles.length) {
    timeline.unshift({
      time: formatIstHm(todayCandles[0].time),
      text: `Liquidity swept: ${swept.join(', ')}`,
    });
  }

  return {
    price: r2(price),
    vwap: vwapVal,
    buyers_pct: buyersPct,
    structure: {
      last: lastEv
        ? { type: lastEv.type, dir: lastEv.dir, level: lastEv.level, time: formatIstHm(lastEv.time) }
        : null,
      breaks_today: todayStruct.length,
    },
    order_blocks: activeObs.slice().reverse(),
    fvgs: activeFvgs.slice().reverse(),
    liquidity: {
      pdh,
      pdl,
      or_hi: orHi,
      or_lo: orLo,
      swept,
    },
    events: timeline.slice(-16),
    chart: {
      events: structEvents.slice(-40),
      obs: activeObs.map((z) => ({ ...z, end: null })),
      fvgs: activeFvgs,
      vwap: vwapArr,
    },
  };
}

/**
 * Causal Zero-Lookahead SMC timeline evaluator for historical backtesting.
 * At every bar `i`, computes strictly causal structure breaks (using pivots confirmed at <= i - w),
 * active OB/FVG taps, intraday VWAP reclaims, and PDH/PDL/OR sweeps using ONLY bars <= i.
 */
export function computeSmcTimeline(candles: Candle[], w = 2): Map<number, SmcBarFlags> {
  const out = new Map<number, SmcBarFlags>();
  const n = candles.length;
  if (n < 12) return out;

  // Causal state
  let trend: 'bull' | 'bear' | null = null;
  let lastH: { i: number; px: number } | null = null;
  let lastL: { i: number; px: number } | null = null;
  let brokenH = -1;
  let brokenL = -1;

  let lastBullChochBar = -999;
  let lastBearChochBar = -999;
  let lastBullBosBar = -999;
  let lastBearBosBar = -999;

  interface LiveZone {
    dir: 1 | -1;
    lo: number;
    hi: number;
    createdIdx: number;
  }
  const activeObs: LiveZone[] = [];
  const activeFvgs: LiveZone[] = [];

  // Intraday session trackers
  let curDay = '';
  let prevDayHigh: number | null = null;
  let prevDayLow: number | null = null;
  let dayHigh = -Infinity;
  let dayLow = Infinity;
  let dayBarIdx = 0;
  let orHi: number | null = null;
  let orLo: number | null = null;
  let cumPV = 0;
  let cumV = 0;
  let upVol = 0;
  let prevVwap: number | null = null;
  let lastPdlSweepBar = -999;
  let lastPdhSweepBar = -999;
  let lastOrLoSweepBar = -999;
  let lastOrHiSweepBar = -999;

  for (let i = 0; i < n; i++) {
    const c = candles[i];
    const dayKey = getIstDateKey(c.time);

    if (dayKey !== curDay) {
      if (curDay !== '' && Number.isFinite(dayHigh) && Number.isFinite(dayLow)) {
        prevDayHigh = dayHigh;
        prevDayLow = dayLow;
      }
      curDay = dayKey;
      dayHigh = c.high;
      dayLow = c.low;
      dayBarIdx = 0;
      orHi = c.high;
      orLo = c.low;
      cumPV = 0;
      cumV = 0;
      upVol = 0;
      prevVwap = null;
    } else {
      dayHigh = Math.max(dayHigh, c.high);
      dayLow = Math.min(dayLow, c.low);
      dayBarIdx++;
      if (dayBarIdx < 3) {
        orHi = orHi == null ? c.high : Math.max(orHi, c.high);
        orLo = orLo == null ? c.low : Math.min(orLo, c.low);
      }
    }

    // VWAP
    const vol = c.volume || 1;
    const tp = (c.high + c.low + c.close) / 3;
    cumPV += tp * vol;
    cumV += vol;
    if (c.close >= c.open) upVol += vol;
    const vwap = cumV > 0 ? cumPV / cumV : null;
    const buyersPct = cumV > 0 ? Math.round((upVol / cumV) * 100) : null;

    // Confirm fractal pivot strictly at p = i - w (zero lookahead!)
    const p = i - w;
    if (p >= w) {
      let isH = true;
      let isL = true;
      for (let k = p - w; k <= p + w; k++) {
        if (k === p) continue;
        if (candles[k].high >= candles[p].high) isH = false;
        if (candles[k].low <= candles[p].low) isL = false;
      }
      if (isH) lastH = { i: p, px: candles[p].high };
      if (isL) lastL = { i: p, px: candles[p].low };
    }

    // Structure Break (CHoCH / BOS)
    if (lastH && brokenH !== lastH.i && c.close > lastH.px) {
      const isChoch = trend === 'bear';
      trend = 'bull';
      brokenH = lastH.i;
      if (isChoch) lastBullChochBar = i;
      else lastBullBosBar = i;
      for (let j = i - 1; j >= Math.max(0, i - 8); j--) {
        if (candles[j].close < candles[j].open) {
          activeObs.push({ dir: 1, lo: candles[j].low, hi: candles[j].high, createdIdx: j });
          if (activeObs.length > 10) activeObs.shift();
          break;
        }
      }
    } else if (lastL && brokenL !== lastL.i && c.close < lastL.px) {
      const isChoch = trend === 'bull';
      trend = 'bear';
      brokenL = lastL.i;
      if (isChoch) lastBearChochBar = i;
      else lastBearBosBar = i;
      for (let j = i - 1; j >= Math.max(0, i - 8); j--) {
        if (candles[j].close > candles[j].open) {
          activeObs.push({ dir: -1, lo: candles[j].low, hi: candles[j].high, createdIdx: j });
          if (activeObs.length > 10) activeObs.shift();
          break;
        }
      }
    }

    // New FVG at bar i (formed by i-2, i-1, i)
    if (i >= 2) {
      const c0 = candles[i - 2];
      if (c.low > c0.high && (c.low - c0.high) / c.close > 0.0008) {
        activeFvgs.push({ dir: 1, lo: c0.high, hi: c.low, createdIdx: i });
        if (activeFvgs.length > 10) activeFvgs.shift();
      } else if (c.high < c0.low && (c0.low - c.high) / c.close > 0.0008) {
        activeFvgs.push({ dir: -1, lo: c.high, hi: c0.low, createdIdx: i });
        if (activeFvgs.length > 10) activeFvgs.shift();
      }
    }

    // Check OB / FVG taps and prune invalidated zones
    let obTapBull = false;
    let obTapBear = false;
    for (let k = activeObs.length - 1; k >= 0; k--) {
      const z = activeObs[k];
      if (i <= z.createdIdx + 1) continue;
      if (z.dir > 0) {
        if (c.close < z.lo) {
          activeObs.splice(k, 1);
        } else if (c.low <= z.hi * 1.0015 && c.close >= z.lo) {
          obTapBull = true;
        }
      } else {
        if (c.close > z.hi) {
          activeObs.splice(k, 1);
        } else if (c.high >= z.lo * 0.9985 && c.close <= z.hi) {
          obTapBear = true;
        }
      }
    }

    let fvgTapBull = false;
    let fvgTapBear = false;
    for (let k = activeFvgs.length - 1; k >= 0; k--) {
      const z = activeFvgs[k];
      if (i <= z.createdIdx) continue;
      if (z.dir > 0) {
        if (c.low <= z.hi && c.close >= z.lo) fvgTapBull = true;
        if (c.low <= z.lo) activeFvgs.splice(k, 1);
      } else {
        if (c.high >= z.lo && c.close <= z.hi) fvgTapBear = true;
        if (c.high >= z.hi) activeFvgs.splice(k, 1);
      }
    }

    // Liquidity sweeps (within recent 6 bars)
    if (prevDayLow != null && c.low < prevDayLow) lastPdlSweepBar = i;
    if (prevDayHigh != null && c.high > prevDayHigh) lastPdhSweepBar = i;
    if (dayBarIdx >= 3 && orLo != null && c.low < orLo) lastOrLoSweepBar = i;
    if (dayBarIdx >= 3 && orHi != null && c.high > orHi) lastOrHiSweepBar = i;

    const pdlSweep = i - lastPdlSweepBar <= 6;
    const pdhSweep = i - lastPdhSweepBar <= 6;
    const orLoSweep = i - lastOrLoSweepBar <= 6;
    const orHiSweep = i - lastOrHiSweepBar <= 6;

    // VWAP reclaim / rejection
    const prevClose = i > 0 ? candles[i - 1].close : c.open;
    const vwapReclaimBull =
      vwap != null && prevVwap != null && c.close > vwap && (prevClose <= prevVwap || c.low <= vwap);
    const vwapReclaimBear =
      vwap != null && prevVwap != null && c.close < vwap && (prevClose >= prevVwap || c.high >= vwap);

    // Recent CHoCH / BOS (within 5 bars)
    const chochBull = i - lastBullChochBar <= 5;
    const chochBear = i - lastBearChochBar <= 5;
    const bosBull = i - lastBullBosBar <= 5;
    const bosBear = i - lastBearBosBar <= 5;

    const tags: string[] = [];
    if (chochBull) tags.push('CHoCH Bull');
    if (chochBear) tags.push('CHoCH Bear');
    if (pdlSweep) tags.push('PDL Sweep');
    if (pdhSweep) tags.push('PDH Sweep');
    if (orLoSweep) tags.push('OR-Lo Sweep');
    if (orHiSweep) tags.push('OR-Hi Sweep');
    if (obTapBull) tags.push('Bull OB');
    if (obTapBear) tags.push('Bear OB');
    if (fvgTapBull) tags.push('Bull FVG');
    if (fvgTapBear) tags.push('Bear FVG');
    if (vwapReclaimBull) tags.push('VWAP Reclaim');
    if (vwapReclaimBear) tags.push('VWAP Reject');

    out.set(c.time, {
      chochBull,
      chochBear,
      bosBull,
      bosBear,
      pdlSweep,
      pdhSweep,
      orLoSweep,
      orHiSweep,
      obTapBull,
      obTapBear,
      fvgTapBull,
      fvgTapBear,
      vwapReclaimBull,
      vwapReclaimBear,
      vwap: vwap != null ? r2(vwap) : null,
      buyersPct,
      tags,
    });

    prevVwap = vwap;
  }

  return out;
}
