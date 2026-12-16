import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Layers,
  RefreshCw,
  Search,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AuditTf,
  DataProviderId,
  HtfSetupFilter,
  HtfSetupType,
  LiveAlertsAuditPayload,
  LiveAlertsPayload,
  LiveAlertSource,
  LiveReversalAlert,
  ScanTf,
  SignalDirection,
  WatchlistKey,
} from '../types/lab';
import { LiveAlertsAuditSection } from './LiveAlertsAuditSection';
import { MtfStackStrip } from './MtfStackStrip';
import { OiProximityCarousel, type OiCarouselCandidate } from './OiProximityCarousel';
import { TvLink } from './TvLink';
import { useUpstoxOiBatch } from '../hooks/useUpstoxOiBatch';

export interface AlertRiskOverlay {
  direction: SignalDirection;
  entryPrice: number;
  atr14: number;
  stopLoss: number;
  targetPrice: number;
  riskReward: number;
  volRatio?: number;
  vwapDistAtr?: number;
  label?: string;
  slMultLabel?: string;
  tpMultLabel?: string;
  alwaysShow?: boolean;
}

interface LiveAlertsBoardProps {
  activeProvider?: DataProviderId;
  onOpenChart: (symbol: string, tf: ScanTf, alertRisk?: AlertRiskOverlay | null) => void;
}

const ALL_TFS: { id: ScanTf; label: string }[] = [
  { id: '5m', label: '5m' },
  { id: '60m', label: '1H' },
  { id: '1D', label: '1D' },
  { id: '1W', label: '1W' },
];

type AlertSortKey =
  | 'setupScore'
  | 'mtfScore'
  | 'setupType'
  | 'layaConfidence'
  | 'layaFollowThrough'
  | 'layaTrapRisk'
  | 'oosWinRate'
  | 'oosAvgMovePct'
  | 'totalSamples'
  | 'ctfWtBars'
  | 'htfWtBars'
  | 'triggerTime';

const TIER_ORDER: Record<HtfSetupType, number> = {
  PULLBACK: 1,
  EARLY_TURN_1H: 2,
  INFLECTION: 3,
};

function fmtTierLabel(t: HtfSetupType): string {
  return t === 'EARLY_TURN_1H' ? '1H EARLY TURN' : t;
}

function tierColor(t: HtfSetupType): string {
  if (t === 'PULLBACK') return 'text-sky-400';
  if (t === 'EARLY_TURN_1H') return 'text-violet-400';
  return 'text-amber-300';
}

function fmtTf(tf: ScanTf): string {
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
  if (score >= 70) return 'text-emerald-400';
  if (score >= 52) return 'text-sky-400';
  if (score >= 38) return 'text-amber-300';
  return 'text-slate-400';
}

function getSortValue(a: LiveReversalAlert, key: AlertSortKey): number {
  switch (key) {
    case 'setupScore':
      return a.setupScore;
    case 'mtfScore':
      return a.mtfScore ?? 0;
    case 'setupType':
      return a.setupType ? TIER_ORDER[a.setupType] : 99;
    case 'layaConfidence':
      return a.layaConfidence ?? 0;
    case 'layaFollowThrough':
      return a.layaFollowThrough ?? 0;
    case 'layaTrapRisk':
      return a.layaTrapRisk ?? 100;
    case 'oosWinRate':
      return a.proof.oosWinRate;
    case 'oosAvgMovePct':
      return a.proof.oosAvgMovePct;
    case 'totalSamples':
      return a.proof.totalSamples;
    case 'ctfWtBars':
      return a.ctfWtBars;
    case 'htfWtBars':
      return a.htfWtBars;
    case 'triggerTime':
      return a.triggerTime;
  }
}

const LIVE_PAYLOAD_STORAGE_KEY = 'bta_live_payload_cache_v1';
const LIVE_AUDIT_STORAGE_KEY = 'bta_live_audit_cache_v1';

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

