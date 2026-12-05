import type {
  Candle,
  CandleTf,
  HtfActiveState,
  ScanTf,
  SignalLabel,
  TsiWtBar,
  WtBucket,
} from '../../src/types/lab.ts';
import { getBucketStartTime } from '../brokers/nseSession.ts';

export interface TsiWtParams {
  n1: number;
  n2: number;
  tsiShort: number;
  tsiLong: number;
  tsiSigLen: number;
  tsiSigLen2: number;
  tsiNormLen: number;
  tsiAmp: number;
  tbThreshold: number;
  tsThreshold: number;
  maxSyncSignals: number;
  syncBullLevel: number;
  syncBearLevel: number;
  filterVisAlerts: boolean;
}

export const DEFAULT_TSI_WT_PARAMS: TsiWtParams = {
  n1: 7,
  n2: 18,
  tsiShort: 13,
  tsiLong: 25,
  tsiSigLen: 13,
  tsiSigLen2: 9,
  tsiNormLen: 100,
  tsiAmp: 1.0,
  tbThreshold: -25.0,
  tsThreshold: 25.0,
  maxSyncSignals: 3,
  syncBullLevel: -30.0,
  syncBearLevel: 30.0,
  filterVisAlerts: true,
};

export function getMappedHtfs(ctf: CandleTf): { htf1: CandleTf; hhtf: CandleTf } {
  if (ctf === '1m' || ctf === '5m') {
    return { htf1: '60m', hhtf: '1D' };
  }
  if (ctf === '15m' || ctf === '60m') {
    return { htf1: '1D', hhtf: '1W' };
  }
  if (ctf === '1D') {
    return { htf1: '1W', hhtf: '1M' };
  }
  return { htf1: '1M', hhtf: '1M' };
}

export function classifyWtBucket(val: number): WtBucket {
  if (val < -60) return '<-60';
  if (val < -53) return '-60..-53';
  if (val < -40) return '-53..-40';
  if (val < -25) return '-40..-25';
  if (val < 0) return '-25..0';
  if (val < 25) return '0..25';
  if (val < 40) return '25..40';
  if (val < 53) return '40..53';
  if (val < 60) return '53..60';
  return '>60';
}

export const WT_BUCKETS: WtBucket[] = [
  '<-60',
  '-60..-53',
  '-53..-40',
  '-40..-25',
  '-25..0',
  '0..25',
  '25..40',
  '40..53',
  '53..60',
  '>60',
];

