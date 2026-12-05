import type {
  Candle,
  CandleTf,
  FreshnessBucket,
  OscRegime,
  OscSlope,
  OscZone,
  ScanTf,
  TsiWtBar,
} from '../../src/types/lab.ts';
import { getBucketStartTime } from '../brokers/nseSession.ts';

export const OSC_ZONES: OscZone[] = ['DEEP_OS', 'OS', 'NEUTRAL', 'OB', 'DEEP_OB'];

export const OSC_ZONE_LABELS: Record<OscZone, string> = {
  DEEP_OS: 'Deep OS (< -40)',
  OS: 'Oversold (-40..-15)',
  NEUTRAL: 'Neutral (-15..+15)',
  OB: 'Overbought (+15..+40)',
  DEEP_OB: 'Deep OB (> +40)',
};

export function classifyOscZone(val: number): OscZone {
  if (val < -40) return 'DEEP_OS';
  if (val < -15) return 'OS';
  if (val <= 15) return 'NEUTRAL';
  if (val <= 40) return 'OB';
  return 'DEEP_OB';
}

export function classifyFreshness(bars: number): FreshnessBucket {
  if (bars <= 2) return '1-2b';
  if (bars <= 5) return '3-5b';
  if (bars <= 12) return '6-12b';
  return '13b+';
}

/**
 * Exact HTF1 mapping across the 4 active timeframes (1M retained silently for 1W Macro Gate):
 *   5m -> 1H (60m) | 1H (60m) -> 1D | 1D -> 1W | 1W -> 1M (silent gate)
 */
export function getMappedHtf1(ctf: ScanTf): CandleTf {
  switch (ctf) {
    case '5m':
      return '60m';
    case '60m':
      return '1D';
    case '1D':
      return '1W';
    case '1W':
    default:
      return '1M';
  }
}

