import type {
  UniverseFilter,
  WaveTrendDashboardPayload,
  XtsiDashboardPayload,
} from '../types/market';

export async function readXtsiCache(
  _uid: string,
  _watchlist: UniverseFilter
): Promise<XtsiDashboardPayload | null> {
  return null;
}

export async function writeXtsiCache(
  _uid: string,
  _payload: XtsiDashboardPayload
): Promise<void> {
  // No-op when Firebase cloud sync is not configured
}

export async function readWaveTrendCache(
  _uid: string,
  _watchlist: UniverseFilter
): Promise<WaveTrendDashboardPayload | null> {
  return null;
}

export async function writeWaveTrendCache(
  _uid: string,
  _payload: WaveTrendDashboardPayload
): Promise<void> {
  // No-op when Firebase cloud sync is not configured
}
