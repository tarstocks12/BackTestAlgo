export type ScreenerCategoryId =
  | 'all'
  | 'high_52w'
  | 'ath'
  | 'volume_shockers'
  | 'golden_cross'
  | 'death_cross'
  | 'rsi_oversold'
  | 'rsi_overbought'
  | 'macd_bullish'
  | 'bollinger_squeeze'
  | 'dma200_bounce'
  | 'intraday_movers'
  | 'swing_picks'
  | 'penny_fundamentals'
  | 'multibagger';

export type UniverseFilter = 'all' | 'personal' | 'fno' | 'nifty50' | 'nifty500';

export type XtsiTimeframe = '5m' | '1H' | '1D';

export type XtsiHtf = '1H' | '1D' | '1W';

export type XtsiFilterOption =
  | 'All'
  | 'Regime: Bull'
  | 'Regime: Bear'
  | 'Bull & OSC < -25'
  | 'Bull & OSC < -40'
  | 'Bull & OSC < 0'
  | 'Bear & OSC > 0'
  | 'Bull & OSC > 0 (P2)'
  | 'Bear & OSC < 0 (P2)';

export type LayaAction = 'STRONG LONG' | 'LONG' | 'STRONG SHORT' | 'SHORT' | 'ABSTAIN';

export type LayaRegime =
  | 'Trend Continuation'
  | 'Pullback Entry'
  | 'Reversal Turn'
  | 'Chop / Abstain';

export type LayaConviction = 'Institutional' | 'High' | 'Moderate' | 'Low';

export interface LayaXtsiDecision {
  action: LayaAction;
  direction: 'BULL' | 'BEAR' | 'NEUTRAL';
  regime: LayaRegime;
  conviction: LayaConviction;
  abstained: boolean;
  followThroughProb: number; // 0-100 calibrated %
  trapRisk: number; // 0-100 calibrated %
  confidence: number; // 0-100 calibrated choice probability %
  alignedTfs: number; // 0-3
  reason: string;
}

export type LayaSectorAction = 'OVERWEIGHT' | 'ACCUMULATE' | 'UNDERWEIGHT' | 'AVOID' | 'ABSTAIN';

export interface LayaSectorDecision {
  action: LayaSectorAction;
  regime: LayaRegime;
  conviction: LayaConviction;
  abstained: boolean;
  followThroughProb: number; // 0-100 calibrated %
  trapRisk: number; // 0-100 calibrated %
  reason: string;
}

export interface XtsiTimeframeSignal {
  ctf: XtsiTimeframe;
  htf: XtsiHtf;
  regime: 'BULL' | 'BEAR' | 'NEUTRAL';
  isBull: boolean;
  isBear: boolean;
  freshCross: boolean;
  ctfBarsSinceCross: number;
  htfBarsSinceCross: number;
  crossTimestamp: number;
  crossDateIst?: string;
  scaledTsi: number;
  scaledTsiSig: number;
  rawTsi: number;
  rawTsiSig: number;
  ctfWt1: number;
  ctfWt2: number;
  isTb: boolean;
  isTs: boolean;
  isPxt: boolean;
  unavailable?: boolean;
}

export interface XtsiSymbolRow {
  symbol: string;
  tvSymbol?: string;
  name: string;
  sector: string;
  ltp: number;
  perChange: number;
  isPersonal: boolean;
  isFnO: boolean;
  isNifty50: boolean;
  isNifty500: boolean;
  tsiStrength: number;
  tsiStrengthLabel: 'STRONG BULL' | 'BULL' | 'NEUTRAL' | 'BEAR' | 'STRONG BEAR';
  hasFreshXtsi: boolean;
  minCtfBars: number;
  laya: LayaXtsiDecision;
  timeframes: Record<XtsiTimeframe, XtsiTimeframeSignal>;
}

export interface XtsiDashboardPayload {
  watchlist: UniverseFilter;
  updatedAt: string;
  totalSymbols: number;
  scannedCount: number;
  scanning: boolean;
  allNseLoaded?: boolean;
  watchlistCounts?: Record<UniverseFilter, number>;
  rows: XtsiSymbolRow[];
}

