import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Compass,
  RefreshCw,
  Search,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  DataProviderId,
  ScanTf,
  SignalDirection,
  SwingAlert,
  SwingAlertsAuditPayload,
  SwingAlertsPayload,
  SwingSetupFilter,
  SwingTf,
  WatchlistKey,
} from '../types/lab';
import type { AlertRiskOverlay } from './LiveAlertsBoard';
import { MtfStackStrip } from './MtfStackStrip';
import { OiProximityCarousel, type OiCarouselCandidate } from './OiProximityCarousel';
import { SwingAuditSection } from './SwingAuditSection';
import { TvLink } from './TvLink';
import { useUpstoxOiBatch } from '../hooks/useUpstoxOiBatch';

interface SwingTradesBoardProps {
  activeProvider?: DataProviderId;
  onOpenChart: (symbol: string, tf: ScanTf, alertRisk?: AlertRiskOverlay | null) => void;
}

const SWING_TFS: { id: SwingTf; label: string }[] = [
  { id: '60m', label: '1H' },
  { id: '1D', label: '1D' },
  { id: '1W', label: '1W' },
];

type SwingSortKey =
  | 'swingScore'
  | 'recTime'
  | 'ctfWtBars'
  | 'htfWtBars'
  | 'volRatio'
  | 'rs20dPct';

function fmtTf(tf: SwingTf): string {
  return tf === '60m' ? '1H' : tf;
}

function fmtSigned(n: number, digits = 1): string {
  const s = n > 0 ? '+' : '';
  return `${s}${n.toFixed(digits)}`;
}

function fmtInrCompact(val: number): string {
  if (!Number.isFinite(val)) return '—';
  return val >= 1000
    ? val.toLocaleString('en-IN', { maximumFractionDigits: 0 })
    : val.toFixed(val % 1 === 0 ? 0 : 1);
}

function scoreColor(score: number): string {
  if (score >= 75) return 'text-emerald-400';
  if (score >= 60) return 'text-sky-400';
  if (score >= 48) return 'text-amber-300';
  return 'text-slate-400';
}

function getSortValue(a: SwingAlert, key: SwingSortKey): number {
  switch (key) {
    case 'swingScore':
      return a.swingScore;
    case 'recTime':
      return a.recTime;
    case 'ctfWtBars':
      return a.ctfWtBars;
    case 'htfWtBars':
      return a.htfWtBars;
    case 'volRatio':
      return a.volRatio ?? 0;
    case 'rs20dPct':
      return a.rs20dPct ?? -999;
  }
}

const SWING_PAYLOAD_STORAGE_KEY = 'bta_swing_payload_cache_v1';
const SWING_AUDIT_STORAGE_KEY = 'bta_swing_audit_cache_v1';
const ALL_SWING_MODES: SwingSetupFilter[] = ['REVERSAL', 'PULLBACK', 'ALL'];

function formatIstDateTime(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  const datePart = d.toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    timeZone: 'Asia/Kolkata',
  });
  const timePart = d.toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Kolkata',
  });
  return `${datePart} ${timePart} IST`;
}

function readLocalSwingPayloads(): Record<string, SwingAlertsPayload> {
  try {
    const raw = window.localStorage.getItem(SWING_PAYLOAD_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, SwingAlertsPayload>;
    if (!parsed || typeof parsed !== 'object') return {};
    const clean: Record<string, SwingAlertsPayload> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v && Array.isArray(v.bullAlerts) && Array.isArray(v.bearAlerts)) {
        clean[k] = { ...v, scanning: false, scanProgress: null };
      }
    }
    return clean;
  } catch {
    return {};
  }
}

function writeLocalSwingPayloads(cache: Record<string, SwingAlertsPayload>): void {
  try {
    const toSave: Record<string, SwingAlertsPayload> = {};
    const entries = Object.entries(cache).slice(-12);
    for (const [k, v] of entries) {
      if (!v) continue;
      if (v.bullAlerts.length === 0 && v.bearAlerts.length === 0 && v.scanning) continue;
      toSave[k] = { ...v, scanning: false, scanProgress: null, isStaleSnapshot: false };
    }
    window.localStorage.setItem(SWING_PAYLOAD_STORAGE_KEY, JSON.stringify(toSave));
  } catch {
    // ignore storage quota errors
  }
}

