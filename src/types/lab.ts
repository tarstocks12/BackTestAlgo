export type WatchlistKey = 'personal' | 'fno' | 'nifty50' | 'nifty500' | 'all';

export type CandleTf = '5m' | '60m' | '1D' | '1W' | '1M';

export type ScanTf = '5m' | '60m' | '1D' | '1W';

export type AuditTf = '1D' | '60m' | '5m';

export type DataProviderId = 'yahoo' | 'upstox_readonly' | 'dhan_readonly';

export type SignalDirection = 'BULL' | 'BEAR';

export type OscRegime = 'BULL' | 'BEAR' | 'NEUTRAL';

export type OscSlope = 'RISING' | 'FALLING' | 'FLAT';

/**
 * 5-Zone Macro Classification for simplified 5x5 heatmaps & pure reversal setups:
 * - DEEP_OS : < -40
 * - OS      : -40 .. -15
 * - NEUTRAL : -15 .. +15
 * - OB      : +15 .. +40
 * - DEEP_OB : > +40
 */
export type OscZone = 'DEEP_OS' | 'OS' | 'NEUTRAL' | 'OB' | 'DEEP_OB';

export type FreshnessBucket = '1-2b' | '3-5b' | '6-12b' | '13b+';

export interface Candle {
  time: number; // Unix seconds
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface DataFeedProviderStatus {
  id: DataProviderId;
  name: string;
  configured: boolean;
  active: boolean;
  isDefault: boolean;
  supportedTfs: CandleTf[];
  envVars: string[];
  maskedTokenHint: string | null;
  tokenSource?: 'env' | 'session' | null;
  note: string;
}

export interface DataFeedStatusPayload {
  activeProvider: DataProviderId;
  deepIntradayEnabled: boolean;
  providers: DataFeedProviderStatus[];
  rateLimitRps: number;
  updatedAt: string;
}

export interface BackfillJobStatus {
  running: boolean;
  jobId: string | null;
  watchlist: WatchlistKey;
  timeframes: CandleTf[];
  provider: DataProviderId;
  totalTasks: number;
  completedTasks: number;
  failedTasks: number;
  candlesStored: number;
  currentSymbol: string | null;
  currentTf: CandleTf | null;
  startedAt: string | null;
  finishedAt: string | null;
  lastError: string | null;
  rateBackoffCount: number;
}

export interface WarehouseCoverageRow {
  tf: CandleTf;
  symbolCount: number;
  candleCount: number;
  earliestTime: number | null;
  latestTime: number | null;
}

export interface WarehouseSummary {
  dbSizeKb: number;
  totalCandles: number;
  totalSymbols: number;
  coverageByTf: WarehouseCoverageRow[];
  watchlistCounts: Record<WatchlistKey, number>;
  allNseLoaded: boolean;
  backfill: BackfillJobStatus;
}

/**
 * Pure Oscillator Regime + Bar-Count Freshness state per bar
 * (Strictly EMA-smoothed WaveTrend 7/18/4 + 100-bar zero-anchored Normalized TSI 13/25/13)
 */
export interface TsiWtBar {
  time: number;
  close: number;
  // CTF WaveTrend
  wt1: number;
  wt2: number;
  wt1AtCross?: number;
  wtRegime: OscRegime;
  ctfWtBars: number;
  ctfWtZone: OscZone;
  // CTF Normalized TSI
  rawTsi: number;
  scaledTsi: number;
  scaledTsiSig: number;
  tsiRegime: OscRegime;
  ctfTsiBars: number;
  ctfTsiZone: OscZone;
  // HTF1 WaveTrend (Zero-Lookahead Causal)
  htfWt1: number;
  htfWt2: number;
  htfWtRegime: OscRegime;
  htfWtBars: number;
  htfWtSlope: OscSlope;
  htfWtZone: OscZone;
  // HTF1 Normalized TSI (Zero-Lookahead Causal)
  htfTsi: number;
  htfTsiSig: number;
  htfTsiRegime: OscRegime;
  htfTsiBars: number;
  htfTsiSlope: OscSlope;
  htfTsiZone: OscZone;
}

export interface BacktestConfig {
  watchlist: WatchlistKey;
  timeframe: ScanTf;
  lookbackDays: number;
  entryMode: 'next_open' | 'signal_close';
  costBps: number;
  maxSymbols?: number;
}

export interface SetupSymbolSample {
  symbol: string;
  time: number;
  timeIst: string;
  ctfWt1: number;
  ctfWtBars: number;
  ctfTsi: number;
  ctfTsiBars: number;
  htfWt1: number;
  htfWtBars: number;
  htfTsi: number;
  htfTsiBars: number;
  netPct: number;
}

export interface SetupBlueprint {
  id: string;
  rank: number;
  score: number; // 0-100 composite Setup Score
  direction: SignalDirection;
  timeframe: ScanTf;
  watchlist: WatchlistKey;
  // Pure Oscillator Profile
  ctfWtZone: OscZone;
  ctfWtFreshness: FreshnessBucket;
  ctfTsiZone: OscZone;
  ctfTsiRegime: OscRegime;
  ctfTsiFreshness: FreshnessBucket;
  htfWtZone: OscZone;
  htfWtRegime: OscRegime;
  htfWtFreshness: FreshnessBucket;
  htfTsiZone: OscZone;
  htfTsiRegime: OscRegime;
  htfTsiFreshness: FreshnessBucket;
  // Averages at entry for clean display
  avgCtfWt: number;
  avgCtfWtBars: number;
  avgCtfTsi: number;
  avgHtfWt: number;
  avgHtfWtBars: number;
  avgHtfTsi: number;
  avgHtfTsiBars: number;
  // Sample & Walk-Forward Metrics
  totalSamples: number;
  isSamples: number;
  oosSamples: number;
  meetsMinSamples: boolean; // N >= 20
  oosWinRate: number;
  oosProfitFactor: number;
  oosExpectancyR: number;
  oosAvgMovePct: number;
  oosAvgMfePct: number;
  oosAvgMaePct: number;
  isWinRate: number;
  avgRet6Pct: number;
  avgRet12Pct: number;
  avgRet24Pct: number;
  htfPositionCorr: number;
  // Recent / representative symbols matching this setup
  sampleSymbols: SetupSymbolSample[];
}

export interface BacktestTrade {
  id: string;
  symbol: string;
  timeframe: ScanTf;
  direction: SignalDirection;
  setupId: string;
  setupScore: number;
  split: 'IS' | 'OOS';
  signalTime: number;
  signalTimeIst: string;
  entryTime: number;
  entryPrice: number;
  exitTime: number;
  exitPrice: number;
  netPct: number;
  rMultiple: number;
  mfePct: number;
  maePct: number;
  ret6Pct: number;
  ret12Pct: number;
  ret24Pct: number;
  // Pure oscillator coordinates & bar freshness
  ctfWt1: number;
  ctfWt2: number;
  ctfWtRegime: OscRegime;
  ctfWtBars: number;
  ctfWtZone: OscZone;
  ctfTsi: number;
  ctfTsiRegime: OscRegime;
  ctfTsiBars: number;
  ctfTsiZone: OscZone;
  htfWt1: number;
  htfWtRegime: OscRegime;
  htfWtBars: number;
  htfWtZone: OscZone;
  htfTsi: number;
  htfTsiRegime: OscRegime;
  htfTsiBars: number;
  htfTsiZone: OscZone;
}

export interface HeatmapCell {
  htfWtZone: OscZone;
  htfTsiZone: OscZone;
  direction: SignalDirection;
  samples: number;
  lowConfidence: boolean; // n < 15
  winRate: number;
  avgMovePct: number;
  avgMfePct: number;
  profitFactor: number;
}

export interface EquityPoint {
  index: number;
  time: number;
  timeIst: string;
  equityPct: number;
  oosEquityPct: number | null;
  split: 'IS' | 'OOS';
}

export interface BacktestProgress {
  running: boolean;
  runId: string | null;
  watchlist: WatchlistKey;
  timeframe: ScanTf;
  totalSymbols: number;
  processedSymbols: number;
  currentSymbol: string | null;
  tradesFound: number;
  stage: 'idle' | 'fetching_candles' | 'simulating' | 'ranking' | 'completed' | 'error';
  message: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface BacktestRunResult {
  runId: string;
  config: BacktestConfig;
  createdAt: string;
  providerUsed: DataProviderId;
  symbolsEvaluated: number;
  totalBarsScanned: number;
  totalQualifiedTrades: number;
  isSplitCutoffTime: number;
  isSplitCutoffIst: string;
  summary: {
    overallWinRate: number;
    overallProfitFactor: number;
    overallExpectancyR: number;
    bullWinRate: number;
    bearWinRate: number;
    oosWinRate: number;
    oosProfitFactor: number;
    oosAvgMovePct: number;
    htfTsiWtCorrelation: number;
    minSampleThreshold: number;
    rulesTested?: number;
    provenRulesCount?: number;
    bestBullRuleWinRate?: number;
    bestBearRuleWinRate?: number;
  };
  top20Bull: SetupBlueprint[];
  top20Bear: SetupBlueprint[];
  liveTop20Bull?: LiveReversalAlert[];
  liveTop20Bear?: LiveReversalAlert[];
  liveScannedAt?: string;
  liveExhaustionBlockedCount?: number;
  heatmapBull: HeatmapCell[];
  heatmapBear: HeatmapCell[];
  equityCurve: EquityPoint[];
  trades: BacktestTrade[];
}

export type HtfSetupType = 'PULLBACK' | 'EARLY_TURN_1H' | 'INFLECTION';

export type HtfSetupFilter = 'ALL' | HtfSetupType;

export type LiveAlertSource = 'explorer' | 'htf' | 'laya';

export interface MtfTfSlot {
  tf: CandleTf;
  wt1: number;
  wt2: number;
  wtRegime: OscRegime;
  wtBars: number;
  tsi: number;
  tsiSig: number;
  tsiRegime: OscRegime;
  tsiBars: number;
  tsiSpreadNarrowing: boolean;
  available: boolean;
}

export interface HtfBacktestConfig {
  watchlist: WatchlistKey;
  timeframe: ScanTf;
  setupFilter: HtfSetupFilter;
  lookbackDays: number;
  entryMode: 'next_open' | 'signal_close';
  costBps: number;
  maxSymbols?: number;
}

export interface HtfSetupBlueprint {
  id: string;
  rank: number;
  score: number; // 0-100: 60% Empirical + 40% Cascading MTF
  empiricalScore: number; // 0-100
  mtfScore: number; // 0-100
  direction: SignalDirection;
  setupType: HtfSetupType;
  timeframe: ScanTf;
  watchlist: WatchlistKey;
  // Pure Oscillator Profile
  ctfWtZone: OscZone;
  ctfWtFreshness: FreshnessBucket;
  ctfTsiZone: OscZone;
  ctfTsiRegime: OscRegime;
  ctfTsiFreshness: FreshnessBucket;
  htfWtZone: OscZone;
  htfWtRegime: OscRegime;
  htfWtFreshness: FreshnessBucket;
  htfTsiZone: OscZone;
  htfTsiRegime: OscRegime;
  htfTsiFreshness: FreshnessBucket;
  // Averages at entry
  avgCtfWt: number;
  avgCtfWtBars: number;
  avgCtfTsi: number;
  avgHtfWt: number;
  avgHtfWtBars: number;
  avgHtfTsi: number;
  avgHtfTsiBars: number;
  // Representative MTF Stack (latest/top matching bar)
  mtfStack: MtfTfSlot[];
  // Sample & Walk-Forward Metrics
  totalSamples: number;
  isSamples: number;
  oosSamples: number;
  meetsMinSamples: boolean; // N >= 20
  oosWinRate: number;
  oosProfitFactor: number;
  oosExpectancyR: number;
  oosAvgMovePct: number;
  oosAvgMfePct: number;
  oosAvgMaePct: number;
  isWinRate: number;
  avgRet6Pct: number;
  avgRet12Pct: number;
  avgRet24Pct: number;
  sampleSymbols: SetupSymbolSample[];
}

export interface HtfBacktestTrade extends BacktestTrade {
  setupType: HtfSetupType;
  mtfScore: number;
  empiricalScore: number;
  mtfStack: MtfTfSlot[];
}

export interface HtfBacktestProgress {
  running: boolean;
  runId: string | null;
  watchlist: WatchlistKey;
  timeframe: ScanTf;
  setupFilter: HtfSetupFilter;
  totalSymbols: number;
  processedSymbols: number;
  currentSymbol: string | null;
  tradesFound: number;
  stage: 'idle' | 'fetching_candles' | 'simulating' | 'ranking' | 'completed' | 'error';
  message: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface HtfBacktestRunResult {
  runId: string;
  config: HtfBacktestConfig;
  createdAt: string;
  providerUsed: DataProviderId;
  symbolsEvaluated: number;
  totalBarsScanned: number;
  totalQualifiedTrades: number;
  pullbackTradesCount: number;
  earlyTurnTradesCount: number;
  inflectionTradesCount: number;
  exhaustionBlockedCount: number;
  isSplitCutoffTime: number;
  isSplitCutoffIst: string;
  summary: {
    totalSetupsTested: number;
    bestBullWinRate: number;
    bestBearWinRate: number;
    avgReversalMovePct: number;
    oosWinRate: number;
    oosProfitFactor: number;
    avgMtfScore: number;
    pullbackWinRate: number;
    earlyTurnWinRate: number;
    inflectionWinRate: number;
    rulesTested?: number;
    provenRulesCount?: number;
  };
  top20Bull: HtfSetupBlueprint[];
  top20Bear: HtfSetupBlueprint[];
  liveTop20Bull?: LiveReversalAlert[];
  liveTop20Bear?: LiveReversalAlert[];
  liveScannedAt?: string;
  liveExhaustionBlockedCount?: number;
  heatmapBull: HeatmapCell[];
  heatmapBear: HeatmapCell[];
  equityCurve: EquityPoint[];
  trades: HtfBacktestTrade[];
}

export interface LayaCalibrationSummary {
  watchlist: WatchlistKey;
  timeframe: ScanTf;
  temperature: number;
  conformalQuantile: number;
  ece: number;
  brierScore: number;
  autoPrecisionPct: number;
  fitSamples: number;
  valSamples: number;
  calibratedAt: string;
}

export interface LiveReversalAlert {
  id: string;
  source?: LiveAlertSource;
  setupType?: HtfSetupType;
  mtfScore?: number;
  empiricalScore?: number;
  mtfStack?: MtfTfSlot[];
  symbol: string;
  timeframe: ScanTf;
  direction: SignalDirection;
  setupRank: number;
  setupScore: number; // 0-100
  setupId: string;
  triggerTime: number;
  triggerTimeIst: string;
  ltp: number;
  // Pure Oscillator Levels & Bar Freshness
  ctfWt1: number;
  ctfWt2: number;
  ctfWtRegime: OscRegime;
  ctfWtBars: number;
  ctfWtZone: OscZone;
  ctfTsi: number;
  ctfTsiSig: number;
  ctfTsiRegime: OscRegime;
  ctfTsiBars: number;
  ctfTsiZone: OscZone;
  htfWt1: number;
  htfWt2: number;
  htfWtRegime: OscRegime;
  htfWtBars: number;
  htfWtSlope: OscSlope;
  htfWtZone: OscZone;
  htfTsi: number;
  htfTsiSig: number;
  htfTsiRegime: OscRegime;
  htfTsiBars: number;
  htfTsiSlope: OscSlope;
  htfTsiZone: OscZone;
  // Laya Intel System-1 Calibrated Decision Telemetry (present when source === 'laya')
  layaConfidence?: number; // calibrated answer_confidence = max(p) in [0, 1]
  layaFollowThrough?: number; // 0-100 calibrated directional follow-through probability
  layaTrapRisk?: number; // 0-100 calibrated trap / exhaustion risk
  layaRoute?: 'auto' | 'review';
  layaPredictionSetSize?: number;
  layaRegimeLabel?: string;
  // Upstox-Only Exchange Volume / Live VWAP & ATR(14) Risk Levels (undefined in Yahoo mode)
  volRatio?: number;
  vwap?: number;
  vwapDistAtr?: number;
  atr14?: number;
  stopLoss?: number;
  targetPrice?: number;
  riskReward?: number;
  // Matched Rule Summary & Out-of-Sample Proof
  matchedRuleSummary?: string;
  proof: {
    oosWinRate: number;
    oosProfitFactor: number;
    oosAvgMovePct: number;
    oosAvgMfePct: number;
    oosAvgMaePct: number;
    totalSamples: number;
    oosSamples?: number;
    meetsMinSamples: boolean;
  };
}

export interface LiveAlertsPayload {
  source: LiveAlertSource;
  watchlist: WatchlistKey;
  timeframes: ScanTf[];
  setupFilter?: HtfSetupFilter;
  providerUsed: DataProviderId;
  updatedAt: string;
  scannedSymbols: number;
  totalSymbols: number;
  blueprintSourceRunId: string | null;
  hasProvenBlueprints?: boolean;
  provenRuleCount?: number;
  exhaustionBlockedCount?: number;
  abstainedCount?: number;
  // Upstox-only telemetry & fallback notice (undefined in Yahoo mode)
  fallbackNotice?: string;
  batchQuoteMs?: number;
  batchQuoteCount?: number;
  layaCalibration?: LayaCalibrationSummary | null;
  bullAlerts: LiveReversalAlert[];
  bearAlerts: LiveReversalAlert[];
}

export interface LiveAuditPickRecord {
  rank: number;
  symbol: string;
  prediction: SignalDirection;
  signalScore: number;
  mtfScore?: number;
  setupTier?: HtfSetupType | 'ALIGNED';
  strictTrigger: boolean;
  layaConfidence?: number;
  layaFollowThrough?: number;
  layaTrapRisk?: number;
  layaRoute?: 'auto' | 'review';
  layaPredictionSetSize?: number;
  layaRegimeLabel?: string;
  ctfWt1: number;
  ctfWtBars: number;
  ctfTsi: number;
  htfWt1: number;
  htfTsi: number;
  entryClose: number;
  outcomeClose: number;
  pnlPercent: number; // Actual raw stock % move on outcome session
  directionalPnl: number; // +pnlPercent for BULL, -pnlPercent for BEAR
  actualOutcome: boolean; // True when actual move matched predicted direction
}

export interface LiveAuditDayEntry {
  date: string; // Outcome session YYYY-MM-DD (IST)
  signalDate: string; // Prior EOD signal session YYYY-MM-DD (IST)
  source: LiveAlertSource;
  bullishPicks: LiveAuditPickRecord[];
  bearishPicks: LiveAuditPickRecord[];
}

export interface LiveAlertsAuditPayload {
  source: LiveAlertSource;
  watchlist: WatchlistKey;
  setupFilter?: HtfSetupFilter;
  auditTf?: AuditTf;
  providerUsed?: DataProviderId;
  updatedAt: string;
  symbolsAudited: number;
  daysAudited: number;
  provenRuleCount: number;
  abstainedCount?: number;
  entries: LiveAuditDayEntry[];
}

export interface ChartModalPayload {
  symbol: string;
  timeframe: ScanTf;
  htf1: CandleTf;
  providerUsed: DataProviderId;
  candles: Candle[];
  indicatorBars: TsiWtBar[];
  upstoxRiskLevels?: {
    atr14: number;
    stopLossBull: number;
    targetBull: number;
    stopLossBear: number;
    targetBear: number;
    riskReward: number;
    volRatio: number | null;
    vwapDistAtr: number | null;
  } | null;
  tradeOverlay?: {
    direction: SignalDirection;
    entryTime: number;
    entryPrice: number;
    exitTime: number;
    exitPrice: number;
    netPct: number;
    score?: number;
    atr14?: number;
    stopLoss?: number;
    targetPrice?: number;
    riskReward?: number;
    volRatio?: number;
    vwapDistAtr?: number;
  } | null;
}
