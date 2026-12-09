import type {
  Candle,
  CandleTf,
  SignalDirection,
  SwingAlertsAuditPayload,
  SwingAuditDayEntry,
  SwingAuditPickRecord,
  SwingSetupFilter,
  SwingSetupType,
  WatchlistKey,
} from '../../src/types/lab.ts';
import {
  fetchAndPersistCandles,
  getActiveDataProvider,
  getProviderStoredCandles,
} from '../brokers/brokerManager.ts';
import { ensureAllNseSymbols, getWatchlistSymbols } from '../brokers/nseSession.ts';
import {
  CausalHtfTracker,
  IncrementalTsiWtState,
  type OscSnapshot,
} from '../indicators/tsiWaveTrendEngine.ts';
import {
  getAuditSnapshot,
  getLatestSnapshotAgeMs,
  getStoredCandles,
  saveAuditSnapshot,
} from '../storage/candleStore.ts';
import {
  computeReturnPct,
  computeSma,
  computeVolumeRatio,
  deriveMonthlyFromCandles,
  evaluateSwingSetupOnSnapshots,
} from './swingAlertEngine.ts';

const SWING_AUDIT_TTL_MS = 15 * 60 * 1000;
const TARGET_AUDIT_DAYS = 30;
const PICKS_PER_SIDE = 20;

interface CachedSwingAudit {
  payload: SwingAlertsAuditPayload;
  computedAt: number;
}

const swingAuditCache = new Map<string, CachedSwingAudit>();
const swingAuditInFlight = new Map<string, Promise<SwingAlertsAuditPayload>>();

export function clearSwingAuditCache(): void {
  swingAuditCache.clear();
}

