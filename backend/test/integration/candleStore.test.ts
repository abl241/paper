import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { pool } from "../../src/config/database.js";
import { findSeries } from "../../src/models/candle.model.js";
import { candleService } from "../../src/services/market/candle.service.js";
import { researchService } from "../../src/services/research/research.service.js";
import { useTestDatabase } from "../helpers/db.js";
import {
  installFakeExchange,
  installFakeRangeExchange,
  type FakeBar,
  type FakeExchange,
  type FakeRangeExchange,
} from "../helpers/fakeExchange.js";
import { createAccount, createTestStrategy } from "../helpers/fixtures.js";

useTestDatabase();

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SYMBOL = "BTC-USD";
/** Half past the hour, so the bar that opened on the hour is still forming. */
const NOW = Math.floor(Date.now() / HOUR) * HOUR + HOUR / 2;
const FORMING_OPEN = NOW - HOUR / 2;

/** Hourly bars from `startMs`, one every hour, up to and including the forming bar. */
function hourlyBars(startMs: number, endMs = FORMING_OPEN): FakeBar[] {
  const bars: FakeBar[] = [];
  for (let t = Math.ceil(startMs / HOUR) * HOUR; t <= endMs; t += HOUR) {
    bars.push({ time: t / 1000, open: 100, close: 101 });
  }
  return bars;
}

async function rowCount(): Promise<number> {
  const { rows } = await pool.query<{ n: string }>("SELECT COUNT(*) AS n FROM candles");
  return Number(rows[0].n);
}

describe("candle store: venues with ranged fetch (Coinbase)", () => {
  let venue: FakeRangeExchange;

  beforeEach(() => {
    venue = installFakeRangeExchange("coinbase");
    venue.setBars(SYMBOL, "1h", hourlyBars(NOW - 120 * DAY));
  });

  it("serves a 90-day 1h window and stores only closed bars", async () => {
    const from = NOW - 90 * DAY;
    const candles = await candleService.getCandles("coinbase", SYMBOL, "1h", { from, now: NOW });

    const firstOpen = Math.floor(from / HOUR) * HOUR;
    assert.equal(candles.length, (FORMING_OPEN - HOUR - firstOpen) / HOUR + 1);
    assert.equal(candles[0].timestamp.getTime(), firstOpen);
    assert.equal(candles.at(-1)!.timestamp.getTime(), FORMING_OPEN - HOUR);
    assert.equal(await rowCount(), candles.length);
    assert.equal(venue.calls.getCandleRange, 1);
  });

  it("a second identical read makes no exchange calls", async () => {
    const from = NOW - 30 * DAY;
    const first = await candleService.getCandles("coinbase", SYMBOL, "1h", { from, now: NOW });
    const calls = venue.calls.getCandleRange;
    const second = await candleService.getCandles("coinbase", SYMBOL, "1h", { from, now: NOW });

    assert.equal(venue.calls.getCandleRange, calls);
    assert.deepEqual(second, first);
  });

  it("later reads fetch only the bars that closed since, and older asks only the older gap", async () => {
    const from = NOW - 10 * DAY;
    await candleService.getCandles("coinbase", SYMBOL, "1h", { from, now: NOW });
    venue.ranges.length = 0;

    await candleService.getCandles("coinbase", SYMBOL, "1h", { from, now: NOW + 3 * HOUR });
    assert.deepEqual(venue.ranges, [{ from: FORMING_OPEN, to: FORMING_OPEN + 2 * HOUR }]);

    venue.ranges.length = 0;
    const older = NOW - 20 * DAY;
    await candleService.getCandles("coinbase", SYMBOL, "1h", { from: older, now: NOW + 3 * HOUR });
    const heldFrom = Math.floor(from / HOUR) * HOUR;
    assert.deepEqual(venue.ranges, [
      { from: Math.floor(older / HOUR) * HOUR, to: heldFrom - HOUR },
    ]);
  });

  it("concurrent reads of one series fetch once", async () => {
    const from = NOW - 5 * DAY;
    await Promise.all(
      Array.from({ length: 5 }, () =>
        candleService.getCandles("coinbase", SYMBOL, "1h", { from, now: NOW }),
      ),
    );
    assert.equal(venue.calls.getCandleRange, 1);
  });

  it("appends the forming bar on request without storing it", async () => {
    const candles = await candleService.getCandles("coinbase", SYMBOL, "1h", {
      from: NOW - DAY,
      now: NOW,
      includeForming: true,
    });
    assert.equal(candles.at(-1)!.timestamp.getTime(), FORMING_OPEN);
    assert.equal(await rowCount(), candles.length - 1);
  });

  it("stops asking for history older than the venue has", async () => {
    const dailyBars: FakeBar[] = [];
    for (let t = Math.floor(NOW / DAY) * DAY - 120 * DAY; t < NOW - DAY; t += DAY) {
      dailyBars.push({ time: t / 1000, open: 1, close: 1 });
    }
    venue.setBars(SYMBOL, "1d", dailyBars);
    const read = (days: number) =>
      candleService.getCandles("coinbase", SYMBOL, "1d", { from: NOW - days * DAY, now: NOW });

    await read(10);
    await read(1000); // listed 120 days ago: this returns bars, so more may exist
    const calls = venue.calls.getCandleRange;
    await read(1000);
    assert.equal(venue.calls.getCandleRange, calls, "held window is not refetched");

    await read(2000); // a whole older window comes back empty
    const series = await findSeries({ exchange: "coinbase", symbol: SYMBOL, interval: "1d" });
    assert.equal(series?.backfillComplete, true);
    await read(3000);
    assert.equal(venue.calls.getCandleRange, calls + 1);
  });
});

