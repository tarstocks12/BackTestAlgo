import {
  CandlestickSeries,
  ColorType,
  createChart,
  createSeriesMarkers,
  LineSeries,
  LineStyle,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import { X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  ChartModalPayload,
  DataProviderId,
  OiProfileSummary,
  ScanTf,
  SignalDirection,
} from '../types/lab';
import { TvLink } from './TvLink';

interface TradeOverlay {
  direction: SignalDirection;
  entryTime: number;
  entryPrice: number;
  exitTime: number;
  exitPrice: number;
  netPct: number;
  score?: number;
}

interface AlertRiskOverlay {
  direction: SignalDirection;
  entryPrice: number;
  atr14: number;
  stopLoss: number;
  targetPrice: number;
  riskReward: number;
  volRatio?: number;
  vwapDistAtr?: number;
  label?: string;
  slMultLabel?: string;
  tpMultLabel?: string;
  alwaysShow?: boolean;
}

interface ChartModalProps {
  symbol: string;
  initialTf: ScanTf;
  activeProvider?: DataProviderId;
  tradeOverlay?: TradeOverlay | null;
  alertRiskOverlay?: AlertRiskOverlay | null;
  onClose: () => void;
}

const ALL_TFS: { id: ScanTf; label: string }[] = [
  { id: '5m', label: '5m' },
  { id: '60m', label: '1H' },
  { id: '1D', label: '1D' },
  { id: '1W', label: '1W' },
];

function fmtTf(tf: string): string {
  return tf === '60m' ? '1H' : tf;
}

function fmtSigned(n: number, digits = 1): string {
  const s = n > 0 ? '+' : '';
  return `${s}${n.toFixed(digits)}`;
}

function fmtInr(val: number): string {
  if (!Number.isFinite(val)) return '—';
  return val >= 1000
    ? val.toLocaleString('en-IN', { maximumFractionDigits: 1 })
    : val.toFixed(val % 1 === 0 ? 0 : 1);
}

export function ChartModal({
  symbol,
  initialTf,
  activeProvider = 'yahoo',
  tradeOverlay,
  alertRiskOverlay,
  onClose,
}: ChartModalProps) {
  const [tf, setTf] = useState<ScanTf>(initialTf);
  const [data, setData] = useState<ChartModalPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [oiProfile, setOiProfile] = useState<OiProfileSummary | null>(null);
  const [oiLoading, setOiLoading] = useState(false);

  const [showHtfWt, setShowHtfWt] = useState(true);
  const [showCtfTsi, setShowCtfTsi] = useState(true);
  const [showHtfTsi, setShowHtfTsi] = useState(true);
  const [showOiLevels, setShowOiLevels] = useState(true);

  const priceContainerRef = useRef<HTMLDivElement | null>(null);
  const oscContainerRef = useRef<HTMLDivElement | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const oiPriceLinesRef = useRef<IPriceLine[]>([]);
  const [chartReadySeq, setChartReadySeq] = useState(0);

  const isUpstoxActive =
    activeProvider === 'upstox_readonly' || data?.providerUsed === 'upstox_readonly';

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetch(`/api/chart/${encodeURIComponent(symbol)}?tf=${encodeURIComponent(tf)}`)
      .then(async (res) => {
        const body = await res.json();
        if (!res.ok) throw new Error(body.error || 'Failed to load chart');
        return body as ChartModalPayload;
      })
      .then((payload) => {
        if (!cancelled) {
          setData(payload);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Chart fetch error');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [symbol, tf]);

  // Strictly Upstox-Only on-demand OI Profile fetch for ChartModal (0 calls in Yahoo mode)
  useEffect(() => {
    if (activeProvider !== 'upstox_readonly') {
      setOiProfile(null);
      setOiLoading(false);
      return;
    }
    let cancelled = false;
    setOiLoading(true);
    const atrParam =
      alertRiskOverlay?.atr14 != null && alertRiskOverlay.atr14 > 0
        ? `?atr14=${encodeURIComponent(String(alertRiskOverlay.atr14))}`
        : '';
    fetch(`/api/oi/profile/${encodeURIComponent(symbol)}${atrParam}`)
      .then(async (res) => (res.ok ? res.json() : null))
      .then((body: { enabled?: boolean; profile?: OiProfileSummary | null } | null) => {
        if (!cancelled) {
          setOiProfile(body?.enabled && body.profile ? body.profile : null);
        }
      })
      .catch(() => {
        if (!cancelled) setOiProfile(null);
      })
      .finally(() => {
        if (!cancelled) setOiLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [symbol, activeProvider, alertRiskOverlay?.atr14]);

  const activeBar = useMemo(() => {
    if (!data || data.indicatorBars.length === 0) return null;
    if (tradeOverlay && tf === initialTf) {
      const exact = data.indicatorBars.find((b) => b.time >= tradeOverlay.entryTime);
      if (exact) return exact;
    }
    return data.indicatorBars[data.indicatorBars.length - 1];
  }, [data, tradeOverlay, tf, initialTf]);

  useEffect(() => {
    if (!data || !priceContainerRef.current || !oscContainerRef.current) return;
    if (data.candles.length === 0) return;

    const priceEl = priceContainerRef.current;
    const oscEl = oscContainerRef.current;

    const commonOpts = {
      layout: {
        background: { type: ColorType.Solid, color: '#090d14' },
        textColor: '#94a3b8',
        fontFamily: 'JetBrains Mono, ui-monospace, monospace',
        fontSize: 11,
      },
      grid: {
        vertLines: { color: '#141c2b' },
        horzLines: { color: '#141c2b' },
      },
      crosshair: {
        vertLine: { color: '#475569', labelBackgroundColor: '#1e293b' },
        horzLine: { color: '#475569', labelBackgroundColor: '#1e293b' },
      },
      rightPriceScale: {
        borderColor: '#1e293b',
      },
      timeScale: {
        borderColor: '#1e293b',
        timeVisible: tf === '5m' || tf === '60m',
        secondsVisible: false,
      },
    };

    const priceChart: IChartApi = createChart(priceEl, {
      ...commonOpts,
      width: priceEl.clientWidth,
      height: 310,
    });

    const oscChart: IChartApi = createChart(oscEl, {
      ...commonOpts,
      width: oscEl.clientWidth,
      height: 220,
    });

    // 1. Clean Candlesticks
    const candleSeries = priceChart.addSeries(CandlestickSeries, {
      upColor: '#10b981',
      downColor: '#f43f5e',
      borderVisible: false,
      wickUpColor: '#10b981',
      wickDownColor: '#f43f5e',
    });

    candleSeries.setData(
      data.candles.map((c) => ({
        time: c.time as UTCTimestamp,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
      }))
    );
    candleSeriesRef.current = candleSeries;
    oiPriceLinesRef.current = [];
    setChartReadySeq((s) => s + 1);

    // Entry & Exit markers when opened from a backtest trade
    if (tradeOverlay && tf === initialTf) {
      const markers: SeriesMarker<Time>[] = [];
      const firstT = data.candles[0].time;
      const lastT = data.candles[data.candles.length - 1].time;
      const isBull = tradeOverlay.direction === 'BULL';

      if (tradeOverlay.entryTime >= firstT && tradeOverlay.entryTime <= lastT) {
        markers.push({
          time: tradeOverlay.entryTime as UTCTimestamp,
          position: isBull ? 'belowBar' : 'aboveBar',
          color: isBull ? '#10b981' : '#f43f5e',
          shape: isBull ? 'arrowUp' : 'arrowDown',
          text: `${isBull ? 'LONG' : 'SHORT'} @ ${tradeOverlay.entryPrice.toFixed(1)}`,
        });
      }
      if (tradeOverlay.exitTime >= firstT && tradeOverlay.exitTime <= lastT) {
        markers.push({
          time: tradeOverlay.exitTime as UTCTimestamp,
          position: isBull ? 'aboveBar' : 'belowBar',
          color: tradeOverlay.netPct >= 0 ? '#38bdf8' : '#fbbf24',
          shape: 'circle',
          text: `EXIT ${fmtSigned(tradeOverlay.netPct, 2)}%`,
        });
      }
      markers.sort((a, b) => Number(a.time) - Number(b.time));
      if (markers.length > 0) {
        createSeriesMarkers(candleSeries, markers);
      }
    }

    // 2. Synced Pure Oscillator Sub-Pane
    const bars = data.indicatorBars;

    const wt1Series = oscChart.addSeries(LineSeries, {
      color: '#10b981',
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: true,
      title: 'CTF WT1',
    });
    wt1Series.setData(bars.map((b) => ({ time: b.time as UTCTimestamp, value: b.wt1 })));

    const wt2Series = oscChart.addSeries(LineSeries, {
      color: '#f43f5e',
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: false,
      title: 'CTF WT2',
    });
    wt2Series.setData(bars.map((b) => ({ time: b.time as UTCTimestamp, value: b.wt2 })));

    if (showHtfWt) {
      const htfWt1Series = oscChart.addSeries(LineSeries, {
        color: '#38bdf8',
        lineWidth: 2,
        lineStyle: LineStyle.Dashed,
        priceLineVisible: false,
        lastValueVisible: true,
        title: `HTF(${fmtTf(data.htf1)}) WT1`,
      });
      htfWt1Series.setData(bars.map((b) => ({ time: b.time as UTCTimestamp, value: b.htfWt1 })));

      const htfWt2Series = oscChart.addSeries(LineSeries, {
        color: '#64748b',
        lineWidth: 1,
        lineStyle: LineStyle.Dotted,
        priceLineVisible: false,
        lastValueVisible: false,
        title: `HTF(${fmtTf(data.htf1)}) WT2`,
      });
      htfWt2Series.setData(bars.map((b) => ({ time: b.time as UTCTimestamp, value: b.htfWt2 })));
    }

    if (showCtfTsi) {
      const ctfTsiSeries = oscChart.addSeries(LineSeries, {
        color: '#fbbf24',
        lineWidth: 1,
        priceLineVisible: false,
        lastValueVisible: true,
        title: 'CTF TSI',
      });
      ctfTsiSeries.setData(bars.map((b) => ({ time: b.time as UTCTimestamp, value: b.scaledTsi })));
    }

    if (showHtfTsi) {
      const htfTsiSeries = oscChart.addSeries(LineSeries, {
        color: '#a78bfa',
        lineWidth: 2,
        lineStyle: LineStyle.Dashed,
        priceLineVisible: false,
        lastValueVisible: true,
        title: `HTF(${fmtTf(data.htf1)}) TSI`,
      });
      htfTsiSeries.setData(bars.map((b) => ({ time: b.time as UTCTimestamp, value: b.htfTsi })));
    }

    // Reference threshold levels: ±40, ±53, ±60, 0
    const refLevels: { price: number; color: string; title: string; style: LineStyle }[] = [
      { price: 60, color: 'rgba(244,63,94,0.45)', title: '+60', style: LineStyle.Solid },
      { price: 53, color: 'rgba(244,63,94,0.3)', title: '+53', style: LineStyle.Dashed },
      { price: 40, color: 'rgba(251,191,36,0.28)', title: '+40', style: LineStyle.Dotted },
      { price: 0, color: 'rgba(148,163,184,0.25)', title: '0', style: LineStyle.Solid },
      { price: -40, color: 'rgba(56,189,248,0.28)', title: '-40', style: LineStyle.Dotted },
      { price: -53, color: 'rgba(16,185,129,0.3)', title: '-53', style: LineStyle.Dashed },
      { price: -60, color: 'rgba(16,185,129,0.45)', title: '-60', style: LineStyle.Solid },
    ];
    for (const lvl of refLevels) {
      wt1Series.createPriceLine({
        price: lvl.price,
        color: lvl.color,
        lineWidth: 1,
        lineStyle: lvl.style,
        axisLabelVisible: true,
        title: lvl.title,
      });
    }

    // Two-way logical range sync
    let syncing = false;
    priceChart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
      if (syncing || !range) return;
      syncing = true;
      oscChart.timeScale().setVisibleLogicalRange(range);
      syncing = false;
    });
    oscChart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
      if (syncing || !range) return;
      syncing = true;
      priceChart.timeScale().setVisibleLogicalRange(range);
      syncing = false;
    });

    priceChart.timeScale().fitContent();

    const ro = new ResizeObserver(() => {
      if (priceEl.clientWidth > 0) {
        priceChart.applyOptions({ width: priceEl.clientWidth });
      }
      if (oscEl.clientWidth > 0) {
        oscChart.applyOptions({ width: oscEl.clientWidth });
      }
    });
    ro.observe(priceEl);

    return () => {
      ro.disconnect();
      candleSeriesRef.current = null;
      oiPriceLinesRef.current = [];
      priceChart.remove();
      oscChart.remove();
    };
  }, [data, tf, initialTf, tradeOverlay, showHtfWt, showCtfTsi, showHtfTsi]);

  // Attach/detach Upstox OI horizontal levels cleanly on candlestick series without recreating chart
  useEffect(() => {
    const series = candleSeriesRef.current;
    if (!series) return;

    for (const line of oiPriceLinesRef.current) {
      try {
        series.removePriceLine(line);
      } catch {
        // ignore if already removed
      }
    }
    oiPriceLinesRef.current = [];

    if (!isUpstoxActive || !showOiLevels || !oiProfile) return;

    const specs: {
      price: number;
      color: string;
      lineWidth: 1 | 2;
      lineStyle: LineStyle;
      title: string;
    }[] = [];

    if (oiProfile.supportStrike > 0) {
      specs.push({
        price: oiProfile.supportStrike,
        color: '#10b981',
        lineWidth: 2,
        lineStyle: LineStyle.Dashed,
        title: `OI Sup ₹${fmtInr(oiProfile.supportStrike)}`,
      });
    }
    if (oiProfile.resistanceStrike > 0) {
      specs.push({
        price: oiProfile.resistanceStrike,
        color: '#f43f5e',
        lineWidth: 2,
        lineStyle: LineStyle.Dashed,
        title: `OI Res ₹${fmtInr(oiProfile.resistanceStrike)}`,
      });
    }
    if (oiProfile.maxPainStrike > 0) {
      specs.push({
        price: oiProfile.maxPainStrike,
        color: '#fbbf24',
        lineWidth: 1,
        lineStyle: LineStyle.Dotted,
        title: `Max Pain ₹${fmtInr(oiProfile.maxPainStrike)}`,
      });
    }
    if (oiProfile.expectedBullTarget > 0 && oiProfile.atmStraddle > 0) {
      specs.push({
        price: oiProfile.expectedBullTarget,
        color: 'rgba(56,189,248,0.75)',
        lineWidth: 1,
        lineStyle: LineStyle.SparseDotted,
        title: `EM +${oiProfile.expectedMovePct.toFixed(1)}%`,
      });
    }
    if (oiProfile.expectedBearFloor > 0 && oiProfile.atmStraddle > 0) {
      specs.push({
        price: oiProfile.expectedBearFloor,
        color: 'rgba(251,113,133,0.75)',
        lineWidth: 1,
        lineStyle: LineStyle.SparseDotted,
        title: `EM -${oiProfile.expectedMovePct.toFixed(1)}%`,
      });
    }

    const created: IPriceLine[] = [];
    for (const spec of specs) {
      created.push(
        series.createPriceLine({
          price: spec.price,
          color: spec.color,
          lineWidth: spec.lineWidth,
          lineStyle: spec.lineStyle,
          axisLabelVisible: true,
          title: spec.title,
        })
      );
    }
    oiPriceLinesRef.current = created;
  }, [isUpstoxActive, showOiLevels, oiProfile, chartReadySeq]);

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-6xl rounded-xl border border-slate-700/80 bg-[#0b1019] shadow-2xl overflow-hidden flex flex-col max-h-[92vh]"
      >
        {/* Compact Header */}
        <div className="px-5 py-3.5 border-b border-slate-800 bg-[#090d14] flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <h3 className="font-mono-num text-base font-semibold text-slate-100">{symbol}</h3>
            <TvLink symbol={symbol} label="TradingView" />

            {/* 4-Timeframe Switcher */}
            <div className="inline-flex rounded-lg border border-slate-700 bg-[#0d131f] p-0.5">
              {ALL_TFS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setTf(item.id)}
                  className={`px-2.5 py-1 rounded-md text-xs font-mono-num font-medium transition-colors ${
                    tf === item.id
                      ? 'bg-sky-500/20 text-sky-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>

            {tradeOverlay && tf === initialTf && (
              <span className="font-mono-num text-xs text-slate-300">
                <strong
                  className={
                    tradeOverlay.direction === 'BULL' ? 'text-emerald-400' : 'text-rose-400'
                  }
                >
                  {tradeOverlay.direction}
                </strong>{' '}
                Entry ₹{tradeOverlay.entryPrice.toFixed(2)} → Exit ₹{tradeOverlay.exitPrice.toFixed(2)} (
                <span className={tradeOverlay.netPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                  {fmtSigned(tradeOverlay.netPct, 2)}%
                </span>
                )
              </span>
            )}
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close chart modal"
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Exact Levels & Bar Freshness Readout Bar */}
        {activeBar && data && (
          <div className="px-5 py-2.5 border-b border-slate-800/80 bg-[#0d131f] flex flex-wrap items-center justify-between gap-3 text-xs font-mono-num">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
              <span>
                <span className="text-slate-500">CTF WT: </span>
                <span className="text-emerald-400 font-medium">{fmtSigned(activeBar.wt1, 1)}</span>
                <span className="text-slate-400">
                  {' '}
                  / {fmtSigned(activeBar.wt2, 1)} · {activeBar.wtRegime} ({activeBar.ctfWtBars}b)
                </span>
              </span>

              <span>
                <span className="text-slate-500">CTF TSI: </span>
                <span className="text-amber-300 font-medium">
                  {fmtSigned(activeBar.scaledTsi, 1)}
                </span>
                <span className="text-slate-400">
                  {' '}
                  · {activeBar.tsiRegime} ({activeBar.ctfTsiBars}b)
                </span>
              </span>

              <span>
                <span className="text-slate-500">HTF({fmtTf(data.htf1)}) WT: </span>
                <span className="text-sky-400 font-medium">{fmtSigned(activeBar.htfWt1, 1)}</span>
                <span className="text-slate-400">
                  {' '}
                  · {activeBar.htfWtRegime} ({activeBar.htfWtBars}b)
                </span>
              </span>

              <span>
                <span className="text-slate-500">HTF({fmtTf(data.htf1)}) TSI: </span>
                <span className="text-violet-400 font-medium">{fmtSigned(activeBar.htfTsi, 1)}</span>
                <span className="text-slate-400">
                  {' '}
                  · {activeBar.htfTsiRegime} ({activeBar.htfTsiBars}b)
                </span>
              </span>
            </div>

            {/* Series visibility toggles */}
            <div className="flex items-center gap-3 text-[11px] font-sans">
              <label className="inline-flex items-center gap-1.5 text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={showHtfWt}
                  onChange={(e) => setShowHtfWt(e.target.checked)}
                  className="accent-sky-400"
                />
                <span>HTF WT</span>
              </label>
              <label className="inline-flex items-center gap-1.5 text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={showCtfTsi}
                  onChange={(e) => setShowCtfTsi(e.target.checked)}
                  className="accent-amber-400"
                />
                <span>CTF TSI</span>
              </label>
              <label className="inline-flex items-center gap-1.5 text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={showHtfTsi}
                  onChange={(e) => setShowHtfTsi(e.target.checked)}
                  className="accent-violet-400"
                />
                <span>HTF TSI</span>
              </label>
              {isUpstoxActive && oiProfile && (
                <label className="inline-flex items-center gap-1.5 text-emerald-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={showOiLevels}
                    onChange={(e) => setShowOiLevels(e.target.checked)}
                    className="accent-emerald-400"
                  />
                  <span>OI Levels</span>
                </label>
              )}
            </div>
          </div>
        )}

        {/* ATR(14) Risk Levels & Vol/VWAP Readout (Upstox-only for Live Alerts; always shown for Swing Trades overlay) */}
        {data &&
          (alertRiskOverlay &&
          tf === initialTf &&
          (alertRiskOverlay.alwaysShow || data.providerUsed === 'upstox_readonly') ? (
            <div className="px-5 py-2 border-b border-slate-800/80 bg-[#0b111b] flex flex-wrap items-center gap-x-4 gap-y-1 text-xs font-mono-num">
              <span className="text-slate-400">
                {alertRiskOverlay.label ?? 'Upstox Risk'} ({alertRiskOverlay.direction}):
              </span>
              <span className="text-slate-200">
                ATR(14) ₹{alertRiskOverlay.atr14.toFixed(2)}
              </span>
              <span className="text-rose-300">
                SL ₹{alertRiskOverlay.stopLoss.toFixed(2)} ({alertRiskOverlay.slMultLabel ?? '1.2× ATR'})
              </span>
              <span className="text-emerald-300">
                Target ₹{alertRiskOverlay.targetPrice.toFixed(2)} (
                {alertRiskOverlay.tpMultLabel ?? '2.2× ATR'})
              </span>
              <span className="text-sky-300">
                R:R {alertRiskOverlay.riskReward.toFixed(2)}
              </span>
              {alertRiskOverlay.volRatio != null && (
                <span className="text-slate-300">
                  Vol {alertRiskOverlay.volRatio.toFixed(1)}×
                </span>
              )}
              {alertRiskOverlay.vwapDistAtr != null && (
                <span className="text-slate-300">
                  VWAP {fmtSigned(alertRiskOverlay.vwapDistAtr, 1)} ATR
                </span>
              )}
            </div>
          ) : data.providerUsed === 'upstox_readonly' && data.upstoxRiskLevels ? (
            <div className="px-5 py-2 border-b border-slate-800/80 bg-[#0b111b] flex flex-wrap items-center gap-x-4 gap-y-1 text-xs font-mono-num">
              <span className="text-slate-400">Upstox ATR(14) Levels:</span>
              <span className="text-slate-200">
                ATR ₹{data.upstoxRiskLevels.atr14.toFixed(2)}
              </span>
              <span className="text-emerald-300">
                Bull SL ₹{data.upstoxRiskLevels.stopLossBull.toFixed(2)} / Tgt ₹
                {data.upstoxRiskLevels.targetBull.toFixed(2)}
              </span>
              <span className="text-rose-300">
                Bear SL ₹{data.upstoxRiskLevels.stopLossBear.toFixed(2)} / Tgt ₹
                {data.upstoxRiskLevels.targetBear.toFixed(2)}
              </span>
              <span className="text-sky-300">
                R:R {data.upstoxRiskLevels.riskReward.toFixed(2)}
              </span>
              {data.upstoxRiskLevels.volRatio != null && (
                <span className="text-slate-300">
                  Vol {data.upstoxRiskLevels.volRatio.toFixed(1)}×
                </span>
              )}
              {data.upstoxRiskLevels.vwapDistAtr != null && (
                <span className="text-slate-300">
                  VWAP {fmtSigned(data.upstoxRiskLevels.vwapDistAtr, 1)} ATR
                </span>
              )}
            </div>
          ) : null)}

        {/* Upstox-Only Option Chain OI Profile Header Strip */}
        {isUpstoxActive && (oiProfile || oiLoading) && (
          <div className="px-5 py-2 border-b border-slate-800/80 bg-[#0a101a] flex flex-wrap items-center gap-x-4 gap-y-1 text-xs font-mono-num">
            {oiProfile ? (
              <>
                <span className="text-slate-400">
                  OI Profile <span className="text-slate-500">({oiProfile.expiryDate})</span>:
                </span>
                <span className="text-emerald-300">
                  Sup ₹{fmtInr(oiProfile.supportStrike)}{' '}
                  <span className="text-emerald-400/80">
                    ({fmtSigned(oiProfile.supportDistPct, 1)}%)
                  </span>
                  {oiProfile.nearSupport && (
                    <span className="ml-1.5 px-1.5 py-0.5 rounded bg-emerald-500/20 border border-emerald-500/40 text-[10px] font-bold text-emerald-300">
                      NEAR SUP
                    </span>
                  )}
                </span>
                <span className="text-rose-300">
                  Res ₹{fmtInr(oiProfile.resistanceStrike)}{' '}
                  <span className="text-rose-400/80">
                    ({fmtSigned(oiProfile.resistanceDistPct, 1)}%)
                  </span>
                  {oiProfile.nearResistance && (
                    <span className="ml-1.5 px-1.5 py-0.5 rounded bg-rose-500/20 border border-rose-500/40 text-[10px] font-bold text-rose-300">
                      NEAR RES
                    </span>
                  )}
                </span>
                <span className="text-amber-300">
                  Max Pain ₹{fmtInr(oiProfile.maxPainStrike)}
                </span>
                <span className="text-sky-300">PCR {oiProfile.pcr.toFixed(2)}</span>
                <span className="text-slate-200">
                  Exp. Move ±{oiProfile.expectedMovePct.toFixed(1)}%{' '}
                  <span className="text-slate-400">
                    (₹{fmtInr(oiProfile.expectedBearFloor)} – ₹{fmtInr(oiProfile.expectedBullTarget)})
                  </span>
                </span>
                {oiProfile.atmIv != null && (
                  <span className="text-slate-400">IV {oiProfile.atmIv.toFixed(1)}%</span>
                )}
              </>
            ) : (
              <span className="text-slate-500">Loading Upstox Option Chain OI profile...</span>
            )}
          </div>
        )}

        {/* Charts Body */}
        <div className="p-4 space-y-2 overflow-y-auto bg-[#090d14]">
          {loading ? (
            <div className="h-[540px] flex items-center justify-center text-sm text-slate-400">
              Loading {symbol} ({fmtTf(tf)}) candles &amp; EMA oscillators...
            </div>
          ) : error ? (
            <div className="h-[540px] flex items-center justify-center text-sm text-rose-300">
              {error}
            </div>
          ) : (
            <>
              <div className="text-[11px] text-slate-500 px-1 flex items-center justify-between">
                <span>
                  Candlesticks ({fmtTf(tf)}) · {data?.candles.length ?? 0} bars shown
                </span>
                <span className="font-mono-num">Source: {data?.providerUsed ?? 'yahoo'}</span>
              </div>
              <div ref={priceContainerRef} className="w-full rounded-lg overflow-hidden border border-slate-800/80" />

              <div className="text-[11px] text-slate-500 px-1 pt-1 flex flex-wrap items-center justify-between gap-2">
                <span>
                  Synced EMA WaveTrend (7/18/4) &amp; Normalized TSI (13/25/13) · Reference lines: ±40 / ±53 / ±60
                </span>
                <span className="font-mono-num flex items-center gap-3">
                  <span className="text-emerald-400">— CTF WT1</span>
                  <span className="text-sky-400">-- HTF WT1</span>
                  <span className="text-amber-300">— CTF TSI</span>
                  <span className="text-violet-400">-- HTF TSI</span>
                </span>
              </div>
              <div ref={oscContainerRef} className="w-full rounded-lg overflow-hidden border border-slate-800/80" />
            </>
          )}
        </div>
      </div>
    </div>
  );
}
