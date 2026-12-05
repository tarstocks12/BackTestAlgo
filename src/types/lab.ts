export type WatchlistKey = 'personal' | 'fno' | 'nifty50' | 'nifty500' | 'all';

export type CandleTf = '1m' | '5m' | '15m' | '60m' | '1D' | '1W' | '1M';

export type ScanTf = '1m' | '5m' | '15m' | '60m';

export type BrokerId = 'zerodha' | 'dhan' | 'upstox' | 'yahoo_fallback';

export type SignalDirection = 'BULL' | 'BEAR';

export type HtfActiveState = 'NONE' | 'HB' | '$HB' | 'H2XB' | 'HS' | '$HS' | 'H2XS';

export type SignalLabel =
  | 'B'
  | 'S'
  | '2XB'
  | '2XS'
  | '4XB'
  | '4XS'
  | '$2XB'
  | '$2XS'
  | '$4XB'
  | '$4XS'
  | 'HB'
  | 'HS'
  | '$HB'
  | '$HS'
  | 'H2XB'
  | 'H2XS'
  | 'SYNC_BULL'
  | 'SYNC_BEAR'
  | '+B2'
  | '+S2'
  | '+B3'
  | '+S3'
  | 'H-UP'
  | 'H-DN'
  | 'TB'
  | 'TS'
  | 'BB'
  | 'SS'
  | 'POI_BULL'
  | 'POI_BEAR'
  | 'PXT_BULL'
  | 'PXT_BEAR'
  | 'X_TSI_UP'
  | 'X_TSI_DN';

export type WtBucket =
  | '<-60'
  | '-60..-53'
  | '-53..-40'
  | '-40..-25'
  | '-25..0'
  | '0..25'
  | '25..40'
  | '40..53'
  | '53..60'
  | '>60';