function r2(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function toIstDateKey(unixSec: number): string {
  return new Date(unixSec * 1000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

interface SwingDailyFrame {
  dateKey: string;
  close: number;
  snap1D: OscSnapshot;
  snap1W: OscSnapshot;
  snap1M: OscSnapshot | null;
  has1M: boolean;
  aboveSma50?: boolean;
  aboveSma200?: boolean;
  volRatio?: number;
  stock20dPct?: number;
}

interface SymbolSwingAuditSeries {
  symbol: string;
  frames: SwingDailyFrame[];
  indexByDate: Map<string, number>;
}

function buildSymbolSwingSeries(
  symbol: string,
  daily: Candle[],
  weekly: Candle[],
  monthly: Candle[]
): SymbolSwingAuditSeries | null {
  if (daily.length < 75 || weekly.length < 35) return null;

  const state1D = new IncrementalTsiWtState();
  const tracker1W = new CausalHtfTracker('1W', weekly);
  const has1M = monthly.length >= 36;
  const tracker1M = has1M ? new CausalHtfTracker('1M', monthly) : null;

  const frames: SwingDailyFrame[] = [];
  const indexByDate = new Map<string, number>();

  for (let i = 0; i < daily.length; i++) {
    const c = daily[i];
    const snap1D = state1D.commitBar(c);
    const snap1W = tracker1W.step(c);
    const snap1M = tracker1M ? tracker1M.step(c) : null;
    const dateKey = toIstDateKey(c.time);

    // Only compute SMA/Vol/RS on the last ~65 bars needed for the 30-day audit window
    let aboveSma50: boolean | undefined;
    let aboveSma200: boolean | undefined;
    let volRatio: number | undefined;
    let stock20dPct: number | undefined;
    if (i >= daily.length - 65) {
      const s50 = computeSma(daily, 50, i);
      const s200 = computeSma(daily, 200, i);
      if (s50 != null) aboveSma50 = c.close > s50;
      if (s200 != null) aboveSma200 = c.close > s200;
      const vr = computeVolumeRatio(daily, i);
      if (vr != null) volRatio = vr;
      const ret20 = computeReturnPct(daily, 20, i);
      if (ret20 != null) stock20dPct = ret20;
    }

    frames.push({
      dateKey,
      close: c.close,
      snap1D,
      snap1W,
      snap1M,
      has1M,
      aboveSma50,
      aboveSma200,
      volRatio,
      stock20dPct,
    });
    indexByDate.set(dateKey, i);
  }

  return { symbol, frames, indexByDate };
}

interface SwingAuditCandidate {
  symbol: string;
  direction: SignalDirection;
  swingSetupType: SwingSetupType;
  signalScore: number;
  mtfScore: number;
  strictTrigger: boolean;
  recDateKey: string;
  aboveSma200?: boolean;
  volRatio?: number;
  rs20dPct?: number;
  ctfWt1: number;
  ctfWtBars: number;
  ctfTsi: number;
  htfWt1: number;
  htfTsi: number;
  entryClose: number;
  outcomeClose: number;
  pnlPercent: number;
  directionalPnl: number;
  actualOutcome: boolean;
  outcome3dClose?: number;
  pnl3dPercent?: number;
  directional3dPnl?: number;
  actual3dOutcome?: boolean;
}

function rankSwingAuditSide(list: SwingAuditCandidate[]): SwingAuditPickRecord[] {
  return list
    .sort((a, b) => {
      if (a.strictTrigger !== b.strictTrigger) return a.strictTrigger ? -1 : 1;
      if (b.signalScore !== a.signalScore) return b.signalScore - a.signalScore;
      if (b.mtfScore !== a.mtfScore) return b.mtfScore - a.mtfScore;
      return a.ctfWtBars - b.ctfWtBars;
    })
    .slice(0, PICKS_PER_SIDE)
    .map((c, idx) => ({
      rank: idx + 1,
      symbol: c.symbol,
      prediction: c.direction,
      signalScore: c.signalScore,
      mtfScore: c.mtfScore,
      setupTier: c.swingSetupType === 'PULLBACK' ? 'PULLBACK' : 'INFLECTION',
      strictTrigger: c.strictTrigger,
      swingSetupType: c.swingSetupType,
      recDateKey: c.recDateKey,
      aboveSma200: c.aboveSma200,
      volRatio: c.volRatio,
      rs20dPct: c.rs20dPct,
      ctfWt1: c.ctfWt1,
      ctfWtBars: c.ctfWtBars,
      ctfTsi: c.ctfTsi,
      htfWt1: c.htfWt1,
      htfTsi: c.htfTsi,
      entryClose: c.entryClose,
      outcomeClose: c.outcomeClose,
      pnlPercent: c.pnlPercent,
      directionalPnl: c.directionalPnl,
      actualOutcome: c.actualOutcome,
      outcome3dClose: c.outcome3dClose,
      pnl3dPercent: c.pnl3dPercent,
      directional3dPnl: c.directional3dPnl,
      actual3dOutcome: c.actual3dOutcome,
    }));
}

export async function getSwingAlertsAudit(params: {
  watchlist: WatchlistKey;
  setupType?: SwingSetupFilter;
  forceRefresh?: boolean;
  maxSymbols?: number;
}): Promise<SwingAlertsAuditPayload> {
  const setupType: SwingSetupFilter = params.setupType ?? 'ALL';
  const activeProvider = getActiveDataProvider();
  const isUpstox = activeProvider.id === 'upstox_readonly';
  const capKey = params.maxSymbols && params.maxSymbols > 0 ? String(params.maxSymbols) : 'default';
  const cacheKey = `${activeProvider.id}|swing|${params.watchlist}|${setupType}|${capKey}`;
  const auditKey = `swing|${params.watchlist}|${setupType}`;

  const cached = swingAuditCache.get(cacheKey);
  if (!params.forceRefresh && cached && Date.now() - cached.computedAt < SWING_AUDIT_TTL_MS) {
    return cached.payload;
  }

  const persisted =
    !params.maxSymbols
      ? getAuditSnapshot<SwingAlertsAuditPayload>(auditKey, {
          engine: 'swing',
          watchlist: params.watchlist,
          variant: setupType,
        })
      : null;

  const sanitizePersisted = (raw: SwingAlertsAuditPayload): SwingAlertsAuditPayload =>
    activeProvider.id === 'yahoo' && raw.providerUsed !== 'yahoo'
      ? { ...raw, providerUsed: 'yahoo' }
      : raw;

  if (!params.forceRefresh && persisted && persisted.provider === activeProvider.id) {
    const ageMs = Date.now() - Date.parse(persisted.updatedAt);
    if (Number.isFinite(ageMs) && ageMs < SWING_AUDIT_TTL_MS) {
      const clean = sanitizePersisted(persisted.payload);
      swingAuditCache.set(cacheKey, { payload: clean, computedAt: Date.now() - Math.max(0, ageMs) });
      return clean;
    }
  }

  const startJob = () => {
    const existing = swingAuditInFlight.get(cacheKey);
    if (existing) return existing;

    const job = computeSwingAlertsAudit({
      watchlist: params.watchlist,
      setupType,
      forceRefresh: Boolean(params.forceRefresh),
      maxSymbols: params.maxSymbols,
      isUpstox,
      providerId: activeProvider.id,
    })
      .then((payload) => {
        swingAuditCache.set(cacheKey, { payload, computedAt: Date.now() });
        if (!params.maxSymbols) {
          saveAuditSnapshot(
            auditKey,
            {
              engine: 'swing',
              watchlist: params.watchlist,
              variant: setupType,
              provider: activeProvider.id,
              updatedAt: payload.updatedAt,
            },
            payload
          );
        }
        return payload;
      })
      .finally(() => {
        swingAuditInFlight.delete(cacheKey);
      });

    job.catch(() => null);
    swingAuditInFlight.set(cacheKey, job);
    return job;
  };

  const bgJob = startJob();

  // Stale-While-Revalidate: return last persisted or cached 30-day audit IMMEDIATELY while recomputing in background
  const fallbackPayload = cached?.payload ?? (persisted ? sanitizePersisted(persisted.payload) : null);
  if (fallbackPayload) {
    return fallbackPayload;
  }

  return bgJob;
}

export async function warmSwingAuditsInBackground(params?: {
  watchlist?: WatchlistKey;
  staleAfterMs?: number;
}): Promise<void> {
  const watchlist: WatchlistKey = params?.watchlist ?? 'fno';
  const staleAfterMs = params?.staleAfterMs ?? SWING_AUDIT_TTL_MS;
  const variants: SwingSetupFilter[] = ['REVERSAL', 'PULLBACK', 'ALL'];

  for (const variant of variants) {
    const auditKey = `swing|${watchlist}|${variant}`;
    const age = getLatestSnapshotAgeMs({ kind: 'audit', key: auditKey });
    if (age !== null && age < staleAfterMs) continue;
    await getSwingAlertsAudit({ watchlist, setupType: variant, forceRefresh: false }).catch(
      () => null
    );
  }
}

async function computeSwingAlertsAudit(params: {
  watchlist: WatchlistKey;
  setupType: SwingSetupFilter;
  forceRefresh: boolean;
  maxSymbols?: number;
  isUpstox: boolean;
  providerId: 'yahoo' | 'upstox_readonly' | 'dhan_readonly';
}): Promise<SwingAlertsAuditPayload> {
  if (params.watchlist === 'all') {
    await ensureAllNseSymbols();
  }

  const allSymbols = getWatchlistSymbols(params.watchlist);
  const defaultCap = params.isUpstox
    ? params.watchlist === 'fno' || params.watchlist === 'nifty50' || params.watchlist === 'personal'
      ? allSymbols.length
      : Math.min(allSymbols.length, 225)
    : params.watchlist === 'nifty50' || params.watchlist === 'personal'
      ? allSymbols.length
      : Math.min(allSymbols.length, 150);

  const scanLimit =
    params.maxSymbols && params.maxSymbols > 0
      ? Math.min(allSymbols.length, params.maxSymbols)
      : defaultCap;
  const symbols = allSymbols.slice(0, scanLimit);

  const readCandles = (sym: string, tf: CandleTf): Candle[] =>
    params.isUpstox
      ? getProviderStoredCandles(sym, tf, undefined, undefined, 'upstox_readonly')
      : getStoredCandles(sym, tf);

  // Load NIFTY 50 benchmark 20D return by date for causal RS calculation
  const nifty20dByDate = new Map<string, number>();
  try {
    let niftyDaily = readCandles('NIFTY', '1D');
    if (niftyDaily.length < 60) {
      await fetchAndPersistCandles('NIFTY', '1D', false).catch(() => null);
      niftyDaily = readCandles('NIFTY', '1D');
      if (niftyDaily.length < 60) niftyDaily = getStoredCandles('NIFTY', '1D');
    }
    for (let i = 20; i < niftyDaily.length; i++) {
      const ret = computeReturnPct(niftyDaily, 20, i);
      if (ret != null) {
        nifty20dByDate.set(toIstDateKey(niftyDaily[i].time), ret);
      }
    }
  } catch {
    // ignore benchmark errors
  }

  const seriesList: SymbolSwingAuditSeries[] = [];
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(params.isUpstox ? 4 : 8, Math.max(1, symbols.length)) },
    async () => {
      while (cursor < symbols.length) {
        const idx = cursor++;
        await new Promise<void>((resolve) => setImmediate(resolve));
        const sym = symbols[idx];
        try {
          let daily = readCandles(sym, '1D');
          if (daily.length < 100 || params.forceRefresh) {
            await fetchAndPersistCandles(sym, '1D', params.forceRefresh).catch(() => null);
            daily = readCandles(sym, '1D');
          }
          let weekly = readCandles(sym, '1W');
          if (weekly.length < 40) {
            await fetchAndPersistCandles(sym, '1W', false).catch(() => null);
            weekly = readCandles(sym, '1W');
          }
          let monthly = readCandles(sym, '1M');
          if (monthly.length < 36 && !params.isUpstox) {
            await fetchAndPersistCandles(sym, '1M', false).catch(() => null);
            monthly = readCandles(sym, '1M');
          }
          if (monthly.length < 36) {
            const fromW = deriveMonthlyFromCandles(weekly);
            const fromD = deriveMonthlyFromCandles(daily);
            const derivedM = fromW.length >= fromD.length ? fromW : fromD;
            if (derivedM.length > monthly.length) monthly = derivedM;
          }
          const built = buildSymbolSwingSeries(sym, daily, weekly, monthly);
          if (built) seriesList.push(built);
        } catch {
          // skip symbol errors
        }
      }
    }
  );

  await Promise.all(workers);

  // Discover canonical closed NSE trading dates
  const dateCounts = new Map<string, number>();
  for (const s of seriesList) {
    for (const d of s.indexByDate.keys()) {
      dateCounts.set(d, (dateCounts.get(d) ?? 0) + 1);
    }
  }
  const minCoverage = Math.max(3, Math.floor(seriesList.length * 0.4));
  const sortedDates = Array.from(dateCounts.entries())
    .filter(([, count]) => count >= minCoverage)
    .map(([d]) => d)
    .sort((a, b) => a.localeCompare(b));

  const entries: SwingAuditDayEntry[] = [];
  const totalDates = sortedDates.length;
  const startIdx = Math.max(1, totalDates - TARGET_AUDIT_DAYS);

  let ft3dTotal = 0;
  let ft3dWins = 0;
  let ft3dDirPnlSum = 0;
  let pbTotal = 0;
  let pbWins = 0;
  let revTotal = 0;
  let revWins = 0;

  for (let di = totalDates - 1; di >= startIdx; di--) {
    const outcomeDate = sortedDates[di];
    const signalDate = sortedDates[di - 1];
    const outcome3dDate = di + 2 < totalDates ? sortedDates[di + 2] : null;
    const niftyRetOnSig = nifty20dByDate.get(signalDate) ?? null;

    const bullCands: SwingAuditCandidate[] = [];
    const bearCands: SwingAuditCandidate[] = [];

    for (const s of seriesList) {
      const sigIdx = s.indexByDate.get(signalDate);
      const outIdx = s.indexByDate.get(outcomeDate);
      if (sigIdx === undefined || outIdx === undefined || outIdx <= sigIdx) continue;
      if (sigIdx < 45) continue;

      const sig = s.frames[sigIdx];
      const out = s.frames[outIdx];
      const rawMovePct = sig.close > 0 ? ((out.close - sig.close) / sig.close) * 100 : 0;
      if (!Number.isFinite(rawMovePct) || Math.abs(rawMovePct) > 22) continue;

      const rs20dPct =
        sig.stock20dPct != null && niftyRetOnSig != null
          ? r2(sig.stock20dPct - niftyRetOnSig)
          : undefined;

      const evalRes = evaluateSwingSetupOnSnapshots({
        tf: '1D',
        snap1H: null,
        snap1D: sig.snap1D,
        snap1W: sig.snap1W,
        snap1M: sig.snap1M,
        has1M: sig.has1M,
        aboveSma50: sig.aboveSma50,
        aboveSma200: sig.aboveSma200,
        volRatio: sig.volRatio,
        rs20dPct,
        setupFilter: params.setupType,
      });

      if (!evalRes.match) continue;
      const { direction, setupType, swingScore, mtfScore, triggerBarsAgo } = evalRes.match;
      const isBull = direction === 'BULL';
      const directionalPnl = isBull ? rawMovePct : -rawMovePct;
      const actualOutcome = isBull ? rawMovePct > 0 : rawMovePct < 0;

      // Exact recommendation date (walk back triggerBarsAgo on causal frames)
      const recFrameIdx = Math.max(0, sigIdx - triggerBarsAgo);
      const recDateKey = s.frames[recFrameIdx]?.dateKey ?? signalDate;

      // 3-Day Swing Follow-Through Grading (D[t+2] = 3 trading sessions after D[t-1])
      let outcome3dClose: number | undefined;
      let pnl3dPercent: number | undefined;
      let directional3dPnl: number | undefined;
      let actual3dOutcome: boolean | undefined;

      if (outcome3dDate) {
        const out3dIdx = s.indexByDate.get(outcome3dDate);
        if (out3dIdx !== undefined && out3dIdx > sigIdx) {
          const out3d = s.frames[out3dIdx];
          const raw3dPct = sig.close > 0 ? ((out3d.close - sig.close) / sig.close) * 100 : 0;
          if (Number.isFinite(raw3dPct) && Math.abs(raw3dPct) <= 35) {
            outcome3dClose = r2(out3d.close);
            pnl3dPercent = r2(raw3dPct);
            directional3dPnl = r2(isBull ? raw3dPct : -raw3dPct);
            actual3dOutcome = isBull ? raw3dPct > 0 : raw3dPct < 0;
          }
        }
      }

      const cand: SwingAuditCandidate = {
        symbol: s.symbol,
        direction,
        swingSetupType: setupType,
        signalScore: swingScore,
        mtfScore,
        strictTrigger: triggerBarsAgo === 0,
        recDateKey,
        aboveSma200: sig.aboveSma200,
        volRatio: sig.volRatio,
        rs20dPct,
        ctfWt1: r2(sig.snap1D.wt1),
        ctfWtBars: sig.snap1D.wtBars,
        ctfTsi: r2(sig.snap1D.scaledTsi),
        htfWt1: r2(sig.snap1W.wt1),
        htfTsi: r2(sig.snap1W.scaledTsi),
        entryClose: r2(sig.close),
        outcomeClose: r2(out.close),
        pnlPercent: r2(rawMovePct),
        directionalPnl: r2(directionalPnl),
        actualOutcome,
        outcome3dClose,
        pnl3dPercent,
        directional3dPnl,
        actual3dOutcome,
      };

      if (isBull) bullCands.push(cand);
      else bearCands.push(cand);
    }

    const bullishPicks = rankSwingAuditSide(bullCands);
    const bearishPicks = rankSwingAuditSide(bearCands);

    for (const p of [...bullishPicks, ...bearishPicks]) {
      if (p.swingSetupType === 'PULLBACK') {
        pbTotal++;
        if (p.actualOutcome) pbWins++;
      } else {
        revTotal++;
        if (p.actualOutcome) revWins++;
      }
      if (p.actual3dOutcome !== undefined && p.directional3dPnl !== undefined) {
        ft3dTotal++;
        if (p.actual3dOutcome) ft3dWins++;
        ft3dDirPnlSum += p.directional3dPnl;
      }
    }

    entries.push({
      date: outcomeDate,
      signalDate,
      source: 'htf',
      bullishPicks,
      bearishPicks,
    });
  }

  return {
    watchlist: params.watchlist,
    setupType: params.setupType,
    providerUsed: params.providerId,
    updatedAt: new Date().toISOString(),
    symbolsAudited: seriesList.length,
    daysAudited: entries.length,
    followThrough3dTotal: ft3dTotal,
    followThrough3dWins: ft3dWins,
    followThrough3dWinRate: ft3dTotal > 0 ? r2((ft3dWins / ft3dTotal) * 100) : 0,
    followThrough3dAvgDirPnl: ft3dTotal > 0 ? r2(ft3dDirPnlSum / ft3dTotal) : 0,
    pullbackWinRate: pbTotal > 0 ? r2((pbWins / pbTotal) * 100) : 0,
    reversalWinRate: revTotal > 0 ? r2((revWins / revTotal) * 100) : 0,
    entries,
  };
}
