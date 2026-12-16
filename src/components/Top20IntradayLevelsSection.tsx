import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Calendar,
  Clock,
  Flame,
  RefreshCw,
  Search,
  TrendingDown,
  TrendingUp,
  Waves,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  IntradayCheckpointKey,
  IntradayScanTf,
  IntradayTop20CapturePayload,
  OscCheckpointSnapshot,
  ScanTf,
  SignalDirection,
  Top20PerformerCapture,
  WatchlistKey,
} from '../types/lab';
import { TvLink } from './TvLink';

interface Top20IntradayLevelsSectionProps {
  mode: 'xtsi' | 'wavetrend';
  watchlist: WatchlistKey;
  onOpenChart: (symbol: string, tf: ScanTf) => void;
}

type SortKey = 'rank' | 'dayReturnPct' | 'peakMovePct' | 'ctfOsc' | 'htfOsc' | 'syncGap';

function fmtSigned(n: number, digits = 1): string {
  const s = n > 0 ? '+' : '';
  return `${s}${n.toFixed(digits)}`;
}

function fmtShortDate(isoDate: string): string {
  const parts = isoDate.split('-');
  if (parts.length !== 3) return isoDate;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const mIdx = Number(parts[1]) - 1;
  return `${parts[2]} ${months[mIdx] ?? parts[1]}`;
}

function velBadgeClass(v: string): string {
  if (v === 'EXPANDING') return 'text-emerald-400';
  if (v === 'NARROWING') return 'text-amber-300';
  return 'text-slate-400';
}