function r2(v: number): number {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

function toRegime(a: number, b: number): OscRegime {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 'NEUTRAL';
  if (a > b) return 'BULL';
  if (a < b) return 'BEAR';
  return 'NEUTRAL';
}

function toSlope(cur: number, prev: number): OscSlope {
  if (!Number.isFinite(cur) || !Number.isFinite(prev)) return 'FLAT';
  const diff = cur - prev;
  if (diff > 0.15) return 'RISING';
  if (diff < -0.15) return 'FALLING';
  return 'FLAT';
}

// =========================================================================
// EXACT PINE SCRIPT v6 INCREMENTAL EMA & SMA STATE MACHINES (EMA ONLY)
// =========================================================================

class IncrementalPineEma {
  private readonly len: number;
  private readonly k: number;
  private seeded = false;
  private sum = 0;
  private count = 0;
  private prev = NaN;

  constructor(len: number) {
    this.len = len;
    this.k = 2 / (len + 1);
  }

  preview(v: number): number {
    if (!Number.isFinite(v)) return NaN;
    if (!this.seeded) {
      return this.count + 1 === this.len ? (this.sum + v) / this.len : NaN;
    }
    return v * this.k + this.prev * (1 - this.k);
  }

  commit(v: number): number {
    if (!Number.isFinite(v)) {
      if (!this.seeded) {
        this.sum = 0;
        this.count = 0;
      }
      return NaN;
    }
    if (!this.seeded) {
      this.sum += v;
      this.count++;
      if (this.count === this.len) {
        this.prev = this.sum / this.len;
        this.seeded = true;
        return this.prev;
      }
      return NaN;
    }
    this.prev = v * this.k + this.prev * (1 - this.k);
    return this.prev;
  }
}

export interface OscSnapshot {
  wt1: number;
  wt2: number;
  wt1AtCross: number;
  wtRegime: OscRegime;
  wtBars: number;
  wtSlope: OscSlope;
  rawTsi: number;
  scaledTsi: number;
  scaledTsiSig: number;
  tsiRegime: OscRegime;
  tsiBars: number;
  tsiSlope: OscSlope;
  tsiSpread: number;
  prevTsiSpread1: number;
  prevTsiSpread2: number;
  wtSpread: number;
  prevWtSpread1: number;
  prevWtSpread2: number;
  prevClosedWt1: number;
  prevClosedWtRegime: OscRegime;
  prevClosedWtBars: number;
  committedBars: number;
}

/**
 * Pure EMA-smoothed WaveTrend (n1=7, n2=18, sma=4) + Normalized TSI (13, 25, 13, 100-bar zero-anchored scale)
 * with exact contiguous bar-count freshness tracking (matching Nifty_Pulse findContiguousCrossIndex).
 */
export class IncrementalTsiWtState {
  private readonly normLen = 100;
  private esaEma = new IncrementalPineEma(7);
  private dEma = new IncrementalPineEma(7);
  private wt1Ema = new IncrementalPineEma(18);
  private wt1Window: number[] = [];

  private prevClose = NaN;
  private pcEma1 = new IncrementalPineEma(25);
  private pcEma2 = new IncrementalPineEma(13);
  private apcEma1 = new IncrementalPineEma(25);
  private apcEma2 = new IncrementalPineEma(13);
  private tsiSigEma = new IncrementalPineEma(13);

  private rawTsiHist: number[] = [];
  private wt1Hist: number[] = [];

  // Committed contiguous regime counters
  private committedWtRegime: OscRegime = 'NEUTRAL';
  private committedWtBars = 0;
  private committedWt1 = NaN;
  private committedWt1AtCross = NaN;

  private committedTsiRegime: OscRegime = 'NEUTRAL';
  private committedTsiBars = 0;
  private committedScaledTsi = NaN;
  private prevSpread1 = NaN;
  private prevSpread2 = NaN;
  private prevWtSpread1 = NaN;
  private prevWtSpread2 = NaN;
  private committedCount = 0;

  private normalize(
    rawTsi: number,
    rawTsiSig: number,
    wt1: number,
    includeCurrent: boolean
  ): { scaledTsi: number; scaledTsiSig: number } {
    let tMax = -Infinity;
    let tMin = Infinity;
    let wMax = -Infinity;
    let wMin = Infinity;

    const histCount = includeCurrent ? this.normLen - 1 : this.normLen;
    const tStart = Math.max(0, this.rawTsiHist.length - histCount);
    for (let i = tStart; i < this.rawTsiHist.length; i++) {
      const v = this.rawTsiHist[i];
      if (Number.isFinite(v)) {
        if (v > tMax) tMax = v;
        if (v < tMin) tMin = v;
      }
    }
    if (includeCurrent && Number.isFinite(rawTsi)) {
      if (rawTsi > tMax) tMax = rawTsi;
      if (rawTsi < tMin) tMin = rawTsi;
    }

    const wStart = Math.max(0, this.wt1Hist.length - histCount);
    for (let i = wStart; i < this.wt1Hist.length; i++) {
      const v = this.wt1Hist[i];
      if (Number.isFinite(v)) {
        if (v > wMax) wMax = v;
        if (v < wMin) wMin = v;
      }
    }
    if (includeCurrent && Number.isFinite(wt1)) {
      if (wt1 > wMax) wMax = wt1;
      if (wt1 < wMin) wMin = wt1;
    }

    const tRange = tMax > tMin ? tMax - tMin : 1;
    const wRange = wMax > wMin ? wMax - wMin : 1;
    const ratio = wRange / tRange;

    return {
      scaledTsi: Number.isFinite(rawTsi) ? rawTsi * ratio : NaN,
      scaledTsiSig: Number.isFinite(rawTsiSig) ? rawTsiSig * ratio : NaN,
    };
  }

  private nextBars(regime: OscRegime, prevRegime: OscRegime, prevBars: number): number {
    if (regime === 'NEUTRAL') return 0;
    return regime === prevRegime ? prevBars + 1 : 1;
  }

  previewBar(c: Candle): OscSnapshot {
    const ap = (c.high + c.low + c.close) / 3;
    const esa = this.esaEma.preview(ap);
    const absDiff = Number.isFinite(esa) ? Math.abs(ap - esa) : NaN;
    const d = this.dEma.preview(absDiff);
    const denom = 0.015 * d;
    const ci = Number.isFinite(esa) && Number.isFinite(denom) && denom !== 0 ? (ap - esa) / denom : NaN;
    const wt1 = this.wt1Ema.preview(ci);

    let wt2 = NaN;
    if (Number.isFinite(wt1) && this.wt1Window.length >= 3) {
      const len = this.wt1Window.length;
      const a = this.wt1Window[len - 3];
      const b = this.wt1Window[len - 2];
      const cc = this.wt1Window[len - 1];
      if (Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(cc)) {
        wt2 = (a + b + cc + wt1) / 4;
      }
    }

    const pc = Number.isFinite(this.prevClose) ? c.close - this.prevClose : NaN;
    const apc = Number.isFinite(pc) ? Math.abs(pc) : NaN;
    const pc2 = this.pcEma2.preview(this.pcEma1.preview(pc));
    const apc2 = this.apcEma2.preview(this.apcEma1.preview(apc));
    const rawTsi = Number.isFinite(pc2) && Number.isFinite(apc2) && apc2 !== 0 ? (pc2 / apc2) * 100 : NaN;
    const rawTsiSig = this.tsiSigEma.preview(rawTsi);

    const { scaledTsi, scaledTsiSig } = this.normalize(rawTsi, rawTsiSig, wt1, true);
    const wtRegime = toRegime(wt1, wt2);
    const tsiRegime = toRegime(scaledTsi, scaledTsiSig);
    const tsiSpread =
      Number.isFinite(scaledTsi) && Number.isFinite(scaledTsiSig) ? scaledTsi - scaledTsiSig : NaN;
    const wtSpread = Number.isFinite(wt1) && Number.isFinite(wt2) ? wt1 - wt2 : NaN;

    const wtCrossed = wtRegime !== 'NEUTRAL' && wtRegime !== this.committedWtRegime;
    const wt1AtCross = wtCrossed ? wt1 : wtRegime === 'NEUTRAL' ? NaN : this.committedWt1AtCross;

    return {
      wt1,
      wt2,
      wt1AtCross,
      wtRegime,
      wtBars: this.nextBars(wtRegime, this.committedWtRegime, this.committedWtBars),
      wtSlope: toSlope(wt1, this.committedWt1),
      rawTsi,
      scaledTsi,
      scaledTsiSig,
      tsiRegime,
      tsiBars: this.nextBars(tsiRegime, this.committedTsiRegime, this.committedTsiBars),
      tsiSlope: toSlope(scaledTsi, this.committedScaledTsi),
      tsiSpread,
      prevTsiSpread1: this.prevSpread1,
      prevTsiSpread2: this.prevSpread2,
      wtSpread,
      prevWtSpread1: this.prevWtSpread1,
      prevWtSpread2: this.prevWtSpread2,
      prevClosedWt1: this.committedWt1,
      prevClosedWtRegime: this.committedWtRegime,
      prevClosedWtBars: this.committedWtBars,
      committedBars: this.committedCount,
    };
  }

  commitBar(c: Candle): OscSnapshot {
    const ap = (c.high + c.low + c.close) / 3;
    const esa = this.esaEma.commit(ap);
    const absDiff = Number.isFinite(esa) ? Math.abs(ap - esa) : NaN;
    const d = this.dEma.commit(absDiff);
    const denom = 0.015 * d;
    const ci = Number.isFinite(esa) && Number.isFinite(denom) && denom !== 0 ? (ap - esa) / denom : NaN;
    const wt1 = this.wt1Ema.commit(ci);

    this.wt1Window.push(wt1);
    if (this.wt1Window.length > 4) this.wt1Window.shift();
    let wt2 = NaN;
    if (this.wt1Window.length === 4 && this.wt1Window.every(Number.isFinite)) {
      wt2 = (this.wt1Window[0] + this.wt1Window[1] + this.wt1Window[2] + this.wt1Window[3]) / 4;
    }

    const pc = Number.isFinite(this.prevClose) ? c.close - this.prevClose : NaN;
    const apc = Number.isFinite(pc) ? Math.abs(pc) : NaN;
    this.prevClose = c.close;

    const pc2 = this.pcEma2.commit(this.pcEma1.commit(pc));
    const apc2 = this.apcEma2.commit(this.apcEma1.commit(apc));
    const rawTsi = Number.isFinite(pc2) && Number.isFinite(apc2) && apc2 !== 0 ? (pc2 / apc2) * 100 : NaN;
    const rawTsiSig = this.tsiSigEma.commit(rawTsi);

    this.rawTsiHist.push(rawTsi);
    if (this.rawTsiHist.length > this.normLen + 2) this.rawTsiHist.shift();
    this.wt1Hist.push(wt1);
    if (this.wt1Hist.length > this.normLen + 2) this.wt1Hist.shift();

    const { scaledTsi, scaledTsiSig } = this.normalize(rawTsi, rawTsiSig, wt1, false);
    const wtRegime = toRegime(wt1, wt2);
    const tsiRegime = toRegime(scaledTsi, scaledTsiSig);

    const prevClosedWt1 = this.committedWt1;
    const prevClosedWtRegime = this.committedWtRegime;
    const prevClosedWtBars = this.committedWtBars;
    const prevSpread1 = this.prevSpread1;
    const prevSpread2 = this.prevSpread2;
    const prevWtSpread1 = this.prevWtSpread1;
    const prevWtSpread2 = this.prevWtSpread2;

    const wtBars = this.nextBars(wtRegime, this.committedWtRegime, this.committedWtBars);
    const tsiBars = this.nextBars(tsiRegime, this.committedTsiRegime, this.committedTsiBars);
    const wtSlope = toSlope(wt1, this.committedWt1);
    const tsiSlope = toSlope(scaledTsi, this.committedScaledTsi);
    const tsiSpread =
      Number.isFinite(scaledTsi) && Number.isFinite(scaledTsiSig) ? scaledTsi - scaledTsiSig : NaN;
    const wtSpread = Number.isFinite(wt1) && Number.isFinite(wt2) ? wt1 - wt2 : NaN;

    const wtCrossed = wtRegime !== 'NEUTRAL' && wtRegime !== this.committedWtRegime;
    const wt1AtCross = wtCrossed ? wt1 : wtRegime === 'NEUTRAL' ? NaN : this.committedWt1AtCross;

    this.committedWtRegime = wtRegime;
    this.committedWtBars = wtBars;
    if (Number.isFinite(wt1)) this.committedWt1 = wt1;
    this.committedWt1AtCross = wt1AtCross;

    this.committedTsiRegime = tsiRegime;
    this.committedTsiBars = tsiBars;
    if (Number.isFinite(scaledTsi)) this.committedScaledTsi = scaledTsi;
    if (Number.isFinite(tsiSpread)) {
      this.prevSpread2 = this.prevSpread1;
      this.prevSpread1 = tsiSpread;
    }
    if (Number.isFinite(wtSpread)) {
      this.prevWtSpread2 = this.prevWtSpread1;
      this.prevWtSpread1 = wtSpread;
    }
    this.committedCount++;

    return {
      wt1,
      wt2,
      wt1AtCross,
      wtRegime,
      wtBars,
      wtSlope,
      rawTsi,
      scaledTsi,
      scaledTsiSig,
      tsiRegime,
      tsiBars,
      tsiSlope,
      tsiSpread,
      prevTsiSpread1: prevSpread1,
      prevTsiSpread2: prevSpread2,
      wtSpread,
      prevWtSpread1,
      prevWtSpread2,
      prevClosedWt1,
      prevClosedWtRegime,
      prevClosedWtBars,
      committedBars: this.committedCount,
    };
  }
}

/**
 * Zero-Lookahead Causal HTF Synthesizer.
 * Warms up on historical stored HTF candles strictly prior to CTF start,
 * then incrementally builds forming HTF bars using ONLY CTF candles <= t.
 */
export class CausalHtfTracker {
  private readonly targetTf: CandleTf;
  private readonly histCandles: Candle[];
  private histPtr = 0;
  private readonly state = new IncrementalTsiWtState();
  private forming: Candle | null = null;

  constructor(targetTf: CandleTf, historicalHtfCandles: Candle[]) {
    this.targetTf = targetTf;
    this.histCandles = historicalHtfCandles;
  }

  step(ctfBar: Candle): OscSnapshot {
    const bucketStart = getBucketStartTime(ctfBar.time, this.targetTf);

    if (!this.forming) {
      while (this.histPtr < this.histCandles.length && this.histCandles[this.histPtr].time < bucketStart) {
        this.state.commitBar(this.histCandles[this.histPtr]);
        this.histPtr++;
      }
      this.forming = {
        time: bucketStart,
        open: ctfBar.open,
        high: ctfBar.high,
        low: ctfBar.low,
        close: ctfBar.close,
        volume: ctfBar.volume,
      };
    } else if (bucketStart > this.forming.time) {
      const prevTime = this.forming.time;
      this.state.commitBar(this.forming);
      while (this.histPtr < this.histCandles.length && this.histCandles[this.histPtr].time <= prevTime) {
        this.histPtr++;
      }
      while (this.histPtr < this.histCandles.length && this.histCandles[this.histPtr].time < bucketStart) {
        this.state.commitBar(this.histCandles[this.histPtr]);
        this.histPtr++;
      }
      this.forming = {
        time: bucketStart,
        open: ctfBar.open,
        high: ctfBar.high,
        low: ctfBar.low,
        close: ctfBar.close,
        volume: ctfBar.volume,
      };
    } else if (bucketStart === this.forming.time) {
      this.forming.high = Math.max(this.forming.high, ctfBar.high);
      this.forming.low = Math.min(this.forming.low, ctfBar.low);
      this.forming.close = ctfBar.close;
      this.forming.volume += ctfBar.volume;
    }

    return this.state.previewBar(this.forming);
  }
}

export interface PureOscInput {
  ctf: ScanTf;
  ctfCandles: Candle[];
  htf1Candles: Candle[];
}

/**
 * Computes pure EMA-smoothed WaveTrend & Normalized TSI levels, regimes, and contiguous bar freshness
 * across CTF and mapped HTF1 (zero-lookahead causal).
 */
export function computePureOscillatorSeries(input: PureOscInput): TsiWtBar[] {
  const { ctf, ctfCandles, htf1Candles } = input;
  if (ctfCandles.length < 30) return [];

  const htf1Tf = getMappedHtf1(ctf);
  const ctfState = new IncrementalTsiWtState();
  const htf1Tracker = new CausalHtfTracker(htf1Tf, htf1Candles);

  const results: TsiWtBar[] = [];

  for (let i = 0; i < ctfCandles.length; i++) {
    const bar = ctfCandles[i];
    const curCtf = ctfState.commitBar(bar);
    const curHtf = htf1Tracker.step(bar);

    if (!Number.isFinite(curCtf.wt1) || !Number.isFinite(curCtf.wt2)) continue;

    const wt1 = r2(curCtf.wt1);
    const wt2 = r2(curCtf.wt2);
    const scaledTsi = r2(curCtf.scaledTsi);
    const scaledTsiSig = r2(curCtf.scaledTsiSig);

    const htfWt1 = r2(Number.isFinite(curHtf.wt1) ? curHtf.wt1 : curCtf.wt1);
    const htfWt2 = r2(Number.isFinite(curHtf.wt2) ? curHtf.wt2 : curCtf.wt2);
    const htfTsi = r2(Number.isFinite(curHtf.scaledTsi) ? curHtf.scaledTsi : scaledTsi);
    const htfTsiSig = r2(Number.isFinite(curHtf.scaledTsiSig) ? curHtf.scaledTsiSig : scaledTsiSig);

    results.push({
      time: bar.time,
      close: bar.close,
      wt1,
      wt2,
      wt1AtCross: r2(Number.isFinite(curCtf.wt1AtCross) ? curCtf.wt1AtCross : curCtf.wt1),
      wtRegime: curCtf.wtRegime,
      ctfWtBars: curCtf.wtBars,
      ctfWtZone: classifyOscZone(wt1),
      rawTsi: r2(curCtf.rawTsi),
      scaledTsi,
      scaledTsiSig,
      tsiRegime: curCtf.tsiRegime,
      ctfTsiBars: curCtf.tsiBars,
      ctfTsiZone: classifyOscZone(scaledTsi),
      htfWt1,
      htfWt2,
      htfWtRegime: Number.isFinite(curHtf.wt1) ? curHtf.wtRegime : curCtf.wtRegime,
      htfWtBars: Number.isFinite(curHtf.wt1) ? curHtf.wtBars : curCtf.wtBars,
      htfWtSlope: Number.isFinite(curHtf.wt1) ? curHtf.wtSlope : curCtf.wtSlope,
      htfWtZone: classifyOscZone(htfWt1),
      htfTsi,
      htfTsiSig,
      htfTsiRegime: Number.isFinite(curHtf.scaledTsi) ? curHtf.tsiRegime : curCtf.tsiRegime,
      htfTsiBars: Number.isFinite(curHtf.scaledTsi) ? curHtf.tsiBars : curCtf.tsiBars,
      htfTsiSlope: Number.isFinite(curHtf.scaledTsi) ? curHtf.tsiSlope : curCtf.tsiSlope,
      htfTsiZone: classifyOscZone(htfTsi),
    });
  }

  return results;
}
