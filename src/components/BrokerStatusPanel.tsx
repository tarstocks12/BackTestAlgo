import { CheckCircle2, Database, KeyRound, ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import type { DataFeedStatusPayload, DataProviderId } from '../types/lab';

interface BrokerStatusPanelProps {
  status: DataFeedStatusPayload | null;
  onRefresh: () => void;
}

function formatTfLabel(tf: string): string {
  return tf === '60m' ? '1H' : tf;
}

export function BrokerStatusPanel({ status, onRefresh }: BrokerStatusPanelProps) {
  const [switching, setSwitching] = useState<DataProviderId | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function selectProvider(providerId: DataProviderId) {
    setError(null);
    setSwitching(providerId);
    try {
      const res = await fetch('/api/datafeed/select', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Could not switch data feed');
      } else {
        onRefresh();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Network error');
    } finally {
      setSwitching(null);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 border-b border-slate-800 pb-5">
        <div>
          <p className="text-xs font-medium uppercase tracking-wider text-slate-400">
            Strictly Read-Only Historical Data Feed
          </p>
          <h2 className="text-xl font-semibold text-slate-100 mt-1">
            Market Data Sources
          </h2>
          <p className="text-sm text-slate-400 mt-1 max-w-3xl">
            Backtesting and signal research only. No trading keys, order execution, or brokerage account access exists in this app.
            Yahoo Finance works out of the box for 5m, 1H, 1D (5y), and 1W (10y) history (with silent 1M macro gating for 1W).
          </p>
        </div>

        <div className="text-right shrink-0">
          <div className="text-xs text-slate-400">Active Provider</div>
          <div className="font-mono-num text-sm font-semibold text-slate-100 mt-0.5">
            {status?.activeProvider === 'yahoo'
              ? 'Yahoo Finance (Zero-Setup Default)'
              : status?.activeProvider === 'upstox_readonly'
                ? 'Upstox Read-Only Historical'
                : status?.activeProvider === 'dhan_readonly'
                  ? 'DhanHQ Read-Only Historical'
                  : 'Loading...'}
          </div>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-950/30 px-4 py-3 text-sm text-rose-200">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        {(status?.providers ?? []).map((p) => {
          const isYahoo = p.id === 'yahoo';
          return (
            <div
              key={p.id}
              className={`rounded-xl border p-5 flex flex-col justify-between transition-colors ${
                p.active
                  ? 'border-emerald-500/50 bg-[#0f1826]'
                  : 'border-slate-800 bg-[#0d131f]'
              }`}
            >
              <div>
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    {isYahoo ? (
                      <Database className="w-4 h-4 text-sky-400 shrink-0" />
                    ) : (
                      <KeyRound className="w-4 h-4 text-slate-400 shrink-0" />
                    )}
                    <h3 className="text-base font-semibold text-slate-100">{p.name}</h3>
                  </div>
                  <span
                    className={`text-xs font-medium shrink-0 ${
                      p.active
                        ? 'text-emerald-400'
                        : p.configured
                          ? 'text-sky-400'
                          : 'text-slate-500'
                    }`}
                  >
                    {p.active ? 'Active' : p.configured ? 'Ready' : 'Optional'}
                  </span>
                </div>

                <p className="text-sm text-slate-400 mt-3 leading-relaxed">{p.note}</p>

                <div className="mt-4 pt-3 border-t border-slate-800/80 space-y-2 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-500">Timeframes</span>
                    <span className="font-mono-num text-slate-200">
                      {p.supportedTfs.map(formatTfLabel).join(' · ')}
                    </span>
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-500">Server Env Vars</span>
                    <span className="font-mono-num text-slate-300 text-right">
                      {p.envVars.length > 0 ? p.envVars.join(', ') : 'None required'}
                    </span>
                  </div>

                  {p.maskedTokenHint && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-500">Token Loaded</span>
                      <span className="font-mono-num text-emerald-400">{p.maskedTokenHint}</span>
                    </div>
                  )}
                </div>
              </div>

              <div className="mt-5 pt-4 border-t border-slate-800/80">
                {p.active ? (
                  <div className="flex items-center gap-2 text-xs font-medium text-emerald-400">
                    <CheckCircle2 className="w-4 h-4" />
                    <span>Currently serving historical candles</span>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={!p.configured || switching !== null}
                    onClick={() => selectProvider(p.id)}
                    className="w-full py-2 px-3 rounded-lg text-xs font-medium border border-slate-700 bg-slate-800/70 text-slate-100 hover:bg-slate-800 hover:border-slate-600 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                  >
                    {switching === p.id
                      ? 'Switching...'
                      : p.configured
                        ? `Use ${p.name}`
                        : 'Configure token in server .env'}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-5">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
          <ShieldCheck className="w-4 h-4 text-emerald-400" />
          <span>Optional Deep 5m History Configuration (Server-Side Only)</span>
        </div>
        <p className="text-xs text-slate-400 mt-1.5 leading-relaxed">
          To extend intraday 5m NSE history beyond Yahoo Finance&apos;s recent window, set a single read-only historical token in your server <code className="font-mono-num text-slate-200">.env</code> file and restart. Tokens are never accepted in the browser or returned to client code.
        </p>
        <pre className="mt-3 rounded-lg bg-[#090d14] border border-slate-800 p-3.5 text-xs font-mono-num text-slate-300 overflow-x-auto">
{`MARKET_DATA_PROVIDER="upstox"   # "yahoo" (default) | "upstox" | "dhan"
MARKET_DATA_ACCESS_TOKEN="your_readonly_historical_token"
# DHAN_CLIENT_ID="optional_only_if_using_dhan"`}
        </pre>
      </div>
    </div>
  );
}
