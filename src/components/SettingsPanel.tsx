import { Database, KeyRound } from 'lucide-react';
import { useState } from 'react';
import type { DataFeedStatusPayload, WarehouseSummary } from '../types/lab';
import { BrokerStatusPanel } from './BrokerStatusPanel';
import { CandleWarehousePanel } from './CandleWarehousePanel';

type SettingsSubTab = 'broker' | 'warehouse';

interface Props {
  dataFeedStatus: DataFeedStatusPayload | null;
  warehouseSummary: WarehouseSummary | null;
  onRefreshDataFeed: () => void;
  onRefreshWarehouse: () => void;
}

export function SettingsPanel({
  dataFeedStatus,
  warehouseSummary,
  onRefreshDataFeed,
  onRefreshWarehouse,
}: Props) {
  const [subTab, setSubTab] = useState<SettingsSubTab>('broker');

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-b border-slate-800/80 pb-4">
        <div>
          <h1 className="font-display text-lg font-semibold text-slate-100">Settings</h1>
          <p className="text-xs text-slate-400 mt-0.5">
            Configure your read-only market data feed and manage local SQLite candle storage.
          </p>
        </div>

        <div
          role="tablist"
          aria-label="Settings sections"
          className="inline-flex items-center gap-1 p-1 rounded-lg bg-[#0d1320] border border-slate-800 self-start sm:self-auto"
        >
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'broker'}
            onClick={() => setSubTab('broker')}
            className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-md text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
              subTab === 'broker'
                ? 'bg-slate-800 text-slate-100'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <KeyRound className="w-3.5 h-3.5 shrink-0" />
            <span>Broker Feed</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'warehouse'}
            onClick={() => setSubTab('warehouse')}
            className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-md text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
              subTab === 'warehouse'
                ? 'bg-slate-800 text-slate-100'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Database className="w-3.5 h-3.5 shrink-0" />
            <span>Candle Warehouse</span>
          </button>
        </div>
      </div>

      {subTab === 'broker' ? (
        <BrokerStatusPanel status={dataFeedStatus} onRefresh={onRefreshDataFeed} />
      ) : (
        <CandleWarehousePanel
          summary={warehouseSummary}
          activeProvider={dataFeedStatus?.activeProvider ?? 'yahoo'}
          onRefresh={onRefreshWarehouse}
        />
      )}
    </div>
  );
}