export function Top20IntradayLevelsSection({
  mode,
  watchlist,
  onOpenChart,
}: Top20IntradayLevelsSectionProps) {
  const [payload, setPayload] = useState<IntradayTop20CapturePayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selectedDate, setSelectedDate] = useState<string>('');
  const [tf, setTf] = useState<IntradayScanTf>('5m');
  const [checkpoint, setCheckpoint] = useState<IntradayCheckpointKey>('launch');
  const [dirFilter, setDirFilter] = useState<'ALL' | SignalDirection>('ALL');
  const [symbolQuery, setSymbolQuery] = useState('');
  const [sortKey, setSortKey] = useState<SortKey>('rank');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');

  const isXtsi = mode === 'xtsi';

  const loadCapture = useCallback(
    async (force = false) => {
      setLoading(true);
      setError(null);
      try {
        const qs = new URLSearchParams({
          watchlist,
          ...(force ? { force: '1' } : {}),
        });
        const res = await fetch(`/api/intraday-top20/capture?${qs.toString()}`);
        const data = await res.json();
        if (!res.ok) {
          throw new Error(data.error || 'Failed to load 30-day Top-20 level capture');
        }
        const parsed = data as IntradayTop20CapturePayload;
        setPayload(parsed);
        if (parsed.days.length > 0) {
          setSelectedDate((cur) =>
            cur && parsed.days.some((d) => d.date === cur) ? cur : parsed.days[0].date
          );
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to capture 30-day Top-20 levels');
      } finally {
        setLoading(false);
      }
    },
    [watchlist]
  );

  useEffect(() => {
    void loadCapture(false);
  }, [loadCapture]);

  // If server returned SWR scanning state, refresh once after 4s
  useEffect(() => {
    if (!payload?.scanning) return;
    const t = window.setTimeout(() => {
      void loadCapture(false);
    }, 4000);
    return () => window.clearTimeout(t);
  }, [payload?.scanning, loadCapture]);

  const activeDay = useMemo(() => {
    const days = payload?.days ?? [];
    if (days.length === 0) return null;
    return days.find((d) => d.date === selectedDate) ?? days[0];
  }, [payload, selectedDate]);

  function getSnap(cap: Top20PerformerCapture): OscCheckpointSnapshot | null {
    const bundle =
      tf === '5m' ? cap.checkpoints5m : tf === '60m' ? cap.checkpoints60m : cap.checkpoints1D;
    return bundle ? bundle[checkpoint] : null;
  }

  function handleSort(k: SortKey) {
    if (sortKey === k) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(k);
      setSortDir(k === 'rank' || k === 'syncGap' ? 'asc' : 'desc');
    }
  }

  function filterAndSortRows(rows: Top20PerformerCapture[]): Top20PerformerCapture[] {
    const q = symbolQuery.trim().toUpperCase();
    const filtered = q ? rows.filter((r) => r.symbol.toUpperCase().includes(q)) : rows;
    return [...filtered].sort((a, b) => {
      const sa = getSnap(a);
      const sb = getSnap(b);
      let cmp = 0;
      switch (sortKey) {
        case 'rank':
          cmp = a.rank - b.rank;
          break;
        case 'dayReturnPct':
          cmp = a.dayReturnPct - b.dayReturnPct;
          break;
        case 'peakMovePct':
          cmp = a.peakMovePct - b.peakMovePct;
          break;
        case 'ctfOsc':
          cmp =
            (isXtsi ? sa?.scaledTsi ?? 0 : sa?.wt1 ?? 0) -
            (isXtsi ? sb?.scaledTsi ?? 0 : sb?.wt1 ?? 0);
          break;
        case 'htfOsc':
          cmp =
            (isXtsi ? sa?.htfTsi ?? 0 : sa?.htfWt1 ?? 0) -
            (isXtsi ? sb?.htfTsi ?? 0 : sb?.htfWt1 ?? 0);
          break;
        case 'syncGap':
          cmp = (sa?.wtTsiSyncGap ?? 99) - (sb?.wtTsiSyncGap ?? 99);
          break;
      }
      return sortDir === 'asc' ? cmp : -cmp;
    });
  }

  const bullRows = useMemo(
    () => filterAndSortRows(activeDay?.bullTop20 ?? []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeDay, symbolQuery, sortKey, sortDir, tf, checkpoint, mode]
  );

  const bearRows = useMemo(
    () => filterAndSortRows(activeDay?.bearTop20 ?? []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeDay, symbolQuery, sortKey, sortDir, tf, checkpoint, mode]
  );

  // Aggregate summary across all captured 30 days for quick level benchmarks
  const summaryStats = useMemo(() => {
    const days = payload?.days ?? [];
    let bullCount = 0;
    let bearCount = 0;
    let bullOscSum = 0;
    let bearOscSum = 0;
    let bullSyncSum = 0;
    let bearSyncSum = 0;
    let bullExp = 0;
    let bearExp = 0;

    for (const d of days) {
      for (const item of d.bullTop20) {
        const s = (
          tf === '5m' ? item.checkpoints5m : tf === '60m' ? item.checkpoints60m : item.checkpoints1D
        )?.[checkpoint];
        if (!s) continue;
        bullCount++;
        bullOscSum += isXtsi ? s.scaledTsi : s.wt1;
        bullSyncSum += s.wtTsiSyncGap;
        if ((isXtsi ? s.tsiSpreadVelocity : s.wtSpreadVelocity) === 'EXPANDING') bullExp++;
      }
      for (const item of d.bearTop20) {
        const s = (
          tf === '5m' ? item.checkpoints5m : tf === '60m' ? item.checkpoints60m : item.checkpoints1D
        )?.[checkpoint];
        if (!s) continue;
        bearCount++;
        bearOscSum += isXtsi ? s.scaledTsi : s.wt1;
        bearSyncSum += s.wtTsiSyncGap;
        if ((isXtsi ? s.tsiSpreadVelocity : s.wtSpreadVelocity) === 'EXPANDING') bearExp++;
      }
    }

    return {
      bullCount,
      bearCount,
      avgBullOsc: bullCount ? bullOscSum / bullCount : 0,
      avgBearOsc: bearCount ? bearOscSum / bearCount : 0,
      avgBullSync: bullCount ? bullSyncSum / bullCount : 0,
      avgBearSync: bearCount ? bearSyncSum / bearCount : 0,
      bullExpPct: bullCount ? (bullExp / bullCount) * 100 : 0,
      bearExpPct: bearCount ? (bearExp / bearCount) * 100 : 0,
    };
  }, [payload, tf, checkpoint, isXtsi]);

  function renderSortIcon(k: SortKey) {
    if (sortKey !== k) return <ArrowUpDown className="w-3 h-3 text-slate-600" />;
    return sortDir === 'asc' ? (
      <ArrowUp className="w-3 h-3 text-sky-400" />
    ) : (
      <ArrowDown className="w-3 h-3 text-sky-400" />
    );
  }

  function renderTop20Table(title: string, dir: SignalDirection, rows: Top20PerformerCapture[]) {
    const isBull = dir === 'BULL';
    const htfLabel = tf === '5m' ? '1H' : tf === '60m' ? '1D' : '1W';
    const ctfLabel = tf === '60m' ? '1H' : tf;
    return (
      <div className="rounded-xl border border-slate-800 bg-[#0d131f] overflow-hidden flex flex-col">
        <div className="px-4 py-3 border-b border-slate-800 bg-[#0a0f18] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {isBull ? (
              <TrendingUp className="w-4 h-4 text-emerald-400" />
            ) : (
              <TrendingDown className="w-4 h-4 text-rose-400" />
            )}
            <h4 className="text-sm font-semibold text-slate-100">{title}</h4>
          </div>
          <span className="font-mono-num text-xs text-slate-400">{rows.length} stocks</span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800/80 text-[11px] uppercase tracking-wider text-slate-400 bg-[#0b111b]">
                <th className="px-3 py-2 font-medium">
                  <button
                    type="button"
                    onClick={() => handleSort('rank')}
                    className="inline-flex items-center gap-1 hover:text-slate-100"
                  >
                    <span>#</span>
                    {renderSortIcon('rank')}
                  </button>
                </th>
                <th className="px-3 py-2 font-medium">Symbol</th>
                <th className="px-3 py-2 font-medium text-right">
                  <button
                    type="button"
                    onClick={() => handleSort('dayReturnPct')}
                    className="inline-flex items-center gap-1 hover:text-slate-100 ml-auto"
                  >
                    <span>Day / Peak %</span>
                    {renderSortIcon('dayReturnPct')}
                  </button>
                </th>
                <th className="px-3 py-2 font-medium">
                  <button
                    type="button"
                    onClick={() => handleSort('ctfOsc')}
                    className="inline-flex items-center gap-1 hover:text-slate-100"
                  >
                    <span>
                      {ctfLabel} {isXtsi ? 'X TSI' : 'WT'}
                    </span>
                    {renderSortIcon('ctfOsc')}
                  </button>
                </th>
                <th className="px-3 py-2 font-medium">
                  <button
                    type="button"
                    onClick={() => handleSort('htfOsc')}
                    className="inline-flex items-center gap-1 hover:text-slate-100"
                  >
                    <span>
                      HTF {htfLabel} {isXtsi ? 'TSI' : 'WT'}
                    </span>
                    {renderSortIcon('htfOsc')}
                  </button>
                </th>
                <th className="px-3 py-2 font-medium text-right">
                  <button
                    type="button"
                    onClick={() => handleSort('syncGap')}
                    className="inline-flex items-center gap-1 hover:text-slate-100 ml-auto"
                  >
                    <span>Spread · Sync</span>
                    {renderSortIcon('syncGap')}
                  </button>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70 text-xs">
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                    {loading
                      ? 'Capturing 30-day Top-20 performer oscillator levels...'
                      : 'No intraday checkpoint records available for this date/filter yet.'}
                  </td>
                </tr>
              ) : (
                rows.map((row) => {
                  const s = getSnap(row);
                  const vel = s
                    ? isXtsi
                      ? s.tsiSpreadVelocity
                      : s.wtSpreadVelocity
                    : 'FLAT';
                  const primaryVal = s ? (isXtsi ? s.scaledTsi : s.wt1) : 0;
                  const primarySig = s ? (isXtsi ? s.scaledTsiSig : s.wt2) : 0;
                  const primaryReg = s ? (isXtsi ? s.tsiRegime : s.wtRegime) : 'NEUTRAL';
                  const primaryBars = s ? (isXtsi ? s.tsiBars : s.wtBars) : 0;
                  const primaryZone = s ? (isXtsi ? s.tsiZone : s.wtZone) : 'NEUTRAL';

                  const htfVal = s ? (isXtsi ? s.htfTsi : s.htfWt1) : 0;
                  const htfReg = s ? (isXtsi ? s.htfTsiRegime : s.htfWtRegime) : 'NEUTRAL';
                  const htfBars = s ? (isXtsi ? s.htfTsiBars : s.htfWtBars) : 0;
                  const htfZone = s ? (isXtsi ? s.htfTsiZone : s.htfWtZone) : 'NEUTRAL';

                  const ctxVal = s ? (isXtsi ? s.wt1 : s.scaledTsi) : 0;
                  const ctxBars = s ? (isXtsi ? s.wtBars : s.tsiBars) : 0;

                  return (
                    <tr
                      key={`${row.date}_${row.symbol}_${dir}`}
                      onClick={() => onOpenChart(row.symbol, tf)}
                      className="hover:bg-slate-800/35 cursor-pointer transition-colors align-top"
                    >
                      <td className="px-3 py-2.5 font-mono-num text-slate-500 whitespace-nowrap">
                        #{row.rank}
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <span className="font-mono-num font-semibold text-slate-100">
                            {row.symbol}
                          </span>
                          <TvLink symbol={row.symbol} compact />
                        </div>
                        <div className="font-mono-num text-[10px] text-slate-400 mt-0.5">
                          ₹{row.closePrice.toFixed(1)}
                          {s ? ` · ${s.timeIst.split(' ')[1] ?? s.timeIst} IST` : ''}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono-num whitespace-nowrap">
                        <div
                          className={`font-semibold ${
                            row.dayReturnPct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                          }`}
                        >
                          {fmtSigned(row.dayReturnPct, 2)}%
                        </div>
                        <div className="text-[10px] text-slate-400 mt-0.5">
                          Peak {row.peakMovePct.toFixed(2)}%
                        </div>
                      </td>
                      <td className="px-3 py-2.5 font-mono-num whitespace-nowrap">
                        {s ? (
                          <>
                            <div className="text-slate-100">
                              {fmtSigned(primaryVal, 1)}{' '}
                              <span className="text-slate-500">/ {fmtSigned(primarySig, 1)}</span>{' '}
                              · <span className="text-sky-300 font-semibold">{primaryBars}b</span>{' '}
                              <span
                                className={
                                  primaryReg === 'BULL'
                                    ? 'text-emerald-400'
                                    : primaryReg === 'BEAR'
                                      ? 'text-rose-400'
                                      : 'text-slate-400'
                                }
                              >
                                {primaryReg}
                              </span>
                            </div>
                            <div className="text-[10px] text-slate-400 mt-0.5">
                              {primaryZone} · {isXtsi ? 'WT' : 'TSI'} {fmtSigned(ctxVal, 1)} (
                              {ctxBars}b)
                            </div>
                          </>
                        ) : (
                          <span className="text-slate-500">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 font-mono-num whitespace-nowrap">
                        {s ? (
                          <>
                            <div className="text-slate-200">
                              {fmtSigned(htfVal, 1)} · {htfBars}b{' '}
                              <span
                                className={
                                  htfReg === 'BULL'
                                    ? 'text-emerald-400'
                                    : htfReg === 'BEAR'
                                      ? 'text-rose-400'
                                      : 'text-slate-400'
                                }
                              >
                                {htfReg}
                              </span>
                            </div>
                            <div className="text-[10px] text-slate-400 mt-0.5">{htfZone}</div>
                          </>
                        ) : (
                          <span className="text-slate-500">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono-num whitespace-nowrap">
                        {s ? (
                          <>
                            <div className={`font-semibold text-[11px] ${velBadgeClass(vel)}`}>
                              {vel}
                            </div>
                            <div className="text-[10px] text-slate-400 mt-0.5">
                              Gap {s.wtTsiSyncGap}b · {s.sessionWindow}
                            </div>
                          </>
                        ) : (
                          <span className="text-slate-500">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  return (
    <section className="mt-6 rounded-xl border border-slate-800 bg-[#0b0f17] text-slate-200 p-4 sm:p-5 space-y-5">
      {/* Section Header */}
      <div className="flex flex-wrap items-start justify-between gap-4 pb-4 border-b border-slate-800">
        <div>
          <div className="flex items-center gap-2">
            {isXtsi ? (
              <Flame className="w-4 h-4 text-amber-400 shrink-0" />
            ) : (
              <Waves className="w-4 h-4 text-sky-400 shrink-0" />
            )}
            <h3 className="text-sm sm:text-base font-display font-semibold text-slate-100">
              30-Day Top-20 Daily Performers · {isXtsi ? 'X TSI' : 'WaveTrend'} Intraday Level Capture
            </h3>
          </div>
          <p className="text-xs text-slate-400 mt-1">
            Causal intraday oscillator levels captured across the last 30 closed NSE trading days at Market Open (09:15 IST), Move Launch bar, and Peak / 15:25 Close ({watchlist.toUpperCase()} universe).
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadCapture(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-sky-600 hover:bg-sky-500 text-white disabled:opacity-50 transition-colors whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading || payload?.scanning ? 'animate-spin' : ''}`} />
            <span>{loading ? 'Capturing...' : 'Capture Top-20 Levels'}</span>
          </button>
        </div>
      </div>

      {/* Benchmark KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="rounded-lg border border-slate-800 bg-[#0d131f] px-3.5 py-2.5">
          <div className="text-[11px] text-slate-400 uppercase tracking-wider">
            30d Bull Avg ({checkpoint.toUpperCase()})
          </div>
          <div className="font-mono-num text-base font-semibold text-emerald-400 mt-0.5">
            {fmtSigned(summaryStats.avgBullOsc, 1)}
            <span className="text-[11px] text-slate-400 font-normal ml-2">
              n={summaryStats.bullCount}
            </span>
          </div>
        </div>
        <div className="rounded-lg border border-slate-800 bg-[#0d131f] px-3.5 py-2.5">
          <div className="text-[11px] text-slate-400 uppercase tracking-wider">
            30d Bear Avg ({checkpoint.toUpperCase()})
          </div>
          <div className="font-mono-num text-base font-semibold text-rose-400 mt-0.5">
            {fmtSigned(summaryStats.avgBearOsc, 1)}
            <span className="text-[11px] text-slate-400 font-normal ml-2">
              n={summaryStats.bearCount}
            </span>
          </div>
        </div>
        <div className="rounded-lg border border-slate-800 bg-[#0d131f] px-3.5 py-2.5">
          <div className="text-[11px] text-slate-400 uppercase tracking-wider">
            Expanding Spread Rate
          </div>
          <div className="font-mono-num text-base font-semibold text-sky-300 mt-0.5">
            {summaryStats.bullExpPct.toFixed(0)}% Bull · {summaryStats.bearExpPct.toFixed(0)}% Bear
          </div>
        </div>
        <div className="rounded-lg border border-slate-800 bg-[#0d131f] px-3.5 py-2.5">
          <div className="text-[11px] text-slate-400 uppercase tracking-wider">
            Avg WT–TSI Sync Gap
          </div>
          <div className="font-mono-num text-base font-semibold text-slate-100 mt-0.5">
            {summaryStats.avgBullSync.toFixed(1)}b Bull · {summaryStats.avgBearSync.toFixed(1)}b Bear
          </div>
        </div>
      </div>

      {/* Controls Row */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          {/* Date Selector */}
          <div className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#090d14] px-2.5 py-1.5">
            <Calendar className="w-3.5 h-3.5 text-slate-400" />
            <select
              value={activeDay?.date ?? ''}
              onChange={(e) => setSelectedDate(e.target.value)}
              className="bg-transparent text-xs font-mono-num text-slate-100 focus:outline-none cursor-pointer"
            >
              {(payload?.days ?? []).map((d) => (
                <option key={d.date} value={d.date} className="bg-[#090d14]">
                  {fmtShortDate(d.date)} ({d.date})
                </option>
              ))}
              {(!payload || payload.days.length === 0) && (
                <option value="" className="bg-[#090d14]">
                  Loading dates...
                </option>
              )}
            </select>
          </div>

          {/* 5m | 1H | 1D Toggle */}
          <div className="inline-flex rounded-lg border border-slate-700 bg-[#090d14] p-0.5">
            {(
              [
                { id: '5m' as const, label: '5m · HTF 1H' },
                { id: '60m' as const, label: '1H · HTF 1D' },
                { id: '1D' as const, label: '1D · HTF 1W' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setTf(opt.id)}
                className={`px-2.5 py-1 rounded-md text-xs font-mono-num font-medium transition-colors ${
                  tf === opt.id
                    ? 'bg-sky-500/20 text-sky-300 border border-sky-500/40'
                    : 'text-slate-400 hover:text-slate-200 border border-transparent'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {/* 3 Time Checkpoints */}
          <div className="inline-flex rounded-lg border border-slate-700 bg-[#090d14] p-0.5">
            {(
              [
                { id: 'launch' as const, label: 'Move Launch' },
                { id: 'open' as const, label: 'Market Open 09:15' },
                { id: 'close' as const, label: 'Peak / 15:25 Close' },
              ] as const
            ).map((cp) => (
              <button
                key={cp.id}
                type="button"
                onClick={() => setCheckpoint(cp.id)}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
                  checkpoint === cp.id
                    ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                    : 'text-slate-400 hover:text-slate-200 border border-transparent'
                }`}
              >
                <Clock className="w-3 h-3" />
                <span>{cp.label}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-slate-700 bg-[#090d14] p-0.5">
            {(['ALL', 'BULL', 'BEAR'] as const).map((d) => (
              <button
                key={d}
                type="button"
                onClick={() => setDirFilter(d)}
                className={`px-2.5 py-1 rounded-md text-xs font-medium ${
                  dirFilter === d
                    ? 'bg-slate-700 text-slate-100'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {d === 'ALL' ? 'All' : d === 'BULL' ? 'Bull Top 20' : 'Bear Top 20'}
              </button>
            ))}
          </div>

          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={symbolQuery}
              onChange={(e) => setSymbolQuery(e.target.value)}
              placeholder="Symbol..."
              className="w-32 rounded-lg border border-slate-700 bg-[#090d14] pl-8 pr-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-500"
            />
          </div>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-950/30 px-4 py-2.5 text-xs text-rose-200">
          {error}
        </div>
      )}

      {/* Side-by-Side Bull & Bear Top 20 Tables */}
      <div
        className={
          dirFilter === 'ALL' ? 'grid grid-cols-1 xl:grid-cols-2 gap-5' : 'grid grid-cols-1 gap-5'
        }
      >
        {(dirFilter === 'ALL' || dirFilter === 'BULL') &&
          renderTop20Table(
            `Top 20 Bullish Performers · ${activeDay ? fmtShortDate(activeDay.date) : 'Latest'}`,
            'BULL',
            bullRows
          )}
        {(dirFilter === 'ALL' || dirFilter === 'BEAR') &&
          renderTop20Table(
            `Top 20 Bearish Performers · ${activeDay ? fmtShortDate(activeDay.date) : 'Latest'}`,
            'BEAR',
            bearRows
          )}
      </div>
    </section>
  );
}
