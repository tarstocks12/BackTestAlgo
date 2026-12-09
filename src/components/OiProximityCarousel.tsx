import { ChevronLeft, ChevronRight, Layers, RefreshCw, ShieldAlert } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  DataProviderId,
  OiProfileSummary,
  ScanTf,
  SignalDirection,
} from '../types/lab';
import type { AlertRiskOverlay } from './LiveAlertsBoard';
import { TvLink } from './TvLink';

export interface OiCarouselCandidate {
  id: string;
  symbol: string;
  timeframe: ScanTf;
  direction: SignalDirection;
  score: number;
  ltp: number;
  oi: OiProfileSummary;
  riskOverlay?: AlertRiskOverlay | null;
}

interface OiProximityCarouselProps {
  activeProvider?: DataProviderId;
  items: OiCarouselCandidate[];
  loading?: boolean;
  hydratedCount?: number;
  totalCandidateSymbols?: number;
  onOpenChart: (symbol: string, tf: ScanTf, alertRisk?: AlertRiskOverlay | null) => void;
}

function fmtTf(tf: ScanTf): string {
  return tf === '60m' ? '1H' : tf;
}

function fmtInr(val: number): string {
  if (!Number.isFinite(val)) return '—';
  return val >= 1000
    ? val.toLocaleString('en-IN', { maximumFractionDigits: 1 })
    : val.toFixed(val % 1 === 0 ? 0 : 1);
}

function fmtSignedPct(n: number): string {
  const s = n > 0 ? '+' : '';
  return `${s}${n.toFixed(2)}%`;
}

