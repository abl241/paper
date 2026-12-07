import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { runBacktest, sharpeRatio } from "../../src/services/research/backtest.engine.js";
import {
  compileStrategy,
  type SandboxedStrategy,
  type StrategyBar,
} from "../../src/services/strategy/runtime.js";
import {
  LIMIT_DIP_SOURCE,
  RSI_MEAN_REVERSION_SOURCE,
  SMA_CROSS_SOURCE,
} from "../../src/services/strategy/strategyApi.js";

/** Deterministic oscillating series: slow wave plus a faster ripple. */
function waveBars(count: number): StrategyBar[] {
  const bars: StrategyBar[] = [];
  let previousClose = 100;
  for (let i = 0; i < count; i += 1) {
    const open = previousClose;
    const close = 100 + Math.sin(i / 6) * 12 + Math.sin(i / 2.3) * 3;
    bars.push({
      time: 1_700_000_000 + i * 3600,
      open,
      high: Math.max(open, close) + 1,
      low: Math.min(open, close) - 1,
      close,
      volume: 10,
    });
    previousClose = close;
  }
  return bars;
}

const compiled: SandboxedStrategy[] = [];
// Node 22+ aborts at exit if an isolate is still alive.
after(() => compiled.forEach((strategy) => strategy.dispose()));

function compile(source: string) {
  const result = compileStrategy(source);
  assert.ok(result.ok, "template should compile");
  compiled.push(result.strategy);
  return result.strategy;
}

