import type { Candle, CandleTf, DataProviderId } from '../../src/types/lab.ts';

export interface DataFetchOptions {
  fromSec?: number;
  toSec?: number;
}

export interface ReadOnlyDataProvider {
  readonly id: DataProviderId;
  readonly name: string;
  readonly isDefault: boolean;
  readonly supportedTfs: CandleTf[];
  readonly envVars: string[];
  readonly note: string;
  isConfigured(): boolean;
  getMaskedTokenHint(): string | null;
  getTokenSource?(): 'env' | 'session' | null;
  fetchHistoricalCandles(
    symbol: string,
    tf: CandleTf,
    options?: DataFetchOptions
  ): Promise<Candle[]>;
}

export function maskSecret(value: string | undefined): string | null {
  if (!value || value.trim().length < 4) return null;
  const trimmed = value.trim();
  return `${trimmed.slice(0, 3)}••••${trimmed.slice(-2)}`;
}
