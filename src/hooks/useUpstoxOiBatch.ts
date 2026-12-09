import { useEffect, useMemo, useState } from 'react';
import type { DataProviderId, OiProfileSummary } from '../types/lab';

const CLIENT_OI_TTL_MS = 10 * 60 * 1000; // 10 min client cache (backed by 12 min server cache)
const CHUNK_SIZE = 8;

interface ClientOiCacheEntry {
  profile: OiProfileSummary | null;
  fetchedAt: number;
}

const clientOiCache = new Map<string, ClientOiCacheEntry>();

export interface OiBatchTarget {
  symbol: string;
  atr14?: number;
}

export function useUpstoxOiBatch(
  activeProvider: DataProviderId | undefined,
  targets: OiBatchTarget[]
): {
  profiles: Record<string, OiProfileSummary>;
  loading: boolean;
  hydratedCount: number;
  totalSymbols: number;
} {
  const isUpstox = activeProvider === 'upstox_readonly';

  const normalized = useMemo(() => {
    if (!isUpstox) return { symbols: [] as string[], atrBySymbol: {} as Record<string, number>, key: '' };
    const seen = new Set<string>();
    const symbols: string[] = [];
    const atrBySymbol: Record<string, number> = {};
    for (const t of targets) {
      const sym = t.symbol.trim().toUpperCase();
      if (!sym || seen.has(sym)) continue;
      seen.add(sym);
      symbols.push(sym);
      if (t.atr14 != null && Number.isFinite(t.atr14) && t.atr14 > 0) {
        atrBySymbol[sym] = t.atr14;
      }
      if (symbols.length >= 40) break;
    }
    return { symbols, atrBySymbol, key: symbols.join(',') };
  }, [isUpstox, targets]);

  const [version, setVersion] = useState(0);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!isUpstox) {
      if (clientOiCache.size > 0) {
        clientOiCache.clear();
        setVersion((v) => v + 1);
      }
      setLoading(false);
      return;
    }

    const { symbols, atrBySymbol } = normalized;
    if (symbols.length === 0) {
      setLoading(false);
      return;
    }

    const now = Date.now();
    const missing = symbols.filter((sym) => {
      const hit = clientOiCache.get(sym);
      return !hit || now - hit.fetchedAt >= CLIENT_OI_TTL_MS;
    });

    if (missing.length === 0) {
      setLoading(false);
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    setLoading(true);

    (async () => {
      try {
        for (let i = 0; i < missing.length; i += CHUNK_SIZE) {
          if (cancelled) return;
          const chunk = missing.slice(i, i + CHUNK_SIZE);
          const chunkAtr: Record<string, number> = {};
          for (const sym of chunk) {
            if (atrBySymbol[sym] != null) chunkAtr[sym] = atrBySymbol[sym];
          }

          const res = await fetch('/api/oi/batch', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ symbols: chunk, atrBySymbol: chunkAtr }),
            signal: controller.signal,
          });
          if (!res.ok) break;

          const data = (await res.json()) as {
            enabled?: boolean;
            profiles?: Record<string, OiProfileSummary>;
            rateLimited?: boolean;
          };
          if (cancelled || !data.enabled) break;

          const fetchedAt = Date.now();
          const map = data.profiles ?? {};
          for (const sym of chunk) {
            if (map[sym]) {
              clientOiCache.set(sym, { profile: map[sym], fetchedAt });
            } else if (!data.rateLimited) {
              clientOiCache.set(sym, { profile: null, fetchedAt });
            }
          }
          if (!cancelled) {
            setVersion((v) => v + 1);
          }
          if (data.rateLimited) break;
        }
      } catch {
        // Ignore abort / transient network errors cleanly
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [isUpstox, normalized.key]);

  const { profiles, hydratedCount } = useMemo(() => {
    if (!isUpstox) {
      return { profiles: {} as Record<string, OiProfileSummary>, hydratedCount: 0 };
    }
    const out: Record<string, OiProfileSummary> = {};
    let count = 0;
    const now = Date.now();
    for (const sym of normalized.symbols) {
      const hit = clientOiCache.get(sym);
      if (hit && now - hit.fetchedAt < CLIENT_OI_TTL_MS) {
        count++;
        if (hit.profile) {
          out[sym] = hit.profile;
        }
      }
    }
    return { profiles: out, hydratedCount: count };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isUpstox, normalized.key, version]);

  return {
    profiles,
    loading,
    hydratedCount,
    totalSymbols: normalized.symbols.length,
  };
}
