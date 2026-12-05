import { useEffect, useState } from 'react';
import { RefreshCw, ArrowUpRight, ArrowDownRight, ShieldAlert, LineChart } from 'lucide-react';
import type {
  LiveAlertsPayload,
  LiveReversalAlert,
  ScanTf,
  WatchlistKey,
} from '../types/lab';
import type { ChartModalRequest } from './ChartModal';

interface LiveAlertsBoardProps {
  watchlist: WatchlistKey;
  watchlistCounts: Record<WatchlistKey, number>;
  onWatchlistChange: (w: WatchlistKey) => void;
  onOpenChart: (req: ChartModalRequest) => void;
  refreshSignal: number;
}

const WATCHLISTS: { key: WatchlistKey; label: string }[] = [
  { key: 'nifty50', label: 'Nifty 50' },
  { key: 'personal', label: 'Personal 143' },
  { key: 'fno', label: 'NSE F&O' },
  { key: 'nifty500', label: 'Nifty 500' },
  { key: 'all', label: 'All NSE' },
];

const SCAN_TFS: { key: ScanTf; label: string }[] = [
  { key: '1m', label: '1m' },
  { key: '5m', label: '5m' },
  { key: '15m', label: '15m' },
  { key: '60m', label: '1H' },
];

function AlertCardRow({
  alert,
  onSelect,
}: {
  alert: LiveReversalAlert;
  onSelect: () => void;
}) {
  const isBull = alert.direction === 'BULL';
  const abstained = alert.laya.abstained;

  return (
    <div
      onClick={onSelect}
      className={`cursor-pointer border-b border-slate-800/80 px-4 py-3.5 transition-colors hover:bg-slate-800/40 ${
        abstained ? 'opacity-65' : ''
      }`}
    >
      {/* Row 1: Symbol, TF, Rank, Timestamp, LTP */}
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-display text-sm font-bold text-slate-50">{alert.symbol}</span>
            <span className="text-xs font-mono-num text-slate-400">
              {alert.timeframe === '60m' ? '1H' : alert.timeframe}
            </span>
            <span className="text-slate-600" aria-hidden="true">·</span>
            <span className={`text-xs font-mono-num font-semibold ${isBull ? 'text-emerald-400' : 'text-rose-400'}`}>
              {alert.setupRank > 0 ? `Setup #${alert.setupRank}` : 'Live Signal'} · {alert.trigger.replace(/_BULL|_BEAR/g, '')}
            </span>
            <span className="text-slate-600" aria-hidden="true">·</span>
            <span className="text-xs font-mono-num text-slate-400">
              {alert.triggerTimeIst} ({alert.barsAgo === 0 ? 'Current Bar' : `${alert.barsAgo}b ago`})
            </span>
          </div>

          {/* Setup Name / Blueprint Rule */}
          <div className="mt-1 text-xs text-slate-300 leading-snug">{alert.setupName}</div>
        </div>

        <div className="text-right shrink-0 font-mono-num">
          <div className="text-sm font-semibold text-slate-100">₹{alert.ltp.toFixed(2)}</div>
          <div className="text-[11px] text-slate-400">{alert.reversalQualifier}</div>
        </div>
      </div>

      {/* Row 2: Live Oscillator Coordinates + SMC Tags */}
      <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] font-mono-num text-slate-400">
        <span>
          CTF WT <strong className="text-cyan-300 font-medium">{alert.ctfWt1.toFixed(1)}</strong>
        </span>
        <span aria-hidden="true">·</span>
        <span>
          HTF1 WT <strong className="text-slate-200 font-medium">{alert.htfWt1.toFixed(1)}</strong> ({alert.htfActiveState})
        </span>
        <span aria-hidden="true">·</span>
        <span>
          HTF1 TSI <strong className="text-amber-300 font-medium">{alert.htfTsi.toFixed(1)}</strong> / {alert.htfTsiSig.toFixed(1)}
        </span>
        {alert.extraTsi5m != null && (
          <>
            <span aria-hidden="true">·</span>
            <span>5m TSI {alert.extraTsi5m.toFixed(1)}</span>
          </>
        )}
        {alert.extraTsi15m != null && (
          <>
            <span aria-hidden="true">·</span>
            <span>15m TSI {alert.extraTsi15m.toFixed(1)}</span>
          </>
        )}
        {alert.smcTags.length > 0 && (
          <>
            <span aria-hidden="true">·</span>
            <span className="text-sky-300">SMC: {alert.smcTags.join(' / ')}</span>
          </>
        )}
      </div>

      {/* Row 3: Attached Backtest Proof + Laya Verdict */}
      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/60 pt-2 text-[11px] font-mono-num">
        {alert.proof.totalSamples > 0 ? (
          <div className="flex flex-wrap items-center gap-2 text-slate-400">
            <span className="text-slate-200">
              OOS Win <strong className="text-emerald-400">{alert.proof.oosWinRate.toFixed(1)}%</strong>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              PF <strong className="text-slate-200">{alert.proof.oosProfitFactor.toFixed(2)}</strong>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              Avg {alert.proof.oosAvgMovePct >= 0 ? '+' : ''}
              {alert.proof.oosAvgMovePct.toFixed(2)}%
            </span>
            <span aria-hidden="true">·</span>
            <span>
              MFE +{alert.proof.oosAvgMfePct.toFixed(2)}% / MAE -{alert.proof.oosAvgMaePct.toFixed(2)}%
            </span>
            <span aria-hidden="true">·</span>
            <span>N={alert.proof.totalSamples}</span>
          </div>
        ) : (
          <div className="text-slate-500">Run Backtest Explorer to attach OOS proof metrics</div>
        )}

        <div className="flex items-center gap-2">
          {abstained ? (
            <span className="flex items-center gap-1 text-amber-400 font-medium" title={alert.laya.reason}>
              <ShieldAlert className="h-3.5 w-3.5" />
              Laya Honest Abstain (Trap {alert.laya.trapRisk}%)
            </span>
          ) : (
            <span
              className={`font-semibold ${
                alert.laya.conviction === 'Institutional'
                  ? 'text-sky-300'
                  : isBull
                    ? 'text-emerald-400'
                    : 'text-rose-400'
              }`}
              title={alert.laya.reason}
            >
              Laya {alert.laya.action} · {alert.laya.conviction} ({alert.laya.followThroughProb}% FT)
            </span>
          )}
          <LineChart className="h-3.5 w-3.5 text-slate-500" />
        </div>
      </div>
    </div>
  );
}

