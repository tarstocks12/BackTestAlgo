import { Activity, BarChart3, Compass, Flame, Layers, Play, Settings, Waves, Zap } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { BacktestExplorer } from './components/BacktestExplorer';
import { ChartModal } from './components/ChartModal';
import { HtfBacktestExplorer } from './components/HtfBacktestExplorer';
import { IntradayBacktestExplorer } from './components/IntradayBacktestExplorer';
import { LiveAlertsBoard, type AlertRiskOverlay } from './components/LiveAlertsBoard';
import { SettingsPanel } from './components/SettingsPanel';
import { SwingTradesBoard } from './components/SwingTradesBoard';
import { WaveTrendDashboardView } from './niftyPulse/components/WaveTrendDashboardView';
import { XtsiDashboardView } from './niftyPulse/components/XtsiDashboardView';
import {
  FNO_WATCHLIST as NP_FNO_WATCHLIST,
  NIFTY50_WATCHLIST as NP_NIFTY50_WATCHLIST,
  NIFTY500_WATCHLIST as NP_NIFTY500_WATCHLIST,
  PERSONAL_WATCHLIST_143 as NP_PERSONAL_WATCHLIST_143,
} from './niftyPulse/watchlists';
import type { UniverseFilter as NiftyPulseUniverseFilter } from './niftyPulse/types/market';
import type {
  BacktestConfig,
  BacktestProgress,
  BacktestRunResult,
  DataFeedStatusPayload,
  HtfBacktestConfig,
  HtfBacktestProgress,
  HtfBacktestRunResult,
  IntradayBacktestConfig,
  IntradayBacktestProgress,
  IntradayBacktestRunResult,
  ScanTf,
  SignalDirection,
  WarehouseSummary,
} from './types/lab';

type ActiveTab =
  | 'alerts'
  | 'swing'
  | 'intraday'
  | 'xtsi'
  | 'wavetrend'
  | 'htf'
  | 'backtest'
  | 'settings';

interface ChartModalState {
  symbol: string;
  tf: ScanTf;
  tradeOverlay?: {
    direction: SignalDirection;
    entryTime: number;
    entryPrice: number;
    exitTime: number;
    exitPrice: number;
    netPct: number;
    score?: number;
  } | null;
  alertRiskOverlay?: AlertRiskOverlay | null;
}

