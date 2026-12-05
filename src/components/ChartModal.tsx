import { useEffect, useRef, useState } from 'react';
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  LineSeries,
  LineStyle,
  createChart,
  createSeriesMarkers,
  type IChartApi,
  type SeriesMarker,
  type Time,
} from 'lightweight-charts';
import { X, Layers, Activity } from 'lucide-react';
import type { ChartModalPayload, ScanTf, SignalDirection } from '../types/lab';

export interface ChartModalRequest {
  symbol: string;
  timeframe: ScanTf;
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

interface ChartModalProps {
  request: ChartModalRequest | null;
  onClose: () => void;
}

const TFS: ScanTf[] = ['1m', '5m', '15m', '60m'];

function formatIstChartTime(t: Time): string {
  const sec = typeof t === 'number' ? t : Number(t);
  if (!Number.isFinite(sec)) return '';
  return new Date(sec * 1000).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export default function ChartModal({ request, onClose }: ChartModalProps) {
  const [activeTf, setActiveTf] = useState<ScanTf>(request?.timeframe ?? '5m');
  const [data, setData] = useState<ChartModalPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showSmcZones, setShowSmcZones] = useState(true);
  const [showExtraTsi, setShowExtraTsi] = useState(true);

  const priceContainerRef = useRef<HTMLDivElement | null>(null);
  const oscContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (request) {
      setActiveTf(request.timeframe);
    }
  }, [request]);

  useEffect(() => {
    if (!request) return;
    let cancelled = false;
    setLoading(true);
    setError(null);

    fetch(`/api/chart/${encodeURIComponent(request.symbol)}?tf=${encodeURIComponent(activeTf)}`)
      .then(async (res) => {
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
        return json as ChartModalPayload;
      })
      .then((payload) => {
        if (!cancelled) {
          setData({
            ...payload,
            tradeOverlay:
              request.tradeOverlay && activeTf === request.timeframe ? request.tradeOverlay : null,
          });
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load chart');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [request, activeTf]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    if (request) {
      window.addEventListener('keydown', onKey);
    }
    return () => window.removeEventListener('keydown', onKey);
  }, [request, onClose]);

  useEffect(() => {
    if (!data || !priceContainerRef.current || !oscContainerRef.current) return;
    if (data.candles.length === 0) return;

    const priceEl = priceContainerRef.current;
    const oscEl = oscContainerRef.current;

    const commonLayout = {
      background: { type: ColorType.Solid, color: '#0B0F17' },
      textColor: '#94A3B8',
      fontFamily: "'JetBrains Mono', monospace",
      fontSize: 11,
    };

    const priceChart: IChartApi = createChart(priceEl, {
      width: priceEl.clientWidth,
      height: priceEl.clientHeight,
      layout: commonLayout,
      grid: {
        vertLines: { color: '#151D2C' },
        horzLines: { color: '#151D2C' },
      },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: '#1F2937' },
      timeScale: {
        timeVisible: true,
        secondsVisible: false,
        borderColor: '#1F2937',
        rightOffset: 6,
      },
      localization: { timeFormatter: formatIstChartTime },
    });

    const oscChart: IChartApi = createChart(oscEl, {
      width: oscEl.clientWidth,
      height: oscEl.clientHeight,
      layout: commonLayout,
      grid: {
        vertLines: { color: '#151D2C' },
        horzLines: { color: '#151D2C' },
      },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: '#1F2937' },
      timeScale: {
        timeVisible: true,
        secondsVisible: false,
        borderColor: '#1F2937',
        rightOffset: 6,
      },
      localization: { timeFormatter: formatIstChartTime },
    });

    // --- TOP PANE: Candlesticks + SMC Overlays ---
    const candleSeries = priceChart.addSeries(CandlestickSeries, {
      upColor: '#10B981',
      downColor: '#F43F5E',
      borderVisible: false,
      wickUpColor: '#10B981',
      wickDownColor: '#F43F5E',
    });

    candleSeries.setData(
      data.candles.map((c) => ({
        time: c.time as Time,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
      }))
    );

    // VWAP Line
    if (showSmcZones && data.smc?.chart.vwap.length) {
      const vwapSeries = priceChart.addSeries(LineSeries, {
        color: '#38BDF8',
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        priceLineVisible: false,
        lastValueVisible: false,
        title: 'VWAP',
      });
      vwapSeries.setData(
        data.smc.chart.vwap.map((v) => ({
          time: v.time as Time,
          value: v.value,
        }))
      );
    }

    // PDH / PDL / OB / FVG Horizontal Price Lines
    if (showSmcZones && data.smc) {
      const { pdh, pdl, or_hi, or_lo } = data.smc.liquidity;
      if (pdh != null) {
        candleSeries.createPriceLine({
          price: pdh,
          color: '#F59E0B',
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: 'PDH',
        });
      }
      if (pdl != null) {
        candleSeries.createPriceLine({
          price: pdl,
          color: '#38BDF8',
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: 'PDL',
        });
      }
      if (or_hi != null) {
        candleSeries.createPriceLine({
          price: or_hi,
          color: '#94A3B8',
          lineWidth: 1,
          lineStyle: LineStyle.Dotted,
          axisLabelVisible: false,
          title: 'OR-Hi',
        });
      }
      if (or_lo != null) {
        candleSeries.createPriceLine({
          price: or_lo,
          color: '#94A3B8',
          lineWidth: 1,
          lineStyle: LineStyle.Dotted,
          axisLabelVisible: false,
          title: 'OR-Lo',
        });
      }

      // Top 2 nearest active Order Blocks & Top 2 FVGs
      for (const ob of data.smc.order_blocks.slice(0, 2)) {
        candleSeries.createPriceLine({
          price: (ob.lo + ob.hi) / 2,
          color: ob.dir > 0 ? 'rgba(16, 185, 129, 0.7)' : 'rgba(244, 63, 94, 0.7)',
          lineWidth: 1,
          lineStyle: LineStyle.LargeDashed,
          axisLabelVisible: false,
          title: ob.dir > 0 ? 'Bull OB' : 'Bear OB',
        });
      }
      for (const fvg of data.smc.fvgs.slice(0, 2)) {
        candleSeries.createPriceLine({
          price: (fvg.lo + fvg.hi) / 2,
          color: fvg.dir > 0 ? 'rgba(56, 189, 248, 0.55)' : 'rgba(251, 146, 60, 0.55)',
          lineWidth: 1,
          lineStyle: LineStyle.SparseDotted,
          axisLabelVisible: false,
          title: fvg.dir > 0 ? 'Bull FVG' : 'Bear FVG',
        });
      }
    }

    // Structure Break (CHoCH / BOS) + Backtest Entry/Exit Markers
    const priceMarkers: SeriesMarker<Time>[] = [];
    if (showSmcZones && data.smc?.chart.events.length) {
      for (const ev of data.smc.chart.events.slice(-18)) {
        priceMarkers.push({
          time: ev.time as Time,
          position: ev.dir === 'bull' ? 'belowBar' : 'aboveBar',
          color: ev.type === 'CHoCH' ? (ev.dir === 'bull' ? '#22D3EE' : '#FB7185') : '#64748B',
          shape: ev.dir === 'bull' ? 'arrowUp' : 'arrowDown',
          text: ev.type,
        });
      }
    }

    if (data.tradeOverlay) {
      const ov = data.tradeOverlay;
      priceMarkers.push({
        time: ov.entryTime as Time,
        position: ov.direction === 'BULL' ? 'belowBar' : 'aboveBar',
        color: ov.direction === 'BULL' ? '#10B981' : '#F43F5E',
        shape: ov.direction === 'BULL' ? 'arrowUp' : 'arrowDown',
        text: `ENTRY ${ov.entryPrice}`,
      });
      priceMarkers.push({
        time: ov.exitTime as Time,
        position: ov.direction === 'BULL' ? 'aboveBar' : 'belowBar',
        color: ov.netPct >= 0 ? '#34D399' : '#FB7185',
        shape: 'circle',
        text: `EXIT ${ov.netPct >= 0 ? '+' : ''}${ov.netPct}%`,
      });
    }

    if (priceMarkers.length > 0) {
      priceMarkers.sort((a, b) => Number(a.time) - Number(b.time));
      createSeriesMarkers(candleSeries, priceMarkers);
    }

    // --- BOTTOM PANE: 2x_TSI_WT Oscillator ---
    const wt1Series = oscChart.addSeries(LineSeries, {
      color: '#22D3EE',
      lineWidth: 2,
      priceLineVisible: false,
      title: 'CTF WT1',
    });
    const wt2Series = oscChart.addSeries(LineSeries, {
      color: '#F43F5E',
      lineWidth: 1,
      priceLineVisible: false,
      title: 'CTF WT2',
    });
    const htfWt1Series = oscChart.addSeries(LineSeries, {
      color: 'rgba(34, 211, 238, 0.45)',
      lineWidth: 2,
      lineStyle: LineStyle.Dashed,
      priceLineVisible: false,
      title: `HTF1 (${data.htf1}) WT1`,
    });
    const ctfTsiSeries = oscChart.addSeries(LineSeries, {
      color: '#FACC15',
      lineWidth: 1,
      priceLineVisible: false,
      title: 'CTF TSI',
    });
    const htfTsiSeries = oscChart.addSeries(LineSeries, {
      color: '#F59E0B',
      lineWidth: 3,
      priceLineVisible: false,
      title: `HTF1 (${data.htf1}) TSI`,
    });
    const htfTsiSigSeries = oscChart.addSeries(LineSeries, {
      color: '#E2E8F0',
      lineWidth: 2,
      lineStyle: LineStyle.Dotted,
      priceLineVisible: false,
      title: 'HTF1 TSI Sig',
    });

    wt1Series.setData(data.indicatorBars.map((b) => ({ time: b.time as Time, value: b.wt1 })));
    wt2Series.setData(data.indicatorBars.map((b) => ({ time: b.time as Time, value: b.wt2 })));
    htfWt1Series.setData(
      data.indicatorBars
        .filter((b) => Number.isFinite(b.htfWt1))
        .map((b) => ({ time: b.time as Time, value: b.htfWt1 }))
    );
    ctfTsiSeries.setData(
      data.indicatorBars
        .filter((b) => Number.isFinite(b.scaledTsi))
        .map((b) => ({ time: b.time as Time, value: b.scaledTsi }))
    );
    htfTsiSeries.setData(
      data.indicatorBars
        .filter((b) => Number.isFinite(b.htfScaledTsi))
        .map((b) => ({ time: b.time as Time, value: b.htfScaledTsi }))
    );
    htfTsiSigSeries.setData(
      data.indicatorBars
        .filter((b) => Number.isFinite(b.htfScaledTsiSig))
        .map((b) => ({ time: b.time as Time, value: b.htfScaledTsiSig }))
    );

    // Extra 5m / 15m Specific TSI Overlays
    if (showExtraTsi) {
      const extra5mPts = data.indicatorBars.filter((b) => b.extraTsi5m != null);
      if (extra5mPts.length > 0) {
        const s5 = oscChart.addSeries(LineSeries, {
          color: '#E879F9',
          lineWidth: 1,
          priceLineVisible: false,
          title: '5m TSI',
        });
        s5.setData(extra5mPts.map((b) => ({ time: b.time as Time, value: b.extraTsi5m as number })));
      }
      const extra15mPts = data.indicatorBars.filter((b) => b.extraTsi15m != null);
      if (extra15mPts.length > 0) {
        const s15 = oscChart.addSeries(LineSeries, {
          color: '#FB923C',
          lineWidth: 1,
          priceLineVisible: false,
          title: '15m TSI',
        });
        s15.setData(extra15mPts.map((b) => ({ time: b.time as Time, value: b.extraTsi15m as number })));
      }
    }

    // OB / OS Horizontal Levels (±60, ±53, 0)
    for (const lvl of [
      { v: 60, c: 'rgba(244,63,94,0.55)', label: '+60 OB1' },
      { v: 53, c: 'rgba(244,63,94,0.35)', label: '+53 OB2' },
      { v: 0, c: 'rgba(148,163,184,0.35)', label: '0' },
      { v: -53, c: 'rgba(16,185,129,0.35)', label: '-53 OS2' },
      { v: -60, c: 'rgba(16,185,129,0.55)', label: '-60 OS1' },
    ]) {
      wt1Series.createPriceLine({
        price: lvl.v,
        color: lvl.c,
        lineWidth: 1,
        lineStyle: lvl.v === 0 ? LineStyle.Solid : LineStyle.Dotted,
        axisLabelVisible: true,
        title: lvl.label,
      });
    }

    // Pine Script Signal Markers on Oscillator Pane
    const oscMarkers: SeriesMarker<Time>[] = [];
    const priorityLabels = new Set([
      'TB',
      'TS',
      'SYNC_BULL',
      'SYNC_BEAR',
      '+B3',
      '+S3',
      '+B2',
      '+S2',
      'H-UP',
      'H-DN',
      'X_TSI_UP',
      'X_TSI_DN',
      'POI_BULL',
      'POI_BEAR',
      'PXT_BULL',
      'PXT_BEAR',
      '$2XB',
      '$2XS',
    ]);
    for (const b of data.indicatorBars) {
      const picked = b.signals.find((s) => priorityLabels.has(s));
      if (!picked) continue;
      const isBull =
        picked === 'TB' ||
        picked.includes('BULL') ||
        picked.includes('UP') ||
        picked.includes('B');
      oscMarkers.push({
        time: b.time as Time,
        position: isBull ? 'belowBar' : 'aboveBar',
        color: isBull ? '#4ADE80' : '#FB923C',
        shape: isBull ? 'arrowUp' : 'arrowDown',
        text: picked.replace(/_BULL|_BEAR/g, '').replace('X_TSI_', 'XTSI '),
      });
    }
    if (oscMarkers.length > 0) {
      oscMarkers.sort((a, b) => Number(a.time) - Number(b.time));
      createSeriesMarkers(wt1Series, oscMarkers.slice(-45));
    }

    // Sync visible logical range between Price & Oscillator panes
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

    const handleResize = () => {
      if (!priceEl || !oscEl) return;
      priceChart.applyOptions({ width: priceEl.clientWidth, height: priceEl.clientHeight });
      oscChart.applyOptions({ width: oscEl.clientWidth, height: oscEl.clientHeight });
    };
    window.addEventListener('resize', handleResize);

    return () => {
      window.removeEventListener('resize', handleResize);
      priceChart.remove();
      oscChart.remove();
    };
  }, [data, showSmcZones, showExtraTsi]);

  if (!request) return null;

  const lastBar = data?.indicatorBars[data.indicatorBars.length - 1] ?? null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label={`${request.symbol} interactive chart`}
      onClick={onClose}
    >
      <div
        className="flex h-[90vh] w-full max-w-[1360px] flex-col overflow-hidden rounded-xl border border-slate-800 bg-[#0B0F17] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 bg-[#111827] px-5 py-3">
          <div className="flex items-center gap-4">
            <h2 className="font-display text-lg font-bold tracking-tight text-slate-50">
              {request.symbol}
            </h2>
            <div className="flex items-center gap-2 text-xs text-slate-400 font-mono-num">
              <span>CTF {activeTf}</span>
              <span aria-hidden="true">·</span>
              <span>HTF1 {data?.htf1 ?? '—'}</span>
              <span aria-hidden="true">·</span>
              <span>HHTF {data?.hhtf ?? '—'}</span>
              {lastBar && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-slate-200">LTP ₹{lastBar.close.toFixed(2)}</span>
                </>
              )}
            </div>
          </div>

          <div className="flex items-center gap-3">
            {/* Timeframe Switcher */}
            <div className="flex items-center gap-1 rounded-lg bg-[#0B0F17] p-1 border border-slate-800">
              {TFS.map((tf) => (
                <button
                  key={tf}
                  type="button"
                  onClick={() => setActiveTf(tf)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    activeTf === tf
                      ? 'bg-sky-500/20 text-sky-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {tf === '60m' ? '1H' : tf}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => setShowSmcZones((v) => !v)}
              className={`flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                showSmcZones
                  ? 'border-sky-500/40 bg-sky-500/10 text-sky-300'
                  : 'border-slate-700 bg-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              <Layers className="h-3.5 w-3.5" />
              SMC Overlays
            </button>

            <button
              type="button"
              onClick={() => setShowExtraTsi((v) => !v)}
              className={`flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                showExtraTsi
                  ? 'border-amber-500/40 bg-amber-500/10 text-amber-300'
                  : 'border-slate-700 bg-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              <Activity className="h-3.5 w-3.5" />
              5m/15m TSI
            </button>

            <button
              type="button"
              onClick={onClose}
              aria-label="Close chart modal"
              className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100 transition-colors cursor-pointer"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        {/* Trade Overlay Strip (if opened from Backtest Audit Table) */}
        {data?.tradeOverlay && (
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800/80 bg-[#0F1522] px-5 py-2 text-xs font-mono-num">
            <div className="flex items-center gap-2 text-slate-300">
              <span className={data.tradeOverlay.direction === 'BULL' ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                {data.tradeOverlay.direction} REVERSAL TRADE
              </span>
              <span aria-hidden="true">·</span>
              <span className="text-slate-400">{data.tradeOverlay.setupName}</span>
            </div>
            <div className="flex items-center gap-3 text-slate-300">
              <span>Entry ₹{data.tradeOverlay.entryPrice.toFixed(2)}</span>
              <span aria-hidden="true">→</span>
              <span>Exit ₹{data.tradeOverlay.exitPrice.toFixed(2)}</span>
              <span aria-hidden="true">·</span>
              <span className={data.tradeOverlay.netPct >= 0 ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                {data.tradeOverlay.netPct >= 0 ? '+' : ''}
                {data.tradeOverlay.netPct.toFixed(2)}% net
              </span>
            </div>
          </div>
        )}

        {/* Dual Pane Body */}
        <div className="relative flex flex-1 flex-col min-h-0">
          {loading && (
            <div className="absolute inset-0 z-10 flex items-center justify-center bg-[#0B0F17]/80 text-sm text-slate-300">
              Computing zero-lookahead 2x_TSI_WT &amp; SMC layers for {request.symbol}...
            </div>
          )}
          {error && (
            <div className="flex flex-1 items-center justify-center p-8 text-sm text-rose-400">
              {error}
            </div>
          )}

          {!error && (
            <>
              <div className="relative flex-[62] min-h-0 border-b border-slate-800">
                <div className="pointer-events-none absolute left-3 top-2 z-10 flex flex-wrap items-center gap-3 text-[11px] text-slate-400 font-mono-num">
                  <span className="text-slate-200 font-medium">Price &amp; Smart Money Concepts</span>
                  {data?.smc?.vwap && <span className="text-sky-400">VWAP ₹{data.smc.vwap}</span>}
                  {data?.smc?.liquidity.pdh && <span className="text-amber-400">PDH ₹{data.smc.liquidity.pdh}</span>}
                  {data?.smc?.liquidity.pdl && <span className="text-sky-300">PDL ₹{data.smc.liquidity.pdl}</span>}
                  {data?.smc?.structure.last && (
                    <span className={data.smc.structure.last.dir === 'bull' ? 'text-emerald-400' : 'text-rose-400'}>
                      Last {data.smc.structure.last.type} ({data.smc.structure.last.dir}) @ ₹{data.smc.structure.last.level}
                    </span>
                  )}
                </div>
                <div ref={priceContainerRef} className="h-full w-full" />
              </div>

              <div className="relative flex-[38] min-h-0">
                <div className="pointer-events-none absolute left-3 top-2 z-10 flex flex-wrap items-center gap-3 text-[11px] text-slate-400 font-mono-num">
                  <span className="text-slate-200 font-medium">2x_TSI_WT Oscillator (EMA)</span>
                  {lastBar && (
                    <>
                      <span className="text-cyan-400">CTF WT {lastBar.wt1} / {lastBar.wt2}</span>
                      <span className="text-cyan-300/80">HTF1 WT {lastBar.htfWt1} ({lastBar.htfActiveState})</span>
                      <span className="text-yellow-400">CTF TSI {lastBar.scaledTsi}</span>
                      <span className="text-amber-400">HTF1 TSI {lastBar.htfScaledTsi} / {lastBar.htfScaledTsiSig}</span>
                      {lastBar.extraTsi5m != null && <span className="text-fuchsia-400">5m TSI {lastBar.extraTsi5m}</span>}
                      {lastBar.extraTsi15m != null && <span className="text-orange-400">15m TSI {lastBar.extraTsi15m}</span>}
                    </>
                  )}
                </div>
                <div ref={oscContainerRef} className="h-full w-full" />
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
