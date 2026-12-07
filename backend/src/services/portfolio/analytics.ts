import type {
  EquityPoint,
  RiskStats,
  RoundTrip,
  RoundTripSource,
  Trade,
} from "../../types/portfolio.js";
import { roundUsd } from "../../utils/decimal.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** Crypto trades every day of the year. */
const DAYS_PER_YEAR = 365;
/** Fewer returns than this and the ratios are noise, so they stay null. */
const MIN_RETURNS = 5;
/** Quantities below this count as flat (float dust after a full sell). */
const FLAT_EPSILON = 1e-9;

interface OpenTrip {
  first: Trade;
  quantityBought: number;
  quantitySold: number;
  cost: number;
  proceeds: number;
  costOfSold: number;
  realizedPnL: number;
  fills: Trade[];
}

function tripSource(fills: Trade[]): RoundTripSource {
  const fromStrategy = fills.filter((f) => f.strategyRunId != null).length;
  if (fromStrategy === 0) return "manual";
  if (fromStrategy === fills.length) return "strategy";
  return "mixed";
}

function finishTrip(
  trip: OpenTrip,
  closedAt: Date | null,
  now: Date,
  strategyNames: Map<string, string>,
): RoundTrip {
  const names = new Set<string>();
  for (const fill of trip.fills) {
    if (fill.strategyRunId) {
      names.add(strategyNames.get(fill.strategyRunId) ?? "Strategy");
    }
  }
  const openedAt = trip.first.executedAt;
  const end = closedAt ?? now;
  const quantityOpen = Math.max(0, trip.quantityBought - trip.quantitySold);

  return {
    id: trip.first.id,
    symbol: trip.first.symbol,
    status: closedAt ? "closed" : "open",
    source: tripSource(trip.fills),
    strategyNames: [...names],
    openedAt: openedAt.toISOString(),
    closedAt: closedAt?.toISOString() ?? null,
    holdingSeconds: Math.max(0, Math.round((end.getTime() - openedAt.getTime()) / 1000)),
    quantityBought: trip.quantityBought,
    quantitySold: trip.quantitySold,
    quantityOpen: quantityOpen < FLAT_EPSILON ? 0 : quantityOpen,
    avgEntryPrice: trip.quantityBought > 0 ? trip.cost / trip.quantityBought : 0,
    avgExitPrice: trip.quantitySold > 0 ? trip.proceeds / trip.quantitySold : null,
    costBasis: roundUsd(trip.cost),
    realizedPnL: roundUsd(trip.realizedPnL),
    returnPct:
      trip.costOfSold > 0 ? (trip.realizedPnL / trip.costOfSold) * 100 : null,
    fillCount: trip.fills.length,
  };
}

/**
 * Group fills into round trips: a position from the first buy until a sell
 * brings it back to zero. Partial sells stay inside the same round trip, so a
 * scale-out reads as one trade instead of several. Newest first.
 *
 * Realized P&L comes from each sell's stored `realizedPnL` (average-cost
 * basis), so these figures always agree with the portfolio's own books.
 */
export function buildRoundTrips(
  chronological: Trade[],
  strategyNames: Map<string, string> = new Map(),
  now: Date = new Date(),
): RoundTrip[] {
  const open = new Map<string, OpenTrip>();
  const done: RoundTrip[] = [];

  for (const trade of chronological) {
    const notional = trade.quantity * trade.executionPrice;

    if (trade.side === "buy") {
      let trip = open.get(trade.symbol);
      if (!trip) {
        trip = {
          first: trade,
          quantityBought: 0,
          quantitySold: 0,
          cost: 0,
          proceeds: 0,
          costOfSold: 0,
          realizedPnL: 0,
          fills: [],
        };
        open.set(trade.symbol, trip);
      }
      trip.quantityBought += trade.quantity;
      trip.cost += notional;
      trip.fills.push(trade);
      continue;
    }

    const trip = open.get(trade.symbol);
    if (!trip) {
      // A sell with nothing open (books reset mid-history): nothing to pair.
      continue;
    }
    const realized = trade.realizedPnL ?? 0;
    trip.quantitySold += trade.quantity;
    trip.proceeds += notional;
    trip.realizedPnL += realized;
    // realized = qty * (price - avgCost), so qty * avgCost = notional - realized.
    trip.costOfSold += notional - realized;
    trip.fills.push(trade);

    if (trip.quantityBought - trip.quantitySold <= FLAT_EPSILON) {
      done.push(finishTrip(trip, trade.executedAt, now, strategyNames));
      open.delete(trade.symbol);
    }
  }

  for (const trip of open.values()) {
    done.push(finishTrip(trip, null, now, strategyNames));
  }

  return done.sort(
    (a, b) => new Date(b.openedAt).getTime() - new Date(a.openedAt).getTime(),
  );
}