function assertClose(actual: number, expected: number, message?: string): void {
  const tolerance = Math.max(1e-9, Math.abs(expected) * 1e-9);
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${message ?? "value"}: expected ${expected}, got ${actual}`,
  );
}

// Golden values recorded from the current engine. A change here means backtest results changed.
describe("runBacktest (characterisation)", () => {
  const bars = waveBars(200);

  it("SMA crossover template on the wave series", () => {
    const result = runBacktest({
      strategy: compile(SMA_CROSS_SOURCE),
      params: { fastPeriod: 5, slowPeriod: 15 },
      bars,
      symbol: "BTC-USD",
      startingCapital: 10_000,
      feeBps: 10,
    });

    assert.equal(result.stats.tradeCount, 11);
    assert.equal(result.stats.winRate, 80);
    assertClose(result.stats.endingEquity, 11078.364111767627, "endingEquity");
    assertClose(result.stats.totalReturnPct, 10.783641117676272, "totalReturnPct");
    assertClose(result.stats.maxDrawdownPct, 3.2810922421003275, "maxDrawdownPct");
    assert.equal(result.equityCurve.length, 200);

    const [firstBuy, firstSell] = result.trades;
    assert.equal(firstBuy.side, "buy");
    assert.equal(firstBuy.time, "2023-11-15T13:13:20.000Z");
    assertClose(firstBuy.price, 108.09211492446057, "first buy price");
    assertClose(firstBuy.fee, 2.5, "first buy fee");
    assert.equal(firstSell.side, "sell");
    assertClose(firstSell.quantity, firstBuy.quantity, "round trip quantity");
  });

  it("RSI mean reversion template on the wave series", () => {
    const result = runBacktest({
      strategy: compile(RSI_MEAN_REVERSION_SOURCE),
      params: { rsiPeriod: 14, oversold: 30, overbought: 70 },
      bars,
      symbol: "BTC-USD",
      startingCapital: 10_000,
      feeBps: 10,
    });

    assert.equal(result.stats.tradeCount, 10);
    assert.equal(result.stats.winRate, 40);
    assertClose(result.stats.endingEquity, 10000.730104375813, "endingEquity");
    assertClose(result.stats.maxDrawdownPct, 3.5280561138634035, "maxDrawdownPct");
  });

  it("fills a signal at the next bar's open, never the signal bar", () => {
    const strategy = compile(`export default function strategy(ctx: StrategyContext) {
      if (ctx.bars.length === 3 && ctx.position.size === 0) ctx.buy({ quantity: 1 });
    }`);
    const result = runBacktest({
      strategy,
      params: {},
      bars,
      symbol: "BTC-USD",
      startingCapital: 10_000,
      feeBps: 0,
    });

    assert.equal(result.trades.length, 1);
    assert.equal(result.trades[0].price, bars[3].open);
    assert.equal(result.trades[0].time, new Date(bars[3].time * 1000).toISOString());
  });

  it("drops a pending order on the final bar", () => {
    const strategy = compile(`export default function strategy(ctx: StrategyContext) {
      if (ctx.bars.length === 200) ctx.buy({ quantity: 1 });
    }`);
    const result = runBacktest({
      strategy,
      params: {},
      bars,
      symbol: "BTC-USD",
      startingCapital: 10_000,
      feeBps: 0,
    });

    assert.equal(result.trades.length, 0);
    assert.ok(result.logs.includes("pending order dropped — no next bar to fill"));
  });

  it("skips buys that exceed cash", () => {
    const strategy = compile(`export default function strategy(ctx: StrategyContext) {
      if (ctx.bars.length === 2) ctx.buy({ quantity: 1000 });
    }`);
    const result = runBacktest({
      strategy,
      params: {},
      bars,
      symbol: "BTC-USD",
      startingCapital: 10_000,
      feeBps: 0,
    });

    assert.equal(result.trades.length, 0);
    assert.ok(result.logs.includes("buy skipped — insufficient cash"));
  });
});

describe("backtest metrics", () => {
  it("benchmarks against buying and holding over the same bars", () => {
    const bars = waveBars(200);
    const result = runBacktest({
      strategy: compile(SMA_CROSS_SOURCE),
      params: { fastPeriod: 5, slowPeriod: 15 },
      bars,
      symbol: "BTC-USD",
      startingCapital: 10_000,
      feeBps: 10,
    });
    const expected = ((bars[199].close - bars[0].close) / bars[0].close) * 100;
    assertClose(result.stats.buyHoldReturnPct ?? NaN, expected, "buyHoldReturnPct");
    assert.ok((result.stats.exposurePct ?? 0) > 0 && (result.stats.exposurePct ?? 0) < 100);
    assert.ok((result.stats.feesPaid ?? 0) > 0);
    // 80% win rate with positive return: profit outweighs loss.
    assert.ok((result.stats.profitFactor ?? 0) > 1);
    assert.ok((result.stats.sharpeRatio ?? 0) > 0);
  });

  it("a strategy that never trades has no exposure, fees or Sharpe", () => {
    const result = runBacktest({
      strategy: compile("export default function strategy(ctx: StrategyContext) {}"),
      params: {},
      bars: waveBars(50),
      symbol: "BTC-USD",
      startingCapital: 10_000,
      feeBps: 10,
    });
    assert.equal(result.stats.exposurePct, 0);
    assert.equal(result.stats.feesPaid, 0);
    assert.equal(result.stats.profitFactor, null);
    assert.equal(result.stats.sharpeRatio, null);
  });

  it("annualises Sharpe by bar spacing", () => {
    const equity = [100, 101, 100.5, 102, 101.5, 103];
    const hourly = sharpeRatio(equity, 3600);
    const daily = sharpeRatio(equity, 86_400);
    assert.ok(hourly !== null && daily !== null);
    assertClose(hourly / daily, Math.sqrt(24), "hourly vs daily scale");
    assert.equal(sharpeRatio([100, 100, 100], 3600), null);
  });
});

describe("limit orders in backtests", () => {
  /** Explicit OHLC bars, one hour apart. */
  function ohlc(rows: [number, number, number, number][]): StrategyBar[] {
    return rows.map(([open, high, low, close], i) => ({
      time: 1_700_000_000 + i * 3600,
      open,
      high,
      low,
      close,
      volume: 1,
    }));
  }

  const strategyBody = (body: string) =>
    compile(`export default function strategy(ctx: StrategyContext) {\n${body}\n}`);

  const run = (body: string, bars: StrategyBar[], feeBps = 0) =>
    runBacktest({
      strategy: strategyBody(body),
      params: {},
      bars,
      symbol: "BTC-USD",
      startingCapital: 10_000,
      feeBps,
    });

  it("a resting buy fills at its limit on the first later bar whose low reaches it", () => {
    const result = run(
      `if (ctx.bars.length === 1) ctx.buy({ quantity: 10, limitPrice: 95 });`,
      ohlc([
        [100, 101, 94, 100], // placed here; same-bar range must not fill it
        [100, 101, 96, 99],
        [99, 99, 94, 97],
        [97, 98, 96, 97],
      ]),
    );
    assert.equal(result.trades.length, 1);
    const [trade] = result.trades;
    assert.equal(trade.orderType, "limit");
    assert.equal(trade.price, 95);
    assert.equal(trade.quantity, 10);
    assert.equal(trade.time, new Date((1_700_000_000 + 2 * 3600) * 1000).toISOString());
    assert.equal(result.stats.endingEquity, 10_000 - 950 + 970);
  });

  it("a gap through the limit fills at the open", () => {
    const result = run(
      `if (ctx.bars.length === 1) ctx.buy({ quantity: 1, limitPrice: 95 });`,
      ohlc([
        [100, 100, 99, 100],
        [90, 92, 88, 91],
      ]),
    );
    assert.equal(result.trades[0].price, 90);
  });

  it("a take-profit sell limit closes the position", () => {
    const result = run(
      `if (ctx.bars.length === 1) ctx.buy({ quantity: 2 });
       if (ctx.position.size > 0 && ctx.openOrders.length === 0) ctx.sell({ limitPrice: 110 });`,
      ohlc([
        [100, 100, 100, 100],
        [100, 101, 99, 100], // market buy fills at this open
        [100, 105, 99, 104],
        [104, 112, 103, 111], // sell limit reached
        [111, 111, 110, 110],
      ]),
      10,
    );
    assert.deepEqual(
      result.trades.map((t) => [t.side, t.orderType, t.price]),
      [
        ["buy", "market", 100],
        ["sell", "limit", 110],
      ],
    );
    assert.equal(result.stats.winRate, 100);
    assertClose(result.stats.feesPaid!, 0.2 + 0.22, "fees on both legs");
  });

  it("orders that are never reached stay open and are reported", () => {
    const result = run(
      `if (ctx.bars.length === 1) ctx.buy({ quantity: 1, limitPrice: 50 });`,
      ohlc([
        [100, 101, 99, 100],
        [100, 101, 99, 100],
      ]),
    );
    assert.equal(result.trades.length, 0);
    assert.ok(result.logs.includes("1 limit order(s) still open at end of series"));
  });

  it("cancelOrders removes resting orders before they fill", () => {
    const result = run(
      `if (ctx.bars.length === 1) ctx.buy({ quantity: 1, limitPrice: 95 });
       if (ctx.bars.length === 2) ctx.cancelOrders();`,
      ohlc([
        [100, 101, 99, 100],
        [100, 101, 99, 100],
        [100, 100, 90, 92],
      ]),
    );
    assert.equal(result.trades.length, 0);
  });

  it("a crossed buy without the cash for it is skipped", () => {
    const result = run(
      `if (ctx.bars.length === 1) {
         ctx.buy({ quantity: 60, limitPrice: 95 });
         ctx.buy({ quantity: 60, limitPrice: 95 });
       }`,
      ohlc([
        [100, 101, 99, 100],
        [100, 100, 90, 92],
      ]),
    );
    assert.equal(result.trades.length, 1);
    assert.ok(result.logs.includes("limit buy skipped — insufficient cash"));
  });

  it("the limit dip template trades with limit orders on the wave series", () => {
    const result = runBacktest({
      strategy: compile(LIMIT_DIP_SOURCE),
      params: { period: 10, dipPct: 2, targetPct: 3 },
      bars: waveBars(200),
      symbol: "BTC-USD",
      startingCapital: 10_000,
      feeBps: 10,
    });
    assert.ok(result.trades.length >= 2);
    assert.ok(result.trades.every((t) => t.orderType === "limit"));
  });
});
