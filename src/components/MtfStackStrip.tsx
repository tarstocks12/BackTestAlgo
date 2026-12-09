import type { CandleTf, MtfTfSlot } from '../types/lab';

interface MtfStackStripProps {
  stack?: MtfTfSlot[];
  showMonthly?: boolean;
}

function fmtTf(tf: CandleTf): string {
  return tf === '60m' ? '1H' : tf;
}

function fmtSigned(n: number): string {
  return `${n > 0 ? '+' : ''}${n.toFixed(1)}`;
}

export function MtfStackStrip({ stack, showMonthly = false }: MtfStackStripProps) {
  if (!stack || stack.length === 0) return null;
  const visible = stack.filter((s) => s.available && (showMonthly || s.tf !== '1M'));
  if (visible.length === 0) return null;

  return (
    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono-num text-[11px] leading-tight">
      {visible.map((slot, idx) => {
        const isBull = slot.wtRegime === 'BULL';
        const isBear = slot.wtRegime === 'BEAR';
        const arrow = isBull ? '▲' : isBear ? '▼' : '•';
        const color = isBull
          ? 'text-emerald-400'
          : isBear
            ? 'text-rose-400'
            : 'text-slate-400';

        const tooltip = `${fmtTf(slot.tf)} — WT: ${fmtSigned(slot.wt1)} / ${fmtSigned(slot.wt2)} (${slot.wtRegime} ${slot.wtBars}b) | TSI: ${fmtSigned(slot.tsi)} / ${fmtSigned(slot.tsiSig)} (${slot.tsiRegime} ${slot.tsiBars}b${slot.tsiSpreadNarrowing ? ', narrowing' : ''})`;

        return (
          <span key={slot.tf} className="inline-flex items-center gap-1" title={tooltip}>
            {idx > 0 && <span className="text-slate-600">·</span>}
            <span className="text-slate-400">{fmtTf(slot.tf)}</span>
            <span className={`font-medium ${color}`}>
              {arrow}
              {slot.wtBars}b
            </span>
          </span>
        );
      })}
    </div>
  );
}