export default function LiveAlertsBoard({
  watchlist,
  watchlistCounts,
  onWatchlistChange,
  onOpenChart,
  refreshSignal,
}: LiveAlertsBoardProps) {
  const [selectedTfs, setSelectedTfs] = useState<ScanTf[]>(['5m', '15m']);
  const [hideAbstain, setHideAbstain] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [payload, setPayload] = useState<LiveAlertsPayload | null>(null);

  async function loadAlerts(force = false) {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({
        watchlist,
        timeframes: selectedTfs.join(','),
        force: force ? '1' : '0',
      });
      const res = await fetch(`/api/alerts/live?${qs.toString()}`);
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
      setPayload(json as LiveAlertsPayload);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to scan live alerts');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadAlerts(false);
  }, [watchlist, selectedTfs.join(','), refreshSignal]);

  useEffect(() => {
    if (!autoRefresh) return;
    const id = setInterval(() => {
      loadAlerts(false);
    }, 60_000);
    return () => clearInterval(id);
  }, [autoRefresh, watchlist, selectedTfs.join(',')]);

  function toggleTf(tf: ScanTf) {
    setSelectedTfs((prev) =>
      prev.includes(tf) ? (prev.length > 1 ? prev.filter((x) => x !== tf) : prev) : [...prev, tf]
    );
  }

  const bullAlerts = (payload?.bullAlerts ?? []).filter((a) => !hideAbstain || !a.laya.abstained);
  const bearAlerts = (payload?.bearAlerts ?? []).filter((a) => !hideAbstain || !a.laya.abstained);

  return (
    <div className="space-y-6">
      {/* Control Bar */}
      <section className="rounded-xl border border-slate-800 bg-[#111827] p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="font-display text-xl font-bold tracking-tight text-slate-50">
              Live Reversal Alerts (Top 20 Bull &amp; Top 20 Bear)
            </h1>
            <p className="mt-0.5 text-xs text-slate-400">
              Matches live NSE broker bars against persisted Out-of-Sample Top 20 blueprints with Laya Conviction &amp; Honest Abstain filtering.
            </p>
          </div>

          <div className="flex items-center gap-3">
            <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none whitespace-nowrap">
              <input
                type="checkbox"
                checked={autoRefresh}
                onChange={(e) => setAutoRefresh(e.target.checked)}
                className="rounded border-slate-600 bg-[#0B0F17] text-sky-500"
              />
              Auto-Scan (60s)
            </label>
            <button
              type="button"
              disabled={loading}
              onClick={() => loadAlerts(true)}
              className="flex items-center gap-2 rounded-lg bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              {loading ? 'Scanning Live Bars...' : 'Scan Live Feed'}
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 border-t border-slate-800/80 pt-4">
          <div className="flex flex-wrap items-center gap-3">
            {/* Watchlist */}
            <div className="flex items-center gap-1 rounded-lg bg-[#0B0F17] p-1 border border-slate-800">
              {WATCHLISTS.map((w) => (
                <button
                  key={w.key}
                  type="button"
                  onClick={() => onWatchlistChange(w.key)}
                  className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    watchlist === w.key ? 'bg-slate-800 text-slate-50' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {w.label}
                  <span className="ml-1 text-[11px] text-slate-500 font-mono-num">
                    {watchlistCounts[w.key] ?? ''}
                  </span>
                </button>
              ))}
            </div>

            {/* Timeframes */}
            <div className="flex items-center gap-1 rounded-lg bg-[#0B0F17] p-1 border border-slate-800">
              {SCAN_TFS.map((t) => {
                const active = selectedTfs.includes(t.key);
                return (
                  <button
                    key={t.key}
                    type="button"
                    onClick={() => toggleTf(t.key)}
                    className={`rounded-md px-2.5 py-1.5 text-xs font-medium font-mono-num transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      active ? 'bg-sky-500/20 text-sky-300' : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {t.label}
                  </button>
                );
              })}
            </div>

            <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none whitespace-nowrap">
              <input
                type="checkbox"
                checked={hideAbstain}
                onChange={(e) => setHideAbstain(e.target.checked)}
                className="rounded border-slate-600 bg-[#0B0F17] text-sky-500"
              />
              Hide Laya Honest Abstain
            </label>
          </div>

          {payload && (
            <div className="text-xs font-mono-num text-slate-400">
              Scanned {payload.scannedSymbols}/{payload.totalSymbols} symbols · Updated{' '}
              {new Date(payload.updatedAt).toLocaleTimeString('en-IN', {
                timeZone: 'Asia/Kolkata',
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
                hour12: false,
              })}{' '}
              IST
            </div>
          )}
        </div>
      </section>

      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs text-rose-300">
          {error}
        </div>
      )}

      {/* Side-by-Side Top 20 Bull & Top 20 Bear Live Boards */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
        {/* BULL BOARD */}
        <section className="overflow-hidden rounded-xl border border-slate-800 bg-[#111827]">
          <div className="flex items-center justify-between border-b border-slate-800 bg-[#0F1522] px-4 py-3">
            <div className="flex items-center gap-2">
              <ArrowUpRight className="h-4 w-4 text-emerald-400" />
              <h2 className="font-display text-sm font-bold text-slate-100">
                Top 20 Bull Reversal Alerts
              </h2>
            </div>
            <span className="text-xs font-mono-num text-emerald-400">
              {bullAlerts.length} active
            </span>
          </div>

          <div className="max-h-[700px] overflow-y-auto">
            {loading && !payload ? (
              <div className="p-8 text-center text-xs text-slate-400">
                Scanning {watchlist.toUpperCase()} candles for bullish reversal blueprint matches...
              </div>
            ) : bullAlerts.length === 0 ? (
              <div className="p-10 text-center text-xs text-slate-500">
                No live bullish reversal alerts matched the Top 20 blueprints in the latest 6 bars.
              </div>
            ) : (
              bullAlerts.map((a) => (
                <AlertCardRow
                  key={a.id}
                  alert={a}
                  onSelect={() => onOpenChart({ symbol: a.symbol, timeframe: a.timeframe })}
                />
              ))
            )}
          </div>
        </section>

        {/* BEAR BOARD */}
        <section className="overflow-hidden rounded-xl border border-slate-800 bg-[#111827]">
          <div className="flex items-center justify-between border-b border-slate-800 bg-[#0F1522] px-4 py-3">
            <div className="flex items-center gap-2">
              <ArrowDownRight className="h-4 w-4 text-rose-400" />
              <h2 className="font-display text-sm font-bold text-slate-100">
                Top 20 Bear Reversal Alerts
              </h2>
            </div>
            <span className="text-xs font-mono-num text-rose-400">
              {bearAlerts.length} active
            </span>
          </div>

          <div className="max-h-[700px] overflow-y-auto">
            {loading && !payload ? (
              <div className="p-8 text-center text-xs text-slate-400">
                Scanning {watchlist.toUpperCase()} candles for bearish reversal blueprint matches...
              </div>
            ) : bearAlerts.length === 0 ? (
              <div className="p-10 text-center text-xs text-slate-500">
                No live bearish reversal alerts matched the Top 20 blueprints in the latest 6 bars.
              </div>
            ) : (
              bearAlerts.map((a) => (
                <AlertCardRow
                  key={a.id}
                  alert={a}
                  onSelect={() => onOpenChart({ symbol: a.symbol, timeframe: a.timeframe })}
                />
              ))
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
