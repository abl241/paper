import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildRoundTrips,
  closedTripStats,
  computeRiskStats,
} from "../../src/services/portfolio/analytics.js";
import type { EquityPoint, Trade } from "../../src/types/portfolio.js";

const T0 = Date.parse("2026-01-01T00:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let seq = 0;
function fill(
  side: "buy" | "sell",
  symbol: string,
  quantity: number,
  price: number,
  atMs: number,
  realizedPnL: number | null = null,
  strategyRunId: string | null = null,
): Trade {
  seq += 1;
  return {
    id: `t${seq}`,
    portfolioId: "p",
    symbol,
    side,
    quantity,
    executionPrice: price,
    realizedPnL,
    executedAt: new Date(atMs),
    strategyRunId,
  };
}

describe("buildRoundTrips", () => {
  it("keeps partial sells inside one round trip and closes it when flat", () => {
    const trips = buildRoundTrips([
      fill("buy", "ETH-USD", 2, 100, T0),
      fill("buy", "ETH-USD", 2, 200, T0 + HOUR), // avg cost 150
      fill("sell", "ETH-USD", 1, 300, T0 + 2 * HOUR, 150),
      fill("sell", "ETH-USD", 3, 100, T0 + 4 * HOUR, -150),
    ]);

    assert.equal(trips.length, 1);
    const [trip] = trips;
    assert.equal(trip.status, "closed");
    assert.equal(trip.quantityBought, 4);
    assert.equal(trip.quantitySold, 4);
    assert.equal(trip.avgEntryPrice, 150);
    assert.equal(trip.avgExitPrice, 150);
    assert.equal(trip.realizedPnL, 0);
    assert.equal(trip.returnPct, 0);
    assert.equal(trip.holdingSeconds, 4 * 3600);
    assert.equal(trip.fillCount, 4);
    assert.equal(trip.source, "manual");
  });

  it("starts a new round trip after the position goes flat", () => {
    const trips = buildRoundTrips([
      fill("buy", "BTC-USD", 1, 100, T0),
      fill("sell", "BTC-USD", 1, 110, T0 + HOUR, 10),
      fill("buy", "BTC-USD", 1, 120, T0 + 2 * HOUR),
    ]);

    assert.equal(trips.length, 2);
    // Newest first.
    assert.equal(trips[0].status, "open");
    assert.equal(trips[0].quantityOpen, 1);
    assert.equal(trips[0].avgExitPrice, null);
    assert.equal(trips[1].status, "closed");
    assert.equal(trips[1].returnPct, 10);
  });

  it("tracks symbols separately and labels strategy and mixed sources", () => {
    const names = new Map([["run1", "SMA Crossover"]]);
    const trips = buildRoundTrips(
      [
        fill("buy", "SOL-USD", 1, 10, T0, null, "run1"),
        fill("buy", "LINK-USD", 1, 5, T0 + HOUR),
        fill("sell", "SOL-USD", 1, 12, T0 + 2 * HOUR, 2, "run1"),
        fill("buy", "LINK-USD", 1, 7, T0 + 3 * HOUR, null, "run1"),
      ],
      names,
    );

    const sol = trips.find((t) => t.symbol === "SOL-USD")!;
    const link = trips.find((t) => t.symbol === "LINK-USD")!;
    assert.equal(sol.source, "strategy");
    assert.deepEqual(sol.strategyNames, ["SMA Crossover"]);
    assert.equal(link.source, "mixed");
    assert.equal(link.status, "open");
  });

  it("ignores a sell with no open position", () => {
    const trips = buildRoundTrips([fill("sell", "BTC-USD", 1, 100, T0, 5)]);
    assert.equal(trips.length, 0);
  });
});

describe("closedTripStats", () => {
  it("counts round trips, not fills", () => {
    const trips = buildRoundTrips([
      fill("buy", "A", 2, 10, T0),
      fill("sell", "A", 1, 15, T0 + HOUR, 5),
      fill("sell", "A", 1, 15, T0 + 2 * HOUR, 5), // one win of 10
      fill("buy", "B", 1, 10, T0),
      fill("sell", "B", 1, 6, T0 + 3 * HOUR, -4), // one loss of 4
      fill("buy", "C", 1, 10, T0 + 4 * HOUR), // open, ignored
    ]);
    const stats = closedTripStats(trips);

    assert.equal(stats.closedCount, 2);
    assert.equal(stats.winRate, 0.5);
    assert.equal(stats.avgWin, 10);
    assert.equal(stats.avgLoss, -4);
    assert.equal(stats.profitFactor, 2.5);
    assert.equal(stats.expectancy, 3);
    assert.equal(stats.bestTrade, 10);
    assert.equal(stats.worstTrade, -4);
  });

  it("returns nulls with no closed round trips", () => {
    const stats = closedTripStats([]);
    assert.equal(stats.winRate, null);
    assert.equal(stats.profitFactor, null);
    assert.equal(stats.expectancy, null);
  });
});

function curve(values: number[], stepMs: number, benchmark?: number[]): EquityPoint[] {
  return values.map((equity, i) => ({
    t: new Date(T0 + i * stepMs).toISOString(),
    equity,
    kind: "marked",
    ...(benchmark ? { benchmark: benchmark[i] } : {}),
  }));
}

describe("computeRiskStats", () => {
  it("measures max and current drawdown from the peak", () => {
    const risk = computeRiskStats(curve([100, 120, 90, 110, 108], HOUR), 100, "BTC-USD");
    assert.equal(risk.maxDrawdownPct, -25);
    assert.ok(Math.abs(risk.currentDrawdownPct - (108 / 120 - 1) * 100) < 1e-9);
  });

  it("annualises Sharpe from daily samples once there is a week of history", () => {
    const values = [100, 101, 100.5, 102, 101.5, 103, 102.5, 104, 103.5, 105];
    const risk = computeRiskStats(curve(values, DAY), 100, "BTC-USD");
    assert.equal(risk.sampleInterval, "1d");
    assert.ok(risk.sharpeRatio != null && risk.sharpeRatio > 0);
    assert.ok(risk.sortinoRatio != null && risk.sortinoRatio > risk.sharpeRatio);
    assert.ok(risk.volatilityPct != null && risk.volatilityPct > 0);
  });

  it("leaves ratios null when there are too few samples", () => {
    const risk = computeRiskStats(curve([100, 101, 102], HOUR), 100, "BTC-USD");
    assert.equal(risk.sharpeRatio, null);
    assert.equal(risk.volatilityPct, null);
  });

  it("reports the benchmark return from the last benchmark value", () => {
    const risk = computeRiskStats(
      curve([100, 100, 100], HOUR, [100, 95, 90]),
      100,
      "BTC-USD",
    );
    assert.ok(Math.abs(risk.benchmarkReturnPct! + 10) < 1e-9);
  });
});
