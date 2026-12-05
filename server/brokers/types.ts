import type { BrokerId, Candle, CandleTf } from '../../src/types/lab.ts';

export interface BrokerFetchOptions {
  fromSec?: number;
  toSec?: number;
}

export interface BrokerDataProvider {
  readonly id: BrokerId;
  readonly name: string;
  readonly isFallback: boolean;
  readonly envVars: string[];
  readonly note: string;
  isConfigured(): boolean;
  getMaskedKeyHint(): string | null;
  fetchHistoricalCandles(
    symbol: string,
    tf: CandleTf,
    options?: BrokerFetchOptions
  ): Promise<Candle[]>;
}

export function maskSecret(value: string | undefined): string | null {
  if (!value || value.trim().length < 4) return null;
  const trimmed = value.trim();
  return `${trimmed.slice(0, 3)}••••${trimmed.slice(-2)}`;
}