describe("candle store: fixed-window venues (Gemini)", () => {
  let venue: FakeExchange;

  beforeEach(() => {
    venue = installFakeExchange("gemini");
    venue.setBars(SYMBOL, "1h", hourlyBars(NOW - 30 * DAY));
  });

  it("stores only the asked-for part of the window and refetches only when a bar closes", async () => {
    const candles = await candleService.getCandles("gemini", SYMBOL, "1h", {
      from: NOW - 2 * DAY,
      now: NOW,
    });
    assert.equal(await rowCount(), candles.length);
    assert.ok(candles.length >= 47 && candles.length <= 49);

    await candleService.getCandles("gemini", SYMBOL, "1h", { from: NOW - 2 * DAY, now: NOW });
    assert.equal(venue.calls.getCandles, 1);
  });

  it("marks history it can't reach as complete instead of refetching it", async () => {
    await candleService.getCandles("gemini", SYMBOL, "1h", { from: NOW - 60 * DAY, now: NOW });
    const series = await findSeries({ exchange: "gemini", symbol: SYMBOL, interval: "1h" });
    assert.equal(series?.backfillComplete, true);
    assert.equal(series?.earliest?.getTime(), Math.ceil((NOW - 30 * DAY) / HOUR) * HOUR);

    await candleService.getCandles("gemini", SYMBOL, "1h", { from: NOW - 60 * DAY, now: NOW });
    assert.equal(venue.calls.getCandles, 1);
  });
});

describe("backtests read through the store", () => {
  it("running the same backtest twice makes no exchange calls the second time", async () => {
    const venue = installFakeRangeExchange("coinbase");
    const realNow = Date.now();
    venue.setBars(SYMBOL, "1h", hourlyBars(realNow - 100 * DAY, realNow));
    const account = await createAccount();
    const strategy = await createTestStrategy(
      account.userId,
      `export default function strategy(ctx: StrategyContext) {}`,
    );

    const input = { strategyId: strategy.id, range: "90d" as const, exchange: "coinbase" as const };
    const first = await researchService.runBacktest(account.userId, input);
    assert.equal(first.status, "completed", first.error ?? "");
    const calls = venue.calls.getCandleRange;

    const second = await researchService.runBacktest(account.userId, input);
    assert.equal(second.status, "completed");
    // A bar may close between the two runs; anything more is a refetch.
    assert.ok(venue.calls.getCandleRange - calls <= 1);
  });

  it("fills Gemini's missing history from Coinbase and says so", async () => {
    const realNow = Date.now();
    const gemini = installFakeExchange("gemini");
    gemini.setBars(SYMBOL, "1h", hourlyBars(realNow - 20 * DAY, realNow));
    const coinbase = installFakeRangeExchange("coinbase");
    coinbase.setBars(SYMBOL, "1h", hourlyBars(realNow - 100 * DAY, realNow));
    const account = await createAccount();
    const strategy = await createTestStrategy(
      account.userId,
      `export default function strategy(ctx: StrategyContext) {}`,
    );

    const result = await researchService.runBacktest(account.userId, {
      strategyId: strategy.id,
      range: "90d",
      exchange: "gemini",
    });
    assert.equal(result.status, "completed", result.error ?? "");
    assert.ok(
      result.notes.some((note) => note.includes("come from Coinbase")),
      result.notes.join("\n"),
    );
    const loaded = result.notes.find((note) => note.startsWith("Loaded "));
    assert.ok(loaded && Number(loaded.split(" ")[1]) > 85 * 24, loaded);
  });
});

describe("candle retention", () => {
  it("drops rows past the interval's window and series nobody reads", async () => {
    const venue = installFakeRangeExchange("coinbase");
    const minuteBars: FakeBar[] = [];
    for (let t = NOW - 20 * DAY; t < NOW - 60_000; t += 60 * 60_000) {
      minuteBars.push({ time: Math.floor(t / 60_000) * 60, open: 1, close: 1 });
    }
    venue.setBars(SYMBOL, "1m", minuteBars);
    venue.setBars("ETH-USD", "1h", hourlyBars(NOW - 2 * DAY));
    await candleService.getCandles("coinbase", SYMBOL, "1m", { from: NOW - 20 * DAY, now: NOW });
    await candleService.getCandles("coinbase", "ETH-USD", "1h", { from: NOW - DAY, now: NOW });
    await pool.query(
      `UPDATE candle_series SET last_requested_at = NOW() - INTERVAL '31 days' WHERE symbol = 'ETH-USD'`,
    );

    await candleService.pruneIfDue();

    const { rows } = await pool.query<{ symbol: string; oldest: Date }>(
      `SELECT symbol, MIN(open_time) AS oldest FROM candles GROUP BY symbol`,
    );
    assert.deepEqual(rows.map((r) => r.symbol), [SYMBOL]);
    assert.ok(rows[0].oldest.getTime() >= Date.now() - 14 * DAY - 60_000);
    const series = await findSeries({ exchange: "coinbase", symbol: SYMBOL, interval: "1m" });
    assert.ok(series!.earliest!.getTime() >= Date.now() - 14 * DAY - 60_000);

    // Claimed for the day: a second call is a no-op.
    await pool.query(`INSERT INTO candle_series (exchange, symbol, interval, last_requested_at)
      VALUES ('coinbase', 'SOL-USD', '1h', NOW() - INTERVAL '40 days')`);
    await candleService.pruneIfDue();
    assert.ok(await findSeries({ exchange: "coinbase", symbol: "SOL-USD", interval: "1h" }));
  });
});