export interface ClosedTripStats {
  winRate: number | null;
  avgWin: number | null;
  avgLoss: number | null;
  bestTrade: number | null;
  worstTrade: number | null;
  profitFactor: number | null;
  expectancy: number | null;
  avgHoldingSeconds: number | null;
  closedCount: number;
}

export function closedTripStats(trips: RoundTrip[]): ClosedTripStats {
  const closed = trips.filter((t) => t.status === "closed");
  const pnl = closed.map((t) => t.realizedPnL);
  const wins = pnl.filter((v) => v > 0);
  const losses = pnl.filter((v) => v < 0);
  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
  const grossLoss = -sum(losses);

  return {
    winRate: closed.length === 0 ? null : wins.length / closed.length,
    avgWin: wins.length === 0 ? null : sum(wins) / wins.length,
    avgLoss: losses.length === 0 ? null : sum(losses) / losses.length,
    bestTrade: pnl.length === 0 ? null : Math.max(...pnl),
    worstTrade: pnl.length === 0 ? null : Math.min(...pnl),
    profitFactor: grossLoss > 0 ? sum(wins) / grossLoss : null,
    expectancy: closed.length === 0 ? null : sum(pnl) / closed.length,
    avgHoldingSeconds:
      closed.length === 0
        ? null
        : sum(closed.map((t) => t.holdingSeconds)) / closed.length,
    closedCount: closed.length,
  };
}

/** Equity at or before each grid time, so returns are evenly spaced. */
function resample(points: { time: number; equity: number }[], stepMs: number): number[] {
  if (points.length === 0) return [];
  const start = points[0].time;
  const end = points[points.length - 1].time;
  const values: number[] = [];
  let i = 0;
  for (let t = start; t <= end; t += stepMs) {
    while (i + 1 < points.length && points[i + 1].time <= t) i += 1;
    values.push(points[i].equity);
  }
  // Always end on the latest value, even when it falls between grid steps.
  if (values[values.length - 1] !== points[points.length - 1].equity) {
    values.push(points[points.length - 1].equity);
  }
  return values;
}

function drawdowns(values: number[]): { max: number; current: number } {
  let peak = -Infinity;
  let max = 0;
  let current = 0;
  for (const v of values) {
    if (v > peak) peak = v;
    current = peak > 0 ? (v / peak - 1) * 100 : 0;
    if (current < max) max = current;
  }
  return { max, current };
}

/**
 * Sharpe, Sortino and volatility from the marked equity curve, resampled to a
 * regular grid (hourly under a week of history, daily after) and annualised
 * over 365 days. Drawdowns use every point on the curve.
 */
export function computeRiskStats(
  curve: EquityPoint[],
  startingCash: number,
  benchmarkSymbol: string,
): RiskStats {
  const points = curve
    .map((p) => ({ time: new Date(p.t).getTime(), equity: p.equity }))
    .filter((p) => Number.isFinite(p.time) && Number.isFinite(p.equity))
    .sort((a, b) => a.time - b.time);

  const spanMs = points.length > 1 ? points[points.length - 1].time - points[0].time : 0;
  const sampleInterval: RiskStats["sampleInterval"] = spanMs >= 7 * DAY_MS ? "1d" : "1h";
  const stepMs = sampleInterval === "1d" ? DAY_MS : HOUR_MS;
  const periodsPerYear = (DAYS_PER_YEAR * DAY_MS) / stepMs;

  const grid = resample(points, stepMs);
  const returns: number[] = [];
  for (let i = 1; i < grid.length; i += 1) {
    if (grid[i - 1] > 0) returns.push(grid[i] / grid[i - 1] - 1);
  }

  let sharpeRatio: number | null = null;
  let sortinoRatio: number | null = null;
  let volatilityPct: number | null = null;

  if (returns.length >= MIN_RETURNS) {
    const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
    const variance =
      returns.reduce((a, r) => a + (r - mean) ** 2, 0) / (returns.length - 1);
    const sd = Math.sqrt(variance);
    const downside = Math.sqrt(
      returns.reduce((a, r) => a + Math.min(r, 0) ** 2, 0) / returns.length,
    );
    const annualise = Math.sqrt(periodsPerYear);
    if (sd > 1e-12) {
      sharpeRatio = (mean / sd) * annualise;
      volatilityPct = sd * annualise * 100;
    } else {
      volatilityPct = 0;
    }
    if (downside > 1e-12) sortinoRatio = (mean / downside) * annualise;
  }

  const dd = drawdowns(points.map((p) => p.equity));

  const lastBenchmark = [...curve].reverse().find((p) => p.benchmark != null)?.benchmark;
  const benchmarkReturnPct =
    lastBenchmark != null && startingCash > 0
      ? (lastBenchmark / startingCash - 1) * 100
      : null;

  return {
    sharpeRatio,
    sortinoRatio,
    volatilityPct,
    maxDrawdownPct: dd.max,
    currentDrawdownPct: dd.current,
    benchmarkSymbol,
    benchmarkReturnPct,
    sampleInterval,
  };
}
