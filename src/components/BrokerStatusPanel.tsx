import {
  Activity,
  CheckCircle2,
  Database,
  ExternalLink,
  KeyRound,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { useState, type FormEvent } from 'react';
import type { DataFeedStatusPayload, DataProviderId } from '../types/lab';

interface BrokerStatusPanelProps {
  status: DataFeedStatusPayload | null;
  onRefresh: () => void;
}

interface VerifiedQuotePreview {
  symbol: string;
  lastPrice: number;
  ohlc: { open: number; high: number; low: number; close: number };
  netChange: number;
}

function formatTfLabel(tf: string): string {
  return tf === '60m' ? '1H' : tf;
}

export function BrokerStatusPanel({ status, onRefresh }: BrokerStatusPanelProps) {
  const [switching, setSwitching] = useState<DataProviderId | null>(null);
  const [configuringId, setConfiguringId] = useState<'upstox_readonly' | 'dhan_readonly' | null>(
    null
  );
  const [tokenInput, setTokenInput] = useState('');
  const [clientIdInput, setClientIdInput] = useState('');
  const [verifyLiveQuote, setVerifyLiveQuote] = useState(true);
  const [activateOnSave, setActivateOnSave] = useState(true);
  const [savingToken, setSavingToken] = useState(false);
  const [testingQuote, setTestingQuote] = useState(false);
  const [clearingId, setClearingId] = useState<'upstox_readonly' | 'dhan_readonly' | null>(null);

  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [verifiedQuote, setVerifiedQuote] = useState<VerifiedQuotePreview | null>(null);

  async function selectProvider(providerId: DataProviderId) {
    setError(null);
    setNotice(null);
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

  function openTokenForm(providerId: 'upstox_readonly' | 'dhan_readonly') {
    setError(null);
    setNotice(null);
    setTokenInput('');
    setClientIdInput('');
    setVerifyLiveQuote(true);
    setActivateOnSave(true);
    setConfiguringId(providerId);
  }

  function closeTokenForm() {
    setTokenInput('');
    setClientIdInput('');
    setConfiguringId(null);
  }

  async function handleSaveToken(
    e: FormEvent,
    providerId: 'upstox_readonly' | 'dhan_readonly'
  ) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    const trimmedToken = tokenInput.trim();
    if (!trimmedToken) {
      setError('Please enter your read-only market data access token.');
      return;
    }
    if (providerId === 'dhan_readonly' && !clientIdInput.trim()) {
      setError('Please enter your DhanHQ Client ID alongside the access token.');
      return;
    }

    setSavingToken(true);
    try {
      const res = await fetch('/api/datafeed/configure', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId,
          accessToken: trimmedToken,
          clientId: providerId === 'dhan_readonly' ? clientIdInput.trim() : undefined,
          activate: activateOnSave,
          verify: providerId === 'upstox_readonly' ? verifyLiveQuote : false,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Could not save read-only token');
        return;
      }

      setTokenInput('');
      setClientIdInput('');
      setConfiguringId(null);

      if (data.verifiedQuote) {
        setVerifiedQuote(data.verifiedQuote as VerifiedQuotePreview);
        setNotice(
          `Upstox read-only token verified via Full Market Quote (${data.verifiedQuote.symbol} LTP ₹${Number(data.verifiedQuote.lastPrice).toFixed(2)}) and stored server-side.`
        );
      } else {
        setNotice(
          `${providerId === 'upstox_readonly' ? 'Upstox' : 'DhanHQ'} read-only token stored server-side for this session.`
        );
      }
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error saving token');
    } finally {
      setSavingToken(false);
    }
  }

  async function handleClearSessionToken(providerId: 'upstox_readonly' | 'dhan_readonly') {
    setError(null);
    setNotice(null);
    setClearingId(providerId);
    try {
      const res = await fetch('/api/datafeed/configure', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Could not clear session token');
        return;
      }
      if (providerId === 'upstox_readonly') {
        setVerifiedQuote(null);
      }
      setNotice('Session token cleared from server memory.');
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error clearing token');
    } finally {
      setClearingId(null);
    }
  }

  async function handleTestUpstoxQuote() {
    setError(null);
    setNotice(null);
    setTestingQuote(true);
    try {
      const res = await fetch('/api/datafeed/upstox/quote?symbol=NIFTY');
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Upstox Full Market Quote check failed');
        return;
      }
      if (data.quote) {
        setVerifiedQuote(data.quote as VerifiedQuotePreview);
        setNotice(
          `Live Upstox Full Market Quote OK · ${data.quote.symbol} LTP ₹${Number(data.quote.lastPrice).toFixed(2)}`
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error testing Upstox quote');
    } finally {
      setTestingQuote(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 border-b border-slate-800 pb-5">
        <div>
          <p className="text-xs font-medium uppercase tracking-wider text-slate-400">
            Strictly Read-Only Market Data Feed
          </p>
          <h2 className="text-xl font-semibold text-slate-100 mt-1">
            Market Data Sources
          </h2>
          <p className="text-sm text-slate-400 mt-1 max-w-3xl">
            Backtesting, quotes, and signal research only. No trading keys, order execution, or brokerage account access exists in this app.
            Yahoo Finance works out of the box for 5m, 1H, 1D (5y), and 1W (10y) history (with silent 1M macro gating for 1W).
          </p>
        </div>

        <div className="text-right shrink-0">
          <div className="text-xs text-slate-400">Active Provider</div>
          <div className="font-mono-num text-sm font-semibold text-slate-100 mt-0.5">
            {status?.activeProvider === 'yahoo'
              ? 'Yahoo Finance (Zero-Setup Default)'
              : status?.activeProvider === 'upstox_readonly'
                ? 'Upstox Read-Only Market Data'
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

      {notice && (
        <div className="rounded-lg border border-emerald-500/40 bg-emerald-950/30 px-4 py-3 text-sm text-emerald-200">
          {notice}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        {(status?.providers ?? []).map((p) => {
          const isYahoo = p.id === 'yahoo';
          const isUpstox = p.id === 'upstox_readonly';
          const isConfigurable = p.id === 'upstox_readonly' || p.id === 'dhan_readonly';
          const isEditingThis = configuringId === p.id;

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
                      <span className="font-mono-num text-emerald-400">
                        {p.maskedTokenHint}
                        {p.tokenSource ? ` (${p.tokenSource})` : ''}
                      </span>
                    </div>
                  )}

                  {isUpstox && verifiedQuote && (
                    <div className="pt-2 border-t border-slate-800/70 space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-slate-500">Verified Quote</span>
                        <span className="font-mono-num text-emerald-300 font-semibold">
                          {verifiedQuote.symbol} · ₹{verifiedQuote.lastPrice.toFixed(2)}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2 text-[11px] text-slate-400 font-mono-num">
                        <span>O {verifiedQuote.ohlc.open.toFixed(1)}</span>
                        <span>H {verifiedQuote.ohlc.high.toFixed(1)}</span>
                        <span>L {verifiedQuote.ohlc.low.toFixed(1)}</span>
                        <span>C {verifiedQuote.ohlc.close.toFixed(1)}</span>
                      </div>
                    </div>
                  )}
                </div>

                {isConfigurable && isEditingThis && (
                  <form
                    onSubmit={(e) => handleSaveToken(e, p.id as 'upstox_readonly' | 'dhan_readonly')}
                    className="mt-4 pt-4 border-t border-slate-800 space-y-3"
                  >
                    <div>
                      <label className="block text-[11px] font-medium text-slate-300 mb-1">
                        {isUpstox
                          ? 'Upstox Read-Only Access Token (Bearer)'
                          : 'DhanHQ Read-Only Access Token'}
                      </label>
                      <input
                        type="password"
                        value={tokenInput}
                        onChange={(e) => setTokenInput(e.target.value)}
                        autoComplete="off"
                        spellCheck={false}
                        placeholder={
                          isUpstox
                            ? 'Paste Upstox Analytics / Data access_token'
                            : 'Paste DhanHQ Data API access token'
                        }
                        className="w-full rounded-lg border border-slate-700 bg-[#090d14] px-3 py-2 text-xs font-mono-num text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-500"
                      />
                    </div>

                    {p.id === 'dhan_readonly' && (
                      <div>
                        <label className="block text-[11px] font-medium text-slate-300 mb-1">
                          DhanHQ Client ID
                        </label>
                        <input
                          type="text"
                          value={clientIdInput}
                          onChange={(e) => setClientIdInput(e.target.value)}
                          autoComplete="off"
                          spellCheck={false}
                          placeholder="e.g. 1100123456"
                          className="w-full rounded-lg border border-slate-700 bg-[#090d14] px-3 py-2 text-xs font-mono-num text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-500"
                        />
                      </div>
                    )}

                    <div className="space-y-1.5">
                      {isUpstox && (
                        <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={verifyLiveQuote}
                            onChange={(e) => setVerifyLiveQuote(e.target.checked)}
                            className="rounded border-slate-600 bg-slate-900 accent-sky-500"
                          />
                          <span>Verify live via Full Market Quote (Nifty 50)</span>
                        </label>
                      )}
                      <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={activateOnSave}
                          onChange={(e) => setActivateOnSave(e.target.checked)}
                          className="rounded border-slate-600 bg-slate-900 accent-emerald-500"
                        />
                        <span>Set as active market data provider</span>
                      </label>
                    </div>

                    <div className="flex items-center gap-2 pt-1">
                      <button
                        type="submit"
                        disabled={savingToken}
                        className="flex-1 py-2 px-3 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50 transition-colors"
                      >
                        {savingToken
                          ? isUpstox && verifyLiveQuote
                            ? 'Verifying Quote...'
                            : 'Saving...'
                          : isUpstox && verifyLiveQuote
                            ? 'Save & Verify Quote'
                            : 'Save Token'}
                      </button>
                      <button
                        type="button"
                        onClick={closeTokenForm}
                        disabled={savingToken}
                        className="py-2 px-3 rounded-lg text-xs font-medium border border-slate-700 bg-slate-800/70 text-slate-300 hover:text-white hover:bg-slate-800 transition-colors"
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                )}
              </div>

              <div className="mt-5 pt-4 border-t border-slate-800/80 space-y-2">
                {p.active ? (
                  <div className="flex items-center justify-between gap-2 text-xs font-medium text-emerald-400">
                    <span className="inline-flex items-center gap-2">
                      <CheckCircle2 className="w-4 h-4 shrink-0" />
                      <span>Currently serving market data</span>
                    </span>
                  </div>
                ) : p.configured ? (
                  <button
                    type="button"
                    disabled={switching !== null}
                    onClick={() => selectProvider(p.id)}
                    className="w-full py-2 px-3 rounded-lg text-xs font-medium border border-slate-700 bg-slate-800/70 text-slate-100 hover:bg-slate-800 hover:border-slate-600 disabled:opacity-40 transition-colors"
                  >
                    {switching === p.id ? 'Switching...' : `Use ${p.name}`}
                  </button>
                ) : isConfigurable ? (
                  <button
                    type="button"
                    onClick={() =>
                      isEditingThis
                        ? closeTokenForm()
                        : openTokenForm(p.id as 'upstox_readonly' | 'dhan_readonly')
                    }
                    className="w-full py-2 px-3 rounded-lg text-xs font-semibold border border-sky-500/50 bg-sky-500/15 text-sky-200 hover:bg-sky-500/25 hover:border-sky-400 transition-colors"
                  >
                    {isEditingThis ? 'Close Token Setup' : 'Configure Read-Only Token'}
                  </button>
                ) : null}

                {isConfigurable && p.configured && (
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        isEditingThis
                          ? closeTokenForm()
                          : openTokenForm(p.id as 'upstox_readonly' | 'dhan_readonly')
                      }
                      className="flex-1 py-1.5 px-2.5 rounded-lg text-xs font-medium border border-slate-700 bg-[#090d14] text-slate-300 hover:text-slate-100 hover:border-slate-600 transition-colors whitespace-nowrap"
                    >
                      {isEditingThis ? 'Close Form' : 'Update Token'}
                    </button>

                    {isUpstox && (
                      <button
                        type="button"
                        disabled={testingQuote}
                        onClick={handleTestUpstoxQuote}
                        className="inline-flex items-center justify-center gap-1.5 py-1.5 px-2.5 rounded-lg text-xs font-medium border border-sky-500/40 bg-sky-500/10 text-sky-300 hover:bg-sky-500/20 disabled:opacity-50 transition-colors whitespace-nowrap"
                      >
                        <Activity className="w-3.5 h-3.5" />
                        <span>{testingQuote ? 'Testing...' : 'Test Quote'}</span>
                      </button>
                    )}

                    {p.tokenSource === 'session' && (
                      <button
                        type="button"
                        disabled={clearingId === p.id}
                        onClick={() =>
                          handleClearSessionToken(p.id as 'upstox_readonly' | 'dhan_readonly')
                        }
                        title="Clear server-side session token"
                        className="inline-flex items-center justify-center gap-1 py-1.5 px-2.5 rounded-lg text-xs font-medium border border-rose-500/35 bg-rose-950/20 text-rose-300 hover:bg-rose-950/40 disabled:opacity-50 transition-colors whitespace-nowrap"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Clear</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
            <ShieldCheck className="w-4 h-4 text-emerald-400" />
            <span>Upstox Read-Only Data API Reference (Quotes v2 &amp; Candles v3)</span>
          </div>
          <a
            href="https://upstox.com/developer/api-documentation/get-full-market-quote"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 text-xs font-medium text-sky-400 hover:text-sky-300 transition-colors whitespace-nowrap"
          >
            <span>Upstox Full Market Quote Docs</span>
            <ExternalLink className="w-3.5 h-3.5" />
          </a>
        </div>

        <p className="text-xs text-slate-400 leading-relaxed">
          Enter your read-only token directly above to store it in server-side memory for immediate use, or configure it permanently in your server{' '}
          <code className="font-mono-num text-slate-200">.env</code> / Secrets. Tokens stay strictly on the server (never stored in browser storage or returned to client code).
        </p>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <pre className="rounded-lg bg-[#090d14] border border-slate-800 p-3.5 text-xs font-mono-num text-slate-300 overflow-x-auto">
{`# Server .env (optional persistent setup)
MARKET_DATA_PROVIDER="upstox"
MARKET_DATA_ACCESS_TOKEN="your_readonly_upstox_token"
# DHAN_CLIENT_ID="optional_only_if_using_dhan"`}
          </pre>

          <pre className="rounded-lg bg-[#090d14] border border-slate-800 p-3.5 text-xs font-mono-num text-slate-300 overflow-x-auto">
{`# Data-Only Endpoints Used (Zero Order Scope)
GET https://api.upstox.com/v2/market-quote/quotes?instrument_key=NSE_EQ%7C...
GET https://api.upstox.com/v3/historical-candle/{key}/{unit}/{interval}/{to}/{from}
GET https://api.upstox.com/v3/historical-candle/intraday/{key}/{unit}/{interval}
Headers: Accept: application/json · Authorization: Bearer {token}`}
          </pre>
        </div>
      </div>
    </div>
  );
}
