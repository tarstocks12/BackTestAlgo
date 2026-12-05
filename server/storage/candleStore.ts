import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import type {
  BacktestRunResult,
  Candle,
  CandleTf,
  ScanTf,
  SetupBlueprint,
  SignalDirection,
  WarehouseCoverageRow,
  WatchlistKey,
} from '../../src/types/lab.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const DB_PATH = path.join(DATA_DIR, 'candles.sqlite');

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

    CREATE TABLE IF NOT EXISTS candles (
      symbol TEXT NOT NULL,
      tf TEXT NOT NULL,
      time INTEGER NOT NULL,
      open REAL NOT NULL,
      high REAL NOT NULL,
      low REAL NOT NULL,
      close REAL NOT NULL,
      volume REAL NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'yahoo_fallback',
      PRIMARY KEY (symbol, tf, time)
    );

    CREATE INDEX IF NOT EXISTS idx_candles_sym_tf_time ON candles(symbol, tf, time);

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
  `);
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
  limit?: number
): Candle[] {
  const db = getCandleDb();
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

export function getLatestCandleTime(symbol: string, tf: CandleTf): number | null {
  const db = getCandleDb();
  const stmt = db.prepare(`
    SELECT MAX(time) as max_time FROM candles WHERE symbol = ? AND tf = ?
  `);
  const row = stmt.get(symbol, tf) as { max_time: number | null } | undefined;
  return row?.max_time ?? null;
}

export function getCandleCount(symbol: string, tf: CandleTf): number {
  const db = getCandleDb();
  const stmt = db.prepare(`
    SELECT COUNT(*) as cnt FROM candles WHERE symbol = ? AND tf = ?
  `);
  const row = stmt.get(symbol, tf) as { cnt: number } | undefined;
  return Number(row?.cnt ?? 0);
}

export function getStoredSymbolsForTf(tf: CandleTf): string[] {
  const db = getCandleDb();
  const stmt = db.prepare(`
    SELECT DISTINCT symbol FROM candles WHERE tf = ? ORDER BY symbol ASC
  `);
  const rows = stmt.all(tf) as { symbol: string }[];
  return rows.map((r) => r.symbol);
}

export function getWarehouseCoverage(): {
  dbSizeKb: number;
  totalCandles: number;
  totalSymbols: number;
  coverageByTf: WarehouseCoverageRow[];
} {
  const db = getCandleDb();
  const tfList: CandleTf[] = ['1m', '5m', '15m', '60m', '1D', '1W'];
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
    .prepare(`SELECT COUNT(*) as totalCandles, COUNT(DISTINCT symbol) as totalSymbols FROM candles`)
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
  const deleteBlueprints = db.prepare(`
    DELETE FROM setup_blueprints WHERE timeframe = ?
  `);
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