export interface Candle {
  time: number; // Unix seconds
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface BrokerProviderStatus {
  id: BrokerId;
  name: string;
  configured: boolean;
  active: boolean;
  isFallback: boolean;
  envVars: string[];
  maskedKeyHint: string | null;
  note: string;
}

export interface BrokerStatusPayload {
  activeBroker: BrokerId;
  usingFallback: boolean;
  providers: BrokerProviderStatus[];
  rateLimitRps: number;
  updatedAt: string;
}

export interface BackfillJobStatus {
  running: boolean;
  jobId: string | null;
  watchlist: WatchlistKey;
  timeframes: CandleTf[];
  broker: BrokerId;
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

export interface TsiWtBar {
  time: number;
  close: number;
  // CTF WaveTrend
  wt1: number;
  wt2: number;
  wtSpread: number;
  wtSlope: number;
  crossBull: boolean;
  crossBear: boolean;
  // HTF1 WaveTrend
  htfWt1: number;
  htfWt2: number;
  htfCrossBull: boolean;
  htfCrossBear: boolean;
  htfActiveState: HtfActiveState;
  // HHTF (HTF2) WaveTrend
  hhtfWt1: number;
  hhtfWt2: number;
  hhtfBull: boolean;
  // CTF Normalized TSI
  rawTsi: number;
  scaledTsi: number;
  scaledTsiSig: number;
  scaledTsiSig2: number;
  // HTF1 Normalized TSI
  htfScaledTsi: number;
  htfScaledTsiSig: number;
  htfTsiSpread: number;
  htfTsiSpreadWidening: boolean;
  htfTsiBull: boolean;
  htfTsiBear: boolean;
  htf1TsiCrossUp: boolean;
  htf1TsiCrossDn: boolean;
  htfOverlayTsiBg: number;
  // Specific TF TSI Overlays
  extraTsi5m: number | null;
  extraTsiSig5m: number | null;
  extraTsi15m: number | null;
  extraTsiSig15m: number | null;
  // Allowance & Labels
  allowBull: boolean;
  allowBear: boolean;
  signals: SignalLabel[];
  // Detailed flags
  isTb: boolean;
  isTs: boolean;
  isSyncBull: boolean;
  isSyncBear: boolean;
  isB2: boolean;
  isB3: boolean;
  isS2: boolean;
  isS3: boolean;
  isHUp: boolean;
  isHDn: boolean;
  isPoiBull: boolean;
  isPoiBear: boolean;
  isPxt: boolean;
  isBb: boolean;
  isSs: boolean;
}

export interface SmcStructEvent {
  time: number;
  type: 'BOS' | 'CHoCH';
  dir: 'bull' | 'bear';
  level: number;
}

export interface SmcZone {
  time: number;
  dir: 1 | -1;
  lo: number;
  hi: number;
  tested?: boolean;
  status?: string;
  dist_pct: number;
}

export interface SmcBarFlags {
  chochBull: boolean;
  chochBear: boolean;
  bosBull: boolean;
  bosBear: boolean;
  pdlSweep: boolean;
  pdhSweep: boolean;
  orLoSweep: boolean;
  orHiSweep: boolean;
  obTapBull: boolean;
  obTapBear: boolean;
  fvgTapBull: boolean;
  fvgTapBear: boolean;
  vwapReclaimBull: boolean;
  vwapReclaimBear: boolean;
  vwap: number | null;
  buyersPct: number | null;
  tags: string[];
}

export interface SmcRead {
  price: number;
  vwap: number | null;
  buyers_pct: number | null;
  structure: {
    last: { type: 'BOS' | 'CHoCH'; dir: 'bull' | 'bear'; level: number; time: string } | null;
    breaks_today: number;
  };
  order_blocks: SmcZone[];
  fvgs: SmcZone[];
  liquidity: {
    pdh: number | null;
    pdl: number | null;
    or_hi: number | null;
    or_lo: number | null;
    swept: string[];
  };
  events: { time: string; text: string }[];
  chart: {
    events: SmcStructEvent[];
    obs: (SmcZone & { end: null })[];
    fvgs: SmcZone[];
    vwap: { time: number; value: number }[];
  };
}

export type LayaRegime =
  | 'Reversal Turn'
  | 'Pullback Entry'
  | 'Trend Continuation'
  | 'Chop / Abstain';

export type LayaConviction = 'Institutional' | 'High' | 'Moderate' | 'Low';

export type LayaAction = 'STRONG LONG' | 'LONG' | 'STRONG SHORT' | 'SHORT' | 'ABSTAIN';

export interface LayaReversalVerdict {
  action: LayaAction;
  regime: LayaRegime;
  conviction: LayaConviction;
  followThroughProb: number;
  trapRisk: number;
  choiceConfidence: number;
  abstained: boolean;
  pillarsAligned: number;
  reason: string;
}

export interface BacktestConfig {
  watchlist: WatchlistKey;
  timeframe: ScanTf;
  lookbackDays: number;
  requireSmc: boolean;
  entryMode: 'next_open' | 'signal_close';
  costBps: number; // default 6.5 bps (0.065%) round-trip intraday cost
  maxSymbols?: number;
}

export interface SetupBlueprint {
  id: string;
  rank: number;
  direction: SignalDirection;
  name: string;
  timeframe: ScanTf;
  watchlist: WatchlistKey;
  trigger: SignalLabel;
  ctfWtBucket: WtBucket;
  htfWtBucket: WtBucket;
  htfWtAligned: boolean;
  htfActiveState: HtfActiveState | 'ANY';
  htfTsiBucket: WtBucket;
  htfTsiAligned: boolean;
  htfTsiWidening: boolean | null;
  specificTsiAligned: boolean | null;
  smcConfluence: string;
  // Sample & Split Stats
  totalSamples: number;
  isSamples: number;
  oosSamples: number;
  meetsMinSamples: boolean; // N >= 30
  // Out-of-Sample metrics (primary ranking basis)
  oosWinRate: number;
  oosProfitFactor: number;
  oosExpectancyR: number;
  oosAvgMovePct: number;
  oosAvgMfePct: number;
  oosAvgMaePct: number;
  // In-Sample metrics (for comparison)
  isWinRate: number;
  isProfitFactor: number;
  isExpectancyR: number;
  // Horizon returns
  avgRet6Pct: number;
  avgRet12Pct: number;
  avgRet24Pct: number;
  avgRetEodPct: number;
  // Correlation
  htfPositionCorr: number;
}

export interface BacktestTrade {
  id: string;
  symbol: string;
  timeframe: ScanTf;
  direction: SignalDirection;
  setupId: string;
  setupName: string;
  trigger: SignalLabel;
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
  retEodPct: number;
  ctfWt1: number;
  ctfWtBucket: WtBucket;
  htfWt1: number;
  htfWtBucket: WtBucket;
  htfActiveState: HtfActiveState;
  htfTsi: number;
  htfTsiBucket: WtBucket;
  htfTsiAligned: boolean;
  smcTags: string[];
  priorMovePct: number;
  reversalQualifier: string;
}

export interface HeatmapCell {
  htfWtBucket: WtBucket;
  htfTsiBucket: WtBucket;
  direction: SignalDirection;
  samples: number;
  winRate: number;
  avgMfePct: number;
  avgNetPct: number;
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
  brokerUsed: BrokerId;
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
    htfTsiWtCorrelation: number;
    minSampleThreshold: number;
    lowSampleWarning: boolean;
  };
  top20Bull: SetupBlueprint[];
  top20Bear: SetupBlueprint[];
  heatmapBull: HeatmapCell[];
  heatmapBear: HeatmapCell[];
  equityCurve: EquityPoint[];
  trades: BacktestTrade[];
}

export interface LiveReversalAlert {
  id: string;
  symbol: string;
  timeframe: ScanTf;
  direction: SignalDirection;
  setupRank: number;
  setupId: string;
  setupName: string;
  trigger: SignalLabel;
  triggerTime: number;
  triggerTimeIst: string;
  barsAgo: number;
  ltp: number;
  priorMovePct: number;
  reversalQualifier: string;
  // Live oscillator coordinates
  ctfWt1: number;
  ctfWt2: number;
  ctfWtBucket: WtBucket;
  htfWt1: number;
  htfWt2: number;
  htfWtBucket: WtBucket;
  htfActiveState: HtfActiveState;
  hhtfBull: boolean;
  ctfTsi: number;
  htfTsi: number;
  htfTsiSig: number;
  htfTsiBucket: WtBucket;
  extraTsi5m: number | null;
  extraTsi15m: number | null;
  smcTags: string[];
  vwap: number | null;
  // Backtest Proof
  proof: {
    oosWinRate: number;
    oosProfitFactor: number;
    oosExpectancyR: number;
    oosAvgMovePct: number;
    oosAvgMfePct: number;
    oosAvgMaePct: number;
    totalSamples: number;
    oosSamples: number;
    meetsMinSamples: boolean;
  };
  laya: LayaReversalVerdict;
  matchScore: number;
}

export interface LiveAlertsPayload {
  watchlist: WatchlistKey;
  timeframes: ScanTf[];
  brokerUsed: BrokerId;
  updatedAt: string;
  scanning: boolean;
  scannedSymbols: number;
  totalSymbols: number;
  blueprintSourceRunId: string | null;
  bullAlerts: LiveReversalAlert[];
  bearAlerts: LiveReversalAlert[];
}

export interface ChartModalPayload {
  symbol: string;
  timeframe: ScanTf;
  htf1: CandleTf;
  hhtf: CandleTf;
  brokerUsed: BrokerId;
  candles: Candle[];
  indicatorBars: TsiWtBar[];
  smc: SmcRead | null;
  tradeOverlay?: {
    direction: SignalDirection;
    entryTime: number;
    entryPrice: number;
    exitTime: number;
    exitPrice: number;
    setupName: string;
    netPct: number;
  } | null;
}
