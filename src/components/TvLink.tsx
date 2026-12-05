import { ExternalLink } from 'lucide-react';
import { getTradingViewSymbol, getTradingViewUrl } from '../utils/tradingView';

interface TvLinkProps {
  symbol: string;
  compact?: boolean;
  label?: string;
}

export function TvLink({ symbol, compact = false, label }: TvLinkProps) {
  const tvSym = getTradingViewSymbol(symbol);
  const url = getTradingViewUrl(symbol);

  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => e.stopPropagation()}
      title={`Open NSE:${tvSym} chart on TradingView`}
      className={
        compact
          ? 'inline-flex items-center gap-1 text-[11px] font-medium text-slate-400 hover:text-sky-400 transition-colors'
          : 'inline-flex items-center gap-1.5 px-2 py-1 text-xs font-medium text-slate-300 hover:text-sky-300 border border-slate-700/80 hover:border-sky-500/50 rounded-md bg-slate-900/70 transition-colors'
      }
    >
      {label ? <span>{label}</span> : null}
      <ExternalLink className={compact ? 'w-3 h-3 shrink-0' : 'w-3.5 h-3.5 shrink-0'} />
    </a>
  );
}
