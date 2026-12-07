import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  InsufficientLiquidityError,
  limitCrossedByQuote,
  limitFillOnBar,
  walkOrderBook,
} from "../../src/services/trading/slippage.js";

describe("walkOrderBook", () => {
  const asks = [
    { price: 102, quantity: 2 },
    { price: 100, quantity: 1 },
    { price: 101, quantity: 1 },
  ];

  it("fills inside the best level at that level, no slippage", () => {
    const walk = walkOrderBook(asks, "buy", 0.5);
    assert.equal(walk.averagePrice, 100);
    assert.equal(walk.referencePrice, 100);
    assert.equal(walk.levelsConsumed, 1);
    assert.equal(walk.slippageBps, 0);
  });

  it("buys walk asks upward and pay the volume-weighted price", () => {
    const walk = walkOrderBook(asks, "buy", 3);
    // 1 @ 100 + 1 @ 101 + 1 @ 102
    assert.equal(walk.averagePrice, 101);
    assert.equal(walk.worstPrice, 102);
    assert.equal(walk.levelsConsumed, 3);
    assert.equal(walk.slippageBps, 100);
  });

  it("sells walk bids downward", () => {
    const bids = [
      { price: 98, quantity: 1 },
      { price: 99, quantity: 1 },
    ];
    const walk = walkOrderBook(bids, "sell", 2);
    assert.equal(walk.referencePrice, 99);
    assert.equal(walk.averagePrice, 98.5);
    assert.ok(Math.abs(walk.slippageBps - (0.5 / 99) * 10_000) < 1e-9);
  });

  it("ignores empty and non-positive levels", () => {
    const walk = walkOrderBook(
      [
        { price: 0, quantity: 5 },
        { price: 99, quantity: 0 },
        { price: 100, quantity: 1 },
      ],
      "buy",
      1,
    );
    assert.equal(walk.averagePrice, 100);
  });

  it("refuses to invent liquidity past the fetched depth", () => {
    assert.throws(
      () => walkOrderBook(asks, "buy", 5),
      (error: unknown) =>
        error instanceof InsufficientLiquidityError && error.available === 4,
    );
  });

  it("tolerates float dust when the book exactly covers the order", () => {
    const levels = Array.from({ length: 10 }, (_, i) => ({ price: 100 + i, quantity: 0.1 }));
    assert.equal(walkOrderBook(levels, "buy", 1).levelsConsumed, 10);
  });
});

describe("limit crossing", () => {
  it("a buy crosses when the ask reaches the limit; a sell when the bid does", () => {
    assert.equal(limitCrossedByQuote("buy", 100, { bid: 99, ask: 100 }), true);
    assert.equal(limitCrossedByQuote("buy", 100, { bid: 99, ask: 100.01 }), false);
    assert.equal(limitCrossedByQuote("sell", 100, { bid: 100, ask: 101 }), true);
    assert.equal(limitCrossedByQuote("sell", 100, { bid: 99.99, ask: 101 }), false);
  });

  it("a zero quote never crosses", () => {
    assert.equal(limitCrossedByQuote("buy", 100, { bid: 0, ask: 0 }), false);
  });

  it("bars fill at the limit when the range reaches it", () => {
    assert.equal(limitFillOnBar("buy", 95, { open: 100, high: 101, low: 94 }), 95);
    assert.equal(limitFillOnBar("sell", 105, { open: 100, high: 106, low: 99 }), 105);
  });

  it("bars that gap through the limit fill at the open", () => {
    assert.equal(limitFillOnBar("buy", 95, { open: 90, high: 92, low: 88 }), 90);
    assert.equal(limitFillOnBar("sell", 105, { open: 110, high: 111, low: 108 }), 110);
  });

  it("bars that do not reach the limit do not fill", () => {
    assert.equal(limitFillOnBar("buy", 95, { open: 100, high: 101, low: 95.01 }), null);
    assert.equal(limitFillOnBar("sell", 105, { open: 100, high: 104.99, low: 99 }), null);
  });
});
