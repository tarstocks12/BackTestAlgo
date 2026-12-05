import { useCallback, useEffect, useState } from 'react';
import type {
  BacktestConfig,
  BacktestProgress,
  BacktestRunResult,
  BrokerStatusPayload,
  WatchlistKey,
} from './types/lab';
import BacktestExplorer from './components/BacktestExplorer';
import BrokerStatusPanel from './components/BrokerStatusPanel';
import CandleWarehousePanel from './components/CandleWarehousePanel';
import ChartModal, { type ChartModalRequest } from './components/ChartModal';
import LiveAlertsBoard from './components/LiveAlertsBoard';

type ActiveTab = 'backtest' | 'alerts' | 'warehouse' | 'brokers';

const DEFAULT_PROGRESS: BacktestProgress = {
  running: false,
  runId: null,
  watchlist: 'nifty50',
  timeframe: '5m',
  totalSymbols: 0,
  processedSymbols: 0,
  currentSymbol: null,
  tradesFound: 0,
  stage: 'idle',
  message: 'Ready',
  startedAt: null,
  finishedAt: null,
};

const DEFAULT_COUNTS: Record<WatchlistKey, number> = {
  nifty50: 50,
  personal: 143,
  fno: 215,
  nifty500: 507,
  all: 507,
};

export default function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>('backtest');
  const [brokerStatus, setBrokerStatus] = useState<BrokerStatusPayload | null>(null);
  const [watchlistCounts, setWatchlistCounts] = useState<Record<WatchlistKey, number>>(DEFAULT_COUNTS);
  const [warehouseCandles, setWarehouseCandles] = useState<number>(0);

  const [backtestConfig, setBacktestConfig] = useState<BacktestConfig>({
    watchlist: 'nifty50',
    timeframe: '5m',
    lookbackDays: 30,
    requireSmc: false,
    entryMode: 'next_open',
    costBps: 6.5,
  });

  const [backtestResult, setBacktestResult] = useState<BacktestRunResult | null>(null);
  const [backtestProgress, setBacktestProgress] = useState<BacktestProgress>(DEFAULT_PROGRESS);
  const [alertsWatchlist, setAlertsWatchlist] = useState<WatchlistKey>('nifty50');
  const [alertsRefreshSignal, setAlertsRefreshSignal] = useState(0);
  const [chartRequest, setChartRequest] = useState<ChartModalRequest | null>(null);

  const fetchBrokerAndMeta = useCallback(async () => {
    try {
      const [bRes, wRes, hRes] = await Promise.all([
        fetch('/api/brokers/status'),
        fetch('/api/watchlists'),
        fetch('/api/health'),
      ]);
      if (bRes.ok) setBrokerStatus((await bRes.json()) as BrokerStatusPayload);
      if (wRes.ok) {
        const wJson = await wRes.json();
        if (wJson.counts) setWatchlistCounts(wJson.counts);
      }
      if (hRes.ok) {
        const hJson = await hRes.json();
        if (hJson.warehouse?.totalCandles != null) {
          setWarehouseCandles(hJson.warehouse.totalCandles);
        }
      }
    } catch {
      // ignore initial network hiccup
    }
  }, []);

  const fetchTopSetups = useCallback(async () => {
    try {
      const res = await fetch('/api/backtest/top-setups');
      if (!res.ok) return;
      const json = await res.json();
      if (json.progress) setBacktestProgress(json.progress as BacktestProgress);
      if (json.hasResult && json.result) {
        setBacktestResult(json.result as BacktestRunResult);
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    fetchBrokerAndMeta();
    fetchTopSetups();
  }, [fetchBrokerAndMeta, fetchTopSetups]);

  // Poll backtest progress while running
  useEffect(() => {
    if (!backtestProgress.running) return;
    const id = setInterval(async () => {
      try {
        const res = await fetch('/api/backtest/status');
        if (!res.ok) return;
        const p = (await res.json()) as BacktestProgress;
        setBacktestProgress(p);
        if (!p.running) {
          await fetchTopSetups();
          await fetchBrokerAndMeta();
        }
      } catch {
        // ignore
      }
    }, 600);
    return () => clearInterval(id);
  }, [backtestProgress.running, fetchTopSetups, fetchBrokerAndMeta]);

  async function handleRunBacktest() {
    if (backtestProgress.running) return;
    setActiveTab('backtest');
    try {
      const res = await fetch('/api/backtest/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...backtestConfig, async: true }),
      });
      const json = await res.json();
      if (json.progress) {
        setBacktestProgress(json.progress as BacktestProgress);
      }
    } catch {
      // ignore
    }
  }

  function handlePrimaryAction() {
    if (activeTab === 'alerts') {
      setAlertsRefreshSignal((n) => n + 1);
    } else {
      handleRunBacktest();
    }
  }

  const activeProviderName =
    brokerStatus?.providers.find((p) => p.active)?.name ?? 'Yahoo Finance Fallback (Testing Only)';

  return (
    <div className="min-h-screen bg-[#0B0F17] text-slate-100 flex flex-col">
      {/* Strict 3-Zone Top Navigation Bar */}
      <header className="sticky top-0 z-30 border-b border-slate-800 bg-[#0B0F17]/95 backdrop-blur-sm">
        <div className="mx-auto flex max-w-[1440px] items-center justify-between gap-8 px-6 py-3.5">
          {/* Zone 1: Single-line Brand Wordmark */}
          <button
            type="button"
            onClick={() => setActiveTab('backtest')}
            className="font-display text-base font-bold tracking-tight text-slate-50 whitespace-nowrap shrink-0 cursor-pointer hover:text-sky-300 transition-colors"
          >
            2x TSI WaveTrend Lab
          </button>

          {/* Zone 2: 4 Clean Single-Line Nav Links */}
          <nav className="flex items-center gap-6 overflow-x-auto text-sm font-medium">
            {(
              [
                ['backtest', 'Backtest Explorer'],
                ['alerts', 'Live Alerts'],
                ['warehouse', 'Candle Warehouse'],
                ['brokers', 'Broker Feed'],
              ] as const
            ).map(([key, label]) => {
              const active = activeTab === key;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => setActiveTab(key)}
                  className={`relative py-1 whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                    active
                      ? 'text-slate-50 after:absolute after:bottom-0 after:left-0 after:right-0 after:h-0.5 after:bg-sky-400'
                      : 'text-slate-400 hover:text-slate-100'
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </nav>

          {/* Zone 3: Single Primary Action */}
          <div className="shrink-0">
            <button
              type="button"
              onClick={handlePrimaryAction}
              disabled={activeTab !== 'alerts' && backtestProgress.running}
              className="rounded-lg bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
            >
              {activeTab === 'alerts'
                ? 'Scan Live Feed'
                : backtestProgress.running
                  ? 'Discovery Running...'
                  : 'Run Discovery'}
            </button>
          </div>
        </div>
      </header>

      {/* Main Content Container */}
      <main className="mx-auto w-full max-w-[1440px] flex-1 px-6 py-6 space-y-6">
        {/* Quiet Structural Data Feed Context Strip (inside content, never in header) */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 pb-3 text-xs text-slate-400 font-mono-num">
          <div className="flex flex-wrap items-center gap-2">
            <span>Data Feed:</span>
            <button
              type="button"
              onClick={() => setActiveTab('brokers')}
              className={`font-medium underline-offset-4 hover:underline cursor-pointer ${
                brokerStatus?.usingFallback ? 'text-amber-300' : 'text-emerald-400'
              }`}
            >
              {activeProviderName}
            </button>
            <span aria-hidden="true">·</span>
            <span>SQLite Warehouse: {warehouseCandles.toLocaleString('en-IN')} bars stored</span>
            {backtestResult && (
              <>
                <span aria-hidden="true">·</span>
                <span>
                  Active Blueprints: {backtestResult.top20Bull.length} Bull / {backtestResult.top20Bear.length} Bear ({backtestResult.config.timeframe === '60m' ? '1H' : backtestResult.config.timeframe})
                </span>
              </>
            )}
          </div>
          <div className="text-slate-500">
            NSE Cash Session 09:15–15:30 IST · Zero-Lookahead Causal HTF Synthesis
          </div>
        </div>

        {activeTab === 'backtest' && (
          <BacktestExplorer
            result={backtestResult}
            progress={backtestProgress}
            watchlistCounts={watchlistCounts}
            config={backtestConfig}
            onConfigChange={setBacktestConfig}
            onRunBacktest={handleRunBacktest}
            onOpenChart={(req) => setChartRequest(req)}
          />
        )}

        {activeTab === 'alerts' && (
          <LiveAlertsBoard
            watchlist={alertsWatchlist}
            watchlistCounts={watchlistCounts}
            onWatchlistChange={setAlertsWatchlist}
            onOpenChart={(req) => setChartRequest(req)}
            refreshSignal={alertsRefreshSignal}
          />
        )}

        {activeTab === 'warehouse' && (
          <CandleWarehousePanel onWarehouseUpdated={fetchBrokerAndMeta} />
        )}

        {activeTab === 'brokers' && (
          <BrokerStatusPanel status={brokerStatus} onRefresh={fetchBrokerAndMeta} />
        )}
      </main>

      {/* Interactive Dual-Pane Chart Modal */}
      <ChartModal request={chartRequest} onClose={() => setChartRequest(null)} />
    </div>
  );
}
