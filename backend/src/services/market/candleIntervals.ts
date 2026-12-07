import { AppError } from "../../types/api.js";

/** Intervals the candle store keys on. Exchange adapters translate these to venue names. */
export const STORED_INTERVALS = ["1m", "5m", "15m", "1h", "6h", "1d"] as const;
export type StoredInterval = (typeof STORED_INTERVALS)[number];

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const INTERVAL_MS: Record<StoredInterval, number> = {
  "1m": MINUTE,
  "5m": 5 * MINUTE,
  "15m": 15 * MINUTE,
  "1h": HOUR,
  "6h": 6 * HOUR,
  "1d": DAY,
};

/** How far back a read reaches when the caller gives no `from` (matches the old per-call windows). */
export const DEFAULT_LOOKBACK_MS: Record<StoredInterval, number> = {
  "1m": DAY,
  "5m": 7 * DAY,
  "15m": 21 * DAY,
  "1h": 90 * DAY,
  "6h": 180 * DAY,
  "1d": 730 * DAY,
};

/** Rows older than this are pruned. `null` keeps them forever. */
export const RETENTION_MS: Record<StoredInterval, number | null> = {
  "1m": 14 * DAY,
  "5m": 90 * DAY,
  "15m": 365 * DAY,
  "1h": null,
  "6h": null,
  "1d": null,
};

/** Series nobody has read for this long are dropped, rows and all. */
export const SERIES_IDLE_MS = 30 * DAY;

const ALIASES: Record<string, StoredInterval> = {
  "1m": "1m",
  "5m": "5m",
  "15m": "15m",
  "1h": "1h",
  "1hr": "1h",
  // Neither venue has 4h; both adapters already serve 6h for it.
  "4h": "6h",
  "6h": "6h",
  "6hr": "6h",
  "1d": "1d",
  "1day": "1d",
};

export function toStoredInterval(interval: string): StoredInterval {
  const resolved = ALIASES[interval.toLowerCase()];
  if (!resolved) {
    throw new AppError(
      `Unsupported candle interval: ${interval}`,
      400,
      "INVALID_INTERVAL",
    );
  }
  return resolved;
}

/** Open time of the bar containing `timeMs`. Venues align every interval to UTC epoch multiples. */
export function barOpen(timeMs: number, interval: StoredInterval): number {
  const step = INTERVAL_MS[interval];
  return Math.floor(timeMs / step) * step;
}

/** Open time of the newest bar that has closed at `nowMs`. */
export function lastClosedOpen(nowMs: number, interval: StoredInterval): number {
  return barOpen(nowMs, interval) - INTERVAL_MS[interval];
}
