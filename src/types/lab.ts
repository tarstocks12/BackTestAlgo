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

export type LiveAlertSource = 'intraday' | 'explorer' | 'htf' | 'laya';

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
  // Upstox-Only On-Demand Option Chain OI Profile (undefined in Yahoo mode)
  oiProfile?: OiProfileSummary;
  // Intraday Backtest & 30-Day Top-20 Mover Telemetry
  spreadVelocity?: 'EXPANDING' | 'NARROWING' | 'FLAT';
  wtTsiSyncGap?: number;
  sessionBucket?: 'OPENING' | 'MIDDAY' | 'AFTERNOON';
  top20HitRate?: number;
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

export interface LiveAlertScanProgress {
  processed: number;
  total: number;
  currentSymbol?: string | null;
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
  // Non-blocking stale-while-revalidate scan state metadata
  scanning?: boolean;
  scanProgress?: LiveAlertScanProgress | null;
  isStaleSnapshot?: boolean;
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
  spreadVelocity?: 'EXPANDING' | 'NARROWING' | 'FLAT';
  wtTsiSyncGap?: number;
  sessionBucket?: 'OPENING' | 'MIDDAY' | 'AFTERNOON';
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

// =========================================================================
// SWING TRADES ENGINE TYPES (MULTI-DAY PULLBACK & REVERSAL SETUPS)
// =========================================================================

export type SwingTf = '60m' | '1D' | '1W';

export type SwingSetupType = 'PULLBACK' | 'REVERSAL';

export type SwingSetupFilter = 'ALL' | SwingSetupType;

export interface SwingAlert {
  id: string;
  symbol: string;
  timeframe: SwingTf;
  direction: SignalDirection;
  setupType: SwingSetupType;
  setupRank: number;
  swingScore: number; // 0-100 composite swing conviction score
  mtfScore: number; // 0-100 macro-to-entry MTF alignment score
  ltp: number;
  // Exact Recommendation Date Tracking
  recTime: number; // Unix seconds of crossover/trigger bar
  recDateIst: string; // e.g., "08 Dec 2026"
  recDateKey: string; // YYYY-MM-DD (IST)
  daysSinceTrigger: number; // 1 = Fresh (today/latest bar), 2..4 = active swing window
  recAgeLabel: string; // "Day 1 · Fresh" | "Day 2" | "Day 3" | "Day 4"
  recPrice?: number; // Reference price at recommendation trigger bar
  changeSinceRecPct?: number; // Percentage price change from recPrice to current LTP (+/-)
  // Pure EMA WaveTrend (7,18,4) & Normalized TSI (13,25,13)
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
  mtfStack: MtfTfSlot[];
  // Swing Accuracy Parameters
  sma50?: number;
  sma200?: number;
  aboveSma50?: boolean;
  aboveSma200?: boolean;
  smaStructureLabel: string; // e.g. "Above 50 & 200-SMA", "Above 200-SMA", "Below 200-SMA"
  volRatio?: number; // latestVol / SMA20(vol)
  rs20dPct?: number; // stock 20d % - NIFTY 50 20d %
  // Swing ATR(14) Risk Levels (1.5x ATR Stop, 3.0x ATR Target = 2.0R)
  atr14?: number;
  stopLoss?: number;
  targetPrice?: number;
  riskReward?: number;
  // Upstox-Only On-Demand Option Chain OI Profile (undefined in Yahoo mode)
  oiProfile?: OiProfileSummary;
  setupSummary: string;
}

export interface SwingAlertsPayload {
  watchlist: WatchlistKey;
  timeframes: SwingTf[];
  setupType: SwingSetupFilter;
  providerUsed: DataProviderId;
  updatedAt: string;
  scannedSymbols: number;
  totalSymbols: number;
  exhaustionBlockedCount: number;
  pullbackCount: number;
  reversalCount: number;
  nifty20dPct?: number | null;
  fallbackNotice?: string;
  batchQuoteMs?: number;
  batchQuoteCount?: number;
  scanning?: boolean;
  scanProgress?: LiveAlertScanProgress | null;
  isStaleSnapshot?: boolean;
  bullAlerts: SwingAlert[];
  bearAlerts: SwingAlert[];
}

export interface SwingAuditPickRecord extends LiveAuditPickRecord {
  swingSetupType: SwingSetupType;
  recDateKey: string;
  aboveSma200?: boolean;
  volRatio?: number;
  rs20dPct?: number;
  // 3-Day Swing Follow-Through Grading (D[t+2] when available)
  outcome3dClose?: number;
  pnl3dPercent?: number;
  directional3dPnl?: number;
  actual3dOutcome?: boolean;
}

export interface SwingAuditDayEntry {
  date: string; // Outcome session YYYY-MM-DD (IST)
  signalDate: string; // Prior EOD signal session YYYY-MM-DD (IST)
  source: LiveAlertSource; // kept as 'htf' for compatibility with LiveAuditDayEntry consumers
  bullishPicks: SwingAuditPickRecord[];
  bearishPicks: SwingAuditPickRecord[];
}

export interface SwingAlertsAuditPayload {
  watchlist: WatchlistKey;
  setupType: SwingSetupFilter;
  providerUsed: DataProviderId;
  updatedAt: string;
  symbolsAudited: number;
  daysAudited: number;
  // 3-Day Swing Follow-Through Aggregate KPIs
  followThrough3dTotal: number;
  followThrough3dWins: number;
  followThrough3dWinRate: number;
  followThrough3dAvgDirPnl: number;
  pullbackWinRate: number;
  reversalWinRate: number;
  entries: SwingAuditDayEntry[];
}

// =========================================================================
// UPSTOX-ONLY ON-DEMAND OPTION CHAIN OI PROFILE
// =========================================================================

export interface OiProfileSummary {
  symbol: string;
  expiryDate: string;
  spot: number;
  supportStrike: number;
  supportOi: number;
  supportOiChange: number;
  supportDistPct: number;
  resistanceStrike: number;
  resistanceOi: number;
  resistanceOiChange: number;
  resistanceDistPct: number;
  maxPainStrike: number;
  pcr: number;
  atmStraddle: number;
  expectedMovePct: number;
  expectedBullTarget: number;
  expectedBearFloor: number;
  atmIv: number | null;
  nearSupport: boolean;
  nearResistance: boolean;
  updatedAt: string;
}

// =========================================================================
// 30-DAY TOP-20 PERFORMERS LEVEL CAPTURE & INTRADAY BACKTEST ENGINE
// =========================================================================

export type IntradayScanTf = '5m' | '60m' | '1D';

export type IntradaySessionWindow = 'ALL' | 'OPENING' | 'MIDDAY' | 'AFTERNOON';

export type IntradayHoldExitMode = '6b' | '12b' | '24b' | 'eod_1520';

export type IntradayCheckpointKey = 'open' | 'launch' | 'close';

export type SpreadVelocity = 'EXPANDING' | 'NARROWING' | 'FLAT';

export interface OscCheckpointSnapshot {
  time: number;
  timeIst: string;
  price: number;
  sessionWindow: Exclude<IntradaySessionWindow, 'ALL'>;
  // CTF WaveTrend (7,18,4)
  wt1: number;
  wt2: number;
  wtRegime: OscRegime;
  wtBars: number;
  wtZone: OscZone;
  // CTF Normalized TSI (13,25,13)
  scaledTsi: number;
  scaledTsiSig: number;
  tsiRegime: OscRegime;
  tsiBars: number;
  tsiZone: OscZone;
  // Causal HTF1 (1H for 5m, 1D for 1H)
  htfWt1: number;
  htfWt2: number;
  htfWtRegime: OscRegime;
  htfWtBars: number;
  htfWtZone: OscZone;
  htfTsi: number;
  htfTsiSig: number;
  htfTsiRegime: OscRegime;
  htfTsiBars: number;
  htfTsiZone: OscZone;
  // Spread Velocity & Sync Telemetry
  wtSpreadVelocity: SpreadVelocity;
  tsiSpreadVelocity: SpreadVelocity;
  wtTsiSyncGap: number; // |wtBars - tsiBars|
}

export interface TfCheckpointBundle {
  open: OscCheckpointSnapshot | null;
  launch: OscCheckpointSnapshot | null;
  close: OscCheckpointSnapshot | null;
}

export interface Top20PerformerCapture {
  rank: number;
  symbol: string;
  date: string; // YYYY-MM-DD (IST)
  direction: SignalDirection;
  dayReturnPct: number; // Close-to-close / intraday % move
  peakMovePct: number; // Directional MFE % from session open/launch
  openPrice: number;
  closePrice: number;
  checkpoints5m: TfCheckpointBundle | null;
  checkpoints60m: TfCheckpointBundle | null;
  checkpoints1D: TfCheckpointBundle | null;
}

export interface Top20DaySummary {
  date: string;
  bullTop20: Top20PerformerCapture[];
  bearTop20: Top20PerformerCapture[];
}

export interface IntradayTop20CapturePayload {
  watchlist: WatchlistKey;
  providerUsed: DataProviderId;
  updatedAt: string;
  symbolsScanned: number;
  daysCaptured: number;
  scanning?: boolean;
  scanProgress?: LiveAlertScanProgress | null;
  days: Top20DaySummary[];
}

export interface IntradayBacktestConfig {
  watchlist: WatchlistKey;
  timeframe: IntradayScanTf;
  sessionWindow: IntradaySessionWindow;
  holdExitMode: IntradayHoldExitMode;
  costBps: number;
  maxSymbols?: number;
}

export interface IntradayTop20FingerprintCell {
  htfWtZone: OscZone;
  htfTsiZone: OscZone;
  direction: SignalDirection;
  top20Count: number;
  top20SharePct: number;
  avgPeakMovePct: number;
  avgLaunchCtfWt: number;
  avgLaunchCtfTsi: number;
  avgSyncGap: number;
  expandingSharePct: number;
}

export interface IntradayBlueprint {
  id: string;
  rank: number;
  score: number;
  direction: SignalDirection;
  timeframe: IntradayScanTf;
  watchlist: WatchlistKey;
  sessionWindow: IntradaySessionWindow;
  ctfWtZone: OscZone;
  ctfWtFreshness: FreshnessBucket;
  ctfTsiZone: OscZone;
  ctfTsiRegime: OscRegime;
  htfWtZone: OscZone;
  htfWtRegime: OscRegime;
  htfTsiZone: OscZone;
  htfTsiRegime: OscRegime;
  spreadVelocityPref: SpreadVelocity;
  avgSyncGap: number;
  avgCtfWt: number;
  avgCtfTsi: number;
  avgHtfWt: number;
  avgHtfTsi: number;
  totalSamples: number;
  isSamples: number;
  oosSamples: number;
  meetsMinSamples: boolean; // N >= 20 && OOS >= 6
  oosWinRate: number;
  top20HitRatePct: number; // % of triggers that ended in that session's Top-20 Bull/Bear performers
  oosProfitFactor: number;
  oosAvgMovePct: number;
  oosAvgMfePct: number;
  oosAvgMaePct: number;
  isWinRate: number;
  sampleSymbols: SetupSymbolSample[];
}

export interface IntradayBacktestTrade {
  id: string;
  symbol: string;
  date: string;
  timeframe: IntradayScanTf;
  direction: SignalDirection;
  sessionBucket: Exclude<IntradaySessionWindow, 'ALL'>;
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
  mfePct: number;
  maePct: number;
  becameTop20: boolean;
  spreadVelocity: SpreadVelocity;
  wtTsiSyncGap: number;
  ctfWt1: number;
  ctfWtBars: number;
  ctfTsi: number;
  ctfTsiBars: number;
  htfWt1: number;
  htfTsi: number;
}

export interface IntradayBacktestProgress {
  running: boolean;
  runId: string | null;
  watchlist: WatchlistKey;
  timeframe: IntradayScanTf;
  sessionWindow: IntradaySessionWindow;
  holdExitMode: IntradayHoldExitMode;
  totalSymbols: number;
  processedSymbols: number;
  currentSymbol: string | null;
  tradesFound: number;
  stage: 'idle' | 'capturing_top20' | 'simulating' | 'ranking' | 'completed' | 'error';
  message: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface IntradayBacktestRunResult {
  runId: string;
  config: IntradayBacktestConfig;
  createdAt: string;
  providerUsed: DataProviderId;
  symbolsEvaluated: number;
  daysCaptured: number;
  totalSignalsTested: number;
  exhaustionBlockedCount: number;
  isSplitCutoffTime: number;
  isSplitCutoffIst: string;
  segment1Summary: {
    top20BullSamples: number;
    top20BearSamples: number;
    avgBullDayPct: number;
    avgBearDayPct: number;
    avgBullPeakPct: number;
    avgBearPeakPct: number;
    bullExpandingLaunchPct: number;
    bearExpandingLaunchPct: number;
    avgBullSyncGap: number;
    avgBearSyncGap: number;
  };
  segment1HeatmapBull: IntradayTop20FingerprintCell[];
  segment1HeatmapBear: IntradayTop20FingerprintCell[];
  segment1RecentCaptures: Top20PerformerCapture[];
  segment2Summary: {
    universeWinRate: number;
    oosWinRate: number;
    top20HitRatePct: number;
    oosProfitFactor: number;
    oosAvgMovePct: number;
    oosAvgMfePct: number;
    oosAvgMaePct: number;
    provenRulesCount: number;
    rulesTested: number;
  };
  top20BullBlueprints: IntradayBlueprint[];
  top20BearBlueprints: IntradayBlueprint[];
  equityCurve: EquityPoint[];
  trades: IntradayBacktestTrade[];
  segment3LiveBull: LiveReversalAlert[];
  segment3LiveBear: LiveReversalAlert[];
  segment3UpdatedAt: string;
}

export interface IntradayTop3LevelItem {
  rank: 1 | 2 | 3;
  timeframe: IntradayScanTf;
  direction: SignalDirection;
  blueprintId: string;
  watchlist: WatchlistKey;
  score: number;
  oosWinRate: number;
  oosProfitFactor: number;
  top20HitRatePct: number;
  oosAvgMovePct: number;
  totalSamples: number;
  oosSamples: number;
  meetsMinSamples: boolean;
  avgCtfWt: number;
  ctfWtZone: OscZone;
  ctfWtFreshness: FreshnessBucket;
  avgCtfTsi: number;
  ctfTsiZone: OscZone;
  ctfTsiRegime: OscRegime;
  avgHtfWt: number;
  htfWtZone: OscZone;
  htfWtRegime: OscRegime;
  avgHtfTsi: number;
  htfTsiZone: OscZone;
  htfTsiRegime: OscRegime;
  avgSyncGap: number;
  spreadVelocityPref: SpreadVelocity;
}

export interface IntradayTop3LevelsPayload {
  watchlist: WatchlistKey;
  updatedAt: string;
  has5mBlueprints: boolean;
  has60mBlueprints: boolean;
  has1dBlueprints: boolean;
  combined: {
    bull: IntradayTop3LevelItem[];
    bear: IntradayTop3LevelItem[];
  };
  byTimeframe: {
    '5m': {
      bull: IntradayTop3LevelItem[];
      bear: IntradayTop3LevelItem[];
    };
    '60m': {
      bull: IntradayTop3LevelItem[];
      bear: IntradayTop3LevelItem[];
    };
    '1D': {
      bull: IntradayTop3LevelItem[];
      bear: IntradayTop3LevelItem[];
    };
  };
}

export interface IntradayTop3Alert {
  id: string;
  symbol: string;
  timeframe: IntradayScanTf;
  direction: SignalDirection;
  barTime: number;
  barTimeIst: string;
  ltp: number;
  top3Rank: 1 | 2 | 3;
  blueprintId: string;
  blueprintScore: number;
  signalScore: number;
  ctfWt1: number;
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
  spreadVelocity: SpreadVelocity;
  wtTsiSyncGap: number;
  sessionBucket: Exclude<IntradaySessionWindow, 'ALL'>;
  top20HitRatePct: number;
  oosWinRate: number;
  providerUsed: DataProviderId;
  createdAt: string;
}

export type IntradayConsecutiveTfFilter = 'NONE' | 'ANY_PAIR' | '5M_1H' | '1H_1D';

export interface IntradayTop3AlertsCountsByTf {
  '5m': { bull: number; bear: number };
  '60m': { bull: number; bear: number };
  '1D': { bull: number; bear: number };
}

export interface IntradayTop3ConsecutiveCounts {
  anyPair: number;
  tf5m1h: number;
  tf1h1d: number;
}

export interface IntradayTop3AlertsPayload {
  alerts: IntradayTop3Alert[];
  bullAlerts: IntradayTop3Alert[];
  bearAlerts: IntradayTop3Alert[];
  totalCount: number;
  perSideLimit?: number;
  timeframeFilter?: 'ALL' | IntradayScanTf;
  consecutiveTfFilter?: IntradayConsecutiveTfFilter;
  countsByTf?: IntradayTop3AlertsCountsByTf;
  countsByConsecutive?: IntradayTop3ConsecutiveCounts;
  updatedAt: string;
}