function readLocalLivePayloads(): Record<string, LiveAlertsPayload> {
  try {
    const raw = window.localStorage.getItem(LIVE_PAYLOAD_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, LiveAlertsPayload>;
    if (!parsed || typeof parsed !== 'object') return {};
    const clean: Record<string, LiveAlertsPayload> = {};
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

function writeLocalLivePayloads(cache: Record<string, LiveAlertsPayload>): void {
  try {
    const toSave: Record<string, LiveAlertsPayload> = {};
    const entries = Object.entries(cache).slice(-12);
    for (const [k, v] of entries) {
      if (!v) continue;
      if (v.bullAlerts.length === 0 && v.bearAlerts.length === 0 && v.scanning) continue;
      toSave[k] = { ...v, scanning: false, scanProgress: null, isStaleSnapshot: false };
    }
    window.localStorage.setItem(LIVE_PAYLOAD_STORAGE_KEY, JSON.stringify(toSave));
  } catch {
    // ignore storage quota errors
  }
}

function readLocalLiveAudits(): Record<string, LiveAlertsAuditPayload> {
  try {
    const raw = window.localStorage.getItem(LIVE_AUDIT_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, LiveAlertsAuditPayload>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeLocalLiveAudits(cache: Record<string, LiveAlertsAuditPayload>): void {
  try {
    const entries = Object.entries(cache).slice(-9);
    window.localStorage.setItem(LIVE_AUDIT_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // ignore storage quota errors
  }
}

export function LiveAlertsBoard({
  activeProvider = 'yahoo',
  onOpenChart,
}: LiveAlertsBoardProps) {
  const [source, setSource] = useState<LiveAlertSource>('intraday');
  const [watchlist, setWatchlist] = useState<WatchlistKey>('fno');
  const [timeframes, setTimeframes] = useState<ScanTf[]>(['5m', '60m', '1D', '1W']);
  const [dirFilter, setDirFilter] = useState<'ALL' | SignalDirection>('ALL');
  const [setupTypeFilter, setSetupTypeFilter] = useState<HtfSetupFilter>('ALL');
  const [symbolQuery, setSymbolQuery] = useState('');
  const [sortKey, setSortKey] = useState<AlertSortKey>('setupScore');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [autoRefresh, setAutoRefresh] = useState(false);

  const [payloadCache, setPayloadCache] = useState<Record<string, LiveAlertsPayload>>(() =>
    readLocalLivePayloads()
  );
  const [auditCache, setAuditCache] = useState<Record<string, LiveAlertsAuditPayload>>(() =>
    readLocalLiveAudits()
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sequenceTokenRef = useRef(0);
  const mountedRef = useRef(true);
  const didMountFiltersRef = useRef(false);
  const pollTimersRef = useRef<Map<string, number>>(new Map());
  const pollPromisesRef = useRef<Map<string, Promise<LiveAlertsPayload | null>>>(new Map());
  const inFlightLiveRef = useRef<
    Map<
      string,
      Promise<{
        initial: LiveAlertsPayload | null;
        done: Promise<LiveAlertsPayload | null>;
      }>
    >
  >(new Map());
  const inFlightAuditRef = useRef<Map<string, Promise<LiveAlertsAuditPayload | null>>>(new Map());

  const activeLiveKey = `${source}|${watchlist}|${timeframes.join(',')}`;
  const exactPayload = payloadCache[activeLiveKey] ?? null;

  // Never show a blank screen if any previous snapshot for this engine exists in memory/localStorage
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
        p.source === source &&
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
  }, [exactPayload, payloadCache, source, watchlist]);

  const payload = fallbackPayload;
  const isScanningActive = Boolean(exactPayload?.scanning || payload?.scanning);
  const activeScanProgress = exactPayload?.scanProgress ?? payload?.scanProgress ?? null;

  useEffect(() => {
    writeLocalLivePayloads(payloadCache);
  }, [payloadCache]);

  useEffect(() => {
    writeLocalLiveAudits(auditCache);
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

  function pollLiveScanUntilComplete(
    engine: LiveAlertSource,
    wl: WatchlistKey,
    tfs: ScanTf[],
    cacheKey: string,
    sinceUpdatedAt: string | null
  ): Promise<LiveAlertsPayload | null> {
    const existingPoll = pollPromisesRef.current.get(cacheKey);
    if (existingPoll) return existingPoll;

    const promise = new Promise<LiveAlertsPayload | null>((resolve) => {
      const tick = async () => {
        if (!mountedRef.current) {
          clearPollTimer(cacheKey);
          pollPromisesRef.current.delete(cacheKey);
          resolve(null);
          return;
        }
        try {
          const qs = new URLSearchParams({
            source: engine,
            watchlist: wl,
            timeframes: tfs.join(','),
            ...(sinceUpdatedAt ? { since: sinceUpdatedAt } : {}),
          });
          const res = await fetch(`/api/alerts/live/status?${qs.toString()}`);
          if (!res.ok) {
            throw new Error(`Status check failed (${res.status})`);
          }
          const status = (await res.json()) as {
            scanning: boolean;
            scanProgress: LiveAlertsPayload['scanProgress'];
            hasNewResult: boolean;
            updatedAt: string | null;
            payload: LiveAlertsPayload | null;
          };

          if (!mountedRef.current) {
            clearPollTimer(cacheKey);
            pollPromisesRef.current.delete(cacheKey);
            resolve(null);
            return;
          }

          if (status.scanning) {
            // Update progress in place while preserving currently displayed Bull & Bear rows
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

          // Background scan finished: smoothly swap completed payload into cache
          clearPollTimer(cacheKey);
          pollPromisesRef.current.delete(cacheKey);
          if (status.payload) {
            const completed: LiveAlertsPayload = {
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

  function toggleTf(tf: ScanTf) {
    setTimeframes((prev) =>
      prev.includes(tf) ? (prev.length > 1 ? prev.filter((x) => x !== tf) : prev) : [...prev, tf]
    );
  }

  function handleSort(key: AlertSortKey) {
    if (sortKey === key) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'ctfWtBars' || key === 'htfWtBars' ? 'asc' : 'desc');
    }
  }

  function fetchLiveEngine(
    engine: LiveAlertSource,
    wl: WatchlistKey,
    tfs: ScanTf[],
    force: boolean
  ): Promise<{
    initial: LiveAlertsPayload | null;
    done: Promise<LiveAlertsPayload | null>;
  }> {
    const cacheKey = `${engine}|${wl}|${tfs.join(',')}`;
    const flightKey = `${cacheKey}|${force ? '1' : '0'}`;
    const existing = inFlightLiveRef.current.get(flightKey);
    if (existing) return existing;

    const job = (async () => {
      const qs = new URLSearchParams({
        source: engine,
        watchlist: wl,
        timeframes: tfs.join(','),
        force: force ? '1' : '0',
      });
      const res = await fetch(`/api/alerts/live?${qs.toString()}`);
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `Failed to scan live alerts for ${engine}`);
      }
      const parsed = data as LiveAlertsPayload;
      if (mountedRef.current) {
        setPayloadCache((prev) => {
          const prevEntry = prev[cacheKey];
          // If server returned a cold empty scanning payload while we already have alerts on screen, keep them visible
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
        ? pollLiveScanUntilComplete(engine, wl, tfs, cacheKey, parsed.updatedAt)
        : Promise.resolve(parsed);

      return { initial: parsed, done };
    })().finally(() => {
      inFlightLiveRef.current.delete(flightKey);
    });

    inFlightLiveRef.current.set(flightKey, job);
    return job;
  }

  function fetchAuditEngine(
    engine: LiveAlertSource,
    wl: WatchlistKey,
    setupFilterVal: HtfSetupFilter,
    force: boolean,
    auditTfVal: AuditTf = '1D'
  ): Promise<LiveAlertsAuditPayload | null> {
    const effective = engine === 'htf' ? setupFilterVal : 'ALL';
    const effectiveTf: AuditTf = auditTfVal === '60m' || auditTfVal === '5m' ? auditTfVal : '1D';
    const cacheKey =
      effectiveTf === '1D'
        ? `${engine}|${wl}|${effective}`
        : `${engine}|${wl}|${effective}|${effectiveTf}`;
    const flightKey = `${cacheKey}|${force ? '1' : '0'}`;
    const existing = inFlightAuditRef.current.get(flightKey);
    if (existing) return existing;

    const job = (async () => {
      const qs = new URLSearchParams({
        source: engine,
        watchlist: wl,
        setupFilter: effective,
        ...(effectiveTf !== '1D' ? { auditTf: effectiveTf } : {}),
        force: force ? '1' : '0',
      });
      const res = await fetch(`/api/alerts/audit?${qs.toString()}`);
      const data = await res.json();
      if (!res.ok) return null;
      const parsed = data as LiveAlertsAuditPayload;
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

  /**
   * Runs the active engine scan first (rendering its persisted snapshot IMMEDIATELY while any
   * stale/forced refresh finishes in the background); once the active engine finishes, triggers
   * sequential backend warm-ups: Backtest Explorer -> HTF Backtest -> Laya Intel.
   */
  async function scanWithSequentialWarmup(
    force = false,
    overrideSource?: LiveAlertSource,
    runFollowUps = false
  ) {
    const activeSource = overrideSource ?? source;
    const wl = watchlist;
    const tfs = [...timeframes];
    const token = runFollowUps ? ++sequenceTokenRef.current : sequenceTokenRef.current;

    const liveKey = `${activeSource}|${wl}|${tfs.join(',')}`;
    const existingPayload = payloadCache[liveKey];
    const alreadyFreshInState = !force && Boolean(existingPayload && !existingPayload.scanning);

    // Only show initial spinner if we have NO visible payload at all yet
    if (!existingPayload) {
      setLoading(true);
    }
    setError(null);

    try {
      const liveCall = alreadyFreshInState
        ? Promise.resolve({
            initial: existingPayload,
            done: Promise.resolve(existingPayload),
          })
        : fetchLiveEngine(activeSource, wl, tfs, force);

      const auditEff: HtfSetupFilter = activeSource === 'htf' ? setupTypeFilter : 'ALL';
      const auditKey = `${activeSource}|${wl}|${auditEff}`;
      const auditPromise =
        !force && auditCache[auditKey]
          ? Promise.resolve(auditCache[auditKey])
          : fetchAuditEngine(activeSource, wl, auditEff, force);

      // Initial response returns immediately (<100ms) with last SQLite snapshot
      const { done: activeScanDone } = await liveCall;
      if (mountedRef.current) {
        setLoading(false);
      }

      // Immediately hydrate sibling engines' last SQLite snapshots (poll=1, 0 scan overhead) & audits
      const followUpOrder: LiveAlertSource[] =
        activeSource === 'intraday'
          ? ['explorer', 'htf', 'laya']
          : activeSource === 'explorer'
            ? ['intraday', 'htf', 'laya']
            : activeSource === 'htf'
              ? ['intraday', 'laya', 'explorer']
              : ['intraday', 'htf', 'explorer'];

      for (const sibling of followUpOrder) {
        const sibKey = `${sibling}|${wl}|${tfs.join(',')}`;
        if (!payloadCache[sibKey]) {
          void fetch(
            `/api/alerts/live?${new URLSearchParams({
              source: sibling,
              watchlist: wl,
              timeframes: tfs.join(','),
              poll: '1',
            }).toString()}`
          )
            .then((r) => (r.ok ? r.json() : null))
            .then((sibData: LiveAlertsPayload | null) => {
              if (
                mountedRef.current &&
                sibData &&
                (sibData.bullAlerts.length > 0 || sibData.bearAlerts.length > 0)
              ) {
                setPayloadCache((prev) => (prev[sibKey] ? prev : { ...prev, [sibKey]: sibData }));
              }
            })
            .catch(() => null);
        }
        const sibAuditKey = `${sibling}|${wl}|ALL`;
        if (!auditCache[sibAuditKey]) {
          void fetchAuditEngine(sibling, wl, 'ALL', false);
        }
      }

      // Wait for active engine's background scan + audit to complete
      await Promise.all([activeScanDone.catch(() => null), auditPromise]);

      if (!runFollowUps || sequenceTokenRef.current !== token || !mountedRef.current) return;

      // Sync the remaining engines as the Node.js backend completes its sequential queue (explorer -> htf -> laya)
      for (const nextEngine of followUpOrder) {
        if (sequenceTokenRef.current !== token || !mountedRef.current) return;
        const followUpRes = await fetchLiveEngine(nextEngine, wl, tfs, false).catch(() => null);
        if (followUpRes) {
          await followUpRes.done.catch(() => null);
        }
        if (sequenceTokenRef.current !== token || !mountedRef.current) return;
        await fetchAuditEngine(nextEngine, wl, 'ALL', false).catch(() => null);
      }
    } catch (e) {
      if (mountedRef.current) {
        setError(e instanceof Error ? e.message : 'Network error');
        setLoading(false);
      }
    }
  }

  function handleSourceChange(next: LiveAlertSource) {
    if (next === source) return;
    setSource(next);
    setSetupTypeFilter('ALL');
    setSortKey('setupScore');
    setSortDir('desc');
    scanWithSequentialWarmup(false, next, false);
  }

  useEffect(() => {
    mountedRef.current = true;
    // Initial default load: immediately display persisted snapshot while scanning in background,
    // then sequentially warm remaining engines in the background.
    scanWithSequentialWarmup(false, 'intraday', true);
    return () => {
      mountedRef.current = false;
      sequenceTokenRef.current++;
      clearAllPollTimers();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!didMountFiltersRef.current) {
      didMountFiltersRef.current = true;
      return;
    }
    // Load persisted snapshot (and refresh in background) cleanly whenever watchlist or scan timeframes change
    scanWithSequentialWarmup(false, source, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [watchlist, timeframes]);

  useEffect(() => {
    if (!autoRefresh) return;
    const id = window.setInterval(() => {
      scanWithSequentialWarmup(true, source, false);
    }, 60000);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoRefresh, source, watchlist, timeframes]);

  function getEngineHitMiss(engine: LiveAlertSource): {
    hits: number;
    misses: number;
    total: number;
    date: string;
  } | null {
    const exactKey =
      engine === 'htf'
        ? `htf|${watchlist}|${setupTypeFilter}`
        : `${engine}|${watchlist}|ALL`;
    const audit = auditCache[exactKey] ?? auditCache[`${engine}|${watchlist}|ALL`];
    const latest = audit?.entries?.[0];
    if (!latest) return null;
    const picks = [...latest.bullishPicks, ...latest.bearishPicks];
    const total = picks.length;
    const hits = picks.filter((p) => p.actualOutcome).length;
    return {
      hits,
      misses: total - hits,
      total,
      date: latest.date,
    };
  }

  const intradayStats = getEngineHitMiss('intraday');
  const explorerStats = getEngineHitMiss('explorer');
  const htfStats = getEngineHitMiss('htf');
  const layaStats = getEngineHitMiss('laya');

  const query = symbolQuery.trim().toUpperCase();
  const isIntradayMode = source === 'intraday';
  const isHtfMode = source === 'htf';
  const isLayaMode = source === 'laya';

  function filterAndSort(list: LiveReversalAlert[]): LiveReversalAlert[] {
    let out = list;
    if (isHtfMode && setupTypeFilter !== 'ALL') {
      out = out.filter((a) => a.setupType === setupTypeFilter);
    }
    if (query) {
      out = out.filter((a) => a.symbol.toUpperCase().includes(query));
    }
    return [...out].sort((a, b) => {
      const cmp = getSortValue(a, sortKey) - getSortValue(b, sortKey);
      return sortDir === 'asc' ? cmp : -cmp;
    });
  }

  const bullAlerts = useMemo(
    () => filterAndSort(payload?.bullAlerts ?? []),
    [payload, isHtfMode, setupTypeFilter, query, sortKey, sortDir]
  );

  const bearAlerts = useMemo(
    () => filterAndSort(payload?.bearAlerts ?? []),
    [payload, isHtfMode, setupTypeFilter, query, sortKey, sortDir]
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
          score: a.setupScore,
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
                  riskReward: a.riskReward ?? 1.83,
                  volRatio: a.volRatio,
                  vwapDistAtr: a.vwapDistAtr,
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
          score: a.setupScore,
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
                  riskReward: a.riskReward ?? 1.83,
                  volRatio: a.volRatio,
                  vwapDistAtr: a.vwapDistAtr,
                }
              : null,
        });
      }
    }
    return items;
  }, [effectiveProvider, bullAlerts, bearAlerts, oiProfiles]);

  function renderSortIcon(key: AlertSortKey) {
    if (sortKey !== key) return <ArrowUpDown className="w-3 h-3 text-slate-600" />;
    return sortDir === 'asc' ? (
      <ArrowUp className="w-3 h-3 text-sky-400" />
    ) : (
      <ArrowDown className="w-3 h-3 text-sky-400" />
    );
  }

  function renderBoard(title: string, direction: SignalDirection, alerts: LiveReversalAlert[]) {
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
                    onClick={() => handleSort('setupScore')}
                    className="inline-flex items-center gap-1 hover:text-slate-100"
                  >
                    <span>
                      {isLayaMode ? 'Laya Score' : isHtfMode ? 'Total / MTF' : 'Score'}
                    </span>
                    {renderSortIcon('setupScore')}
                  </button>
                </th>
                <th className="px-3 py-2.5 font-medium">Symbol / TF</th>
                <th className="px-3 py-2.5 font-medium">
                  <button
                    type="button"
                    onClick={() => handleSort('ctfWtBars')}
                    className="inline-flex items-center gap-1 hover:text-slate-100"
                  >
                    <span>{isHtfMode || isLayaMode ? 'MTF Stack & CTF' : 'CTF WT & TSI'}</span>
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
                    onClick={() => handleSort(isLayaMode ? 'layaConfidence' : 'oosWinRate')}
                    className="inline-flex items-center gap-1 hover:text-slate-100 ml-auto"
                  >
                    <span>{isLayaMode ? 'Conf / FT / Trap' : 'OOS Proof'}</span>
                    {renderSortIcon(isLayaMode ? 'layaConfidence' : 'oosWinRate')}
                  </button>
                </th>
                <th className="px-3 py-2.5 font-medium text-right">
                  <button
                    type="button"
                    onClick={() => handleSort('triggerTime')}
                    className="inline-flex items-center gap-1 hover:text-slate-100 ml-auto"
                  >
                    <span>Time (IST)</span>
                    {renderSortIcon('triggerTime')}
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
                        ? `Scanning latest market candles (${activeScanProgress.processed} / ${activeScanProgress.total} symbols)...`
                        : 'Scanning latest market candles...'
                      : isIntradayMode
                        ? `0 ${isBull ? 'bullish' : 'bearish'} intraday setups currently clear fresh 1–3b WaveTrend/TSI launch + ±35 exhaustion guards.`
                        : isLayaMode
                          ? `0 ${isBull ? 'bullish' : 'bearish'} setups cleared Laya Intel 90% conformal settling (AUTO route, Conf ≥ 58%, FT ≥ 54%, Trap < 45%, 1–3b fresh turn). Ambiguous or exhausted symbols are honestly abstained.`
                          : payload?.hasProvenBlueprints === false
                            ? `No proven historical rules (N ≥ 20 & OOS ≥ 6) persisted yet for ${isHtfMode ? 'HTF Backtest' : 'Backtest Explorer'}. Run a backtest once to establish proven rules.`
                            : `0 ${isBull ? 'bullish' : 'bearish'} stocks currently pass strict latest-bar reversal (1–3b fresh WT turn from ${isBull ? '≤ -15' : '≥ +15'}) + ±35 exhaustion rules. Never padded with stale stocks.`}
                  </td>
                </tr>
              ) : (
                alerts.map((a, idx) => (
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
                              riskReward: a.riskReward ?? 1.83,
                              volRatio: a.volRatio,
                              vwapDistAtr: a.vwapDistAtr,
                            }
                          : null
                      )
                    }
                    className="hover:bg-slate-800/35 cursor-pointer transition-colors align-top"
                  >
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <div className="flex items-baseline gap-1.5">
                        <span className="font-mono-num text-[11px] text-slate-500">
                          #{a.setupRank > 0 ? a.setupRank : idx + 1}
                        </span>
                        <span className={`font-mono-num text-sm font-semibold ${scoreColor(a.setupScore)}`}>
                          {a.setupScore}
                        </span>
                      </div>
                      {isHtfMode && (a.setupType || a.mtfScore !== undefined) && (
                        <div className="font-mono-num text-[10px] mt-0.5 flex items-center gap-1">
                          {a.setupType && (
                            <span className={`${tierColor(a.setupType)} font-medium`}>
                              {fmtTierLabel(a.setupType)}
                            </span>
                          )}
                          {a.mtfScore !== undefined && (
                            <>
                              <span className="text-slate-600">·</span>
                              <span className="text-slate-400">MTF {a.mtfScore}</span>
                            </>
                          )}
                        </div>
                      )}
                      {isIntradayMode && a.spreadVelocity && (
                        <div className="font-mono-num text-[10px] mt-0.5 flex items-center gap-1">
                          <span
                            className={
                              a.spreadVelocity === 'EXPANDING'
                                ? 'text-emerald-400 font-medium'
                                : 'text-amber-300 font-medium'
                            }
                          >
                            {a.spreadVelocity}
                          </span>
                          <span className="text-slate-600">·</span>
                          <span className="text-slate-400">Sync {a.wtTsiSyncGap ?? 0}b</span>
                        </div>
                      )}
                      {isLayaMode && (
                        <div className="font-mono-num text-[10px] mt-0.5 flex items-center gap-1">
                          <span className="text-violet-300 font-medium">
                            {a.layaRegimeLabel ?? 'Macro Setup'}
                          </span>
                          {a.mtfScore !== undefined && (
                            <>
                              <span className="text-slate-600">·</span>
                              <span className="text-slate-400">MTF {a.mtfScore}</span>
                            </>
                          )}
                        </div>
                      )}
                    </td>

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
                      {(a.volRatio != null || a.vwapDistAtr != null) && (
                        <div className="font-mono-num text-[10px] text-slate-400 mt-0.5">
                          {a.volRatio != null && (
                            <span className={a.volRatio >= 1.4 ? 'text-emerald-400' : 'text-slate-400'}>
                              Vol {a.volRatio.toFixed(1)}×
                            </span>
                          )}
                          {a.volRatio != null && a.vwapDistAtr != null && (
                            <span className="text-slate-600"> · </span>
                          )}
                          {a.vwapDistAtr != null && (
                            <span
                              className={
                                Math.abs(a.vwapDistAtr) > 1.5 ? 'text-amber-300' : 'text-sky-300'
                              }
                            >
                              VWAP {fmtSigned(a.vwapDistAtr, 1)} ATR
                            </span>
                          )}
                        </div>
                      )}
                    </td>

                    <td className="px-3 py-2.5 font-mono-num">
                      {a.mtfStack && a.mtfStack.length > 0 && (
                        <div className="mb-1">
                          <MtfStackStrip stack={a.mtfStack} />
                        </div>
                      )}
                      <div className="text-slate-200 whitespace-nowrap">
                        WT {fmtSigned(a.ctfWt1, 1)} ·{' '}
                        <span className="text-sky-300 font-semibold">{a.ctfWtBars}b</span>{' '}
                        <span className={a.ctfWtRegime === 'BULL' ? 'text-emerald-400' : 'text-rose-400'}>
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

                    <td className="px-3 py-2.5 whitespace-nowrap font-mono-num">
                      <div className="text-slate-200">
                        WT {fmtSigned(a.htfWt1, 1)} · {a.htfWtBars}b{' '}
                        <span className={a.htfWtRegime === 'BULL' ? 'text-emerald-400' : 'text-rose-400'}>
                          {a.htfWtRegime}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-400 mt-0.5">
                        TSI {fmtSigned(a.htfTsi, 1)} · {a.htfTsiBars}b {a.htfTsiRegime}
                      </div>
                    </td>

                    <td className="px-3 py-2.5 whitespace-nowrap text-right font-mono-num">
                      {isLayaMode ? (
                        <>
                          <div className="font-semibold text-slate-100">
                            {((a.layaConfidence ?? 0) * 100).toFixed(0)}% Conf{' '}
                            <span className="text-slate-600">·</span>{' '}
                            <span className="text-emerald-400 uppercase">
                              {a.layaRoute ?? 'auto'}
                            </span>
                          </div>
                          <div className="text-[11px] mt-0.5 text-slate-400">
                            FT <span className="text-sky-300">{a.layaFollowThrough ?? 0}%</span>{' '}
                            <span className="text-slate-600">·</span> Trap{' '}
                            <span className="text-amber-300">{a.layaTrapRisk ?? 0}%</span>
                          </div>
                        </>
                      ) : a.proof.totalSamples > 0 ? (
                        <>
                          <div
                            className={`font-semibold ${
                              a.proof.oosWinRate >= 55 ? 'text-emerald-400' : 'text-slate-200'
                            }`}
                          >
                            {a.proof.oosWinRate.toFixed(1)}% · n={a.proof.totalSamples}
                          </div>
                          <div
                            className={`text-[11px] mt-0.5 ${
                              a.proof.oosAvgMovePct >= 0 ? 'text-emerald-400/90' : 'text-rose-400/90'
                            }`}
                          >
                            {fmtSigned(a.proof.oosAvgMovePct, 2)}% avg
                          </div>
                        </>
                      ) : (
                        <span className="text-slate-500">
                          {isHtfMode ? 'Run HTF test' : 'Run backtest'}
                        </span>
                      )}
                      {a.stopLoss != null && a.targetPrice != null && (
                        <div className="text-[10px] text-slate-400 mt-0.5">
                          <span className="text-rose-300/90">SL ₹{a.stopLoss.toFixed(1)}</span>
                          <span className="text-slate-600"> · </span>
                          <span className="text-emerald-300/90">Tgt ₹{a.targetPrice.toFixed(1)}</span>
                        </div>
                      )}
                    </td>

                    <td className="px-3 py-2.5 whitespace-nowrap text-right font-mono-num text-[11px] text-slate-400">
                      {a.triggerTimeIst}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Prominent Source Toggle Banner: Intraday Backtest | Backtest Explorer | HTF Backtest | Laya Intel */}
      <div className="rounded-xl border border-slate-800 bg-[#0d131f] p-4 space-y-4">
        <div className="flex items-center gap-3 pb-3 border-b border-slate-800/80">
          <Layers
            className={`w-4 h-4 shrink-0 ${
              isIntradayMode ? 'text-amber-400' : isLayaMode ? 'text-violet-400' : 'text-sky-400'
            }`}
          />
          <div>
            <div className="text-xs font-medium text-slate-400">Algo Alerts · Engine Mode</div>
            <div className="text-xs text-slate-300 mt-0.5">
              {isIntradayMode
                ? '30-Day Top-20 Performer calibrated intraday screener (5m → 1H & 1H → 1D) with Spread Velocity, WT–TSI Sync Gap, ±35 exhaustion guards, and proven Segment 2 blueprints.'
                : isLayaMode
                  ? 'Macro-weighted Laya valley settling (1W/1D heavy) with temperature-scaled softmax, 90% conformal prediction sets, and honest abstention (AUTO-routed fresh 1–3b turns only).'
                  : isHtfMode
                    ? 'Evaluating latest market candles (1–3b fresh WT turn + hard ±35 1D/1W exhaustion guard) against strictly proven HTF Backtest rules (N ≥ 20 & OOS ≥ 6).'
                    : 'Evaluating latest market candles (1–3b fresh WT turn + hard ±35 1D/1W exhaustion guard) against strictly proven Backtest Explorer rules (N ≥ 20 & OOS ≥ 6).'}
            </div>
          </div>
        </div>

        {/* Watchlist, Scan Timeframes, Prominent Center Source Toggle & Scan Controls */}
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
                {ALL_TFS.map((tf) => {
                  const active = timeframes.includes(tf.id);
                  return (
                    <button
                      key={tf.id}
                      type="button"
                      onClick={() => toggleTf(tf.id)}
                      className={`px-2.5 py-1.5 rounded-md text-xs font-mono-num font-medium border transition-colors ${
                        active
                          ? 'border-sky-500/60 bg-sky-500/15 text-sky-300'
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

          {/* Large, Prominent 4-Engine Mode Toggle Occupying Full Center Space */}
          <div className="flex-1 min-w-[360px] w-full lg:w-auto">
            <div
              role="tablist"
              aria-label="Alert Engine Mode"
              className="grid grid-cols-2 xl:grid-cols-4 gap-1.5 w-full rounded-xl border border-slate-700/90 bg-[#090d14] p-1.5"
            >
              {(
                [
                  {
                    id: 'intraday' as const,
                    label: 'Intraday Backtest',
                    stats: intradayStats,
                    activeClass: 'bg-amber-500/20 border-amber-400/70 text-amber-200 shadow-sm',
                  },
                  {
                    id: 'explorer' as const,
                    label: 'Backtest Explorer',
                    stats: explorerStats,
                    activeClass: 'bg-sky-500/20 border-sky-400/70 text-sky-200 shadow-sm',
                  },
                  {
                    id: 'htf' as const,
                    label: 'HTF Backtest',
                    stats: htfStats,
                    activeClass: 'bg-emerald-500/20 border-emerald-400/70 text-emerald-200 shadow-sm',
                  },
                  {
                    id: 'laya' as const,
                    label: 'Laya Intel',
                    stats: layaStats,
                    activeClass: 'bg-violet-500/20 border-violet-400/70 text-violet-200 shadow-sm',
                  },
                ]
              ).map((tab) => {
                const isActive = source === tab.id;
                const s = tab.stats;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    onClick={() => handleSourceChange(tab.id)}
                    title={
                      s
                        ? `${tab.label} (${s.date}): Hit ${s.hits}/${s.total}, Miss ${s.misses}/${s.total}`
                        : `${tab.label}`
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
                className="rounded border-slate-600 bg-slate-900 accent-sky-500"
              />
              <span>Auto 60s</span>
            </label>

            <button
              type="button"
              disabled={loading || isScanningActive}
              onClick={() => scanWithSequentialWarmup(true, source, true)}
              className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading || isScanningActive ? 'animate-spin' : ''}`} />
              <span>
                {isScanningActive && activeScanProgress && activeScanProgress.total > 0
                  ? `Updating ${activeScanProgress.processed}/${activeScanProgress.total}...`
                  : loading || isScanningActive
                    ? 'Updating in background...'
                    : 'Scan Latest Market Bars Now'}
              </span>
            </button>
          </div>
        </div>

        {/* Filter & Sort Row */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-slate-800/80">
          <div className="text-xs text-slate-400 font-mono-num flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>
              {payload
                ? `${
                    payload.source === 'intraday'
                      ? 'Intraday Backtest Mode'
                      : payload.source === 'laya'
                        ? 'Laya Intel Mode'
                        : payload.source === 'htf'
                          ? 'HTF Mode'
                          : 'Explorer Mode'
                  } · Scanned ${payload.scannedSymbols} symbols${
                    payload.source !== 'laya'
                      ? ` · ${payload.provenRuleCount ?? 0} proven rules`
                      : ''
                  } · Last updated: ${formatIstDateTime(payload.updatedAt)}`
                : 'Ready to scan'}
            </span>
            {isScanningActive && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-sky-500/35 bg-sky-500/10 px-2.5 py-0.5 text-[11px] font-mono-num text-sky-300">
                <RefreshCw className="w-3 h-3 animate-spin shrink-0" />
                <span>
                  {activeScanProgress && activeScanProgress.total > 0
                    ? `Background scan: ${activeScanProgress.processed} / ${activeScanProgress.total} symbols...`
                    : 'Refreshing in background...'}
                </span>
              </span>
            )}
            {payload?.source === 'laya' && payload.abstainedCount !== undefined && (
              <span className="text-violet-300/90">
                Abstained by Laya: {payload.abstainedCount}
              </span>
            )}
            {payload?.providerUsed === 'upstox_readonly' &&
              payload.source === 'laya' &&
              payload.layaCalibration && (
                <span className="text-emerald-300/90">
                  Calibrated ECE {payload.layaCalibration.ece.toFixed(3)} · Auto Precision{' '}
                  {payload.layaCalibration.autoPrecisionPct.toFixed(1)}% (T=
                  {payload.layaCalibration.temperature.toFixed(2)})
                </span>
              )}
            {payload?.providerUsed === 'upstox_readonly' &&
              payload.batchQuoteCount !== undefined &&
              payload.batchQuoteCount > 0 && (
                <span className="text-sky-300/90">
                  Upstox Batch Quotes: {payload.batchQuoteCount} ({payload.batchQuoteMs ?? 0}ms)
                </span>
              )}
            {payload?.exhaustionBlockedCount !== undefined && (
              <span className="text-amber-300/90">
                ±35 Exhaustion Guard Blocked: {payload.exhaustionBlockedCount}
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

            {isHtfMode && (
              <div className="inline-flex rounded-lg border border-slate-700 bg-[#090d14] p-0.5">
                {(
                  [
                    { id: 'ALL', label: 'All Tiers' },
                    { id: 'PULLBACK', label: 'Pullback' },
                    { id: 'EARLY_TURN_1H', label: '1H Early Turn' },
                    { id: 'INFLECTION', label: 'Inflection' },
                  ] as const
                ).map((st) => (
                  <button
                    key={st.id}
                    type="button"
                    onClick={() => setSetupTypeFilter(st.id)}
                    className={`px-2.5 py-1 rounded-md text-xs font-medium whitespace-nowrap ${
                      setupTypeFilter === st.id
                        ? 'bg-slate-700 text-slate-100'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {st.label}
                  </button>
                ))}
              </div>
            )}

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

            <select
              value={sortKey}
              onChange={(e) => setSortKey(e.target.value as AlertSortKey)}
              className="rounded-lg border border-slate-700 bg-[#090d14] px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-sky-500"
            >
              <option value="setupScore">
                Sort: {isLayaMode ? 'Laya Score' : isHtfMode ? 'Total Score' : 'Score'}
              </option>
              {isLayaMode && <option value="layaConfidence">Sort: Confidence %</option>}
              {isLayaMode && <option value="layaFollowThrough">Sort: Follow-Through %</option>}
              {isLayaMode && <option value="layaTrapRisk">Sort: Trap Risk %</option>}
              {(isHtfMode || isLayaMode) && <option value="mtfScore">Sort: MTF Score</option>}
              {isHtfMode && <option value="setupType">Sort: Tier</option>}
              {!isLayaMode && <option value="oosWinRate">Sort: Win %</option>}
              {!isLayaMode && <option value="oosAvgMovePct">Sort: Avg Move %</option>}
              {!isLayaMode && <option value="totalSamples">Sort: Samples (N)</option>}
              <option value="ctfWtBars">Sort: CTF Bars</option>
              <option value="htfWtBars">Sort: HTF Bars</option>
              <option value="triggerTime">Sort: Timestamp</option>
            </select>

            <button
              type="button"
              onClick={() => setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-700 bg-[#090d14] text-xs font-mono-num text-slate-200 hover:border-slate-500"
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

      {/* Upstox-Only OI Support / Resistance Proximity Alert Carousel */}
      <OiProximityCarousel
        activeProvider={effectiveProvider}
        items={oiCarouselItems}
        loading={oiLoading}
        hydratedCount={oiHydratedCount}
        totalCandidateSymbols={oiTotalSymbols}
        onOpenChart={onOpenChart}
      />

      {/* Side-by-Side Bull & Bear Alert Boards */}
      <div
        className={
          dirFilter === 'ALL'
            ? 'grid grid-cols-1 xl:grid-cols-2 gap-5'
            : 'grid grid-cols-1 gap-5'
        }
      >
        {(dirFilter === 'ALL' || dirFilter === 'BULL') &&
          renderBoard(
            isIntradayMode
              ? 'Top 20 Bullish Intraday Backtest Setups'
              : isLayaMode
                ? 'Top 20 Bullish Laya Intel Setups'
                : isHtfMode
                  ? 'Top 20 Bullish HTF Algo Alerts'
                  : 'Algo Bullish Reversal Alerts',
            'BULL',
            bullAlerts
          )}
        {(dirFilter === 'ALL' || dirFilter === 'BEAR') &&
          renderBoard(
            isIntradayMode
              ? 'Top 20 Bearish Intraday Backtest Setups'
              : isLayaMode
                ? 'Top 20 Bearish Laya Intel Setups'
                : isHtfMode
                  ? 'Top 20 Bearish HTF Algo Alerts'
                  : 'Algo Bearish Reversal Alerts',
            'BEAR',
            bearAlerts
          )}
      </div>

      {/* Independent Per-Mode Previous 30 Days Performance & Prediction Disconnect Streaks */}
      <LiveAlertsAuditSection
        source={source}
        watchlist={watchlist}
        setupFilter={isHtfMode ? setupTypeFilter : 'ALL'}
        providerUsed={payload?.providerUsed ?? activeProvider}
        onOpenChart={(symbol, tf) => onOpenChart(symbol, tf, null)}
        externalAuditCache={auditCache}
        onAuditLoaded={(key, data) =>
          setAuditCache((prev) => ({ ...prev, [key]: data }))
        }
        onRequestAudit={fetchAuditEngine}
      />
    </div>
  );
}