export interface WaveTrendTimeframeSignal {
  ctf: XtsiTimeframe;
  htf: XtsiHtf;
  regime: 'BULL' | 'BEAR' | 'NEUTRAL';
  isBull: boolean;
  isBear: boolean;
  freshCross: boolean;
  ctfBarsSinceCross: number;
  htfBarsSinceCross: number;
  crossTimestamp: number;
  crossDateIst?: string;
  wt1: number; // HTF WT1 (primary oscillator)
  wt2: number; // HTF WT2 (signal line)
  ctfWt1: number; // CTF WT1
  ctfWt2: number; // CTF WT2
  hhtfBull: boolean; // Higher-Higher TF WT1 > WT2
  htfActiveState: 'H2XB' | '$HB' | 'HB' | 'H2XS' | '$HS' | 'HS' | 'NONE';
  isSyncBull: boolean;
  isSyncBear: boolean;
  isHUp: boolean;
  isHDn: boolean;
  isTb: boolean;
  isTs: boolean;
  consecutiveUp?: number;
  consecutiveDown?: number;
  unavailable?: boolean;
}

export interface WaveTrendSymbolRow {
  symbol: string;
  tvSymbol?: string;
  name: string;
  sector: string;
  ltp: number;
  perChange: number;
  isPersonal: boolean;
  isFnO: boolean;
  isNifty50: boolean;
  isNifty500: boolean;
  wtStrength: number;
  wtStrengthLabel: 'STRONG BULL' | 'BULL' | 'NEUTRAL' | 'BEAR' | 'STRONG BEAR';
  hasFreshWt: boolean;
  minCtfBars: number;
  laya: LayaXtsiDecision;
  timeframes: Record<XtsiTimeframe, WaveTrendTimeframeSignal>;
  ctfWtStrength?: number;
  ctfWtStrengthLabel?: 'STRONG BULL' | 'BULL' | 'NEUTRAL' | 'BEAR' | 'STRONG BEAR';
  ctfHasFreshWt?: boolean;
  ctfMinBars?: number;
  ctfLaya?: LayaXtsiDecision;
  ctfTimeframes?: Record<XtsiTimeframe, WaveTrendTimeframeSignal>;
}

export interface WaveTrendDashboardPayload {
  watchlist: UniverseFilter;
  updatedAt: string;
  totalSymbols: number;
  scannedCount: number;
  scanning: boolean;
  allNseLoaded?: boolean;
  watchlistCounts?: Record<UniverseFilter, number>;
  rows: WaveTrendSymbolRow[];
}

export type CapTier = 'Large Cap' | 'Mid Cap' | 'Small Cap';

export interface ScreenerTag {
  id: Exclude<ScreenerCategoryId, 'all'>;
  label: string;
  shortLabel: string;
  tone: 'bullish' | 'bearish' | 'momentum' | 'value' | 'neutral';
  group: 'technical' | 'thematic';
}

export interface FundamentalMetrics {
  pe: number;
  pb: number;
  roe: number; // %
  debtToEquity: number;
  revenueGrowth3Y: number; // % CAGR
  profitMargin: number; // %
  divYield: number; // %
  marketCapCr: number;
}

export interface SectorBenchmark {
  sector: string;
  nseIndexName: string;
  pe: number;
  pb: number;
  roe: number;
  debtToEquity: number;
  revenueGrowth3Y: number;
  profitMargin: number;
  divYield: number;
}

export interface TechnicalIndicators {
  sma20: number;
  sma50: number;
  sma200: number;
  rsi14: number;
  prevRsi14: number;
  macd: number;
  macdSignal: number;
  macdHistogram: number;
  prevMacdHistogram: number;
  bbUpper: number;
  bbMiddle: number;
  bbLower: number;
  bbBandwidthPct: number;
  bbSqueezeRank: number; // 0-100 (lower = tighter squeeze)
  avgVolume10d: number;
  avgVolume30d: number;
  volumeRatio10d: number;
  volumeRatio30d: number;
  intradayRangePct: number;
  from52wHighPct: number;
  from52wLowPct: number;
  isAboveSma50: boolean;
  isAboveSma200: boolean;
  sma50Vs200Pct: number;
}