export function OiProximityCarousel({
  activeProvider = 'yahoo',
  items,
  loading = false,
  hydratedCount = 0,
  totalCandidateSymbols = 0,
  onOpenChart,
}: OiProximityCarouselProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [paused, setPaused] = useState(false);

  const sortedItems = useMemo(() => {
    return [...items].sort((a, b) => {
      const distA =
        a.direction === 'BULL'
          ? Math.abs(a.oi.supportDistPct)
          : Math.abs(a.oi.resistanceDistPct);
      const distB =
        b.direction === 'BULL'
          ? Math.abs(b.oi.supportDistPct)
          : Math.abs(b.oi.resistanceDistPct);
      if (Math.abs(distA - distB) > 0.05) return distA - distB;
      return b.score - a.score;
    });
  }, [items]);

  // Smooth auto-advancing horizontal scroll (pauses cleanly on hover / focus)
  useEffect(() => {
    if (activeProvider !== 'upstox_readonly' || paused || sortedItems.length <= 1) return;
    const id = window.setInterval(() => {
      const el = scrollRef.current;
      if (!el) return;
      const maxScroll = el.scrollWidth - el.clientWidth;
      if (maxScroll <= 8) return;
      const step = 308;
      if (el.scrollLeft + step >= maxScroll - 8) {
        el.scrollTo({ left: 0, behavior: 'smooth' });
      } else {
        el.scrollBy({ left: step, behavior: 'smooth' });
      }
    }, 4500);
    return () => window.clearInterval(id);
  }, [activeProvider, paused, sortedItems.length]);

  // Strictly active ONLY when Upstox Read-Only is the active provider
  if (activeProvider !== 'upstox_readonly') {
    return null;
  }

  function scrollByCard(dir: -1 | 1) {
    const el = scrollRef.current;
    if (!el) return;
    const step = 308;
    const maxScroll = el.scrollWidth - el.clientWidth;
    if (dir === 1 && el.scrollLeft + step >= maxScroll - 8) {
      el.scrollTo({ left: 0, behavior: 'smooth' });
    } else if (dir === -1 && el.scrollLeft <= 8) {
      el.scrollTo({ left: maxScroll, behavior: 'smooth' });
    } else {
      el.scrollBy({ left: dir * step, behavior: 'smooth' });
    }
  }

  // Compact single-line notice when 0 Top-20 symbols are currently within 1.5% of OI Support/Resistance
  if (sortedItems.length === 0) {
    return (
      <div className="rounded-xl border border-slate-800 bg-[#0d131f] px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2 text-slate-300">
          {loading ? (
            <RefreshCw className="w-3.5 h-3.5 text-sky-400 animate-spin shrink-0" />
          ) : (
            <Layers className="w-3.5 h-3.5 text-slate-400 shrink-0" />
          )}
          <span className="font-medium text-slate-200">
            {loading
              ? `Hydrating Upstox Option Chain OI (${hydratedCount}/${totalCandidateSymbols} Top-20 symbols)...`
              : '0 Top-20 symbols within 1.5% of OI Support/Resistance right now'}
          </span>
        </div>
        <span className="font-mono-num text-[11px] text-slate-500">
          {hydratedCount > 0
            ? `${hydratedCount} F&O chains checked · 12m cache`
            : 'Upstox OI Proximity Monitor'}
        </span>
      </div>
    );
  }

  const bullCount = sortedItems.filter((i) => i.direction === 'BULL').length;
  const bearCount = sortedItems.length - bullCount;

  return (
    <div
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocusCapture={() => setPaused(true)}
      onBlurCapture={() => setPaused(false)}
      className="rounded-xl border border-slate-800 bg-[#0d131f] overflow-hidden"
    >
      {/* Carousel Header */}
      <div className="px-4 py-2.5 border-b border-slate-800/80 bg-[#0a0f18] flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2.5">
          <ShieldAlert className="w-4 h-4 text-amber-400 shrink-0" />
          <span className="text-xs font-semibold text-slate-100">
            OI Proximity Alerts: {sortedItems.length} near Support / Resistance
          </span>
          <span className="font-mono-num text-[11px] text-slate-400">
            <span className="text-emerald-400">{bullCount} Bull Sup</span>
            <span className="text-slate-600"> · </span>
            <span className="text-rose-400">{bearCount} Bear Res</span>
          </span>
          {loading && (
            <span className="inline-flex items-center gap-1 font-mono-num text-[11px] text-sky-300">
              <RefreshCw className="w-3 h-3 animate-spin" />
              <span>
                Syncing OI ({hydratedCount}/{totalCandidateSymbols})
              </span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <span className="hidden sm:inline text-[11px] text-slate-500 mr-1">
            {paused ? 'Paused' : 'Auto-scroll'} · Click card for chart
          </span>
          <button
            type="button"
            onClick={() => scrollByCard(-1)}
            aria-label="Previous OI proximity alert"
            className="p-1 rounded-md border border-slate-700 bg-[#090d14] text-slate-300 hover:text-white hover:border-slate-500 transition-colors"
          >
            <ChevronLeft className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => scrollByCard(1)}
            aria-label="Next OI proximity alert"
            className="p-1 rounded-md border border-slate-700 bg-[#090d14] text-slate-300 hover:text-white hover:border-slate-500 transition-colors"
          >
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Horizontal Card Strip */}
      <div
        ref={scrollRef}
        className="p-3 flex gap-3 overflow-x-auto scroll-smooth snap-x snap-mandatory"
      >
        {sortedItems.map((item) => {
          const isBull = item.direction === 'BULL';
          const keyStrike = isBull ? item.oi.supportStrike : item.oi.resistanceStrike;
          const distPct = isBull ? item.oi.supportDistPct : item.oi.resistanceDistPct;
          const distLabel = isBull
            ? `${fmtSignedPct(distPct)} from Sup ₹${fmtInr(keyStrike)}`
            : `${distPct >= 0 ? '+' : ''}${distPct.toFixed(2)}% to Res ₹${fmtInr(keyStrike)}`;

          return (
            <div
              key={`${item.direction}-${item.id}`}
              role="button"
              tabIndex={0}
              onClick={() => onOpenChart(item.symbol, item.timeframe, item.riskOverlay ?? null)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onOpenChart(item.symbol, item.timeframe, item.riskOverlay ?? null);
                }
              }}
              className={`snap-start min-w-[292px] max-w-[304px] shrink-0 rounded-lg border p-3 text-left cursor-pointer transition-colors ${
                isBull
                  ? 'border-emerald-500/35 bg-[#091214] hover:border-emerald-400/65 hover:bg-[#0c1a1d]'
                  : 'border-rose-500/35 bg-[#140b12] hover:border-rose-400/65 hover:bg-[#1c0f19]'
              }`}
            >
              {/* Row 1: Direction Badge + Score */}
              <div className="flex items-center justify-between gap-2">
                <span
                  className={`font-mono-num text-[10px] font-bold tracking-wide uppercase ${
                    isBull ? 'text-emerald-400' : 'text-rose-400'
                  }`}
                >
                  {isBull ? 'BULL · NEAR SUPPORT' : 'BEAR · NEAR RESISTANCE'}
                </span>
                <span className="font-mono-num text-[11px] font-semibold text-slate-200">
                  Score {item.score}
                </span>
              </div>

              {/* Row 2: Symbol + Direct TradingView Link + Timeframe */}
              <div className="mt-1.5 flex items-center justify-between gap-2">
                <div className="inline-flex items-center gap-1.5 min-w-0">
                  <span className="font-mono-num text-sm font-bold text-slate-100 truncate">
                    {item.symbol}
                  </span>
                  <TvLink symbol={item.symbol} compact />
                </div>
                <span className="font-mono-num text-[11px] text-slate-400 shrink-0">
                  {fmtTf(item.timeframe)} · ₹{fmtInr(item.ltp || item.oi.spot)}
                </span>
              </div>

              {/* Row 3: Exact Key OI Strike + Distance % */}
              <div
                className={`mt-2 font-mono-num text-xs font-semibold ${
                  isBull ? 'text-emerald-300' : 'text-rose-300'
                }`}
              >
                {distLabel}
              </div>

              {/* Row 4: Max Pain, PCR, Expected Move */}
              <div className="mt-2 pt-2 border-t border-slate-800/80 flex items-center justify-between gap-2 font-mono-num text-[11px] text-slate-400">
                <span>
                  MP <span className="text-amber-300">₹{fmtInr(item.oi.maxPainStrike)}</span>
                </span>
                <span>
                  PCR <span className="text-sky-300">{item.oi.pcr.toFixed(2)}</span>
                </span>
                <span>
                  EM <span className="text-slate-200">±{item.oi.expectedMovePct.toFixed(1)}%</span>
                </span>
              </div>

              <div className="mt-1 font-mono-num text-[10px] text-slate-500 flex items-center justify-between">
                <span>
                  Exp. ₹{fmtInr(item.oi.expectedBearFloor)} – ₹{fmtInr(item.oi.expectedBullTarget)}
                </span>
                <span>{item.oi.expiryDate}</span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