function r2(v: number): number {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

// =========================================================================
// EXACT PINE SCRIPT v6 INCREMENTAL EMA & SMA STATE MACHINES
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
      if (this.count + 1 === this.len) {
        return (this.sum + v) / this.len;
      }
      return NaN;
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

interface OscSnapshot {
  wt1: number;
  wt2: number;
  esa: number;
  d: number;
  rawTsi: number;
  rawTsiSig: number;
  rawTsiSig2: number;
  scaledTsi: number;
  scaledTsiSig: number;
  scaledTsiSig2: number;
  htfOverlayTsiBg: number;
}

/**
 * Exact Pine Script v6 WaveTrend (n1=7, n2=18, EMA) + Normalized TSI (13, 25, 13, 9, norm=100)
 * implemented as an incremental state machine supporting non-mutating `previewBar(formingCandle)`
 * and permanent `commitBar(closedCandle)`.
 *
 * This guarantees 100% Pine v6 mathematical parity AND 100% ZERO-LOOKAHEAD when simulating
 * higher-timeframe (HTF1, HHTF, 5m, 15m) forming bars at any lower-timeframe timestamp t.
 */
class IncrementalTsiWtState {
  private readonly p: TsiWtParams;
  private esaEma: IncrementalPineEma;
  private dEma: IncrementalPineEma;
  private wt1Ema: IncrementalPineEma;
  private wt1Window: number[] = [];

  private prevClose = NaN;
  private pcEma1: IncrementalPineEma;
  private pcEma2: IncrementalPineEma;
  private apcEma1: IncrementalPineEma;
  private apcEma2: IncrementalPineEma;
  private tsiSigEma: IncrementalPineEma;
  private tsiSig2Ema: IncrementalPineEma;

  private rawTsiHist: number[] = [];
  private wt1Hist: number[] = [];

  constructor(params: TsiWtParams) {
    this.p = params;
    this.esaEma = new IncrementalPineEma(params.n1);
    this.dEma = new IncrementalPineEma(params.n1);
    this.wt1Ema = new IncrementalPineEma(params.n2);
    this.pcEma1 = new IncrementalPineEma(params.tsiLong);
    this.pcEma2 = new IncrementalPineEma(params.tsiShort);
    this.apcEma1 = new IncrementalPineEma(params.tsiLong);
    this.apcEma2 = new IncrementalPineEma(params.tsiShort);
    this.tsiSigEma = new IncrementalPineEma(params.tsiSigLen);
    this.tsiSig2Ema = new IncrementalPineEma(params.tsiSigLen2);
  }

  private computeNormalized(
    rawTsi: number,
    rawTsiSig: number,
    rawTsiSig2: number,
    wt1: number,
    esa: number,
    d: number,
    includeCurrentInWindow: boolean
  ): {
    scaledTsi: number;
    scaledTsiSig: number;
    scaledTsiSig2: number;
    htfOverlayTsiBg: number;
  } {
    const normLen = this.p.tsiNormLen;
    let tMax = -Infinity;
    let tMin = Infinity;
    let wMax = -Infinity;
    let wMin = Infinity;

    const histCount = includeCurrentInWindow ? normLen - 1 : normLen;
    const tStart = Math.max(0, this.rawTsiHist.length - histCount);
    for (let i = tStart; i < this.rawTsiHist.length; i++) {
      const v = this.rawTsiHist[i];
      if (Number.isFinite(v)) {
        if (v > tMax) tMax = v;
        if (v < tMin) tMin = v;
      }
    }
    if (includeCurrentInWindow && Number.isFinite(rawTsi)) {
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
    if (includeCurrentInWindow && Number.isFinite(wt1)) {
      if (wt1 > wMax) wMax = wt1;
      if (wt1 < wMin) wMin = wt1;
    }

    const tDiff = tMax > tMin ? tMax - tMin : 0;
    const wDiff = wMax > wMin ? wMax - wMin : 0;
    const tRange = tDiff === 0 ? 1 : tDiff;
    const wRange = wDiff === 0 ? 1 : wDiff;
    const scaleRatio = wRange / tRange;

    const scaledTsi = Number.isFinite(rawTsi) ? rawTsi * scaleRatio : NaN;
    const scaledTsiSig = Number.isFinite(rawTsiSig) ? rawTsiSig * scaleRatio : NaN;
    const scaledTsiSig2 = Number.isFinite(rawTsiSig2) ? rawTsiSig2 * scaleRatio : NaN;

    const tRangeBg = Math.max(tDiff, 0.0001);
    const wRangeBg = Math.max(wDiff, 0.0001);
    const sRatioBg = (wRangeBg / tRangeBg) * this.p.tsiAmp;
    const htfOverlayTsiBg =
      Number.isFinite(rawTsi) && Number.isFinite(esa) && Number.isFinite(d)
        ? esa + rawTsi * sRatioBg * 0.015 * d
        : NaN;

    return { scaledTsi, scaledTsiSig, scaledTsiSig2, htfOverlayTsiBg };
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
    const pc1 = this.pcEma1.preview(pc);
    const pc2 = this.pcEma2.preview(pc1);
    const apc1 = this.apcEma1.preview(apc);
    const apc2 = this.apcEma2.preview(apc1);
    const rawTsi = Number.isFinite(pc2) && Number.isFinite(apc2) && apc2 !== 0 ? (pc2 / apc2) * 100 : NaN;
    const rawTsiSig = this.tsiSigEma.preview(rawTsi);
    const rawTsiSig2 = this.tsiSig2Ema.preview(rawTsi);

    const norm = this.computeNormalized(rawTsi, rawTsiSig, rawTsiSig2, wt1, esa, d, true);
    return {
      wt1,
      wt2,
      esa,
      d,
      rawTsi,
      rawTsiSig,
      rawTsiSig2,
      ...norm,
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

    const pc1 = this.pcEma1.commit(pc);
    const pc2 = this.pcEma2.commit(pc1);
    const apc1 = this.apcEma1.commit(apc);
    const apc2 = this.apcEma2.commit(apc1);
    const rawTsi = Number.isFinite(pc2) && Number.isFinite(apc2) && apc2 !== 0 ? (pc2 / apc2) * 100 : NaN;
    const rawTsiSig = this.tsiSigEma.commit(rawTsi);
    const rawTsiSig2 = this.tsiSig2Ema.commit(rawTsi);

    this.rawTsiHist.push(rawTsi);
    if (this.rawTsiHist.length > this.p.tsiNormLen + 2) this.rawTsiHist.shift();
    this.wt1Hist.push(wt1);
    if (this.wt1Hist.length > this.p.tsiNormLen + 2) this.wt1Hist.shift();

    const norm = this.computeNormalized(rawTsi, rawTsiSig, rawTsiSig2, wt1, esa, d, false);
    return {
      wt1,
      wt2,
      esa,
      d,
      rawTsi,
      rawTsiSig,
      rawTsiSig2,
      ...norm,
    };
  }
}

/**
 * Causal Zero-Lookahead Higher-Timeframe Synthesizer.
 * Warms up on historical stored HTF candles strictly before CTF starts,
 * then builds forming HTF candles bar-by-bar using ONLY CTF candles <= t.
 */
class CausalHtfTracker {
  private readonly targetTf: CandleTf;
  private readonly histCandles: Candle[];
  private histPtr = 0;
  private readonly state: IncrementalTsiWtState;
  private forming: Candle | null = null;

  constructor(targetTf: CandleTf, historicalHtfCandles: Candle[], params: TsiWtParams) {
    this.targetTf = targetTf;
    this.histCandles = historicalHtfCandles;
    this.state = new IncrementalTsiWtState(params);
  }

  /**
   * Advances causally to CTF candle `ctfBar` and returns the forming HTF oscillator snapshot
   * computed strictly from data <= `ctfBar.time` (ZERO lookahead).
   */
  step(ctfBar: Candle): OscSnapshot {
    const bucketStart = getBucketStartTime(ctfBar.time, this.targetTf);

    // Commit any historical HTF bars strictly earlier than `bucketStart`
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
      // Previous forming HTF bar is now closed! Commit it permanently.
      const prevTime = this.forming.time;
      this.state.commitBar(this.forming);
      // Advance histPtr past prevTime and commit any intermediate missing historical HTF bars strictly < bucketStart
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
      // Update forming HTF bar with new CTF bar <= t
      this.forming.high = Math.max(this.forming.high, ctfBar.high);
      this.forming.low = Math.min(this.forming.low, ctfBar.low);
      this.forming.close = ctfBar.close;
      this.forming.volume += ctfBar.volume;
    }

    return this.state.previewBar(this.forming);
  }
}

export interface MultiTfCandleInput {
  ctf: ScanTf;
  ctfCandles: Candle[];
  htf1Candles: Candle[];
  hhtfCandles: Candle[];
  candles5m?: Candle[];
  candles15m?: Candle[];
}

function crossover(curA: number, curB: number, prevA: number, prevB: number): boolean {
  return (
    Number.isFinite(curA) &&
    Number.isFinite(curB) &&
    Number.isFinite(prevA) &&
    Number.isFinite(prevB) &&
    curA > curB &&
    prevA <= prevB
  );
}

function crossunder(curA: number, curB: number, prevA: number, prevB: number): boolean {
  return (
    Number.isFinite(curA) &&
    Number.isFinite(curB) &&
    Number.isFinite(prevA) &&
    Number.isFinite(prevB) &&
    curA < curB &&
    prevA >= prevB
  );
}

/**
 * Computes the complete Pine Script v6 `2x_TSI_WT` indicator (EMA smoothing only)
 * across every bar of `ctfCandles` with strict ZERO-LOOKAHEAD HTF/HHTF/Specific-TF synthesis.
 */
export function computeTsiWaveTrendSeries(
  input: MultiTfCandleInput,
  params: TsiWtParams = DEFAULT_TSI_WT_PARAMS
): TsiWtBar[] {
  const { ctf, ctfCandles, htf1Candles, hhtfCandles, candles5m = [], candles15m = [] } = input;
  if (ctfCandles.length < 30) return [];

  const { htf1, hhtf } = getMappedHtfs(ctf);
  const ctfState = new IncrementalTsiWtState(params);
  const htf1Tracker = new CausalHtfTracker(htf1, htf1Candles, params);
  const hhtfTracker = new CausalHtfTracker(hhtf, hhtfCandles, params);

  const track5m = ctf === '1m';
  const track15m = ctf === '1m' || ctf === '5m';
  const tracker5m = track5m ? new CausalHtfTracker('5m', candles5m, params) : null;
  const tracker15m = track15m ? new CausalHtfTracker('15m', candles15m, params) : null;

  const is1mChart = ctf === '1m';
  const is3mOrBelow = ctf === '1m';

  const results: TsiWtBar[] = [];

  // Pine `var` state variables
  let htfActiveState: HtfActiveState = 'NONE';
  let bullSyncCount = 0;
  let bearSyncCount = 0;

  let prevCtf: OscSnapshot | null = null;
  let prevHtf1: OscSnapshot | null = null;
  let prevHhtf: OscSnapshot | null = null;
  let prevClose = NaN;
  let prevSyncBullState = false;
  let prevSyncBearState = false;
  let prevBothGreen = false;
  let prevBothRed = false;
  let prevHUpCond = false;
  let prevHDnCond = false;
  let prevHtfTsiSpread = NaN;

  for (let i = 0; i < ctfCandles.length; i++) {
    const bar = ctfCandles[i];
    const curCtf = ctfState.commitBar(bar);
    const curHtf1 = htf1Tracker.step(bar);
    const curHhtf = hhtfTracker.step(bar);
    const cur5m = tracker5m ? tracker5m.step(bar) : null;
    const cur15m = tracker15m ? tracker15m.step(bar) : null;

    const wt1 = curCtf.wt1;
    const wt2 = curCtf.wt2;
    const htfWt1 = curHtf1.wt1;
    const htfWt2 = curHtf1.wt2;
    const hhtfWt1 = curHhtf.wt1;
    const hhtfWt2 = curHhtf.wt2;

    const pWt1 = prevCtf?.wt1 ?? NaN;
    const pWt2 = prevCtf?.wt2 ?? NaN;
    const pHtfWt1 = prevHtf1?.wt1 ?? NaN;
    const pHtfWt2 = prevHtf1?.wt2 ?? NaN;
    const pHhtfWt1 = prevHhtf?.wt1 ?? NaN;
    const pHhtfWt2 = prevHhtf?.wt2 ?? NaN;

    // --- Crosses ---
    const crossBull = crossover(wt1, wt2, pWt1, pWt2);
    const crossBear = crossunder(wt1, wt2, pWt1, pWt2);
    const htfCrossBull = crossover(htfWt1, htfWt2, pHtfWt1, pHtfWt2);
    const htfCrossBear = crossunder(htfWt1, htfWt2, pHtfWt1, pHtfWt2);
    const hhtfCrossBull = crossover(hhtfWt1, hhtfWt2, pHhtfWt1, pHhtfWt2);
    const hhtfCrossBear = crossunder(hhtfWt1, hhtfWt2, pHhtfWt1, pHhtfWt2);

    // --- HTF Active State ---
    const htfIs2xb = htfCrossBull && hhtfWt1 > hhtfWt2;
    const htfIsNormalB = htfCrossBull && !htfIs2xb;
    const htfIsFilteredB = htfIsNormalB && htfWt2 <= -28;
    const htfIsRegularB = htfIsNormalB && !htfIsFilteredB;

    const htfIs2xs = htfCrossBear && hhtfWt1 < hhtfWt2;
    const htfIsNormalS = htfCrossBear && !htfIs2xs;
    const htfIsFilteredS = htfIsNormalS && htfWt2 >= 28;
    const htfIsRegularS = htfIsNormalS && !htfIsFilteredS;

    if (htfCrossBull) {
      htfActiveState = htfIs2xb ? 'H2XB' : htfIsFilteredB ? '$HB' : 'HB';
      bullSyncCount = 0;
    } else if (htfCrossBear) {
      htfActiveState = htfIs2xs ? 'H2XS' : htfIsFilteredS ? '$HS' : 'HS';
      bearSyncCount = 0;
    }

    // --- 2x / 4x / Dollar Override Logic ---
    const baseIs2xb = crossBull && htfWt1 > htfWt2;
    const is4xb = baseIs2xb && htfActiveState === 'H2XB';
    const is2xb = baseIs2xb && !is4xb;
    const isNormalB = crossBull && !baseIs2xb;

    const baseIs2xs = crossBear && htfWt1 < htfWt2;
    const is4xs = baseIs2xs && htfActiveState === 'H2XS';
    const is2xs = baseIs2xs && !is4xs;
    const isNormalS = crossBear && !baseIs2xs;

    const isDollar2xb = is2xb && htfActiveState === '$HB';
    const isDollar4xb = is4xb && htfActiveState === '$HB';
    const isDollar2xs = is2xs && htfActiveState === '$HS';
    const isDollar4xs = is4xs && htfActiveState === '$HS';

    const print2xb = is2xb && !isDollar2xb;
    const print4xb = is4xb && !isDollar4xb;
    const print2xs = is2xs && !isDollar2xs;
    const print4xs = is4xs && !isDollar4xs;

    // --- SYNC Logic ---
    const syncBullState = wt1 > wt2 && htfWt1 > htfWt2 && hhtfWt1 > hhtfWt2;
    const syncBearState = wt1 < wt2 && htfWt1 < htfWt2 && hhtfWt1 < hhtfWt2;

    const syncBullTrigger = syncBullState && !prevSyncBullState && wt1 < params.syncBullLevel;
    const syncBearTrigger = syncBearState && !prevSyncBearState && wt1 > params.syncBearLevel;

    if (syncBullTrigger) bullSyncCount++;
    if (syncBearTrigger) bearSyncCount++;

    const isSyncBull = syncBullTrigger && bullSyncCount <= params.maxSyncSignals;
    const isSyncBear = syncBearTrigger && bearSyncCount <= params.maxSyncSignals;
    const overrideSync = isSyncBull || isSyncBear;

    // --- +B2 / +S2 / +B3 / +S3 Logic ---
    const ctfGreen = wt1 > wt2;
    const htf1Green = htfWt1 > htfWt2;
    const htf2Green = hhtfWt1 > hhtfWt2;
    const bothGreen = ctfGreen && htf1Green;
    const isB2 = bothGreen && !prevBothGreen && wt1 < -20 && htfWt1 < -20;
    const isB3 = isB2 && htf2Green;

    const ctfRed = wt1 < wt2;
    const htf1Red = htfWt1 < htfWt2;
    const htf2Red = hhtfWt1 < hhtfWt2;
    const bothRed = ctfRed && htf1Red;
    const isS2 = bothRed && !prevBothRed && wt1 > 20 && htfWt1 > 20;
    const isS3 = isS2 && htf2Red;

    // --- POI Logic (Exhaustion Reversal) ---
    const htf1PoiBear = htfCrossBull && htfWt1 > 40;
    const htf2PoiBear = hhtfCrossBull && hhtfWt1 > 40;
    const htf1PoiBull = htfCrossBear && htfWt1 < -40;
    const htf2PoiBull = hhtfCrossBear && hhtfWt1 < -40;
    const isPoiBull = htf1PoiBull || htf2PoiBull;
    const isPoiBear = htf1PoiBear || htf2PoiBear;

    // --- H-UP / H-DN ---
    const hUpCond = htfWt1 < -20 && htf1Green && wt1 < 0;
    const isHUp = hUpCond && !prevHUpCond;
    const hDnCond = htfWt1 > 20 && htf1Red && wt1 > 0;
    const isHDn = hDnCond && !prevHDnCond;

    // --- HTF TSI Filter & 1m Zero-Line Rules ---
    const htfScaledTsi = curHtf1.scaledTsi;
    const htfScaledTsiSig = curHtf1.scaledTsiSig;
    const pHtfScaledTsi = prevHtf1?.scaledTsi ?? NaN;
    const pHtfScaledTsiSig = prevHtf1?.scaledTsiSig ?? NaN;

    const htfTsiBull = Number.isFinite(htfScaledTsi) && Number.isFinite(htfScaledTsiSig) && htfScaledTsi > htfScaledTsiSig;
    const htfTsiBear = Number.isFinite(htfScaledTsi) && Number.isFinite(htfScaledTsiSig) && htfScaledTsi < htfScaledTsiSig;

    const tf1mBullCond = !is1mChart || wt1 < 15;
    const tf1mBearCond = !is1mChart || wt1 > -15;

    const allowBull = (!params.filterVisAlerts || htfTsiBull) && tf1mBullCond;
    const allowBear = (!params.filterVisAlerts || htfTsiBear) && tf1mBearCond;

    // --- BB / SS (WT1 crossing Secondary TSI Signal 2) ---
    const rawIsBb = crossover(wt1, curCtf.scaledTsiSig2, pWt1, prevCtf?.scaledTsiSig2 ?? NaN);
    const rawIsSs = crossunder(wt1, curCtf.scaledTsiSig2, pWt1, prevCtf?.scaledTsiSig2 ?? NaN);
    const isBb = rawIsBb && (!is3mOrBelow || htfWt1 > htfWt2);
    const isSs = rawIsSs && (!is3mOrBelow || htfWt1 < htfWt2);

    // --- TB / TS (WT Cross + HTF TSI Confluence) ---
    const isTb = htfTsiBull && crossBull && wt1 < params.tbThreshold;
    const isTs = htfTsiBear && crossBear && wt1 > params.tsThreshold;

    // --- HTF 1 TSI Cross (X TSI) ---
    const htf1TsiCrossUp = crossover(htfScaledTsi, htfScaledTsiSig, pHtfScaledTsi, pHtfScaledTsiSig);
    const htf1TsiCrossDn = crossunder(htfScaledTsi, htfScaledTsiSig, pHtfScaledTsi, pHtfScaledTsiSig);

    // --- PXT (Price Crossing Background HTF TSI Overlay) ---
    const overlayNow = curHtf1.htfOverlayTsiBg;
    const overlayPrev = prevHtf1?.htfOverlayTsiBg ?? NaN;
    const isPxtUp = crossover(bar.close, overlayNow, prevClose, overlayPrev);
    const isPxtDn = crossunder(bar.close, overlayNow, prevClose, overlayPrev);
    const isPxt = isPxtUp || isPxtDn;

    // --- Collect all Pine Script Signal Labels fired on this bar ---
    const signals: SignalLabel[] = [];
    if (allowBull) {
      if (!overrideSync && !isB2) {
        if (isNormalB) signals.push('B');
        if (print2xb) signals.push('2XB');
        if (print4xb) signals.push('4XB');
        if (isDollar2xb) signals.push('$2XB');
        if (isDollar4xb) signals.push('$4XB');
        if (htfIsRegularB) signals.push('HB');
        if (htfIsFilteredB) signals.push('$HB');
        if (htfIs2xb) signals.push('H2XB');
      }
      if (isB3) signals.push('+B3');
      else if (isB2) signals.push('+B2');
      if (isSyncBull) signals.push('SYNC_BULL');
      if (isHUp) signals.push('H-UP');
      if (isPoiBull) signals.push('POI_BULL');
      if (isBb) signals.push('BB');
    }
    if (allowBear) {
      if (!overrideSync && !isS2) {
        if (isNormalS) signals.push('S');
        if (print2xs) signals.push('2XS');
        if (print4xs) signals.push('4XS');
        if (isDollar2xs) signals.push('$2XS');
        if (isDollar4xs) signals.push('$4XS');
        if (htfIsRegularS) signals.push('HS');
        if (htfIsFilteredS) signals.push('$HS');
        if (htfIs2xs) signals.push('H2XS');
      }
      if (isS3) signals.push('+S3');
      else if (isS2) signals.push('+S2');
      if (isSyncBear) signals.push('SYNC_BEAR');
      if (isHDn) signals.push('H-DN');
      if (isPoiBear) signals.push('POI_BEAR');
      if (isSs) signals.push('SS');
    }

    // Unfiltered Pine triggers (already inherently HTF-TSI aligned or standalone)
    if (isTb) signals.push('TB');
    if (isTs) signals.push('TS');
    if (htf1TsiCrossUp) signals.push('X_TSI_UP');
    if (htf1TsiCrossDn) signals.push('X_TSI_DN');
    if (isPxtUp) signals.push('PXT_BULL');
    if (isPxtDn) signals.push('PXT_BEAR');

    const htfTsiSpread =
      Number.isFinite(htfScaledTsi) && Number.isFinite(htfScaledTsiSig)
        ? htfScaledTsi - htfScaledTsiSig
        : 0;
    const htfTsiSpreadWidening =
      Number.isFinite(prevHtfTsiSpread) && Math.abs(htfTsiSpread) > Math.abs(prevHtfTsiSpread);

    const wtSlope = Number.isFinite(wt1) && Number.isFinite(pWt1) ? wt1 - pWt1 : 0;

    if (Number.isFinite(wt1) && Number.isFinite(wt2)) {
      results.push({
        time: bar.time,
        close: bar.close,
        wt1: r2(wt1),
        wt2: r2(wt2),
        wtSpread: r2(wt1 - wt2),
        wtSlope: r2(wtSlope),
        crossBull,
        crossBear,
        htfWt1: r2(htfWt1),
        htfWt2: r2(htfWt2),
        htfCrossBull,
        htfCrossBear,
        htfActiveState,
        hhtfWt1: r2(hhtfWt1),
        hhtfWt2: r2(hhtfWt2),
        hhtfBull: Number.isFinite(hhtfWt1) && Number.isFinite(hhtfWt2) && hhtfWt1 > hhtfWt2,
        rawTsi: r2(curCtf.rawTsi),
        scaledTsi: r2(curCtf.scaledTsi),
        scaledTsiSig: r2(curCtf.scaledTsiSig),
        scaledTsiSig2: r2(curCtf.scaledTsiSig2),
        htfScaledTsi: r2(htfScaledTsi),
        htfScaledTsiSig: r2(htfScaledTsiSig),
        htfTsiSpread: r2(htfTsiSpread),
        htfTsiSpreadWidening,
        htfTsiBull,
        htfTsiBear,
        htf1TsiCrossUp,
        htf1TsiCrossDn,
        htfOverlayTsiBg: r2(overlayNow),
        extraTsi5m: cur5m && Number.isFinite(cur5m.scaledTsi) ? r2(cur5m.scaledTsi) : null,
        extraTsiSig5m: cur5m && Number.isFinite(cur5m.scaledTsiSig) ? r2(cur5m.scaledTsiSig) : null,
        extraTsi15m: cur15m && Number.isFinite(cur15m.scaledTsi) ? r2(cur15m.scaledTsi) : null,
        extraTsiSig15m: cur15m && Number.isFinite(cur15m.scaledTsiSig) ? r2(cur15m.scaledTsiSig) : null,
        allowBull,
        allowBear,
        signals,
        isTb,
        isTs,
        isSyncBull,
        isSyncBear,
        isB2,
        isB3,
        isS2,
        isS3,
        isHUp,
        isHDn,
        isPoiBull,
        isPoiBear,
        isPxt,
        isBb,
        isSs,
      });
    }

    prevCtf = curCtf;
    prevHtf1 = curHtf1;
    prevHhtf = curHhtf;
    prevClose = bar.close;
    prevSyncBullState = syncBullState;
    prevSyncBearState = syncBearState;
    prevBothGreen = bothGreen;
    prevBothRed = bothRed;
    prevHUpCond = hUpCond;
    prevHDnCond = hDnCond;
    prevHtfTsiSpread = htfTsiSpread;
  }

  return results;
}