function readLocalSwingAudits(): Record<string, SwingAlertsAuditPayload> {
  try {
    const raw = window.localStorage.getItem(SWING_AUDIT_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, SwingAlertsAuditPayload>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeLocalSwingAudits(cache: Record<string, SwingAlertsAuditPayload>): void {
  try {
    const entries = Object.entries(cache).slice(-9);
    window.localStorage.setItem(SWING_AUDIT_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // ignore storage quota errors
  }
}

export function SwingTradesBoard({
  activeProvider = 'yahoo',
  onOpenChart,
}: SwingTradesBoardProps) {
  const [watchlist, setWatchlist] = useState<WatchlistKey>('fno');
  const [timeframes, setTimeframes] = useState<SwingTf[]>(['1D', '1W']);
  const [setupType, setSetupType] = useState<SwingSetupFilter>('REVERSAL');
  const [dirFilter, setDirFilter] = useState<'ALL' | SignalDirection>('ALL');
  const [symbolQuery, setSymbolQuery] = useState('');
  const [sortKey, setSortKey] = useState<SwingSortKey>('recTime');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [autoRefresh, setAutoRefresh] = useState(false);

  const [payloadCache, setPayloadCache] = useState<Record<string, SwingAlertsPayload>>(() =>
    readLocalSwingPayloads()
  );
  const [auditCache, setAuditCache] = useState<Record<string, SwingAlertsAuditPayload>>(() =>
    readLocalSwingAudits()
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const didMountFiltersRef = useRef(false);
  const pollTimersRef = useRef<Map<string, number>>(new Map());
  const pollPromisesRef = useRef<Map<string, Promise<SwingAlertsPayload | null>>>(new Map());
  const inFlightSwingRef = useRef<
    Map<
      string,
      Promise<{
        initial: SwingAlertsPayload | null;
        done: Promise<SwingAlertsPayload | null>;
      }>
    >
  >(new Map());
  const inFlightAuditRef = useRef<Map<string, Promise<SwingAlertsAuditPayload | null>>>(new Map());

  const activeCacheKey = `swing|${watchlist}|${timeframes.join(',')}|${setupType}`;
  const exactPayload = payloadCache[activeCacheKey] ?? null;

  // Never show a blank screen if any prior snapshot for this Swing variation exists in memory/localStorage
  const fallbackPayload = useMemo(() => {
    if (
      exactPayload &&
      (exactPayload.bullAlerts.length > 0 || exactPayload.bearAlerts.length > 0 || !exactPayload.scanning)
    ) {
      return exactPayload;
    }
    const candidates = Object.values(payloadCache).filter(
      (p) =>
        p &&
        p.setupType === setupType &&
        (p.bullAlerts.length > 0 || p.bearAlerts.length > 0)
    );
    if (candidates.length === 0) return exactPayload;
    const sameWl = candidates.find((p) => p.watchlist === watchlist);
    const chosen = sameWl ?? candidates[0];
    return exactPayload
      ? {
          ...chosen,
          scanning: exactPayload.scanning,
          scanProgress: exactPayload.scanProgress,
          isStaleSnapshot: true,
        }
      : chosen;
  }, [exactPayload, payloadCache, setupType, watchlist]);

  const payload = fallbackPayload;
  const isScanningActive = Boolean(exactPayload?.scanning || payload?.scanning);
  const activeScanProgress = exactPayload?.scanProgress ?? payload?.scanProgress ?? null;

  useEffect(() => {
    writeLocalSwingPayloads(payloadCache);
  }, [payloadCache]);

  useEffect(() => {
    writeLocalSwingAudits(auditCache);
  }, [auditCache]);

  function clearPollTimer(cacheKey: string) {
    const existingTimer = pollTimersRef.current.get(cacheKey);
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
      pollTimersRef.current.delete(cacheKey);
    }
  }

  function clearAllPollTimers() {
    for (const timerId of pollTimersRef.current.values()) {
      window.clearTimeout(timerId);
    }
    pollTimersRef.current.clear();
    pollPromisesRef.current.clear();
  }

  function pollSwingScanUntilComplete(
    wl: WatchlistKey,
    tfs: SwingTf[],
    st: SwingSetupFilter,
    cacheKey: string,
    sinceUpdatedAt: string | null
  ): Promise<SwingAlertsPayload | null> {
    const existingPoll = pollPromisesRef.current.get(cacheKey);
    if (existingPoll) return existingPoll;

    const promise = new Promise<SwingAlertsPayload | null>((resolve) => {
      const tick = async () => {
        if (!mountedRef.current) {
          clearPollTimer(cacheKey);
          pollPromisesRef.current.delete(cacheKey);
          resolve(null);
          return;
        }
        try {
          const qs = new URLSearchParams({
            watchlist: wl,
            timeframes: tfs.join(','),
            setupType: st,
            ...(sinceUpdatedAt ? { since: sinceUpdatedAt } : {}),
          });
          const res = await fetch(`/api/swing/live/status?${qs.toString()}`);
          if (!res.ok) throw new Error(`Status check failed (${res.status})`);
          const status = (await res.json()) as {
            scanning: boolean;
            scanProgress: SwingAlertsPayload['scanProgress'];
            hasNewResult: boolean;
            updatedAt: string | null;
            payload: SwingAlertsPayload | null;
          };

          if (!mountedRef.current) {
            clearPollTimer(cacheKey);
            pollPromisesRef.current.delete(cacheKey);
            resolve(null);
            return;
          }

          if (status.scanning) {
            setPayloadCache((prev) => {
              const cur = prev[cacheKey] ?? status.payload;
              if (!cur) return prev;
              return {
                ...prev,
                [cacheKey]: {
                  ...cur,
                  scanning: true,
                  scanProgress: status.scanProgress ?? cur.scanProgress ?? null,
                },
              };
            });
            const timerId = window.setTimeout(tick, 2500);
            pollTimersRef.current.set(cacheKey, timerId);
            return;
          }

          clearPollTimer(cacheKey);
          pollPromisesRef.current.delete(cacheKey);
          if (status.payload) {
            const completed: SwingAlertsPayload = {
              ...status.payload,
              scanning: false,
              scanProgress: null,
              isStaleSnapshot: false,
            };
            setPayloadCache((prev) => ({ ...prev, [cacheKey]: completed }));
            resolve(completed);
            return;
          }
          setPayloadCache((prev) => {
            const cur = prev[cacheKey];
            if (!cur) return prev;
            return {
              ...prev,
              [cacheKey]: { ...cur, scanning: false, scanProgress: null, isStaleSnapshot: false },
            };
          });
          resolve(null);
        } catch {
          if (!mountedRef.current) {
            clearPollTimer(cacheKey);
            pollPromisesRef.current.delete(cacheKey);
            resolve(null);
            return;
          }
          const timerId = window.setTimeout(tick, 2500);
          pollTimersRef.current.set(cacheKey, timerId);
        }
      };

      const initialTimer = window.setTimeout(tick, 2500);
      pollTimersRef.current.set(cacheKey, initialTimer);
    });

    pollPromisesRef.current.set(cacheKey, promise);
    return promise;
  }

  function fetchSwingLive(
    wl: WatchlistKey,
    tfs: SwingTf[],
    st: SwingSetupFilter,
    force: boolean
  ): Promise<{
    initial: SwingAlertsPayload | null;
    done: Promise<SwingAlertsPayload | null>;
  }> {
    const cacheKey = `swing|${wl}|${tfs.join(',')}|${st}`;
    const flightKey = `${cacheKey}|${force ? '1' : '0'}`;
    const existing = inFlightSwingRef.current.get(flightKey);
    if (existing) return existing;

    const job = (async () => {
      const qs = new URLSearchParams({
        watchlist: wl,
        timeframes: tfs.join(','),
        setupType: st,
        force: force ? '1' : '0',
      });
      const res = await fetch(`/api/swing/live?${qs.toString()}`);
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to scan Swing setups');
      }
      const parsed = data as SwingAlertsPayload;
      if (mountedRef.current) {
        setPayloadCache((prev) => {
          const prevEntry = prev[cacheKey];
          if (
            parsed.scanning &&
            parsed.bullAlerts.length === 0 &&
            parsed.bearAlerts.length === 0 &&
            prevEntry &&
            (prevEntry.bullAlerts.length > 0 || prevEntry.bearAlerts.length > 0)
          ) {
            return {
              ...prev,
              [cacheKey]: {
                ...prevEntry,
                scanning: true,
                scanProgress: parsed.scanProgress ?? prevEntry.scanProgress ?? null,
                isStaleSnapshot: true,
              },
            };
          }
          return { ...prev, [cacheKey]: parsed };
        });
      }

      const done = parsed.scanning
        ? pollSwingScanUntilComplete(wl, tfs, st, cacheKey, parsed.updatedAt)
        : Promise.resolve(parsed);

      return { initial: parsed, done };
    })().finally(() => {
      inFlightSwingRef.current.delete(flightKey);
    });

    inFlightSwingRef.current.set(flightKey, job);
    return job;
  }

  function fetchSwingAudit(
    wl: WatchlistKey,
    st: SwingSetupFilter,
    force: boolean
  ): Promise<SwingAlertsAuditPayload | null> {
    const cacheKey = `swing|${wl}|${st}`;
    const flightKey = `${cacheKey}|${force ? '1' : '0'}`;
    const existing = inFlightAuditRef.current.get(flightKey);
    if (existing) return existing;

    const job = (async () => {
      const qs = new URLSearchParams({
        watchlist: wl,
        setupType: st,
        force: force ? '1' : '0',
      });
      const res = await fetch(`/api/swing/audit?${qs.toString()}`);
      const data = await res.json();
      if (!res.ok) return null;
      const parsed = data as SwingAlertsAuditPayload;
      if (mountedRef.current) {
        setAuditCache((prev) => ({ ...prev, [cacheKey]: parsed }));
      }
      return parsed;
    })()
      .catch(() => null)
      .finally(() => {
        inFlightAuditRef.current.delete(flightKey);
      });

    inFlightAuditRef.current.set(flightKey, job);
    return job;
  }

  async function hydrateSiblingSwingVariations(
    wl: WatchlistKey,
    tfs: SwingTf[],
    exclude: SwingSetupFilter
  ) {
    for (const mode of ALL_SWING_MODES) {
      if (mode === exclude) continue;
      if (!mountedRef.current) return;
      try {
        const qs = new URLSearchParams({
          watchlist: wl,
          timeframes: tfs.join(','),
          setupType: mode,
          poll: '1',
        });
        const res = await fetch(`/api/swing/live?${qs.toString()}`);
        if (res.ok) {
          const data = (await res.json()) as SwingAlertsPayload;
          if (mountedRef.current && (data.bullAlerts.length > 0 || data.bearAlerts.length > 0 || !data.scanning)) {
            const k = `swing|${wl}|${tfs.join(',')}|${mode}`;
            setPayloadCache((prev) => {
              const cur = prev[k];
              if (data.scanning && data.bullAlerts.length === 0 && data.bearAlerts.length === 0 && cur) {
                return prev;
              }
              return { ...prev, [k]: data };
            });
          }
        }
      } catch {
        // non-fatal hydration error
      }
      if (!mountedRef.current) return;
      const auditKey = `swing|${wl}|${mode}`;
      if (!auditCache[auditKey]) {
        void fetchSwingAudit(wl, mode, false);
      }
    }
  }

  async function runSwingLoad(force = false, overrideSetup?: SwingSetupFilter) {
    const activeSetup = overrideSetup ?? setupType;
    const wl = watchlist;
    const tfs = [...timeframes];
    const cacheKey = `swing|${wl}|${tfs.join(',')}|${activeSetup}`;
    const existingPayload = payloadCache[cacheKey];

    if (!existingPayload) setLoading(true);
    setError(null);

    try {
      const liveCall = fetchSwingLive(wl, tfs, activeSetup, force);
      const auditKey = `swing|${wl}|${activeSetup}`;
      const auditPromise =
        !force && auditCache[auditKey]
          ? Promise.resolve(auditCache[auditKey])
          : fetchSwingAudit(wl, activeSetup, force);

      const { done } = await liveCall;
      if (mountedRef.current) setLoading(false);

      // Hydrate sibling variations' existing SQLite snapshots immediately (0-cost poll=1)
      void hydrateSiblingSwingVariations(wl, tfs, activeSetup);

      await Promise.all([done.catch(() => null), auditPromise]);

      // Once single-pass background scan completes, sync all 3 fresh variations from server cache
      if (mountedRef.current) {
        void hydrateSiblingSwingVariations(wl, tfs, activeSetup);
      }
    } catch (e) {
      if (mountedRef.current) {
        setError(e instanceof Error ? e.message : 'Network error');
        setLoading(false);
      }
    }
  }

  function toggleTf(tf: SwingTf) {
    setTimeframes((prev) =>
      prev.includes(tf) ? (prev.length > 1 ? prev.filter((x) => x !== tf) : prev) : [...prev, tf]
    );
  }

  function handleSetupChange(next: SwingSetupFilter) {
    if (next === setupType) return;
    setSetupType(next);
    runSwingLoad(false, next);
  }

  function handleSort(key: SwingSortKey) {
    if (sortKey === key) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'ctfWtBars' || key === 'htfWtBars' ? 'asc' : 'desc');
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    runSwingLoad(false, 'REVERSAL');
    return () => {
      mountedRef.current = false;
      clearAllPollTimers();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!didMountFiltersRef.current) {
      didMountFiltersRef.current = true;
      return;
    }
    runSwingLoad(false, setupType);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [watchlist, timeframes]);

  useEffect(() => {
    if (!autoRefresh) return;
    const id = window.setInterval(() => {
      runSwingLoad(true, setupType);
    }, 60000);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoRefresh, watchlist, timeframes, setupType]);

  // Compute latest closed-day Hit/Miss counts per Swing archetype from the ALL audit (or specific audit)
  function getModeHitMiss(mode: SwingSetupFilter): {
    hits: number;
    misses: number;
    total: number;
    date: string;
  } | null {
    const exactAudit = auditCache[`swing|${watchlist}|${mode}`];
    const allAudit = auditCache[`swing|${watchlist}|ALL`];
    const audit = exactAudit ?? allAudit;
    const latest = audit?.entries?.[0];
    if (!latest) return null;
    const rawPicks = [...latest.bullishPicks, ...latest.bearishPicks];
    const picks =
      exactAudit || mode === 'ALL'
        ? rawPicks
        : rawPicks.filter((p) => p.swingSetupType === mode);
    const total = picks.length;
    const hits = picks.filter((p) => p.actualOutcome).length;
    return {
      hits,
      misses: total - hits,
      total,
      date: latest.date,
    };
  }

  const allStats = getModeHitMiss('ALL');
  const pbStats = getModeHitMiss('PULLBACK');
  const revStats = getModeHitMiss('REVERSAL');

  const query = symbolQuery.trim().toUpperCase();

  function filterAndSort(list: SwingAlert[]): SwingAlert[] {
    let out = list;
    if (setupType !== 'ALL') {
      out = out.filter((a) => a.setupType === setupType);
    }
    if (query) {
      out = out.filter((a) => a.symbol.toUpperCase().includes(query));
    }
    return [...out].sort((a, b) => {
      const cmp = getSortValue(a, sortKey) - getSortValue(b, sortKey);
      if (cmp !== 0) return sortDir === 'asc' ? cmp : -cmp;
      return b.swingScore - a.swingScore;
    });
  }

  const bullAlerts = useMemo(
    () => filterAndSort(payload?.bullAlerts ?? []),
    [payload, setupType, query, sortKey, sortDir]
  );

  const bearAlerts = useMemo(
    () => filterAndSort(payload?.bearAlerts ?? []),
    [payload, setupType, query, sortKey, sortDir]
  );

  const effectiveProvider: DataProviderId =
    activeProvider === 'upstox_readonly' ? 'upstox_readonly' : 'yahoo';

  const oiBatchTargets = useMemo(() => {
    if (effectiveProvider !== 'upstox_readonly') return [];
    return [...bullAlerts.slice(0, 20), ...bearAlerts.slice(0, 20)].map((a) => ({
      symbol: a.symbol,
      atr14: a.atr14,
    }));
  }, [effectiveProvider, bullAlerts, bearAlerts]);

  const {
    profiles: oiProfiles,
    loading: oiLoading,
    hydratedCount: oiHydratedCount,
    totalSymbols: oiTotalSymbols,
  } = useUpstoxOiBatch(effectiveProvider, oiBatchTargets);

  const oiCarouselItems = useMemo<OiCarouselCandidate[]>(() => {
    if (effectiveProvider !== 'upstox_readonly') return [];
    const items: OiCarouselCandidate[] = [];
    for (const a of bullAlerts.slice(0, 20)) {
      const oi = oiProfiles[a.symbol.toUpperCase()] ?? a.oiProfile;
      if (oi && oi.nearSupport) {
        items.push({
          id: a.id,
          symbol: a.symbol,
          timeframe: a.timeframe,
          direction: 'BULL',
          score: a.swingScore,
          ltp: a.ltp,
          oi,
          riskOverlay:
            a.atr14 != null && a.stopLoss != null && a.targetPrice != null
              ? {
                  direction: a.direction,
                  entryPrice: a.ltp,
                  atr14: a.atr14,
                  stopLoss: a.stopLoss,
                  targetPrice: a.targetPrice,
                  riskReward: a.riskReward ?? 2.0,
                  volRatio: a.volRatio,
                  label: `Swing ${a.setupType} Risk`,
                  slMultLabel: '1.5× ATR',
                  tpMultLabel: '3.0× ATR',
                  alwaysShow: true,
                }
              : null,
        });
      }
    }
    for (const a of bearAlerts.slice(0, 20)) {
      const oi = oiProfiles[a.symbol.toUpperCase()] ?? a.oiProfile;
      if (oi && oi.nearResistance) {
        items.push({
          id: a.id,
          symbol: a.symbol,
          timeframe: a.timeframe,
          direction: 'BEAR',
          score: a.swingScore,
          ltp: a.ltp,
          oi,
          riskOverlay:
            a.atr14 != null && a.stopLoss != null && a.targetPrice != null
              ? {
                  direction: a.direction,
                  entryPrice: a.ltp,
                  atr14: a.atr14,
                  stopLoss: a.stopLoss,
                  targetPrice: a.targetPrice,
                  riskReward: a.riskReward ?? 2.0,
                  volRatio: a.volRatio,
                  label: `Swing ${a.setupType} Risk`,
                  slMultLabel: '1.5× ATR',
                  tpMultLabel: '3.0× ATR',
                  alwaysShow: true,
                }
              : null,
        });
      }
    }
    return items;
  }, [effectiveProvider, bullAlerts, bearAlerts, oiProfiles]);

  function renderSortIcon(key: SwingSortKey) {
    if (sortKey !== key) return <ArrowUpDown className="w-3 h-3 text-slate-600" />;
    return sortDir === 'asc' ? (
      <ArrowUp className="w-3 h-3 text-sky-400" />
    ) : (
      <ArrowDown className="w-3 h-3 text-sky-400" />
    );
  }

  function renderBoard(title: string, direction: SignalDirection, alerts: SwingAlert[]) {
    const isBull = direction === 'BULL';
    return (
      <div className="rounded-xl border border-slate-800 bg-[#0d131f] overflow-hidden flex flex-col">
        <div className="px-4 py-3 border-b border-slate-800 bg-[#0a0f18] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {isBull ? (
              <TrendingUp className="w-4 h-4 text-emerald-400" />
            ) : (
              <TrendingDown className="w-4 h-4 text-rose-400" />
            )}
            <h3 className="text-sm font-semibold text-slate-100">{title}</h3>
          </div>
          <span className="font-mono-num text-xs text-slate-400">{alerts.length} active</span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800/80 text-[11px] uppercase tracking-wider text-slate-400 bg-[#0b111b]">
                <th className="px-3 py-2.5 font-medium">
                  <button
                    type="button"
                    onClick={() => handleSort('swingScore')}
                    className="inline-flex items-center gap-1 hover:text-slate-100"
                  >
                    <span>Swing Score</span>
                    {renderSortIcon('swingScore')}
                  </button>
                </th>
                <th className="px-3 py-2.5 font-medium">Symbol / TF</th>
                <th className="px-3 py-2.5 font-medium">
                  <button
                    type="button"
                    onClick={() => handleSort('recTime')}
                    className="inline-flex items-center gap-1 hover:text-slate-100"
                  >
                    <span>Rec. Date</span>
                    {renderSortIcon('recTime')}
                  </button>
                </th>
                <th className="px-3 py-2.5 font-medium">
                  <button
                    type="button"
                    onClick={() => handleSort('ctfWtBars')}
                    className="inline-flex items-center gap-1 hover:text-slate-100"
                  >
                    <span>MTF Stack &amp; CTF</span>
                    {renderSortIcon('ctfWtBars')}
                  </button>
                </th>
                <th className="px-3 py-2.5 font-medium">
                  <button
                    type="button"
                    onClick={() => handleSort('htfWtBars')}
                    className="inline-flex items-center gap-1 hover:text-slate-100"
                  >
                    <span>HTF1 WT &amp; TSI</span>
                    {renderSortIcon('htfWtBars')}
                  </button>
                </th>
                <th className="px-3 py-2.5 font-medium text-right">
                  <button
                    type="button"
                    onClick={() => handleSort('rs20dPct')}
                    className="inline-flex items-center gap-1 hover:text-slate-100 ml-auto"
                  >
                    <span>Swing Params</span>
                    {renderSortIcon('rs20dPct')}
                  </button>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70 text-xs">
              {alerts.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                    {loading || isScanningActive
                      ? activeScanProgress && activeScanProgress.total > 0
                        ? `Scanning multi-day swing setups (${activeScanProgress.processed} / ${activeScanProgress.total} symbols)...`
                        : 'Scanning multi-day swing setups...'
                      : `0 ${isBull ? 'bullish' : 'bearish'} stocks currently match strict Swing ${
                          setupType === 'ALL'
                            ? 'Pullback or Reversal'
                            : setupType === 'PULLBACK'
                              ? 'Pullback'
                              : 'Reversal'
                        } criteria (1–4b fresh turn, non-exhausted 1W/1D structure).`}
                  </td>
                </tr>
              ) : (
                alerts.map((a, idx) => {
                  const isPb = a.setupType === 'PULLBACK';
                  const isFresh = a.daysSinceTrigger <= 1;
                  return (
                    <tr
                      key={a.id}
                      onClick={() =>
                        onOpenChart(
                          a.symbol,
                          a.timeframe,
                          a.atr14 != null && a.stopLoss != null && a.targetPrice != null
                            ? {
                                direction: a.direction,
                                entryPrice: a.ltp,
                                atr14: a.atr14,
                                stopLoss: a.stopLoss,
                                targetPrice: a.targetPrice,
                                riskReward: a.riskReward ?? 2.0,
                                volRatio: a.volRatio,
                                label: `Swing ${a.setupType} Risk`,
                                slMultLabel: '1.5× ATR',
                                tpMultLabel: '3.0× ATR',
                                alwaysShow: true,
                              }
                            : null
                        )
                      }
                      className="hover:bg-slate-800/35 cursor-pointer transition-colors align-top"
                    >
                      {/* Swing Score + Setup Archetype */}
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <div className="flex items-baseline gap-1.5">
                          <span className="font-mono-num text-[11px] text-slate-500">
                            #{a.setupRank > 0 ? a.setupRank : idx + 1}
                          </span>
                          <span
                            className={`font-mono-num text-sm font-semibold ${scoreColor(
                              a.swingScore
                            )}`}
                          >
                            {a.swingScore}
                          </span>
                        </div>
                        <div className="font-mono-num text-[10px] mt-0.5 flex items-center gap-1">
                          <span
                            className={`font-semibold uppercase ${
                              isPb ? 'text-sky-400' : 'text-amber-300'
                            }`}
                          >
                            {a.setupType}
                          </span>
                          <span className="text-slate-600">·</span>
                          <span className="text-slate-400">MTF {a.mtfScore}</span>
                        </div>
                      </td>

                      {/* Symbol / TF / LTP / SMA Structure */}
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <span className="font-mono-num font-semibold text-slate-100">
                            {a.symbol}
                          </span>
                          <TvLink symbol={a.symbol} compact />
                        </div>
                        <div className="font-mono-num text-[11px] text-slate-400 mt-0.5">
                          {fmtTf(a.timeframe)} · ₹{a.ltp.toFixed(2)}
                        </div>
                        <div className="font-mono-num text-[10px] mt-0.5">
                          <span
                            className={
                              a.aboveSma200 === true
                                ? 'text-emerald-400/90'
                                : a.aboveSma200 === false
                                  ? 'text-rose-400/90'
                                  : 'text-slate-500'
                            }
                          >
                            {a.smaStructureLabel}
                          </span>
                        </div>
                      </td>

                      {/* Recommendation Date & Age */}
                      <td className="px-3 py-2.5 whitespace-nowrap font-mono-num">
                        <div className="text-slate-200 font-medium">{a.recDateIst}</div>
                        <div
                          className={`text-[10px] mt-0.5 font-semibold ${
                            isFresh ? 'text-emerald-400' : 'text-sky-300'
                          }`}
                        >
                          {a.recAgeLabel}
                        </div>
                        {a.changeSinceRecPct !== undefined && (
                          <div
                            title={
                              a.recPrice != null
                                ? `Since call: ₹${a.recPrice.toFixed(2)} → ₹${a.ltp.toFixed(2)}`
                                : undefined
                            }
                            className={`text-[11px] mt-0.5 font-semibold ${
                              a.changeSinceRecPct > 0
                                ? 'text-emerald-400'
                                : a.changeSinceRecPct < 0
                                  ? 'text-rose-400'
                                  : 'text-slate-400'
                            }`}
                          >
                            {a.changeSinceRecPct > 0 ? '+' : ''}
                            {a.changeSinceRecPct.toFixed(2)}%
                          </div>
                        )}
                      </td>

                      {/* MTF Stack & CTF Oscillators */}
                      <td className="px-3 py-2.5 font-mono-num">
                        {a.mtfStack.length > 0 && (
                          <div className="mb-1">
                            <MtfStackStrip stack={a.mtfStack} showMonthly />
                          </div>
                        )}
                        <div className="text-slate-200 whitespace-nowrap">
                          WT {fmtSigned(a.ctfWt1, 1)} ·{' '}
                          <span className="text-sky-300 font-semibold">{a.ctfWtBars}b</span>{' '}
                          <span
                            className={
                              a.ctfWtRegime === 'BULL' ? 'text-emerald-400' : 'text-rose-400'
                            }
                          >
                            {a.ctfWtRegime}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-400 mt-0.5 whitespace-nowrap">
                          TSI {fmtSigned(a.ctfTsi, 1)} · {a.ctfTsiBars}b {a.ctfTsiRegime}
                        </div>
                        {effectiveProvider === 'upstox_readonly' &&
                          (() => {
                            const oi = oiProfiles[a.symbol.toUpperCase()] ?? a.oiProfile;
                            if (!oi) return null;
                            const isNearKey = isBull ? oi.nearSupport : oi.nearResistance;
                            return (
                              <div className="mt-1 pt-1 border-t border-slate-800/60 text-[10px] text-slate-400 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                                {isNearKey && (
                                  <span
                                    className={`px-1 py-0.5 rounded font-bold ${
                                      isBull
                                        ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                                        : 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                                    }`}
                                  >
                                    {isBull ? 'Near Sup' : 'Near Res'}
                                  </span>
                                )}
                                <span className={isBull && oi.nearSupport ? 'text-emerald-300 font-semibold' : ''}>
                                  Sup ₹{fmtInrCompact(oi.supportStrike)}
                                </span>
                                <span className="text-slate-600">·</span>
                                <span className={!isBull && oi.nearResistance ? 'text-rose-300 font-semibold' : ''}>
                                  Res ₹{fmtInrCompact(oi.resistanceStrike)}
                                </span>
                                <span className="text-slate-600">·</span>
                                <span className="text-amber-300/90">
                                  MP ₹{fmtInrCompact(oi.maxPainStrike)}
                                </span>
                                <span className="text-slate-600">·</span>
                                <span className="text-sky-300/90">PCR {oi.pcr.toFixed(2)}</span>
                                <span className="text-slate-600">·</span>
                                <span>EM ±{oi.expectedMovePct.toFixed(1)}%</span>
                              </div>
                            );
                          })()}
                      </td>

                      {/* HTF1 WT & TSI */}
                      <td className="px-3 py-2.5 whitespace-nowrap font-mono-num">
                        <div className="text-slate-200">
                          WT {fmtSigned(a.htfWt1, 1)} · {a.htfWtBars}b{' '}
                          <span
                            className={
                              a.htfWtRegime === 'BULL' ? 'text-emerald-400' : 'text-rose-400'
                            }
                          >
                            {a.htfWtRegime}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-400 mt-0.5">
                          TSI {fmtSigned(a.htfTsi, 1)} · {a.htfTsiBars}b {a.htfTsiRegime}
                        </div>
                      </td>

                      {/* Swing Parameters: Vol, RS vs Nifty, ATR SL / TP */}
                      <td className="px-3 py-2.5 whitespace-nowrap text-right font-mono-num">
                        <div className="text-[11px] text-slate-200">
                          {a.volRatio != null && (
                            <span
                              className={
                                a.volRatio >= 1.25
                                  ? 'text-emerald-400 font-semibold'
                                  : 'text-slate-400'
                              }
                            >
                              Vol {a.volRatio.toFixed(1)}×
                            </span>
                          )}
                          {a.volRatio != null && a.rs20dPct != null && (
                            <span className="text-slate-600"> · </span>
                          )}
                          {a.rs20dPct != null && (
                            <span
                              className={
                                (isBull ? a.rs20dPct >= 0 : a.rs20dPct <= 0)
                                  ? 'text-sky-300 font-semibold'
                                  : 'text-amber-300/90'
                              }
                            >
                              RS {fmtSigned(a.rs20dPct, 1)}%
                            </span>
                          )}
                        </div>
                        {a.stopLoss != null && a.targetPrice != null && (
                          <div className="text-[10px] text-slate-400 mt-1">
                            <span className="text-rose-300/90">SL ₹{a.stopLoss.toFixed(1)}</span>
                            <span className="text-slate-600"> · </span>
                            <span className="text-emerald-300/90">
                              TP ₹{a.targetPrice.toFixed(1)}
                            </span>
                          </div>
                        )}
                        {a.atr14 != null && (
                          <div className="text-[10px] text-slate-500 mt-0.5">
                            ATR ₹{a.atr14.toFixed(1)} · {(a.riskReward ?? 2.0).toFixed(1)}R
                          </div>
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
    <div className="space-y-6">
      {/* Upstox-Only OI Support / Resistance Proximity Alert Carousel */}
      <OiProximityCarousel
        activeProvider={effectiveProvider}
        items={oiCarouselItems}
        loading={oiLoading}
        hydratedCount={oiHydratedCount}
        totalCandidateSymbols={oiTotalSymbols}
        onOpenChart={onOpenChart}
      />

      {/* Top Control Panel — Matching Live Alerts Layout */}
      <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-4 space-y-4">
        <div className="flex items-center gap-3 pb-3 border-b border-slate-800/80">
          <Compass className="w-4 h-4 shrink-0 text-emerald-400" />
          <div>
            <div className="text-xs font-medium text-slate-400">
              Multi-Day Swing Trades Engine · Pure EMA X TSI (13,25,13) + WaveTrend (7,18,4)
            </div>
            <div className="text-xs text-slate-300 mt-0.5">
              {setupType === 'PULLBACK'
                ? 'Tracking trend-aligned 1W/1D Swing Pullbacks (cooled 1D/1H dips turning in direction of non-exhausted 1W tide) weighted by 50/200-SMA structure, Vol ≥ 1.25×, and 20D RS vs NIFTY 50.'
                : setupType === 'REVERSAL'
                  ? 'Tracking macro-weighted Swing Reversals dominated by Weekly (1W) & Monthly (1M) trends plus 200-SMA structure, strictly filtering out 1D-only counter-trend bounces with hard exhaustion guards and 2.0R ATR levels.'
                  : 'Tracking both Swing Pullbacks and Swing Reversals across 1D, 1W, and 1H with exact Recommendation Dates (Day 1–4), 50/200-SMA structure, Volume Ratio, 20D RS vs NIFTY 50, and 2.0R ATR levels.'}
            </div>
          </div>
        </div>

        {/* Watchlist, Scan Timeframes, Prominent Center Segmented Mode Switcher & Scan CTA */}
        <div className="flex flex-wrap lg:flex-nowrap items-end gap-4">
          <div className="flex flex-wrap items-end gap-4 shrink-0">
            <div>
              <label className="block text-[11px] uppercase tracking-wider text-slate-400 mb-1.5">
                Watchlist
              </label>
              <select
                value={watchlist}
                onChange={(e) => setWatchlist(e.target.value as WatchlistKey)}
                className="rounded-lg border border-slate-700 bg-[#090d14] px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-sky-500"
              >
                <option value="nifty50">Nifty 50 (50)</option>
                <option value="personal">Personal 143 (143)</option>
                <option value="fno">NSE F&amp;O (225)</option>
                <option value="nifty500">Nifty 500 (507)</option>
                <option value="all">All NSE</option>
              </select>
            </div>

            <div>
              <label className="block text-[11px] uppercase tracking-wider text-slate-400 mb-1.5">
                Scan Timeframes
              </label>
              <div className="flex flex-wrap gap-1.5">
                {SWING_TFS.map((tf) => {
                  const active = timeframes.includes(tf.id);
                  return (
                    <button
                      key={tf.id}
                      type="button"
                      onClick={() => toggleTf(tf.id)}
                      className={`px-2.5 py-1.5 rounded-md text-xs font-mono-num font-medium border transition-colors ${
                        active
                          ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-300'
                          : 'border-slate-700 bg-[#090d14] text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {tf.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Center Segmented Mode Switcher: Swing Reversal | Swing Pullback | All Swing */}
          <div className="flex-1 min-w-[360px] w-full lg:w-auto">
            <div
              role="tablist"
              aria-label="Swing Setup Archetype"
              className="grid grid-cols-3 gap-1.5 w-full rounded-xl border border-slate-700/90 bg-[#090d14] p-1.5"
            >
              {(
                [
                  {
                    id: 'REVERSAL' as const,
                    label: 'Swing Reversal',
                    stats: revStats,
                    activeClass: 'bg-amber-500/20 border-amber-400/70 text-amber-200 shadow-sm',
                  },
                  {
                    id: 'PULLBACK' as const,
                    label: 'Swing Pullback',
                    stats: pbStats,
                    activeClass: 'bg-sky-500/20 border-sky-400/70 text-sky-200 shadow-sm',
                  },
                  {
                    id: 'ALL' as const,
                    label: 'All Swing',
                    stats: allStats,
                    activeClass: 'bg-emerald-500/20 border-emerald-400/70 text-emerald-200 shadow-sm',
                  },
                ]
              ).map((tab) => {
                const isActive = setupType === tab.id;
                const s = tab.stats;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    onClick={() => handleSetupChange(tab.id)}
                    title={
                      s
                        ? `${tab.label} (${s.date}): Hit ${s.hits}/${s.total}, Miss ${s.misses}/${s.total}`
                        : tab.label
                    }
                    className={`w-full px-3 py-2 rounded-lg text-center transition-colors border ${
                      isActive
                        ? tab.activeClass
                        : 'border-transparent text-slate-400 hover:text-slate-100 hover:bg-slate-800/60'
                    }`}
                  >
                    <span className="block text-xs sm:text-sm font-display font-bold tracking-tight whitespace-nowrap">
                      {tab.label}
                    </span>
                    <span className="block font-mono-num text-[11px] font-medium tracking-normal whitespace-nowrap mt-0.5">
                      {s ? (
                        <>
                          <span className="text-emerald-400">
                            Hit {s.hits}/{s.total}
                          </span>
                          <span className="text-slate-500"> · </span>
                          <span className="text-rose-400">
                            Miss {s.misses}/{s.total}
                          </span>
                        </>
                      ) : (
                        <span className="text-slate-500">Hit — · Miss —</span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none whitespace-nowrap">
              <input
                type="checkbox"
                checked={autoRefresh}
                onChange={(e) => setAutoRefresh(e.target.checked)}
                className="rounded border-slate-600 bg-slate-900 accent-emerald-500"
              />
              <span>Auto 60s</span>
            </label>

            <button
              type="button"
              disabled={loading || isScanningActive}
              onClick={() => runSwingLoad(true, setupType)}
              className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${loading || isScanningActive ? 'animate-spin' : ''}`}
              />
              <span>
                {isScanningActive && activeScanProgress && activeScanProgress.total > 0
                  ? `Updating ${activeScanProgress.processed}/${activeScanProgress.total}...`
                  : loading || isScanningActive
                    ? 'Scanning Swing...'
                    : 'Scan Swing Setups Now'}
              </span>
            </button>
          </div>
        </div>

        {/* Status, Telemetry & Filter/Sort Row */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-slate-800/80">
          <div className="text-xs text-slate-400 font-mono-num flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>
              {payload
                ? `Swing Scan · ${payload.scannedSymbols} symbols · ${payload.pullbackCount} pullbacks · ${payload.reversalCount} reversals · Last updated: ${formatIstDateTime(payload.updatedAt)}`
                : 'Ready to scan Swing setups'}
            </span>
            {isScanningActive && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-0.5 text-[11px] font-mono-num text-emerald-300">
                <RefreshCw className="w-3 h-3 animate-spin shrink-0" />
                <span>
                  {activeScanProgress && activeScanProgress.total > 0
                    ? `Background scan: ${activeScanProgress.processed} / ${activeScanProgress.total} symbols...`
                    : 'Refreshing in background...'}
                </span>
              </span>
            )}
            {payload?.nifty20dPct != null && (
              <span className="text-sky-300/90">
                NIFTY 20D: {fmtSigned(payload.nifty20dPct, 2)}%
              </span>
            )}
            {payload?.providerUsed === 'upstox_readonly' &&
              payload.batchQuoteCount !== undefined &&
              payload.batchQuoteCount > 0 && (
                <span className="text-sky-300/90">
                  Upstox Quotes: {payload.batchQuoteCount} ({payload.batchQuoteMs ?? 0}ms)
                </span>
              )}
            {payload?.exhaustionBlockedCount !== undefined && payload.exhaustionBlockedCount > 0 && (
              <span className="text-amber-300/90">
                Exhaustion Blocked: {payload.exhaustionBlockedCount}
              </span>
            )}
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
                  {d === 'ALL' ? 'All' : d === 'BULL' ? 'Bull' : 'Bear'}
                </button>
              ))}
            </div>

            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={symbolQuery}
                onChange={(e) => setSymbolQuery(e.target.value)}
                placeholder="Filter symbol..."
                className="w-36 rounded-lg border border-slate-700 bg-[#090d14] pl-8 pr-2.5 py-1.5 text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-sky-500"
              />
            </div>

            <select
              value={sortKey}
              onChange={(e) => setSortKey(e.target.value as SwingSortKey)}
              aria-label="Sort swing setups"
              className="rounded-lg border border-slate-700 bg-[#090d14] px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-sky-500"
            >
              <option value="swingScore">Sort: Swing Score</option>
              <option value="recTime">Sort: Rec. Date</option>
              <option value="ctfWtBars">Sort: CTF Bars</option>
              <option value="htfWtBars">Sort: HTF Bars</option>
              <option value="volRatio">Sort: Vol Ratio</option>
              <option value="rs20dPct">Sort: RS vs Nifty</option>
            </select>

            <button
              type="button"
              onClick={() => setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-[#090d14] px-2.5 py-1.5 text-xs text-slate-300 hover:text-white"
            >
              {sortDir === 'asc' ? (
                <ArrowUp className="w-3.5 h-3.5 text-sky-400" />
              ) : (
                <ArrowDown className="w-3.5 h-3.5 text-sky-400" />
              )}
              <span>{sortDir === 'asc' ? 'Asc' : 'Desc'}</span>
            </button>
          </div>
        </div>
      </div>

      {payload?.fallbackNotice && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-950/30 px-4 py-2.5 text-xs text-amber-200">
          {payload.fallbackNotice}
        </div>
      )}

      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-950/30 px-4 py-3 text-sm text-rose-200">
          {error}
        </div>
      )}

      {/* Side-by-Side Swing Bullish & Swing Bearish Tables */}
      <div
        className={`grid grid-cols-1 ${dirFilter === 'ALL' ? 'xl:grid-cols-2' : ''} gap-5`}
      >
        {(dirFilter === 'ALL' || dirFilter === 'BULL') &&
          renderBoard('Swing Bullish Reversal & Pullback Setups', 'BULL', bullAlerts)}
        {(dirFilter === 'ALL' || dirFilter === 'BEAR') &&
          renderBoard('Swing Bearish Reversal & Pullback Setups', 'BEAR', bearAlerts)}
      </div>

      {/* Previous 30 Days Swing Walk-Forward Audit & Disconnect Streaks */}
      <SwingAuditSection
        watchlist={watchlist}
        setupType={setupType}
        onOpenChart={(sym, tf) => onOpenChart(sym, tf, null)}
        externalAuditCache={auditCache}
        onAuditLoaded={(key, p) => setAuditCache((prev) => ({ ...prev, [key]: p }))}
        onRequestAudit={fetchSwingAudit}
      />
    </div>
  );
}
