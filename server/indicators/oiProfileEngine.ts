import type { OiProfileSummary } from '../../src/types/lab.ts';
import {
  fetchUpstoxOptionChain,
  getActiveDataProvider,
  getProviderStoredCandles,
} from '../brokers/brokerManager.ts';
import type { UpstoxOptionChainStrikeRow } from '../brokers/upstoxAdapter.ts';
import { computeAtr14 } from './upstoxEnrichment.ts';

const OI_PROFILE_TTL_MS = 12 * 60 * 1000; // 12 minutes in RAM
const MAX_BATCH_SYMBOLS = 40;
const PROXIMITY_PCT_THRESHOLD = 0.015; // 1.5%
const PROXIMITY_ATR_MULT = 0.85;

interface CachedOiEntry {
  profile: OiProfileSummary | null;
  cachedAt: number;
}

const oiProfileCache = new Map<string, CachedOiEntry>();
const inFlightOiRequests = new Map<string, Promise<OiProfileSummary | null>>();

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function toFiniteNonNeg(val: unknown): number {
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function toFinitePos(val: unknown): number | null {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function clearOiProfileCache(): void {
  oiProfileCache.clear();
}

/**
 * Resolves a daily ATR(14) value from stored Upstox 1D candles if not explicitly supplied,
 * used strictly to allow the secondary `0.85 x ATR(14)` proximity check alongside `1.5%`.
 */
function resolveAtr14ForSymbol(symbol: string, explicitAtr14?: number): number | null {
  if (explicitAtr14 != null && Number.isFinite(explicitAtr14) && explicitAtr14 > 0) {
    return explicitAtr14;
  }
  try {
    const daily = getProviderStoredCandles(symbol, '1D', undefined, 40, 'upstox_readonly');
    if (daily.length >= 16) {
      const atr = computeAtr14(daily, 14);
      if (atr != null && Number.isFinite(atr) && atr > 0) {
        return atr;
      }
    }
  } catch {
    // non-fatal fallback to 1.5% percentage proximity
  }
  return null;
}

function applyProximityFlags(
  base: OiProfileSummary,
  atr14?: number | null
): OiProfileSummary {
  const spot = base.spot;
  if (spot <= 0) {
    return { ...base, nearSupport: false, nearResistance: false };
  }
  const distToSupport = Math.abs(spot - base.supportStrike);
  const distToResistance = Math.abs(base.resistanceStrike - spot);
  const pctLimit = spot * PROXIMITY_PCT_THRESHOLD;
  const atrLimit =
    atr14 != null && Number.isFinite(atr14) && atr14 > 0
      ? atr14 * PROXIMITY_ATR_MULT
      : 0;
  const threshold = Math.max(pctLimit, atrLimit);

  const nearSupport =
    base.supportStrike > 0 &&
    base.resistanceStrike > 0 &&
    distToSupport <= threshold &&
    spot < base.resistanceStrike;

  const nearResistance =
    base.resistanceStrike > 0 &&
    base.supportStrike > 0 &&
    distToResistance <= threshold &&
    spot > base.supportStrike;

  return {
    ...base,
    nearSupport,
    nearResistance,
  };
}

/**
 * Pure computation of Support Strike (Max Put OI), Resistance Strike (Max Call OI),
 * Max Pain Strike, PCR, ATM Straddle Expected Move (Bull Target & Bear Floor), ATM IV,
 * and Proximity Alert flags from Upstox `/v2/option/chain` strike rows.
 */
export function computeOiProfileFromChain(params: {
  symbol: string;
  expiryDate: string;
  rows: UpstoxOptionChainStrikeRow[];
  atr14?: number | null;
}): OiProfileSummary | null {
  const { symbol, expiryDate, rows, atr14 } = params;
  if (!Array.isArray(rows) || rows.length === 0) return null;

  interface NormalizedStrike {
    strike: number;
    callOi: number;
    callPrevOi: number;
    callLtp: number;
    callIv: number | null;
    putOi: number;
    putPrevOi: number;
    putLtp: number;
    putIv: number | null;
    rowPcr: number | null;
    spot: number | null;
  }

  const strikes: NormalizedStrike[] = [];
  let spot = 0;

  for (const row of rows) {
    const strike = toFinitePos(row.strike_price);
    if (strike === null) continue;

    const rowSpot = toFinitePos(row.underlying_spot_price);
    if (spot <= 0 && rowSpot !== null) {
      spot = rowSpot;
    }

    const callMd = row.call_options?.market_data;
    const putMd = row.put_options?.market_data;
    const callGreeks = row.call_options?.option_greeks;
    const putGreeks = row.put_options?.option_greeks;

    const callOi = toFiniteNonNeg(callMd?.oi);
    const callPrevOi =
      callMd?.prev_oi != null && Number.isFinite(Number(callMd.prev_oi))
        ? Math.max(0, Number(callMd.prev_oi))
        : callOi;
    const callLtp =
      toFinitePos(callMd?.ltp) ?? toFinitePos(callMd?.close_price) ?? 0;

    const putOi = toFiniteNonNeg(putMd?.oi);
    const putPrevOi =
      putMd?.prev_oi != null && Number.isFinite(Number(putMd.prev_oi))
        ? Math.max(0, Number(putMd.prev_oi))
        : putOi;
    const putLtp =
      toFinitePos(putMd?.ltp) ?? toFinitePos(putMd?.close_price) ?? 0;

    strikes.push({
      strike,
      callOi,
      callPrevOi,
      callLtp,
      callIv: toFinitePos(callGreeks?.iv),
      putOi,
      putPrevOi,
      putLtp,
      putIv: toFinitePos(putGreeks?.iv),
      rowPcr: toFinitePos(row.pcr),
      spot: rowSpot,
    });
  }

  if (strikes.length === 0 || spot <= 0) return null;

  // 1. Support Strike (highest Put OI) & Resistance Strike (highest Call OI)
  let bestPut: NormalizedStrike | null = null;
  let bestCall: NormalizedStrike | null = null;
  let sumPutOi = 0;
  let sumCallOi = 0;

  for (const s of strikes) {
    sumPutOi += s.putOi;
    sumCallOi += s.callOi;
    if (
      s.putOi > 0 &&
      (!bestPut ||
        s.putOi > bestPut.putOi ||
        (s.putOi === bestPut.putOi &&
          Math.abs(s.strike - spot) < Math.abs(bestPut.strike - spot)))
    ) {
      bestPut = s;
    }
    if (
      s.callOi > 0 &&
      (!bestCall ||
        s.callOi > bestCall.callOi ||
        (s.callOi === bestCall.callOi &&
          Math.abs(s.strike - spot) < Math.abs(bestCall.strike - spot)))
    ) {
      bestCall = s;
    }
  }

  if (!bestPut || !bestCall || (sumPutOi <= 0 && sumCallOi <= 0)) {
    return null;
  }

  const supportStrike = bestPut.strike;
  const supportOi = Math.round(bestPut.putOi);
  const supportOiChange = Math.round(bestPut.putOi - bestPut.putPrevOi);
  const supportDistPct = round2(((spot - supportStrike) / spot) * 100);

  const resistanceStrike = bestCall.strike;
  const resistanceOi = Math.round(bestCall.callOi);
  const resistanceOiChange = Math.round(bestCall.callOi - bestCall.callPrevOi);
  const resistanceDistPct = round2(((resistanceStrike - spot) / spot) * 100);

  // 2. Max Pain Strike: K* minimizing total Call + Put buyer payout
  let maxPainStrike = strikes[0].strike;
  let minTotalPayout = Number.POSITIVE_INFINITY;

  for (const candidate of strikes) {
    const kStar = candidate.strike;
    let totalPayout = 0;
    for (const item of strikes) {
      if (kStar > item.strike && item.callOi > 0) {
        totalPayout += (kStar - item.strike) * item.callOi;
      }
      if (item.strike > kStar && item.putOi > 0) {
        totalPayout += (item.strike - kStar) * item.putOi;
      }
    }
    if (
      totalPayout < minTotalPayout ||
      (totalPayout === minTotalPayout &&
        Math.abs(kStar - spot) < Math.abs(maxPainStrike - spot))
    ) {
      minTotalPayout = totalPayout;
      maxPainStrike = kStar;
    }
  }

  // 3. Chain-wide PCR (prefer chain-wide sumPutOi / sumCallOi; use uniform response PCR if identical across rows)
  const distinctRowPcrs = new Set<number>();
  for (const s of strikes) {
    if (s.rowPcr !== null) distinctRowPcrs.add(round2(s.rowPcr));
  }
  const computedPcr = sumCallOi > 0 ? sumPutOi / sumCallOi : 0;
  const pcr =
    distinctRowPcrs.size === 1 && computedPcr === 0
      ? Array.from(distinctRowPcrs)[0]
      : round2(computedPcr);

  // 4. ATM Strike -> Straddle & Expected Move (Bull Target & Bear Floor) + ATM IV
  const sortedBySpot = [...strikes].sort(
    (a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot)
  );
  const atm =
    sortedBySpot.find((s) => s.callLtp > 0 && s.putLtp > 0) ?? sortedBySpot[0];

  const atmStraddle = round2(atm.callLtp + atm.putLtp);
  const expectedMovePct = spot > 0 ? round2((atmStraddle / spot) * 100) : 0;
  const expectedBullTarget = round2(spot + atmStraddle);
  const expectedBearFloor = round2(Math.max(0, spot - atmStraddle));

  let atmIv: number | null = null;
  if (atm.callIv !== null && atm.putIv !== null) {
    atmIv = round2((atm.callIv + atm.putIv) / 2);
  } else if (atm.callIv !== null) {
    atmIv = round2(atm.callIv);
  } else if (atm.putIv !== null) {
    atmIv = round2(atm.putIv);
  }

  const baseProfile: OiProfileSummary = {
    symbol,
    expiryDate,
    spot: round2(spot),
    supportStrike,
    supportOi,
    supportOiChange,
    supportDistPct,
    resistanceStrike,
    resistanceOi,
    resistanceOiChange,
    resistanceDistPct,
    maxPainStrike,
    pcr,
    atmStraddle,
    expectedMovePct,
    expectedBullTarget,
    expectedBearFloor,
    atmIv,
    nearSupport: false,
    nearResistance: false,
    updatedAt: new Date().toISOString(),
  };

  return applyProximityFlags(baseProfile, atr14);
}

/**
 * Fetches or returns the 12-minute cached Upstox OI Profile for a single symbol.
 * Strictly gated to `upstox_readonly` — returns null immediately in Yahoo mode.
 */
export async function getOiProfileForSymbol(
  rawSymbol: string,
  options?: { atr14?: number; forceRefresh?: boolean }
): Promise<OiProfileSummary | null> {
  if (getActiveDataProvider().id !== 'upstox_readonly') {
    return null;
  }

  const symbol = rawSymbol.trim().toUpperCase();
  if (!symbol) return null;

  const atr14 = resolveAtr14ForSymbol(symbol, options?.atr14);

  if (!options?.forceRefresh) {
    const cached = oiProfileCache.get(symbol);
    if (cached) {
      const ttl = cached.profile === null ? 60 * 1000 : OI_PROFILE_TTL_MS;
      if (Date.now() - cached.cachedAt < ttl) {
        return cached.profile ? applyProximityFlags(cached.profile, atr14) : null;
      }
    }
  }

  const existing = inFlightOiRequests.get(symbol);
  if (existing) {
    const res = await existing;
    return res ? applyProximityFlags(res, atr14) : null;
  }

  const job = (async (): Promise<OiProfileSummary | null> => {
    const chain = await fetchUpstoxOptionChain(symbol, undefined, Boolean(options?.forceRefresh));
    if (!chain || chain.rows.length === 0) {
      oiProfileCache.set(symbol, { profile: null, cachedAt: Date.now() });
      return null;
    }
    const profile = computeOiProfileFromChain({
      symbol,
      expiryDate: chain.expiryDate,
      rows: chain.rows,
      atr14,
    });
    oiProfileCache.set(symbol, { profile, cachedAt: Date.now() });
    return profile;
  })().finally(() => {
    inFlightOiRequests.delete(symbol);
  });

  inFlightOiRequests.set(symbol, job);
  const computed = await job;
  return computed ? applyProximityFlags(computed, atr14) : null;
}

/**
 * Hydrates OI Profiles for up to 40 unique Top-20 finalist symbols.
 * Serves cached entries instantly and throttles uncached symbols sequentially through
 * UpstoxReadOnlyProvider's shared <= 2 req/s option-chain limiter.
 */
export async function getOiProfilesBatch(
  rawSymbols: string[],
  atrBySymbol?: Record<string, number>
): Promise<{
  profiles: Record<string, OiProfileSummary>;
  fetchedCount: number;
  cachedCount: number;
  rateLimited: boolean;
}> {
  if (getActiveDataProvider().id !== 'upstox_readonly') {
    return { profiles: {}, fetchedCount: 0, cachedCount: 0, rateLimited: false };
  }

  const uniqueSymbols = Array.from(
    new Set(rawSymbols.map((s) => s.trim().toUpperCase()).filter(Boolean))
  ).slice(0, MAX_BATCH_SYMBOLS);

  const profiles: Record<string, OiProfileSummary> = {};
  const toFetch: string[] = [];
  let cachedCount = 0;

  for (const sym of uniqueSymbols) {
    const cached = oiProfileCache.get(sym);
    const ttl = cached?.profile === null ? 60 * 1000 : OI_PROFILE_TTL_MS;
    if (cached && Date.now() - cached.cachedAt < ttl) {
      cachedCount++;
      if (cached.profile) {
        const atr = resolveAtr14ForSymbol(sym, atrBySymbol?.[sym]);
        profiles[sym] = applyProximityFlags(cached.profile, atr);
      }
    } else {
      toFetch.push(sym);
    }
  }

  let fetchedCount = 0;
  let rateLimited = false;

  for (const sym of toFetch) {
    try {
      const prof = await getOiProfileForSymbol(sym, { atr14: atrBySymbol?.[sym] });
      fetchedCount++;
      if (prof) {
        profiles[sym] = prof;
      }
    } catch (err) {
      if (err instanceof Error && err.message === 'RATE_LIMIT_429') {
        rateLimited = true;
        break;
      }
      if (err instanceof Error && /401|unauthorized/i.test(err.message)) {
        break;
      }
      // Non-fatal single-symbol failure: continue to remaining finalists
    }
  }

  return { profiles, fetchedCount, cachedCount, rateLimited };
}