export default function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>('alerts');
  const [dataFeedStatus, setDataFeedStatus] = useState<DataFeedStatusPayload | null>(null);
  const [warehouseSummary, setWarehouseSummary] = useState<WarehouseSummary | null>(null);

  const [backtestConfig, setBacktestConfig] = useState<BacktestConfig>({
    watchlist: 'fno',
    timeframe: '1D',
    lookbackDays: 1825,
    entryMode: 'next_open',
    costBps: 15,
  });

  const [htfConfig, setHtfConfig] = useState<HtfBacktestConfig>({
    watchlist: 'fno',
    timeframe: '1D',
    setupFilter: 'PULLBACK',
    lookbackDays: 1825,
    entryMode: 'next_open',
    costBps: 15,
  });

  const [intradayConfig, setIntradayConfig] = useState<IntradayBacktestConfig>({
    watchlist: 'fno',
    timeframe: '5m',
    sessionWindow: 'ALL',
    holdExitMode: '12b',
    costBps: 6.5,
  });

  const [backtestResult, setBacktestResult] = useState<BacktestRunResult | null>(null);
  const [backtestProgress, setBacktestProgress] = useState<BacktestProgress | null>(null);

  const [htfResult, setHtfResult] = useState<HtfBacktestRunResult | null>(null);
  const [htfProgress, setHtfProgress] = useState<HtfBacktestProgress | null>(null);

  const [intradayResult, setIntradayResult] = useState<IntradayBacktestRunResult | null>(null);
  const [intradayProgress, setIntradayProgress] = useState<IntradayBacktestProgress | null>(null);

  const [bannerError, setBannerError] = useState<string | null>(null);
  const [chartModal, setChartModal] = useState<ChartModalState | null>(null);

  // Nifty_Pulse X TSI Scanner & WaveTrend Scanner state (100% isolated from existing lab state)
  const [scannerWatchlist, setScannerWatchlist] = useState<NiftyPulseUniverseFilter>('personal');
  const [scannerWatchlistCounts, setScannerWatchlistCounts] = useState<
    Record<NiftyPulseUniverseFilter, number>
  >({
    all: NP_NIFTY500_WATCHLIST.length,
    personal: NP_PERSONAL_WATCHLIST_143.length,
    fno: NP_FNO_WATCHLIST.length,
    nifty50: NP_NIFTY50_WATCHLIST.length,
    nifty500: NP_NIFTY500_WATCHLIST.length,
  });
  const [scannerAllNseLoaded, setScannerAllNseLoaded] = useState<boolean>(false);

  const fetchDataFeed = useCallback(async () => {
    try {
      const res = await fetch('/api/datafeed/status');
      if (res.ok) setDataFeedStatus(await res.json());
    } catch {
      // ignore transient network errors
    }
  }, []);

  const fetchWarehouse = useCallback(async () => {
    try {
      const res = await fetch('/api/warehouse/summary');
      if (res.ok) setWarehouseSummary(await res.json());
    } catch {
      // ignore transient network errors
    }
  }, []);

  const fetchLatestBacktest = useCallback(async (tf?: ScanTf, wl?: string) => {
    try {
      const qs = new URLSearchParams();
      if (tf) qs.set('timeframe', tf);
      if (wl) qs.set('watchlist', wl);
      const res = await fetch(`/api/backtest/top-setups?${qs.toString()}`);
      if (!res.ok) return;
      const data = await res.json();
      if (data.progress) setBacktestProgress(data.progress);
      if (data.hasResult && data.result) {
        setBacktestResult(data.result as BacktestRunResult);
      }
    } catch {
      // ignore
    }
  }, []);

  const fetchLatestHtfBacktest = useCallback(async (tf?: ScanTf, wl?: string, sf?: string) => {
    try {
      const qs = new URLSearchParams();
      if (tf) qs.set('timeframe', tf);
      if (wl) qs.set('watchlist', wl);
      if (sf) qs.set('setupFilter', sf);
      const res = await fetch(`/api/htf-backtest/results?${qs.toString()}`);
      if (!res.ok) return;
      const data = await res.json();
      if (data.progress) setHtfProgress(data.progress);
      if (data.hasResult && data.result) {
        setHtfResult(data.result as HtfBacktestRunResult);
      }
    } catch {
      // ignore
    }
  }, []);

  const fetchLatestIntradayBacktest = useCallback(
    async (tf?: string, wl?: string, sw?: string, hm?: string) => {
      try {
        const qs = new URLSearchParams();
        if (tf) qs.set('timeframe', tf);
        if (wl) qs.set('watchlist', wl);
        if (sw) qs.set('sessionWindow', sw);
        if (hm) qs.set('holdExitMode', hm);
        const res = await fetch(`/api/intraday-backtest/results?${qs.toString()}`);
        if (!res.ok) return;
        const data = await res.json();
        if (data.progress) setIntradayProgress(data.progress);
        if (data.hasResult && data.result) {
          setIntradayResult(data.result as IntradayBacktestRunResult);
        }
      } catch {
        // ignore
      }
    },
    []
  );

  useEffect(() => {
    fetchDataFeed();
    fetchWarehouse();
    fetchLatestBacktest();
    fetchLatestHtfBacktest();
    fetchLatestIntradayBacktest();
    fetch('/api/watchlists/counts')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data?.counts) setScannerWatchlistCounts(data.counts);
        if (typeof data?.allNseLoaded === 'boolean') setScannerAllNseLoaded(data.allNseLoaded);
      })
      .catch(() => null);
  }, [
    fetchDataFeed,
    fetchWarehouse,
    fetchLatestBacktest,
    fetchLatestHtfBacktest,
    fetchLatestIntradayBacktest,
  ]);

  // Poll Backtest Explorer progress (keyed on running + runId so changing UI controls never breaks polling)
  useEffect(() => {
    if (!backtestProgress?.running) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await fetch('/api/backtest/status');
        if (!res.ok || cancelled) return;
        const prog: BacktestProgress = await res.json();
        if (cancelled) return;
        setBacktestProgress(prog);
        if (!prog.running) {
          if (prog.stage === 'error') {
            setBannerError(prog.message || 'Backtest failed');
          } else {
            await fetchLatestBacktest(prog.timeframe, prog.watchlist);
            await fetchWarehouse();
          }
        }
      } catch {
        // ignore transient network errors
      }
    };
    const fastTimer = window.setTimeout(poll, 250);
    const id = window.setInterval(poll, 750);
    return () => {
      cancelled = true;
      window.clearTimeout(fastTimer);
      window.clearInterval(id);
    };
  }, [backtestProgress?.running, backtestProgress?.runId, fetchLatestBacktest, fetchWarehouse]);

  // Poll HTF Backtest progress (keyed on running + runId so changing entry timeframe never breaks polling)
  useEffect(() => {
    if (!htfProgress?.running) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await fetch('/api/htf-backtest/status');
        if (!res.ok || cancelled) return;
        const prog: HtfBacktestProgress = await res.json();
        if (cancelled) return;
        setHtfProgress(prog);
        if (!prog.running) {
          if (prog.stage === 'error') {
            setBannerError(prog.message || 'HTF backtest failed');
          } else {
            await fetchLatestHtfBacktest(prog.timeframe, prog.watchlist, prog.setupFilter);
            await fetchWarehouse();
          }
        }
      } catch {
        // ignore transient network errors
      }
    };
    const fastTimer = window.setTimeout(poll, 250);
    const id = window.setInterval(poll, 750);
    return () => {
      cancelled = true;
      window.clearTimeout(fastTimer);
      window.clearInterval(id);
    };
  }, [htfProgress?.running, htfProgress?.runId, fetchLatestHtfBacktest, fetchWarehouse]);

  // Poll Intraday Backtest progress
  useEffect(() => {
    if (!intradayProgress?.running) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await fetch('/api/intraday-backtest/status');
        if (!res.ok || cancelled) return;
        const prog: IntradayBacktestProgress = await res.json();
        if (cancelled) return;
        setIntradayProgress(prog);
        if (!prog.running) {
          if (prog.stage === 'error') {
            setBannerError(prog.message || 'Intraday backtest failed');
          } else {
            await fetchLatestIntradayBacktest(
              prog.timeframe,
              prog.watchlist,
              prog.sessionWindow,
              prog.holdExitMode
            );
            await fetchWarehouse();
          }
        }
      } catch {
        // ignore transient network errors
      }
    };
    const fastTimer = window.setTimeout(poll, 250);
    const id = window.setInterval(poll, 750);
    return () => {
      cancelled = true;
      window.clearTimeout(fastTimer);
      window.clearInterval(id);
    };
  }, [
    intradayProgress?.running,
    intradayProgress?.runId,
    fetchLatestIntradayBacktest,
    fetchWarehouse,
  ]);

  // Poll backfill queue
  useEffect(() => {
    if (!warehouseSummary?.backfill?.running) return;
    const id = window.setInterval(() => {
      fetchWarehouse();
    }, 2000);
    return () => window.clearInterval(id);
  }, [warehouseSummary?.backfill?.running, fetchWarehouse]);

  async function handleRunBacktest() {
    setBannerError(null);
    setActiveTab('backtest');
    const reqConfig = { ...backtestConfig };
    try {
      const res = await fetch('/api/backtest/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...reqConfig, async: true }),
      });
      const data = await res.json();
      if (!res.ok) {
        setBannerError(data.error || 'Could not start backtest');
        return;
      }
      if (data.progress) {
        const prog = data.progress as BacktestProgress;
        setBacktestProgress(prog);
        if (!prog.running) {
          if (prog.stage === 'error') {
            setBannerError(prog.message || 'Backtest failed');
          } else {
            await fetchLatestBacktest(prog.timeframe, prog.watchlist);
            await fetchWarehouse();
          }
        }
      }
    } catch (e) {
      setBannerError(e instanceof Error ? e.message : 'Backtest request failed');
    }
  }

  async function handleRunHtfBacktest() {
    setBannerError(null);
    setActiveTab('htf');
    const reqConfig = { ...htfConfig };
    try {
      const res = await fetch('/api/htf-backtest/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...reqConfig, async: true }),
      });
      const data = await res.json();
      if (!res.ok) {
        setBannerError(data.error || 'Could not start HTF backtest');
        return;
      }
      if (data.progress) {
        const prog = data.progress as HtfBacktestProgress;
        setHtfProgress(prog);
        if (!prog.running) {
          if (prog.stage === 'error') {
            setBannerError(prog.message || 'HTF backtest failed');
          } else {
            await fetchLatestHtfBacktest(prog.timeframe, prog.watchlist, prog.setupFilter);
            await fetchWarehouse();
          }
        }
      }
    } catch (e) {
      setBannerError(e instanceof Error ? e.message : 'HTF backtest request failed');
    }
  }

  async function handleRunIntradayBacktest() {
    setBannerError(null);
    setActiveTab('intraday');
    const reqConfig = { ...intradayConfig };
    try {
      const res = await fetch('/api/intraday-backtest/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...reqConfig, async: true }),
      });
      const data = await res.json();
      if (!res.ok) {
        setBannerError(data.error || 'Could not start intraday backtest');
        return;
      }
      if (data.progress) {
        const prog = data.progress as IntradayBacktestProgress;
        setIntradayProgress(prog);
        if (!prog.running) {
          if (prog.stage === 'error') {
            setBannerError(prog.message || 'Intraday backtest failed');
          } else {
            await fetchLatestIntradayBacktest(
              prog.timeframe,
              prog.watchlist,
              prog.sessionWindow,
              prog.holdExitMode
            );
            await fetchWarehouse();
          }
        }
      }
    } catch (e) {
      setBannerError(e instanceof Error ? e.message : 'Intraday backtest request failed');
    }
  }

  const navItems: { id: ActiveTab; label: string; icon: typeof Activity }[] = [
    { id: 'alerts', label: 'Live Alerts', icon: Activity },
    { id: 'swing', label: 'Swing Trades', icon: Compass },
    { id: 'intraday', label: 'Intraday Backtest', icon: Zap },
    { id: 'xtsi', label: 'X TSI Scanner', icon: Flame },
    { id: 'wavetrend', label: 'WaveTrend Scanner', icon: Waves },
    { id: 'htf', label: 'HTF Backtest', icon: Layers },
    { id: 'backtest', label: 'Backtest Explorer', icon: BarChart3 },
    { id: 'settings', label: 'Settings', icon: Settings },
  ];

  const showHeaderBacktestCta = activeTab === 'htf' || activeTab === 'backtest';
  const isHtfTab = activeTab === 'htf';
  const ctaRunning = isHtfTab
    ? Boolean(
        htfProgress?.running &&
          htfProgress.timeframe === htfConfig.timeframe &&
          htfProgress.watchlist === htfConfig.watchlist &&
          htfProgress.setupFilter === htfConfig.setupFilter
      )
    : Boolean(
        backtestProgress?.running &&
          backtestProgress.timeframe === backtestConfig.timeframe &&
          backtestProgress.watchlist === backtestConfig.watchlist
      );

  return (
    <div className="min-h-screen bg-[#0b0f17] text-slate-200 flex flex-col">
      {/* Strict 3-Zone Top Navigation Bar */}
      <header className="sticky top-0 z-30 border-b border-slate-800/90 bg-[#090d14]/95 backdrop-blur">
        <div className="max-w-[1480px] mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-8">
          {/* Zone 1: Brand */}
          <button
            type="button"
            onClick={() => setActiveTab('alerts')}
            className="flex items-center gap-2.5 shrink-0 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 rounded-md"
          >
            <div className="w-7 h-7 rounded-lg bg-emerald-500/15 border border-emerald-500/40 flex items-center justify-center font-mono-num text-xs font-bold text-emerald-400">
              2×
            </div>
            <span className="font-display text-sm sm:text-base font-semibold tracking-tight text-slate-100 whitespace-nowrap">
              2x TSI WaveTrend Reversal Lab
            </span>
          </button>

          {/* Zone 2: Primary Navigation (Strict Order) */}
          <nav className="flex items-center gap-6 overflow-x-auto">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={`inline-flex items-center gap-1.5 text-xs sm:text-sm font-medium whitespace-nowrap shrink-0 py-4 border-b-2 transition-colors ${
                    active
                      ? 'border-sky-400 text-slate-100'
                      : 'border-transparent text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5 shrink-0" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          {/* Zone 3: Contextual Primary Action (Only on HTF Backtest / Backtest Explorer) */}
          <div className="shrink-0 hidden sm:flex items-center justify-end min-w-[136px]">
            {showHeaderBacktestCta && (
              <button
                type="button"
                disabled={ctaRunning}
                onClick={isHtfTab ? handleRunHtfBacktest : handleRunBacktest}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
              >
                <Play className="w-3.5 h-3.5 fill-current" />
                <span>
                  {ctaRunning
                    ? 'Backtesting...'
                    : isHtfTab
                      ? 'Run HTF Backtest'
                      : 'Run Backtest'}
                </span>
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 max-w-[1480px] w-full mx-auto px-4 sm:px-6 py-6">
        {bannerError && (
          <div className="mb-5 rounded-lg border border-rose-500/40 bg-rose-950/30 px-4 py-3 text-sm text-rose-200 flex items-center justify-between">
            <span>{bannerError}</span>
            <button
              type="button"
              onClick={() => setBannerError(null)}
              className="text-xs text-rose-300 hover:text-white ml-4 whitespace-nowrap shrink-0"
            >
              Dismiss
            </button>
          </div>
        )}

        <div className={activeTab === 'swing' ? '' : 'hidden'}>
          <SwingTradesBoard
            activeProvider={dataFeedStatus?.activeProvider ?? 'yahoo'}
            onOpenChart={(symbol, tf, alertRiskOverlay) =>
              setChartModal({
                symbol,
                tf,
                tradeOverlay: null,
                alertRiskOverlay: alertRiskOverlay ?? null,
              })
            }
          />
        </div>

        <div className={activeTab === 'alerts' ? '' : 'hidden'}>
          <LiveAlertsBoard
            activeProvider={dataFeedStatus?.activeProvider ?? 'yahoo'}
            onOpenChart={(symbol, tf, alertRiskOverlay) =>
              setChartModal({
                symbol,
                tf,
                tradeOverlay: null,
                alertRiskOverlay: alertRiskOverlay ?? null,
              })
            }
          />
        </div>

        {activeTab === 'intraday' && (
          <IntradayBacktestExplorer
            config={intradayConfig}
            onConfigChange={setIntradayConfig}
            result={intradayResult}
            progress={intradayProgress}
            onRunBacktest={handleRunIntradayBacktest}
            onOpenChart={(symbol, tf, tradeOverlay) =>
              setChartModal({ symbol, tf, tradeOverlay: tradeOverlay ?? null })
            }
          />
        )}

        {activeTab === 'xtsi' && (
          <XtsiDashboardView
            watchlist={scannerWatchlist}
            watchlistCounts={scannerWatchlistCounts}
            allNseLoaded={scannerAllNseLoaded}
            cloudUserId={null}
            onWatchlistCountsChange={setScannerWatchlistCounts}
            onAllNseLoadedChange={setScannerAllNseLoaded}
            onWatchlistChange={setScannerWatchlist}
            onSelectSymbolForStrength={(symbol) =>
              setChartModal({ symbol, tf: '1D', tradeOverlay: null })
            }
            onOpenChartWithTf={(symbol, tf) =>
              setChartModal({ symbol, tf, tradeOverlay: null })
            }
          />
        )}

        {activeTab === 'wavetrend' && (
          <WaveTrendDashboardView
            watchlist={scannerWatchlist}
            watchlistCounts={scannerWatchlistCounts}
            allNseLoaded={scannerAllNseLoaded}
            cloudUserId={null}
            onWatchlistCountsChange={setScannerWatchlistCounts}
            onAllNseLoadedChange={setScannerAllNseLoaded}
            onWatchlistChange={setScannerWatchlist}
            onSelectSymbolForStrength={(symbol) =>
              setChartModal({ symbol, tf: '1D', tradeOverlay: null })
            }
            onOpenChartWithTf={(symbol, tf) =>
              setChartModal({ symbol, tf, tradeOverlay: null })
            }
          />
        )}

        {activeTab === 'htf' && (
          <HtfBacktestExplorer
            config={htfConfig}
            onConfigChange={setHtfConfig}
            result={htfResult}
            progress={htfProgress}
            onRunBacktest={handleRunHtfBacktest}
            onOpenChart={(symbol, tf, tradeOverlay) =>
              setChartModal({ symbol, tf, tradeOverlay: tradeOverlay ?? null })
            }
          />
        )}

        {activeTab === 'backtest' && (
          <BacktestExplorer
            config={backtestConfig}
            onConfigChange={setBacktestConfig}
            result={backtestResult}
            progress={backtestProgress}
            onRunBacktest={handleRunBacktest}
            onOpenChart={(symbol, tf, tradeOverlay) =>
              setChartModal({ symbol, tf, tradeOverlay: tradeOverlay ?? null })
            }
          />
        )}

        {activeTab === 'settings' && (
          <SettingsPanel
            dataFeedStatus={dataFeedStatus}
            warehouseSummary={warehouseSummary}
            onRefreshDataFeed={fetchDataFeed}
            onRefreshWarehouse={fetchWarehouse}
          />
        )}
      </main>

      {chartModal && (
        <ChartModal
          symbol={chartModal.symbol}
          initialTf={chartModal.tf}
          activeProvider={dataFeedStatus?.activeProvider ?? 'yahoo'}
          tradeOverlay={chartModal.tradeOverlay}
          alertRiskOverlay={chartModal.alertRiskOverlay}
          onClose={() => setChartModal(null)}
        />
      )}
    </div>
  );
}
