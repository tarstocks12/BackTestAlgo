import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import type {
  BacktestRunResult,
  Candle,
  CandleTf,
  DataProviderId,
  HtfBacktestRunResult,
  HtfSetupBlueprint,
  HtfSetupFilter,
  IntradayBacktestRunResult,
  IntradayBlueprint,
  IntradayConsecutiveTfFilter,
  IntradayScanTf,
  IntradayTop3Alert,
  IntradayTop3ConsecutiveCounts,
  IntradayTop20CapturePayload,
  LiveAlertsPayload,
  LiveAlertSource,
  ScanTf,
  SetupBlueprint,
  SignalDirection,
  SwingAlertsPayload,
  SwingSetupFilter,
  WarehouseCoverageRow,
  WatchlistKey,
} from '../../src/types/lab.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const DB_PATH = path.join(DATA_DIR, 'candles.sqlite');
const SCHEMA_VERSION = 'v2_pure_osc';

let dbInstance: DatabaseSync | null = null;

export function getCandleDb(): DatabaseSync {
  if (dbInstance) return dbInstance;
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const db = new DatabaseSync(DB_PATH);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS candles (
      symbol TEXT NOT NULL,
      tf TEXT NOT NULL,
      time INTEGER NOT NULL,
      open REAL NOT NULL,
      high REAL NOT NULL,
      low REAL NOT NULL,
      close REAL NOT NULL,
      volume REAL NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'yahoo',
      PRIMARY KEY (symbol, tf, time)
    );

    CREATE INDEX IF NOT EXISTS idx_candles_sym_tf_time ON candles(symbol, tf, time);
    CREATE INDEX IF NOT EXISTS idx_candles_sym_tf_src_time ON candles(symbol, tf, source, time);

    CREATE TABLE IF NOT EXISTS backtest_runs (
      run_id TEXT PRIMARY KEY,
      watchlist TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      created_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS setup_blueprints (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      watchlist TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      direction TEXT NOT NULL,
      rank INTEGER NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_blueprints_tf_dir ON setup_blueprints(timeframe, direction, rank);

    CREATE TABLE IF NOT EXISTS htf_backtest_runs (
      run_id TEXT PRIMARY KEY,
      watchlist TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      setup_filter TEXT NOT NULL,
      created_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS htf_setup_blueprints (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      watchlist TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      direction TEXT NOT NULL,
      setup_type TEXT NOT NULL,
      rank INTEGER NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_htf_blueprints_tf_dir ON htf_setup_blueprints(timeframe, direction, rank);

    CREATE TABLE IF NOT EXISTS live_alert_snapshots (
      snapshot_key TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      watchlist TEXT NOT NULL,
      timeframes TEXT NOT NULL,
      provider TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_live_alert_snapshots_lookup
      ON live_alert_snapshots(source, watchlist, timeframes, updated_at);

    CREATE TABLE IF NOT EXISTS swing_alert_snapshots (
      snapshot_key TEXT PRIMARY KEY,
      watchlist TEXT NOT NULL,
      timeframes TEXT NOT NULL,
      setup_type TEXT NOT NULL,
      provider TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_swing_alert_snapshots_lookup
      ON swing_alert_snapshots(watchlist, timeframes, setup_type, updated_at);

    CREATE TABLE IF NOT EXISTS audit_snapshots (
      audit_key TEXT PRIMARY KEY,
      engine TEXT NOT NULL,
      watchlist TEXT NOT NULL,
      variant TEXT NOT NULL,
      provider TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_audit_snapshots_lookup
      ON audit_snapshots(engine, watchlist, variant, updated_at);

    CREATE TABLE IF NOT EXISTS intraday_top20_snapshots (
      snapshot_key TEXT PRIMARY KEY,
      watchlist TEXT NOT NULL,
      provider TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS intraday_backtest_runs (
      run_id TEXT PRIMARY KEY,
      watchlist TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      session_window TEXT NOT NULL,
      hold_mode TEXT NOT NULL,
      provider TEXT NOT NULL,
      created_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_intraday_bt_lookup
      ON intraday_backtest_runs(watchlist, timeframe, session_window, hold_mode, created_at);

    CREATE TABLE IF NOT EXISTS intraday_setup_blueprints (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      watchlist TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      direction TEXT NOT NULL,
      rank INTEGER NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_intraday_bp_lookup
      ON intraday_setup_blueprints(timeframe, watchlist, direction, rank);

    CREATE TABLE IF NOT EXISTS intraday_top3_alerts (
      id TEXT PRIMARY KEY,
      symbol TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      direction TEXT NOT NULL,
      bar_time INTEGER NOT NULL,
      top3_rank INTEGER NOT NULL,
      score REAL NOT NULL,
      provider TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(symbol, timeframe, direction, bar_time)
    );

    CREATE INDEX IF NOT EXISTS idx_intraday_top3_alerts_time
      ON intraday_top3_alerts(bar_time DESC, score DESC, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_intraday_top3_alerts_dir_time
      ON intraday_top3_alerts(direction, bar_time DESC, score DESC, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_intraday_top3_alerts_dir_tf_time
      ON intraday_top3_alerts(direction, timeframe, bar_time DESC, score DESC, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_intraday_top3_alerts_sym_tf_dir_time
      ON intraday_top3_alerts(symbol, timeframe, direction, bar_time DESC, score DESC, created_at DESC);
  `);

  // Clear stale v1 (Pine-label/SMC) backtest runs while preserving all stored OHLCV candles!
  const verRow = db.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get() as
    | { value: string }
    | undefined;
  if (!verRow || verRow.value !== SCHEMA_VERSION) {
    db.exec(`DELETE FROM backtest_runs; DELETE FROM setup_blueprints;`);
    db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)`).run(
      SCHEMA_VERSION
    );
  }

  // Purge any stale 15m or 1M blueprint/backtest run rows so only 5m | 1H | 1D | 1W setups persist
  db.exec(`
    DELETE FROM backtest_runs WHERE timeframe IN ('15m', '1M');
    DELETE FROM setup_blueprints WHERE timeframe IN ('15m', '1M');
    DELETE FROM htf_backtest_runs WHERE timeframe IN ('15m', '1M');
    DELETE FROM htf_setup_blueprints WHERE timeframe IN ('15m', '1M');
  `);

  // Prune pre-existing duplicates beyond latest 2 per (symbol, timeframe, direction)
  pruneIntradayTop3AlertsPerSymbolTf(db);

  dbInstance = db;
  return db;
}

export function upsertCandles(
  symbol: string,
  tf: CandleTf,
  candles: Candle[],
  source: string
): number {
  if (!candles.length) return 0;
  const db = getCandleDb();
  const stmt = db.prepare(`
    INSERT INTO candles (symbol, tf, time, open, high, low, close, volume, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(symbol, tf, time) DO UPDATE SET
      open = excluded.open,
      high = excluded.high,
      low = excluded.low,
      close = excluded.close,
      volume = excluded.volume,
      source = excluded.source
  `);

  let written = 0;
  db.exec('BEGIN');
  try {
    for (const c of candles) {
      if (
        !Number.isFinite(c.time) ||
        !Number.isFinite(c.open) ||
        !Number.isFinite(c.high) ||
        !Number.isFinite(c.low) ||
        !Number.isFinite(c.close)
      ) {
        continue;
      }
      stmt.run(
        symbol,
        tf,
        Math.floor(c.time),
        c.open,
        c.high,
        c.low,
        c.close,
        Number.isFinite(c.volume) ? c.volume : 0,
        source
      );
      written++;
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return written;
}

export function getStoredCandles(
  symbol: string,
  tf: CandleTf,
  fromTimeSec?: number,
  limit?: number,
  sourceFilter?: string
): Candle[] {
  const db = getCandleDb();
  if (sourceFilter) {
    if (fromTimeSec != null && Number.isFinite(fromTimeSec)) {
      const stmt = db.prepare(`
        SELECT time, open, high, low, close, volume
        FROM candles
        WHERE symbol = ? AND tf = ? AND source = ? AND time >= ?
        ORDER BY time ASC
      `);
      const rows = stmt.all(symbol, tf, sourceFilter, Math.floor(fromTimeSec)) as unknown as Candle[];
      return limit && rows.length > limit ? rows.slice(-limit) : rows;
    }
    const stmt = db.prepare(`
      SELECT time, open, high, low, close, volume
      FROM candles
      WHERE symbol = ? AND tf = ? AND source = ?
      ORDER BY time ASC
    `);
    const rows = stmt.all(symbol, tf, sourceFilter) as unknown as Candle[];
    return limit && rows.length > limit ? rows.slice(-limit) : rows;
  }

  if (fromTimeSec != null && Number.isFinite(fromTimeSec)) {
    const stmt = db.prepare(`
      SELECT time, open, high, low, close, volume
      FROM candles
      WHERE symbol = ? AND tf = ? AND time >= ?
      ORDER BY time ASC
    `);
    const rows = stmt.all(symbol, tf, Math.floor(fromTimeSec)) as unknown as Candle[];
    return limit && rows.length > limit ? rows.slice(-limit) : rows;
  }
  const stmt = db.prepare(`
    SELECT time, open, high, low, close, volume
    FROM candles
    WHERE symbol = ? AND tf = ?
    ORDER BY time ASC
  `);
  const rows = stmt.all(symbol, tf) as unknown as Candle[];
  return limit && rows.length > limit ? rows.slice(-limit) : rows;
}

export function getLatestCandleTime(
  symbol: string,
  tf: CandleTf,
  sourceFilter?: string
): number | null {
  const db = getCandleDb();
  if (sourceFilter) {
    const stmt = db.prepare(
      `SELECT MAX(time) as max_time FROM candles WHERE symbol = ? AND tf = ? AND source = ?`
    );
    const row = stmt.get(symbol, tf, sourceFilter) as { max_time: number | null } | undefined;
    return row?.max_time ?? null;
  }
  const stmt = db.prepare(`SELECT MAX(time) as max_time FROM candles WHERE symbol = ? AND tf = ?`);
  const row = stmt.get(symbol, tf) as { max_time: number | null } | undefined;
  return row?.max_time ?? null;
}

export function getCandleCount(symbol: string, tf: CandleTf, sourceFilter?: string): number {
  const db = getCandleDb();
  if (sourceFilter) {
    const stmt = db.prepare(
      `SELECT COUNT(*) as cnt FROM candles WHERE symbol = ? AND tf = ? AND source = ?`
    );
    const row = stmt.get(symbol, tf, sourceFilter) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }
  const stmt = db.prepare(`SELECT COUNT(*) as cnt FROM candles WHERE symbol = ? AND tf = ?`);
  const row = stmt.get(symbol, tf) as { cnt: number } | undefined;
  return Number(row?.cnt ?? 0);
}

export function purgeCandlesBySource(source: string): { deletedRows: number } {
  const db = getCandleDb();
  const stmt = db.prepare(`DELETE FROM candles WHERE source = ?`);
  const info = stmt.run(source) as { changes?: number | bigint };
  return { deletedRows: Number(info?.changes ?? 0) };
}

export function getMetaJson<T>(key: string): T | null {
  const db = getCandleDb();
  const row = db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key) as
    | { value: string }
    | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return null;
  }
}

export function setMetaJson(key: string, value: unknown): void {
  const db = getCandleDb();
  db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)`).run(
    key,
    JSON.stringify(value)
  );
}

export function getWarehouseCoverage(): {
  dbSizeKb: number;
  totalCandles: number;
  totalSymbols: number;
  coverageByTf: WarehouseCoverageRow[];
} {
  const db = getCandleDb();
  const tfList: CandleTf[] = ['5m', '60m', '1D', '1W'];
  const coverageStmt = db.prepare(`
    SELECT
      tf,
      COUNT(DISTINCT symbol) as symbolCount,
      COUNT(*) as candleCount,
      MIN(time) as earliestTime,
      MAX(time) as latestTime
    FROM candles
    GROUP BY tf
  `);
  const rawRows = coverageStmt.all() as {
    tf: CandleTf;
    symbolCount: number;
    candleCount: number;
    earliestTime: number | null;
    latestTime: number | null;
  }[];
  const byTf = new Map(rawRows.map((r) => [r.tf, r]));
  const coverageByTf: WarehouseCoverageRow[] = tfList.map((tf) => {
    const r = byTf.get(tf);
    return {
      tf,
      symbolCount: Number(r?.symbolCount ?? 0),
      candleCount: Number(r?.candleCount ?? 0),
      earliestTime: r?.earliestTime ?? null,
      latestTime: r?.latestTime ?? null,
    };
  });

  const totalsRow = db
    .prepare(
      `SELECT COUNT(*) as totalCandles, COUNT(DISTINCT symbol) as totalSymbols FROM candles WHERE tf IN ('5m', '60m', '1D', '1W')`
    )
    .get() as { totalCandles: number; totalSymbols: number } | undefined;

  let dbSizeKb = 0;
  try {
    const stat = fs.statSync(DB_PATH);
    dbSizeKb = Math.round(stat.size / 1024);
  } catch {
    dbSizeKb = 0;
  }

  return {
    dbSizeKb,
    totalCandles: Number(totalsRow?.totalCandles ?? 0),
    totalSymbols: Number(totalsRow?.totalSymbols ?? 0),
    coverageByTf,
  };
}

export function saveBacktestRun(result: BacktestRunResult): void {
  const db = getCandleDb();
  const insertRun = db.prepare(`
    INSERT OR REPLACE INTO backtest_runs (run_id, watchlist, timeframe, created_at, payload_json)
    VALUES (?, ?, ?, ?, ?)
  `);
  const deleteBlueprints = db.prepare(`DELETE FROM setup_blueprints WHERE timeframe = ?`);
  const insertBlueprint = db.prepare(`
    INSERT OR REPLACE INTO setup_blueprints (id, run_id, watchlist, timeframe, direction, rank, payload_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  db.exec('BEGIN');
  try {
    insertRun.run(
      result.runId,
      result.config.watchlist,
      result.config.timeframe,
      result.createdAt,
      JSON.stringify(result)
    );
    deleteBlueprints.run(result.config.timeframe);
    for (const bp of [...result.top20Bull, ...result.top20Bear]) {
      insertBlueprint.run(
        bp.id,
        result.runId,
        result.config.watchlist,
        result.config.timeframe,
        bp.direction,
        bp.rank,
        JSON.stringify(bp),
        result.createdAt
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function getLatestBacktestRun(timeframe?: ScanTf, watchlist?: WatchlistKey): BacktestRunResult | null {
  const db = getCandleDb();
  let row: { payload_json: string } | undefined;
  if (timeframe && watchlist) {
    row = db
      .prepare(
        `SELECT payload_json FROM backtest_runs WHERE timeframe = ? AND watchlist = ? ORDER BY created_at DESC LIMIT 1`
      )
      .get(timeframe, watchlist) as { payload_json: string } | undefined;
  } else if (timeframe) {
    row = db
      .prepare(
        `SELECT payload_json FROM backtest_runs WHERE timeframe = ? ORDER BY created_at DESC LIMIT 1`
      )
      .get(timeframe) as { payload_json: string } | undefined;
  } else {
    row = db
      .prepare(`SELECT payload_json FROM backtest_runs ORDER BY created_at DESC LIMIT 1`)
      .get() as { payload_json: string } | undefined;
  }
  if (!row) return null;
  try {
    return JSON.parse(row.payload_json) as BacktestRunResult;
  } catch {
    return null;
  }
}

export function getPersistedBlueprints(
  timeframe?: ScanTf,
  direction?: SignalDirection
): { runId: string | null; blueprints: SetupBlueprint[] } {
  const db = getCandleDb();
  let rows: { run_id: string; payload_json: string }[];
  if (timeframe && direction) {
    rows = db
      .prepare(
        `SELECT run_id, payload_json FROM setup_blueprints WHERE timeframe = ? AND direction = ? ORDER BY rank ASC`
      )
      .all(timeframe, direction) as { run_id: string; payload_json: string }[];
  } else if (timeframe) {
    rows = db
      .prepare(
        `SELECT run_id, payload_json FROM setup_blueprints WHERE timeframe = ? ORDER BY direction ASC, rank ASC`
      )
      .all(timeframe) as { run_id: string; payload_json: string }[];
  } else {
    rows = db
      .prepare(`SELECT run_id, payload_json FROM setup_blueprints ORDER BY timeframe ASC, direction ASC, rank ASC`)
      .all() as { run_id: string; payload_json: string }[];
  }
  const blueprints: SetupBlueprint[] = [];
  let runId: string | null = null;
  for (const r of rows) {
    if (!runId) runId = r.run_id;
    try {
      blueprints.push(JSON.parse(r.payload_json) as SetupBlueprint);
    } catch {
      // skip malformed
    }
  }
  return { runId, blueprints };
}

export function saveHtfBacktestRun(result: HtfBacktestRunResult): void {
  const db = getCandleDb();
  const insertRun = db.prepare(`
    INSERT OR REPLACE INTO htf_backtest_runs (run_id, watchlist, timeframe, setup_filter, created_at, payload_json)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const deleteBlueprints = db.prepare(
    `DELETE FROM htf_setup_blueprints WHERE timeframe = ? AND watchlist = ?`
  );
  const insertBlueprint = db.prepare(`
    INSERT OR REPLACE INTO htf_setup_blueprints (id, run_id, watchlist, timeframe, direction, setup_type, rank, payload_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  db.exec('BEGIN');
  try {
    insertRun.run(
      result.runId,
      result.config.watchlist,
      result.config.timeframe,
      result.config.setupFilter,
      result.createdAt,
      JSON.stringify(result)
    );
    deleteBlueprints.run(result.config.timeframe, result.config.watchlist);
    for (const bp of [...result.top20Bull, ...result.top20Bear]) {
      insertBlueprint.run(
        bp.id,
        result.runId,
        result.config.watchlist,
        result.config.timeframe,
        bp.direction,
        bp.setupType,
        bp.rank,
        JSON.stringify(bp),
        result.createdAt
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function getLatestHtfBacktestRun(
  timeframe?: ScanTf,
  watchlist?: WatchlistKey,
  setupFilter?: HtfSetupFilter
): HtfBacktestRunResult | null {
  const db = getCandleDb();
  let row: { payload_json: string } | undefined;
  if (timeframe && watchlist && setupFilter) {
    row = db
      .prepare(
        `SELECT payload_json FROM htf_backtest_runs WHERE timeframe = ? AND watchlist = ? AND setup_filter = ? ORDER BY created_at DESC LIMIT 1`
      )
      .get(timeframe, watchlist, setupFilter) as { payload_json: string } | undefined;
  }
  if (!row && timeframe && watchlist) {
    row = db
      .prepare(
        `SELECT payload_json FROM htf_backtest_runs WHERE timeframe = ? AND watchlist = ? ORDER BY created_at DESC LIMIT 1`
      )
      .get(timeframe, watchlist) as { payload_json: string } | undefined;
  }
  if (!row && timeframe) {
    row = db
      .prepare(
        `SELECT payload_json FROM htf_backtest_runs WHERE timeframe = ? ORDER BY created_at DESC LIMIT 1`
      )
      .get(timeframe) as { payload_json: string } | undefined;
  }
  if (!row) {
    row = db
      .prepare(`SELECT payload_json FROM htf_backtest_runs ORDER BY created_at DESC LIMIT 1`)
      .get() as { payload_json: string } | undefined;
  }
  if (!row) return null;
  try {
    return JSON.parse(row.payload_json) as HtfBacktestRunResult;
  } catch {
    return null;
  }
}

export function getPersistedHtfBlueprints(
  timeframe?: ScanTf,
  watchlist?: WatchlistKey,
  direction?: SignalDirection
): { runId: string | null; blueprints: HtfSetupBlueprint[] } {
  const db = getCandleDb();
  let rows: { run_id: string; payload_json: string }[] = [];
  if (timeframe && watchlist && direction) {
    rows = db
      .prepare(
        `SELECT run_id, payload_json FROM htf_setup_blueprints WHERE timeframe = ? AND watchlist = ? AND direction = ? ORDER BY rank ASC`
      )
      .all(timeframe, watchlist, direction) as { run_id: string; payload_json: string }[];
  } else if (timeframe && watchlist) {
    rows = db
      .prepare(
        `SELECT run_id, payload_json FROM htf_setup_blueprints WHERE timeframe = ? AND watchlist = ? ORDER BY direction ASC, rank ASC`
      )
      .all(timeframe, watchlist) as { run_id: string; payload_json: string }[];
  }
  if (rows.length === 0 && timeframe && direction) {
    rows = db
      .prepare(
        `SELECT run_id, payload_json FROM htf_setup_blueprints WHERE timeframe = ? AND direction = ? ORDER BY rank ASC`
      )
      .all(timeframe, direction) as { run_id: string; payload_json: string }[];
  } else if (rows.length === 0 && timeframe) {
    rows = db
      .prepare(
        `SELECT run_id, payload_json FROM htf_setup_blueprints WHERE timeframe = ? ORDER BY direction ASC, rank ASC`
      )
      .all(timeframe) as { run_id: string; payload_json: string }[];
  } else if (rows.length === 0) {
    rows = db
      .prepare(
        `SELECT run_id, payload_json FROM htf_setup_blueprints ORDER BY timeframe ASC, direction ASC, rank ASC`
      )
      .all() as { run_id: string; payload_json: string }[];
  }
  const blueprints: HtfSetupBlueprint[] = [];
  let runId: string | null = null;
  for (const r of rows) {
    if (!runId) runId = r.run_id;
    try {
      blueprints.push(JSON.parse(r.payload_json) as HtfSetupBlueprint);
    } catch {
      // skip malformed
    }
  }
  return { runId, blueprints };
}

export function saveLiveAlertSnapshot(snapshotKey: string, payload: LiveAlertsPayload): void {
  const db = getCandleDb();
  const cleanPayload: LiveAlertsPayload = {
    ...payload,
    scanning: false,
    scanProgress: null,
    isStaleSnapshot: false,
  };
  db.prepare(`
    INSERT OR REPLACE INTO live_alert_snapshots (
      snapshot_key, source, watchlist, timeframes, provider, updated_at, payload_json
    )
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    snapshotKey,
    cleanPayload.source,
    cleanPayload.watchlist,
    cleanPayload.timeframes.join(','),
    cleanPayload.providerUsed,
    cleanPayload.updatedAt,
    JSON.stringify(cleanPayload)
  );
}

export function getLiveAlertSnapshot(
  snapshotKey: string,
  fallbackMatch?: {
    source: LiveAlertSource;
    watchlist: WatchlistKey;
    timeframes: string;
  }
): LiveAlertsPayload | null {
  const db = getCandleDb();
  let row = db
    .prepare(`SELECT payload_json FROM live_alert_snapshots WHERE snapshot_key = ?`)
    .get(snapshotKey) as { payload_json: string } | undefined;

  if (!row && fallbackMatch) {
    row = db
      .prepare(
        `SELECT payload_json FROM live_alert_snapshots
         WHERE source = ? AND watchlist = ? AND timeframes = ?
         ORDER BY updated_at DESC LIMIT 1`
      )
      .get(fallbackMatch.source, fallbackMatch.watchlist, fallbackMatch.timeframes) as
      | { payload_json: string }
      | undefined;

    if (!row) {
      row = db
        .prepare(
          `SELECT payload_json FROM live_alert_snapshots
           WHERE source = ? AND watchlist = ?
           ORDER BY updated_at DESC LIMIT 1`
        )
        .get(fallbackMatch.source, fallbackMatch.watchlist) as
        | { payload_json: string }
        | undefined;
    }

    if (!row) {
      row = db
        .prepare(
          `SELECT payload_json FROM live_alert_snapshots
           WHERE source = ?
           ORDER BY updated_at DESC LIMIT 1`
        )
        .get(fallbackMatch.source) as { payload_json: string } | undefined;
    }
  }

  if (!row) return null;
  try {
    return JSON.parse(row.payload_json) as LiveAlertsPayload;
  } catch {
    return null;
  }
}

export function saveSwingAlertSnapshot(snapshotKey: string, payload: SwingAlertsPayload): void {
  const db = getCandleDb();
  const cleanPayload: SwingAlertsPayload = {
    ...payload,
    scanning: false,
    scanProgress: null,
    isStaleSnapshot: false,
  };
  db.prepare(`
    INSERT OR REPLACE INTO swing_alert_snapshots (
      snapshot_key, watchlist, timeframes, setup_type, provider, updated_at, payload_json
    )
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    snapshotKey,
    cleanPayload.watchlist,
    cleanPayload.timeframes.join(','),
    cleanPayload.setupType,
    cleanPayload.providerUsed,
    cleanPayload.updatedAt,
    JSON.stringify(cleanPayload)
  );
}

export function getSwingAlertSnapshot(
  snapshotKey: string,
  fallbackMatch?: {
    watchlist: WatchlistKey;
    timeframes: string;
    setupType: SwingSetupFilter;
  }
): SwingAlertsPayload | null {
  const db = getCandleDb();
  let row = db
    .prepare(`SELECT payload_json FROM swing_alert_snapshots WHERE snapshot_key = ?`)
    .get(snapshotKey) as { payload_json: string } | undefined;

  if (!row && fallbackMatch) {
    row = db
      .prepare(
        `SELECT payload_json FROM swing_alert_snapshots
         WHERE watchlist = ? AND timeframes = ? AND setup_type = ?
         ORDER BY updated_at DESC LIMIT 1`
      )
      .get(fallbackMatch.watchlist, fallbackMatch.timeframes, fallbackMatch.setupType) as
      | { payload_json: string }
      | undefined;

    if (!row) {
      row = db
        .prepare(
          `SELECT payload_json FROM swing_alert_snapshots
           WHERE watchlist = ? AND setup_type = ?
           ORDER BY updated_at DESC LIMIT 1`
        )
        .get(fallbackMatch.watchlist, fallbackMatch.setupType) as
        | { payload_json: string }
        | undefined;
    }

    if (!row) {
      row = db
        .prepare(
          `SELECT payload_json FROM swing_alert_snapshots
           WHERE setup_type = ?
           ORDER BY updated_at DESC LIMIT 1`
        )
        .get(fallbackMatch.setupType) as { payload_json: string } | undefined;
    }
  }

  if (!row) return null;
  try {
    return JSON.parse(row.payload_json) as SwingAlertsPayload;
  } catch {
    return null;
  }
}

export function saveAuditSnapshot(
  auditKey: string,
  meta: {
    engine: string;
    watchlist: WatchlistKey;
    variant: string;
    provider: string;
    updatedAt: string;
  },
  payload: unknown
): void {
  const db = getCandleDb();
  db.prepare(`
    INSERT OR REPLACE INTO audit_snapshots (
      audit_key, engine, watchlist, variant, provider, updated_at, payload_json
    )
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    auditKey,
    meta.engine,
    meta.watchlist,
    meta.variant,
    meta.provider,
    meta.updatedAt,
    JSON.stringify(payload)
  );
}

export function getAuditSnapshot<T>(
  auditKey: string,
  fallbackMatch?: {
    engine: string;
    watchlist: WatchlistKey;
    variant: string;
  }
): { payload: T; updatedAt: string; provider: string } | null {
  const db = getCandleDb();
  let row = db
    .prepare(`SELECT payload_json, updated_at, provider FROM audit_snapshots WHERE audit_key = ?`)
    .get(auditKey) as { payload_json: string; updated_at: string; provider: string } | undefined;

  if (!row && fallbackMatch) {
    row = db
      .prepare(
        `SELECT payload_json, updated_at, provider FROM audit_snapshots
         WHERE engine = ? AND watchlist = ? AND variant = ?
         ORDER BY updated_at DESC LIMIT 1`
      )
      .get(fallbackMatch.engine, fallbackMatch.watchlist, fallbackMatch.variant) as
      | { payload_json: string; updated_at: string; provider: string }
      | undefined;
  }

  if (!row) return null;
  try {
    return {
      payload: JSON.parse(row.payload_json) as T,
      updatedAt: row.updated_at,
      provider: row.provider,
    };
  } catch {
    return null;
  }
}

export function getLatestSnapshotAgeMs(params: {
  kind: 'live' | 'swing' | 'audit';
  key: string;
}): number | null {
  const db = getCandleDb();
  let row: { updated_at: string } | undefined;
  if (params.kind === 'live') {
    row = db
      .prepare(`SELECT updated_at FROM live_alert_snapshots WHERE snapshot_key = ?`)
      .get(params.key) as { updated_at: string } | undefined;
  } else if (params.kind === 'swing') {
    row = db
      .prepare(`SELECT updated_at FROM swing_alert_snapshots WHERE snapshot_key = ?`)
      .get(params.key) as { updated_at: string } | undefined;
  } else {
    row = db
      .prepare(`SELECT updated_at FROM audit_snapshots WHERE audit_key = ?`)
      .get(params.key) as { updated_at: string } | undefined;
  }
  if (!row?.updated_at) return null;
  const ts = Date.parse(row.updated_at);
  return Number.isFinite(ts) ? Math.max(0, Date.now() - ts) : null;
}

export function saveIntradayTop20Snapshot(
  snapshotKey: string,
  payload: IntradayTop20CapturePayload
): void {
  const db = getCandleDb();
  const cleanPayload: IntradayTop20CapturePayload = {
    ...payload,
    scanning: false,
    scanProgress: null,
  };
  db.prepare(`
    INSERT OR REPLACE INTO intraday_top20_snapshots (
      snapshot_key, watchlist, provider, updated_at, payload_json
    )
    VALUES (?, ?, ?, ?, ?)
  `).run(
    snapshotKey,
    cleanPayload.watchlist,
    cleanPayload.providerUsed,
    cleanPayload.updatedAt,
    JSON.stringify(cleanPayload)
  );
}

export function getIntradayTop20Snapshot(
  snapshotKey: string,
  fallbackMatch?: { watchlist: WatchlistKey; provider?: DataProviderId }
): IntradayTop20CapturePayload | null {
  const db = getCandleDb();
  let row = db
    .prepare(`SELECT payload_json FROM intraday_top20_snapshots WHERE snapshot_key = ?`)
    .get(snapshotKey) as { payload_json: string } | undefined;

  if (!row && fallbackMatch) {
    if (fallbackMatch.provider) {
      row = db
        .prepare(
          `SELECT payload_json FROM intraday_top20_snapshots
           WHERE watchlist = ? AND provider = ?
           ORDER BY updated_at DESC LIMIT 1`
        )
        .get(fallbackMatch.watchlist, fallbackMatch.provider) as
        | { payload_json: string }
        | undefined;
    }
    if (!row) {
      row = db
        .prepare(
          `SELECT payload_json FROM intraday_top20_snapshots
           WHERE watchlist = ?
           ORDER BY updated_at DESC LIMIT 1`
        )
        .get(fallbackMatch.watchlist) as { payload_json: string } | undefined;
    }
  }

  if (!row) return null;
  try {
    return JSON.parse(row.payload_json) as IntradayTop20CapturePayload;
  } catch {
    return null;
  }
}

export function saveIntradayBacktestRun(run: IntradayBacktestRunResult): void {
  const db = getCandleDb();
  db.exec('BEGIN');
  try {
    db.prepare(`
      INSERT OR REPLACE INTO intraday_backtest_runs (
        run_id, watchlist, timeframe, session_window, hold_mode, provider, created_at, payload_json
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      run.runId,
      run.config.watchlist,
      run.config.timeframe,
      run.config.sessionWindow,
      run.config.holdExitMode,
      run.providerUsed,
      run.createdAt,
      JSON.stringify(run)
    );

    db.prepare(
      `DELETE FROM intraday_setup_blueprints WHERE timeframe = ? AND watchlist = ?`
    ).run(run.config.timeframe, run.config.watchlist);

    const insertBp = db.prepare(`
      INSERT OR REPLACE INTO intraday_setup_blueprints (
        id, run_id, watchlist, timeframe, direction, rank, payload_json, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const bp of [...run.top20BullBlueprints, ...run.top20BearBlueprints]) {
      insertBp.run(
        `${run.config.watchlist}_${bp.id}`,
        run.runId,
        run.config.watchlist,
        bp.timeframe,
        bp.direction,
        bp.rank,
        JSON.stringify(bp),
        run.createdAt
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function getLatestIntradayBacktestRun(
  timeframe?: IntradayScanTf,
  watchlist?: WatchlistKey,
  sessionWindow?: string,
  holdExitMode?: string
): IntradayBacktestRunResult | null {
  const db = getCandleDb();
  let row: { payload_json: string } | undefined;

  if (timeframe && watchlist && sessionWindow && holdExitMode) {
    row = db
      .prepare(
        `SELECT payload_json FROM intraday_backtest_runs
         WHERE timeframe = ? AND watchlist = ? AND session_window = ? AND hold_mode = ?
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(timeframe, watchlist, sessionWindow, holdExitMode) as
      | { payload_json: string }
      | undefined;
  }
  if (!row && timeframe && watchlist) {
    row = db
      .prepare(
        `SELECT payload_json FROM intraday_backtest_runs
         WHERE timeframe = ? AND watchlist = ?
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(timeframe, watchlist) as { payload_json: string } | undefined;
  }
  if (!row && watchlist) {
    row = db
      .prepare(
        `SELECT payload_json FROM intraday_backtest_runs
         WHERE watchlist = ?
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(watchlist) as { payload_json: string } | undefined;
  }
  if (!row) {
    row = db
      .prepare(`SELECT payload_json FROM intraday_backtest_runs ORDER BY created_at DESC LIMIT 1`)
      .get() as { payload_json: string } | undefined;
  }

  if (!row) return null;
  try {
    return JSON.parse(row.payload_json) as IntradayBacktestRunResult;
  } catch {
    return null;
  }
}

export function getPersistedIntradayBlueprints(
  timeframe?: IntradayScanTf,
  watchlist?: WatchlistKey
): { runId: string | null; blueprints: IntradayBlueprint[] } {
  const db = getCandleDb();
  let rows: { run_id: string; payload_json: string }[] = [];
  if (timeframe && watchlist) {
    rows = db
      .prepare(
        `SELECT run_id, payload_json FROM intraday_setup_blueprints
         WHERE timeframe = ? AND watchlist = ?
         ORDER BY rank ASC`
      )
      .all(timeframe, watchlist) as { run_id: string; payload_json: string }[];
  }
  if (rows.length === 0 && timeframe) {
    rows = db
      .prepare(
        `SELECT run_id, payload_json FROM intraday_setup_blueprints
         WHERE timeframe = ?
         ORDER BY rank ASC`
      )
      .all(timeframe) as { run_id: string; payload_json: string }[];
  }
  if (rows.length === 0) {
    rows = db
      .prepare(`SELECT run_id, payload_json FROM intraday_setup_blueprints ORDER BY rank ASC`)
      .all() as { run_id: string; payload_json: string }[];
  }

  const blueprints: IntradayBlueprint[] = [];
  let runId: string | null = null;
  for (const r of rows) {
    if (!runId) runId = r.run_id;
    try {
      blueprints.push(JSON.parse(r.payload_json) as IntradayBlueprint);
    } catch {
      // ignore corrupted JSON
    }
  }
  return { runId, blueprints };
}

export function pruneIntradayTop3AlertsPerSymbolTf(db: DatabaseSync = getCandleDb()): number {
  const info = db
    .prepare(
      `
      DELETE FROM intraday_top3_alerts
      WHERE id IN (
        SELECT id FROM (
          SELECT
            id,
            ROW_NUMBER() OVER (
              PARTITION BY symbol, timeframe, direction
              ORDER BY bar_time DESC, score DESC, created_at DESC
            ) AS rn
          FROM intraday_top3_alerts
        )
        WHERE rn > 2
      )
    `
    )
    .run();
  return Number(info.changes ?? 0);
}

export function saveIntradayTop3Alerts(alerts: IntradayTop3Alert[]): number {
  if (!alerts.length) return 0;
  const db = getCandleDb();
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO intraday_top3_alerts (
      id, symbol, timeframe, direction, bar_time, top3_rank, score, provider, payload_json, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  let inserted = 0;
  db.exec('BEGIN');
  try {
    for (const a of alerts) {
      const info = stmt.run(
        a.id,
        a.symbol,
        a.timeframe,
        a.direction,
        Math.floor(a.barTime),
        a.top3Rank,
        a.signalScore,
        a.providerUsed,
        JSON.stringify(a),
        a.createdAt
      );
      if (Number(info.changes) > 0) {
        inserted++;
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  pruneIntradayTop3AlertsPerSymbolTf(db);
  return inserted;
}

export function getRecentIntradayTop3Alerts(
  perSideLimit = 30,
  provider?: DataProviderId,
  timeframe: 'ALL' | IntradayScanTf = 'ALL',
  consecutiveTf: IntradayConsecutiveTfFilter = 'NONE'
): {
  alerts: IntradayTop3Alert[];
  bullAlerts: IntradayTop3Alert[];
  bearAlerts: IntradayTop3Alert[];
  totalCount: number;
  countsByTf: {
    '5m': { bull: number; bear: number };
    '60m': { bull: number; bear: number };
    '1D': { bull: number; bear: number };
  };
  countsByConsecutive: IntradayTop3ConsecutiveCounts;
} {
  const db = getCandleDb();
  const safeLimit = Math.max(1, Math.min(100, Math.floor(perSideLimit)));
  const validTfs: IntradayScanTf[] = ['1D', '60m', '5m'];
  const tfFilter: 'ALL' | IntradayScanTf =
    timeframe === '5m' || timeframe === '60m' || timeframe === '1D' ? timeframe : 'ALL';
  const consecFilter: IntradayConsecutiveTfFilter =
    consecutiveTf === 'ANY_PAIR' || consecutiveTf === '5M_1H' || consecutiveTf === '1H_1D'
      ? consecutiveTf
      : 'NONE';

  const loadAllPartitionedForDir = (dir: SignalDirection): IntradayTop3Alert[] => {
    const rows = provider
      ? (db
          .prepare(
            `SELECT payload_json FROM (
               SELECT
                 payload_json,
                 bar_time,
                 score,
                 created_at,
                 ROW_NUMBER() OVER (
                   PARTITION BY symbol, timeframe, direction
                   ORDER BY bar_time DESC, score DESC, created_at DESC
                 ) AS rn
               FROM intraday_top3_alerts
               WHERE direction = ? AND provider = ?
             )
             WHERE rn <= 2
             ORDER BY bar_time DESC, score DESC, created_at DESC`
          )
          .all(dir, provider) as { payload_json: string }[])
      : (db
          .prepare(
            `SELECT payload_json FROM (
               SELECT
                 payload_json,
                 bar_time,
                 score,
                 created_at,
                 ROW_NUMBER() OVER (
                   PARTITION BY symbol, timeframe, direction
                   ORDER BY bar_time DESC, score DESC, created_at DESC
                 ) AS rn
               FROM intraday_top3_alerts
               WHERE direction = ?
             )
             WHERE rn <= 2
             ORDER BY bar_time DESC, score DESC, created_at DESC`
          )
          .all(dir) as { payload_json: string }[]);

    const list: IntradayTop3Alert[] = [];
    const seenPerSymTfDir = new Map<string, number>();
    for (const r of rows) {
      try {
        const parsed = JSON.parse(r.payload_json) as IntradayTop3Alert;
        if (parsed.direction !== dir || parsed.htfTsiRegime !== dir) continue;
        const key = `${parsed.symbol}|${parsed.timeframe}|${parsed.direction}`;
        const prevCount = seenPerSymTfDir.get(key) ?? 0;
        if (prevCount >= 2) continue;
        seenPerSymTfDir.set(key, prevCount + 1);
        list.push(parsed);
      } catch {
        // skip malformed payload
      }
    }
    return list;
  };

  const evaluateConsecutiveForDir = (
    dir: SignalDirection
  ): {
    filtered: IntradayTop3Alert[];
    counts: IntradayTop3ConsecutiveCounts;
  } => {
    const allForDir = loadAllPartitionedForDir(dir);
    const bySymbol = new Map<string, Map<IntradayScanTf, IntradayTop3Alert[]>>();
    for (const a of allForDir) {
      let tfMap = bySymbol.get(a.symbol);
      if (!tfMap) {
        tfMap = new Map<IntradayScanTf, IntradayTop3Alert[]>();
        bySymbol.set(a.symbol, tfMap);
      }
      let arr = tfMap.get(a.timeframe);
      if (!arr) {
        arr = [];
        tfMap.set(a.timeframe, arr);
      }
      arr.push(a);
    }

    let anyPair = 0;
    let tf5m1h = 0;
    let tf1h1d = 0;

    const symEntries: Array<{ latestBarTime: number; rows: IntradayTop3Alert[] }> = [];

    for (const tfMap of bySymbol.values()) {
      const has5m1h = tfMap.has('5m') && tfMap.has('60m');
      const has1h1d = tfMap.has('60m') && tfMap.has('1D');
      if (has5m1h) tf5m1h++;
      if (has1h1d) tf1h1d++;
      if (has5m1h || has1h1d) anyPair++;

      if (consecFilter === 'NONE') continue;

      const allowedTfs = new Set<IntradayScanTf>();
      if (consecFilter === '5M_1H' && has5m1h) {
        allowedTfs.add('5m');
        allowedTfs.add('60m');
      } else if (consecFilter === '1H_1D' && has1h1d) {
        allowedTfs.add('60m');
        allowedTfs.add('1D');
      } else if (consecFilter === 'ANY_PAIR') {
        if (has5m1h) {
          allowedTfs.add('5m');
          allowedTfs.add('60m');
        }
        if (has1h1d) {
          allowedTfs.add('60m');
          allowedTfs.add('1D');
        }
      }

      if (tfFilter !== 'ALL') {
        for (const tf of Array.from(allowedTfs)) {
          if (tf !== tfFilter) allowedTfs.delete(tf);
        }
      }

      if (allowedTfs.size === 0) continue;

      // Interleave newest per participating TF first, then older per TF, so both consecutive TFs stay visible at slice boundaries
      const orderedTfs: IntradayScanTf[] = (['1D', '60m', '5m'] as IntradayScanTf[]).filter((t) =>
        allowedTfs.has(t)
      );
      const rowsForSym: IntradayTop3Alert[] = [];
      let maxBar = 0;
      for (let slot = 0; slot < 2; slot++) {
        for (const tf of orderedTfs) {
          const item = tfMap.get(tf)?.[slot];
          if (item) {
            rowsForSym.push(item);
            if (item.barTime > maxBar) maxBar = item.barTime;
          }
        }
      }

      if (rowsForSym.length > 0) {
        symEntries.push({ latestBarTime: maxBar, rows: rowsForSym });
      }
    }

    symEntries.sort((a, b) => b.latestBarTime - a.latestBarTime);

    const selected: IntradayTop3Alert[] = [];
    for (const entry of symEntries) {
      if (selected.length >= safeLimit) break;
      const neededForPair = tfFilter === 'ALL' ? 2 : 1;
      if (safeLimit - selected.length < neededForPair) break;
      for (const r of entry.rows) {
        if (selected.length >= safeLimit) break;
        selected.push(r);
      }
    }

    selected.sort((a, b) => b.barTime - a.barTime || b.blueprintScore - a.blueprintScore);

    return {
      filtered: selected,
      counts: { anyPair, tf5m1h, tf1h1d },
    };
  };

  const queryDirAndTf = (
    dir: SignalDirection,
    tf: IntradayScanTf,
    targetCount: number
  ): IntradayTop3Alert[] => {
    const fetchLimit = Math.max(targetCount * 2, targetCount + 20);
    const rows = provider
      ? (db
          .prepare(
            `SELECT payload_json FROM (
               SELECT
                 payload_json,
                 bar_time,
                 score,
                 created_at,
                 ROW_NUMBER() OVER (
                   PARTITION BY symbol, timeframe, direction
                   ORDER BY bar_time DESC, score DESC, created_at DESC
                 ) AS rn
               FROM intraday_top3_alerts
               WHERE direction = ? AND timeframe = ? AND provider = ?
             )
             WHERE rn <= 2
             ORDER BY bar_time DESC, score DESC, created_at DESC
             LIMIT ?`
          )
          .all(dir, tf, provider, fetchLimit) as { payload_json: string }[])
      : (db
          .prepare(
            `SELECT payload_json FROM (
               SELECT
                 payload_json,
                 bar_time,
                 score,
                 created_at,
                 ROW_NUMBER() OVER (
                   PARTITION BY symbol, timeframe, direction
                   ORDER BY bar_time DESC, score DESC, created_at DESC
                 ) AS rn
               FROM intraday_top3_alerts
               WHERE direction = ? AND timeframe = ?
             )
             WHERE rn <= 2
             ORDER BY bar_time DESC, score DESC, created_at DESC
             LIMIT ?`
          )
          .all(dir, tf, fetchLimit) as { payload_json: string }[]);

    const list: IntradayTop3Alert[] = [];
    const seenPerSymTfDir = new Map<string, number>();
    for (const r of rows) {
      try {
        const parsed = JSON.parse(r.payload_json) as IntradayTop3Alert;
        if (parsed.direction !== dir || parsed.htfTsiRegime !== dir) continue;
        const key = `${parsed.symbol}|${parsed.timeframe}|${parsed.direction}`;
        const prevCount = seenPerSymTfDir.get(key) ?? 0;
        if (prevCount >= 2) continue;
        seenPerSymTfDir.set(key, prevCount + 1);
        list.push(parsed);
        if (list.length >= targetCount) break;
      } catch {
        // skip malformed payload
      }
    }
    return list;
  };

  const queryBalancedAll = (dir: SignalDirection): IntradayTop3Alert[] => {
    const byTf: Record<IntradayScanTf, IntradayTop3Alert[]> = {
      '1D': queryDirAndTf(dir, '1D', safeLimit),
      '60m': queryDirAndTf(dir, '60m', safeLimit),
      '5m': queryDirAndTf(dir, '5m', safeLimit),
    };

    const baseQuota = Math.floor(safeLimit / 3);
    const rem = safeLimit - baseQuota * 3;
    const quotaByTf: Record<IntradayScanTf, number> = {
      '1D': baseQuota + (rem >= 1 ? 1 : 0),
      '60m': baseQuota + (rem >= 2 ? 1 : 0),
      '5m': baseQuota,
    };

    const selected: IntradayTop3Alert[] = [];
    const selectedIds = new Set<string>();
    const leftovers: IntradayTop3Alert[] = [];

    for (const tf of validTfs) {
      const items = byTf[tf];
      const take = Math.min(quotaByTf[tf], items.length);
      for (let i = 0; i < items.length; i++) {
        if (i < take) {
          selected.push(items[i]);
          selectedIds.add(items[i].id);
        } else {
          leftovers.push(items[i]);
        }
      }
    }

    if (selected.length < safeLimit && leftovers.length > 0) {
      leftovers.sort((a, b) => b.barTime - a.barTime || b.blueprintScore - a.blueprintScore);
      for (const item of leftovers) {
        if (selected.length >= safeLimit) break;
        if (selectedIds.has(item.id)) continue;
        selected.push(item);
        selectedIds.add(item.id);
      }
    }

    return selected
      .slice(0, safeLimit)
      .sort((a, b) => b.barTime - a.barTime || b.blueprintScore - a.blueprintScore);
  };

  const consecBull = evaluateConsecutiveForDir('BULL');
  const consecBear = evaluateConsecutiveForDir('BEAR');
  const countsByConsecutive: IntradayTop3ConsecutiveCounts = {
    anyPair: consecBull.counts.anyPair + consecBear.counts.anyPair,
    tf5m1h: consecBull.counts.tf5m1h + consecBear.counts.tf5m1h,
    tf1h1d: consecBull.counts.tf1h1d + consecBear.counts.tf1h1d,
  };

  const bullAlerts =
    consecFilter !== 'NONE'
      ? consecBull.filtered
      : tfFilter === 'ALL'
        ? queryBalancedAll('BULL')
        : queryDirAndTf('BULL', tfFilter, safeLimit);
  const bearAlerts =
    consecFilter !== 'NONE'
      ? consecBear.filtered
      : tfFilter === 'ALL'
        ? queryBalancedAll('BEAR')
        : queryDirAndTf('BEAR', tfFilter, safeLimit);
  const alerts = [...bullAlerts, ...bearAlerts].sort(
    (a, b) => b.barTime - a.barTime || b.blueprintScore - a.blueprintScore
  );

  const countRows = (provider
    ? db
        .prepare(
          `SELECT timeframe, direction, COUNT(*) as cnt
           FROM (
             SELECT
               timeframe,
               direction,
               ROW_NUMBER() OVER (
                 PARTITION BY symbol, timeframe, direction
                 ORDER BY bar_time DESC, score DESC, created_at DESC
               ) AS rn
             FROM intraday_top3_alerts
             WHERE provider = ?
           )
           WHERE rn <= 2
           GROUP BY timeframe, direction`
        )
        .all(provider)
    : db
        .prepare(
          `SELECT timeframe, direction, COUNT(*) as cnt
           FROM (
             SELECT
               timeframe,
               direction,
               ROW_NUMBER() OVER (
                 PARTITION BY symbol, timeframe, direction
                 ORDER BY bar_time DESC, score DESC, created_at DESC
               ) AS rn
             FROM intraday_top3_alerts
           )
           WHERE rn <= 2
           GROUP BY timeframe, direction`
        )
        .all()) as Array<{ timeframe: string; direction: string; cnt: number }>;

  const countsByTf = {
    '5m': { bull: 0, bear: 0 },
    '60m': { bull: 0, bear: 0 },
    '1D': { bull: 0, bear: 0 },
  };
  let totalCount = 0;
  for (const r of countRows) {
    const cnt = Number(r.cnt ?? 0);
    totalCount += cnt;
    if (r.timeframe === '5m' || r.timeframe === '60m' || r.timeframe === '1D') {
      if (r.direction === 'BULL') countsByTf[r.timeframe].bull += cnt;
      else if (r.direction === 'BEAR') countsByTf[r.timeframe].bear += cnt;
    }
  }

  return {
    alerts,
    bullAlerts,
    bearAlerts,
    totalCount,
    countsByTf,
    countsByConsecutive,
  };
}


