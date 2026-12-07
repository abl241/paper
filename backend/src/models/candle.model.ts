import { pool, type Queryable } from "../config/database.js";
import type { Candle } from "../types/market.js";

export interface SeriesKey {
  exchange: string;
  symbol: string;
  interval: string;
}

export interface CandleSeriesRecord extends SeriesKey {
  earliest: Date | null;
  latest: Date | null;
  backfillComplete: boolean;
  lastRequestedAt: Date;
  lastSyncedAt: Date | null;
}

interface CandleRow {
  open_time: Date;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

interface SeriesRow {
  exchange: string;
  symbol: string;
  interval: string;
  earliest: Date | null;
  latest: Date | null;
  backfill_complete: boolean;
  last_requested_at: Date;
  last_synced_at: Date | null;
}

function toSeries(row: SeriesRow): CandleSeriesRecord {
  return {
    exchange: row.exchange,
    symbol: row.symbol,
    interval: row.interval,
    earliest: row.earliest,
    latest: row.latest,
    backfillComplete: row.backfill_complete,
    lastRequestedAt: row.last_requested_at,
    lastSyncedAt: row.last_synced_at,
  };
}

/** Create the series row if needed, bump `last_requested_at`, and return it. */
export async function touchSeries(
  key: SeriesKey,
  db: Queryable = pool,
): Promise<CandleSeriesRecord> {
  const { rows } = await db.query<SeriesRow>(
    `INSERT INTO candle_series (exchange, symbol, interval)
     VALUES ($1, $2, $3)
     ON CONFLICT (exchange, symbol, interval)
       DO UPDATE SET last_requested_at = NOW()
     RETURNING *`,
    [key.exchange, key.symbol, key.interval],
  );
  return toSeries(rows[0]);
}

export async function findSeries(
  key: SeriesKey,
  db: Queryable = pool,
): Promise<CandleSeriesRecord | null> {
  const { rows } = await db.query<SeriesRow>(
    `SELECT * FROM candle_series
     WHERE exchange = $1 AND symbol = $2 AND interval = $3`,
    [key.exchange, key.symbol, key.interval],
  );
  return rows[0] ? toSeries(rows[0]) : null;
}

/** Closed bars with open time in [fromMs, toMs], oldest first. */
export async function findCandles(
  key: SeriesKey,
  fromMs: number,
  toMs: number,
  db: Queryable = pool,
): Promise<Candle[]> {
  const { rows } = await db.query<CandleRow>(
    `SELECT open_time, open, high, low, close, volume FROM candles
     WHERE exchange = $1 AND symbol = $2 AND interval = $3
       AND open_time BETWEEN $4 AND $5
     ORDER BY open_time`,
    [key.exchange, key.symbol, key.interval, new Date(fromMs), new Date(toMs)],
  );
  return rows.map((row) => ({
    symbol: key.symbol,
    open: row.open,
    high: row.high,
    low: row.low,
    close: row.close,
    volume: row.volume,
    timestamp: row.open_time,
  }));
}

const UPSERT_CHUNK = 1000;

/** Idempotent: the API and a later worker can both write the same bars. */
export async function upsertCandles(
  key: SeriesKey,
  candles: Candle[],
  db: Queryable = pool,
): Promise<void> {
  for (let start = 0; start < candles.length; start += UPSERT_CHUNK) {
    const chunk = candles.slice(start, start + UPSERT_CHUNK);
    await db.query(
      `INSERT INTO candles (exchange, symbol, interval, open_time, open, high, low, close, volume)
       SELECT $1, $2, $3, t.open_time, t.open, t.high, t.low, t.close, t.volume
       FROM UNNEST($4::timestamptz[], $5::float8[], $6::float8[], $7::float8[], $8::float8[], $9::float8[])
         AS t(open_time, open, high, low, close, volume)
       ON CONFLICT (exchange, symbol, interval, open_time) DO UPDATE SET
         open = EXCLUDED.open, high = EXCLUDED.high, low = EXCLUDED.low,
         close = EXCLUDED.close, volume = EXCLUDED.volume`,
      [
        key.exchange,
        key.symbol,
        key.interval,
        chunk.map((c) => c.timestamp),
        chunk.map((c) => c.open),
        chunk.map((c) => c.high),
        chunk.map((c) => c.low),
        chunk.map((c) => c.close),
        chunk.map((c) => c.volume),
      ],
    );
  }
}

/**
 * Record newly held coverage. Only ever widens [earliest, latest]: two writers racing
 * can't shrink what the other recorded.
 */
export async function recordCoverage(
  key: SeriesKey,
  coverage: {
    earliest: Date;
    latest: Date;
    /** Replace rather than widen: the new window doesn't touch the old one. */
    reset?: boolean;
    backfillComplete?: boolean;
  },
  db: Queryable = pool,
): Promise<void> {
  await db.query(
    `UPDATE candle_series SET
       earliest = CASE WHEN $4 OR earliest IS NULL THEN $5 ELSE LEAST(earliest, $5) END,
       latest   = CASE WHEN $4 OR latest IS NULL THEN $6 ELSE GREATEST(latest, $6) END,
       backfill_complete = CASE WHEN $4 THEN $7 ELSE backfill_complete OR $7 END,
       last_synced_at = NOW()
     WHERE exchange = $1 AND symbol = $2 AND interval = $3`,
    [
      key.exchange,
      key.symbol,
      key.interval,
      coverage.reset ?? false,
      coverage.earliest,
      coverage.latest,
      coverage.backfillComplete ?? false,
    ],
  );
}

/** Claim today's prune. Returns false if another process already ran it in the last day. */
export async function claimDailyPrune(db: Queryable = pool): Promise<boolean> {
  const { rowCount } = await db.query(
    `INSERT INTO candle_maintenance (id, last_prune) VALUES (TRUE, NOW())
     ON CONFLICT (id) DO UPDATE SET last_prune = NOW()
       WHERE candle_maintenance.last_prune < NOW() - INTERVAL '1 day'`,
  );
  return (rowCount ?? 0) > 0;
}

/** Drop series nobody read since `idleBefore`, with their rows. Returns the candle rows removed. */
export async function deleteIdleSeries(
  idleBefore: Date,
  db: Queryable = pool,
): Promise<number> {
  const { rowCount } = await db.query(
    `WITH idle AS (
       DELETE FROM candle_series WHERE last_requested_at < $1
       RETURNING exchange, symbol, interval
     )
     DELETE FROM candles c USING idle
     WHERE c.exchange = idle.exchange AND c.symbol = idle.symbol AND c.interval = idle.interval`,
    [idleBefore],
  );
  return rowCount ?? 0;
}

/** Delete one interval's rows older than `cutoff` and pull its series' coverage up to match. */
export async function pruneIntervalBefore(
  interval: string,
  cutoff: Date,
  db: Queryable = pool,
): Promise<number> {
  const { rowCount } = await db.query(
    `DELETE FROM candles WHERE interval = $1 AND open_time < $2`,
    [interval, cutoff],
  );
  await db.query(
    `UPDATE candle_series SET earliest = $2, backfill_complete = FALSE
     WHERE interval = $1 AND earliest < $2`,
    [interval, cutoff],
  );
  // Coverage that lies entirely before the cutoff is gone.
  await db.query(
    `UPDATE candle_series SET earliest = NULL, latest = NULL
     WHERE interval = $1 AND latest < $2`,
    [interval, cutoff],
  );
  return rowCount ?? 0;
}