export interface StrengthPillar {
  key: 'trend' | 'momentum' | 'breakout' | 'volume' | 'sector' | 'fundamentals';
  label: string;
  weight: number; // percentage, sums to 100
  score: number; // 0-100
  weightedContribution: number;
  summary: string;
}

export interface StrengthBreakdown {
  overall: number; // 0-100
  rating: 'Strong Bullish' | 'Bullish' | 'Neutral' | 'Bearish' | 'Strong Bearish';
  pillars: StrengthPillar[];
}

export interface OhlcPoint {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface StockRecord {
  symbol: string;
  name: string;
  sector: string;
  capTier: CapTier;
  isFnO: boolean;
  isPersonal?: boolean;
  isNifty50: boolean;
  isNifty500: boolean;
  ltp: number;
  open: number;
  high: number;
  low: number;
  prevClose: number;
  change: number;
  perChange: number;
  perChange30d: number;
  volume: number;
  turnoverCr: number;
  fiftyTwoWeekHigh: number;
  fiftyTwoWeekLow: number;
  multiYearHigh: number;
  latestTimestamp: string;
  technicals: TechnicalIndicators;
  fundamentals: FundamentalMetrics;
  benchmark: SectorBenchmark;
  signals: ScreenerTag[];
  strength: StrengthBreakdown;
  laya?: LayaXtsiDecision;
  sparkline: number[];
  history?: OhlcPoint[];
  sectorReturn1D: number;
  sectorReturn1M: number;
  corporateAction?: string;
}

export interface IndexQuote {
  indexName: string;
  group: string;
  last: number;
  previousClose: number;
  change: number;
  percChange: number;
  open: number;
  high: number;
  low: number;
  timeVal: string;
}

export interface SectorRotationItem {
  sector: string;
  indexName: string;
  last: number;
  change1D: number;
  return1W: number;
  return1M: number;
  return3M: number;
  relativeStrengthVsNifty: number;
  quadrant: 'Leading' | 'Improving' | 'Weakening' | 'Lagging';
  advancingCount: number;
  decliningCount: number;
  topSymbols: { symbol: string; perChange: number; strength: number }[];
  laya?: LayaSectorDecision;
}

export interface MarketBreadth {
  date: string;
  totalStocks: number;
  advances: number;
  declines: number;
  unchanged: number;
  adRatio: number;
  totalVolume: number;
}

export interface DashboardPayload {
  updatedAt: string;
  nseTimestamp: string;
  enrichmentComplete: boolean;
  enrichedCount: number;
  totalUniverse: number;
  allNseIncluded?: boolean;
  indices: {
    nifty50: IndexQuote | null;
    niftyBank: IndexQuote | null;
    nifty500: IndexQuote | null;
    niftyMidcap: IndexQuote | null;
    indiaVix: IndexQuote | null;
  };
  breadth: MarketBreadth | null;
  topBullish: StockRecord[];
  topBearish: StockRecord[];
  stocks: StockRecord[];
  sectors: SectorRotationItem[];
  categoryCounts: Record<ScreenerCategoryId, number>;
}

// =========================================================================
// LAYA INTEL DASHBOARD (Cross-Dashboard Strength + 30-Day Audit + Streaks)
// =========================================================================

export type LayaTradingSegment = 'intraday' | 'swing' | 'next_day';

export type LayaSetupMode = 'reversal' | 'trend';

export type LayaBiasFilter = 'all' | 'top20_bull' | 'top20_bear';

export type LayaSetupRegimeKey =
  | 'climax_reversal'
  | 'pullback_continuation'
  | 'trend_continuation'
  | 'chop_avoid';

export interface LayaDashboardScoreBreakdown {
  strength: number; // 0-100 from Strength & Movers
  xtsi: number; // 0-100 from X TSI Scanner
  wavetrend: number; // 0-100 from WaveTrend Scanner
  screener: number; // 0-100 from Technical & Thematic Screener
  sector: number; // 0-100 from Sector Rotation
}

export interface LayaSegmentScores {
  reversalBull: number; // 0-100
  reversalBear: number; // 0-100
  trendBull: number; // 0-100
  trendBear: number; // 0-100
}

export interface LayaIntelDecisionOutput {
  setupRegime: LayaSetupRegimeKey;
  setupRegimeLabel: string;
  action: LayaAction;
  direction: 'BULL' | 'BEAR' | 'NEUTRAL';
  conviction: LayaConviction;
  followThroughProb: number; // 0-100 calibrated via T_noul
  trapRisk: number; // 0-100 calibrated via T_noul
  choiceConfidence: number; // 0-100 calibrated via T_choice
  abstained: boolean;
  tournamentRank?: number; // 1..20 finalist rank from Laya 2-Round Tournament
  tournamentQualified?: boolean;
  reason: string;
}

export interface LayaIntelSymbolRow {
  symbol: string;
  tvSymbol?: string;
  name: string;
  sector: string;
  ltp: number;
  perChange: number;
  perChange30d: number;
  volumeRatio10d: number;
  rsi14: number;
  isPersonal: boolean;
  isFnO: boolean;
  isNifty50: boolean;
  isNifty500: boolean;
  cumulativeStrength: number; // 0-100 cumulative across all dashboards
  cumulativeLabel: 'STRONG BULL' | 'BULL' | 'NEUTRAL' | 'BEAR' | 'STRONG BEAR';
  dashboards: LayaDashboardScoreBreakdown;
  xtsiRegime5m: 'BULL' | 'BEAR' | 'NEUTRAL';
  xtsiRegime1H: 'BULL' | 'BEAR' | 'NEUTRAL';
  xtsiRegime1D: 'BULL' | 'BEAR' | 'NEUTRAL';
  wtRegime5m: 'BULL' | 'BEAR' | 'NEUTRAL';
  wtRegime1H: 'BULL' | 'BEAR' | 'NEUTRAL';
  wtRegime1D: 'BULL' | 'BEAR' | 'NEUTRAL';
  xtsiOsc1H: number;
  wtOsc1H: number;
  hasFreshBreakout: boolean;
  sectorQuadrant: 'Leading' | 'Improving' | 'Weakening' | 'Lagging' | 'Neutral';
  activeSignals: string[];
  segments: Record<LayaTradingSegment, LayaSegmentScores>;
  laya: Record<LayaTradingSegment, Record<LayaSetupMode, LayaIntelDecisionOutput>>;
}

export interface LayaLearnedWeights {
  strength: number;
  xtsi: number;
  wavetrend: number;
  screener: number;
  sector: number;
}

export interface LayaCalibrationMetrics {
  tempChoice: number;
  tempScore: number;
  tempNoul: number;
  brierScore: number;
  logLoss: number;
  ece: number;
  sampleCount: number;
  winRateReversalPct: number;
  winRateTrendPct: number;
  avgDirectionalReturnPct: number;
  learnedWeights: LayaLearnedWeights;
}

export interface LayaAuditPickRecord {
  rank: number;
  symbol: string;
  tvSymbol?: string;
  prediction: 'BULL' | 'BEAR';
  actualOutcome: boolean;
  pnlPercent: number;
  signalScore: number;
  indicators: {
    strengthFired: boolean;
    xtsiFired: boolean;
    wtFired: boolean;
    technicalFired: boolean;
    htfFired: boolean;
  };
}

export interface LayaAuditDayEntry {
  date: string; // Outcome date YYYY-MM-DD
  signalDate: string; // Signal date YYYY-MM-DD
  type: 'Reversal' | 'Trend';
  isGenuineWalkForward: boolean;
  bullishPicks: LayaAuditPickRecord[];
  bearishPicks: LayaAuditPickRecord[];
}

export interface LayaIntelPayload {
  watchlist: UniverseFilter;
  updatedAt: string;
  totalSymbols: number;
  scannedCount: number;
  scanning: boolean;
  allNseLoaded: boolean;
  watchlistCounts: Record<UniverseFilter, number>;
  calibration: LayaCalibrationMetrics;
  rows: LayaIntelSymbolRow[];
}

export interface LayaAuditPayload {
  watchlist: UniverseFilter;
  updatedAt: string;
  syncing: boolean;
  daysTracked: number;
  calibration: LayaCalibrationMetrics;
  entries: LayaAuditDayEntry[];
}

