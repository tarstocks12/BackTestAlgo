import { TrendingDown, TrendingUp, X } from 'lucide-react';
import type { IntradayTop3Alert, ScanTf } from '../types/lab';
import { TvLink } from './TvLink';

interface Top3AlertToastStackProps {
  toasts: IntradayTop3Alert[];
  onDismiss: (id: string) => void;
  onDismissAll: () => void;
  onOpenChart: (symbol: string, tf: ScanTf) => void;
}

function fmtSigned(n: number, digits = 1): string {
  const s = n > 0 ? '+' : '';
  return `${s}${n.toFixed(digits)}`;
}

export function Top3AlertToastStack({
  toasts,
  onDismiss,
  onDismissAll,
  onOpenChart,
}: Top3AlertToastStackProps) {
  if (toasts.length === 0) return null;

  return (
    <div
      aria-live="polite"
      className="fixed bottom-4 right-4 z-40 w-[370px] max-w-[calc(100vw-2rem)] space-y-2.5"
    >
      {toasts.length > 1 && (
        <div className="flex items-center justify-between px-3 py-1.5 rounded-lg border border-slate-800 bg-[#090d14]/95 backdrop-blur text-xs text-slate-400">
          <span className="font-mono-num">{toasts.length} new Top-3 level hits</span>
          <button
            type="button"
            onClick={onDismissAll}
            className="text-sky-400 hover:text-sky-300 font-medium whitespace-nowrap"
          >
            Dismiss all
          </button>
        </div>
      )}

      {toasts.map((a) => {
        const isBull = a.direction === 'BULL';
        const tfLabel = a.timeframe === '60m' ? '1H' : a.timeframe;
        const htfLabel = a.timeframe === '5m' ? '1H' : a.timeframe === '60m' ? '1D' : '1W';
        return (
          <div
            key={a.id}
            role="button"
            tabIndex={0}
            onClick={() => onOpenChart(a.symbol, a.timeframe)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onOpenChart(a.symbol, a.timeframe);
              }
            }}
            className={`group rounded-xl border bg-[#0d131f]/95 backdrop-blur p-3.5 shadow-xl cursor-pointer transition-colors ${
              isBull
                ? 'border-emerald-500/45 hover:border-emerald-400/70'
                : 'border-rose-500/45 hover:border-rose-400/70'
            }`}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-xs font-mono-num">
                  <span
                    className={`inline-flex items-center gap-1 font-semibold ${
                      isBull ? 'text-emerald-400' : 'text-rose-400'
                    }`}
                  >
                    {isBull ? (
                      <TrendingUp className="w-3.5 h-3.5 shrink-0" />
                    ) : (
                      <TrendingDown className="w-3.5 h-3.5 shrink-0" />
                    )}
                    <span>{a.direction}</span>
                  </span>
                  <span className="text-slate-600" aria-hidden="true">
                    ·
                  </span>
                  <span className="text-sky-300 font-semibold">{tfLabel}</span>
                  <span className="text-slate-600" aria-hidden="true">
                    ·
                  </span>
                  <span className="text-amber-300 font-semibold">
                    Top-3 #{a.top3Rank}
                  </span>
                  <span className="text-slate-600" aria-hidden="true">
                    ·
                  </span>
                  <span className="text-slate-300">Score {a.blueprintScore}</span>
                </div>

                <div className="flex items-center gap-2 mt-1">
                  <span className="text-sm font-semibold text-slate-100 truncate">
                    {a.symbol}
                  </span>
                  <TvLink symbol={a.symbol} compact />
                  <span className="font-mono-num text-xs text-slate-400 ml-auto">
                    ₹{a.ltp.toFixed(2)}
                  </span>
                </div>
              </div>

              <button
                type="button"
                aria-label={`Dismiss ${a.symbol} alert`}
                onClick={(e) => {
                  e.stopPropagation();
                  onDismiss(a.id);
                }}
                className="p-1 rounded-md text-slate-400 hover:text-slate-100 hover:bg-slate-800/80 transition-colors shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="mt-2 pt-2 border-t border-slate-800/80 space-y-1 font-mono-num text-[11px]">
              <div className="flex items-center justify-between text-slate-200">
                <span>
                  CTF ({tfLabel}): WT {fmtSigned(a.ctfWt1)} ({a.ctfWtBars}b) · TSI{' '}
                  {fmtSigned(a.ctfTsi)} ({a.ctfTsiBars}b)
                </span>
              </div>
              <div className="flex items-center justify-between text-slate-400">
                <span>
                  HTF1 ({htfLabel}): WT {fmtSigned(a.htfWt1)} ({a.htfWtBars}b) · TSI{' '}
                  {fmtSigned(a.htfTsi)} ({a.htfTsiBars}b)
                </span>
                <span className={isBull ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                  {a.htfTsiRegime} HTF TSI ✓
                </span>
              </div>
              <div className="flex items-center justify-between text-[10px] text-slate-500 pt-0.5">
                <span>{a.barTimeIst}</span>
                <span className="text-sky-400 group-hover:underline">Open {tfLabel} Chart</span>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
