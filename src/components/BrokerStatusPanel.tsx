import { useState } from 'react';
import { CheckCircle2, AlertTriangle, ShieldCheck, RefreshCw } from 'lucide-react';
import type { BrokerId, BrokerStatusPayload } from '../types/lab';

interface BrokerStatusPanelProps {
  status: BrokerStatusPayload | null;
  onRefresh: () => void;
}

export default function BrokerStatusPanel({ status, onRefresh }: BrokerStatusPanelProps) {
  const [selecting, setSelecting] = useState<BrokerId | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  async function handleSelectBroker(brokerId: BrokerId) {
    setSelecting(brokerId);
    setFeedback(null);
    try {
      const res = await fetch('/api/brokers/select', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ brokerId }),
      });
      const json = await res.json();
      if (!res.ok) {
        setFeedback(json.error || 'Unable to switch broker');
      } else {
        setFeedback(`Active market data adapter switched to ${brokerId}`);
        onRefresh();
      }
    } catch {
      setFeedback('Network error switching broker provider');
    } finally {
      setSelecting(null);
    }
  }

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-800 pb-5">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-50">
            Broker Market Data Adapters
          </h1>
          <p className="mt-1 text-sm text-slate-400 max-w-2xl">
            Unified server-side Indian broker interface for Zerodha Kite Connect, DhanHQ v2, and Upstox v2.
            All credentials stay strictly inside server environment variables and are never exposed to the browser.
          </p>
        </div>
        <button
          type="button"
          onClick={onRefresh}
          className="flex items-center gap-2 rounded-lg border border-slate-700 bg-[#111827] px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Check Connection Status
        </button>
      </div>

      {status?.usingFallback && (
        <div className="flex items-start gap-3 rounded-lg border border-amber-500/30 bg-amber-500/5 px-4 py-3.5 text-sm text-amber-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
          <div>
            <p className="font-medium text-amber-100">
              Yahoo Finance Fallback Mode Active (Testing Only)
            </p>
            <p className="mt-0.5 text-xs text-amber-200/80">
              No Indian broker access token is currently configured in <code className="font-mono-num text-amber-100">.env</code>.
              Real historical &amp; live NSE candles are being fetched from Yahoo Finance with strict NSE session bucket alignment (zero synthetic data).
              Configure Zerodha, DhanHQ, or Upstox keys in your server environment for production low-latency feeds.
            </p>
          </div>
        </div>
      )}

      {feedback && (
        <div className="rounded-lg border border-slate-700 bg-[#111827] px-4 py-2.5 text-xs text-slate-200">
          {feedback}
        </div>
      )}

      {/* Provider Grid */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {(status?.providers ?? []).map((p) => (
          <div
            key={p.id}
            className={`flex flex-col justify-between rounded-xl border p-5 transition-colors ${
              p.active
                ? 'border-sky-500/50 bg-[#111827]'
                : 'border-slate-800 bg-[#0F1522]'
            }`}
          >
            <div>
              <div className="flex items-start justify-between gap-4">
                <div>
                  <h2 className="font-display text-base font-semibold text-slate-100">
                    {p.name}
                  </h2>
                  <div className="mt-1 flex items-center gap-2 text-xs text-slate-400 font-mono-num">
                    <span className={p.active ? 'text-sky-400 font-medium' : p.configured ? 'text-emerald-400' : 'text-slate-500'}>
                      {p.active ? 'Active Feed' : p.configured ? 'Configured' : 'Not Configured'}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>{p.isFallback ? 'Testing Fallback' : 'Production Broker API'}</span>
                    {p.maskedKeyHint && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>Key {p.maskedKeyHint}</span>
                      </>
                    )}
                  </div>
                </div>
                {p.active && <CheckCircle2 className="h-5 w-5 shrink-0 text-sky-400" />}
              </div>

              <p className="mt-3 text-xs leading-relaxed text-slate-400">{p.note}</p>

              {p.envVars.length > 0 && (
                <div className="mt-4 border-t border-slate-800/80 pt-3">
                  <div className="text-[11px] font-medium text-slate-500">
                    Required Server Environment Variables (.env)
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs font-mono-num text-slate-300">
                    {p.envVars.map((ev, idx) => (
                      <span key={ev} className="flex items-center gap-2">
                        <code>{ev}</code>
                        {idx < p.envVars.length - 1 && <span className="text-slate-600">/</span>}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="mt-5 flex items-center justify-between border-t border-slate-800/80 pt-4">
              <span className="text-xs text-slate-500 font-mono-num">
                Rate limit: {status?.rateLimitRps ?? 2.5} req/sec
              </span>
              <button
                type="button"
                disabled={p.active || !p.configured || selecting === p.id}
                onClick={() => handleSelectBroker(p.id)}
                className={`rounded-lg px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  p.active
                    ? 'bg-sky-500/15 text-sky-300 cursor-default'
                    : p.configured
                      ? 'bg-slate-100 text-slate-950 hover:bg-white cursor-pointer'
                      : 'bg-slate-800/70 text-slate-500 cursor-not-allowed'
                }`}
              >
                {p.active
                  ? 'Selected'
                  : selecting === p.id
                    ? 'Switching...'
                    : p.configured
                      ? 'Activate Feed'
                      : 'Set Keys in .env'}
              </button>
            </div>
          </div>
        ))}
      </div>

      {/* Server-side Security Note */}
      <div className="flex items-start gap-3 border-t border-slate-800 pt-5 text-xs text-slate-400">
        <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
        <p className="leading-relaxed">
          All broker requests execute exclusively from Express server routes with strict outbound host allowlists
          (<code className="font-mono-num text-slate-300">api.kite.trade</code>,{' '}
          <code className="font-mono-num text-slate-300">api.dhan.co</code>,{' '}
          <code className="font-mono-num text-slate-300">api.upstox.com</code>,{' '}
          <code className="font-mono-num text-slate-300">query1.finance.yahoo.com</code>).
          Access tokens are read from server <code className="font-mono-num text-slate-300">process.env</code> and never serialized to client responses.
        </p>
      </div>
    </div>
  );
}
