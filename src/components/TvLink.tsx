import { useState, type MouseEvent } from 'react';
import { Check, Copy, ExternalLink } from 'lucide-react';
import { copySymbolToClipboard, getTradingViewSymbol, getTradingViewUrl } from '../utils/tradingView';

interface TvLinkProps {
  symbol: string;
  compact?: boolean;
  label?: string;
}

export function TvLink({ symbol, compact = false, label }: TvLinkProps) {
  const [copied, setCopied] = useState(false);
  const cleanSymbol = symbol.replace(/1!$/, '').trim();
  const tvSym = getTradingViewSymbol(symbol);
  const url = getTradingViewUrl(symbol);

  async function handleCopySymbol(e: MouseEvent<HTMLButtonElement>) {
    e.preventDefault();
    e.stopPropagation();
    await copySymbolToClipboard(cleanSymbol);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  }

  return (
    <span className="inline-flex items-center gap-1 shrink-0">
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
      <button
        type="button"
        onClick={(e) => void handleCopySymbol(e)}
        title={copied ? `Copied ${cleanSymbol}` : `Copy symbol name (${cleanSymbol})`}
        aria-label={`Copy symbol ${cleanSymbol}`}
        className={
          compact
            ? `inline-flex items-center justify-center p-0.5 rounded transition-colors cursor-pointer ${
                copied ? 'text-emerald-400' : 'text-slate-400 hover:text-emerald-400'
              }`
            : `inline-flex items-center gap-1 px-2 py-1 text-xs font-medium border rounded-md bg-slate-900/70 transition-colors cursor-pointer ${
                copied
                  ? 'text-emerald-300 border-emerald-500/60'
                  : 'text-slate-300 hover:text-emerald-300 border-slate-700/80 hover:border-emerald-500/50'
              }`
        }
      >
        {copied ? (
          <Check className={compact ? 'w-3 h-3 shrink-0' : 'w-3.5 h-3.5 shrink-0'} />
        ) : (
          <Copy className={compact ? 'w-3 h-3 shrink-0' : 'w-3.5 h-3.5 shrink-0'} />
        )}
        {!compact && <span>{copied ? 'Copied' : 'Copy'}</span>}
      </button>
    </span>
  );
}
