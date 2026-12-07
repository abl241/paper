import { BACKTEST_RANGES, type BacktestRange } from "@paper/shared";
import type { PreferredExchange } from "../../types/settings.js";
import type { StrategyTimeframe } from "../../types/strategy.js";
import { AppError } from "../../types/api.js";

/**
 * Map strategy timeframes to exchange candle intervals.
 * Coinbase has no 4h; Gemini has no 4h — both use 6h as nearest.
 */
export function resolveBacktestInterval(
  timeframe: StrategyTimeframe,
  exchange: PreferredExchange,
): { interval: string; note?: string } {
  if (timeframe === "4h") {
    return {
      interval: "6h",
      note: "4h is not supported by the exchange; using 6h candles",
    };
  }

  if (exchange === "coinbase") {
    const supported = new Set(["15m", "1h", "6h", "1d"]);
    // Coinbase public candles used in-app: 15m, 1h, 6h, 1d
    // Map finer strategy TFs up to nearest supported.
    if (timeframe === "1m" || timeframe === "5m") {
      return {
        interval: "15m",
        note: `${timeframe} is not available on Coinbase here; using 15m candles`,
      };
    }
    if (!supported.has(timeframe) && timeframe !== "15m") {
      throw new AppError(
        `Unsupported timeframe for Coinbase: ${timeframe}`,
        400,
        "INVALID_TIMEFRAME",
      );
    }
    return { interval: timeframe === "15m" ? "15m" : timeframe };
  }

  // Gemini supports 1m, 5m, 15m, 1h, 6h, 1d
  const geminiSupported = new Set(["1m", "5m", "15m", "1h", "6h", "1d"]);
  if (!geminiSupported.has(timeframe)) {
    throw new AppError(
      `Unsupported timeframe for Gemini: ${timeframe}`,
      400,
      "INVALID_TIMEFRAME",
    );
  }
  return { interval: timeframe };
}

export { BACKTEST_RANGES, type BacktestRange };

const DAY_MS = 24 * 60 * 60 * 1000;

const RANGE_MS: Record<Exclude<BacktestRange, "max">, number> = {
  "7d": 7 * DAY_MS,
  "30d": 30 * DAY_MS,
  "90d": 90 * DAY_MS,
};

/**
 * "max" per interval. Sized so a cold first run stays near 30 Coinbase pages or fewer;
 * later runs read the store.
 */
const MAX_RANGE_MS: Record<string, number> = {
  "1m": 3 * DAY_MS,
  "5m": 14 * DAY_MS,
  "15m": 60 * DAY_MS,
  "1h": 365 * DAY_MS,
  "6h": 2 * 365 * DAY_MS,
  "1d": 5 * 365 * DAY_MS,
};

/** Oldest bar open time (ms) a backtest over `range` reads. */
export function backtestRangeStart(
  range: BacktestRange,
  interval: string,
  nowMs = Date.now(),
): number {
  if (range === "max") {
    return nowMs - (MAX_RANGE_MS[interval] ?? 365 * DAY_MS);
  }
  return nowMs - RANGE_MS[range];
}
