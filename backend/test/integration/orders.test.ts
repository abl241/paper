import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import type { ApiErrorBody, ApiResponse, LimitOrder, PlaceLimitOrderResult } from "@paper/shared";
import { pool } from "../../src/config/database.js";
import { findOrdersByPortfolioId } from "../../src/models/order.model.js";
import { findPortfolioById } from "../../src/models/portfolio.model.js";
import { findPositionsByPortfolioId } from "../../src/models/position.model.js";
import { portfolioService } from "../../src/services/portfolio/portfolio.service.js";
import { tradingService } from "../../src/services/trading/trading.service.js";
import { AppError } from "../../src/types/api.js";
import { useTestDatabase } from "../helpers/db.js";
import { installFakeExchange, type FakeExchange } from "../helpers/fakeExchange.js";
import { createAccount, type TestAccount } from "../helpers/fixtures.js";
import { useTestServer } from "../helpers/http.js";

useTestDatabase();
const api = useTestServer();

const SYMBOL = "BTC-USD";

function rejectsWith(code: string) {
  return (error: unknown) => error instanceof AppError && error.code === code;
}

describe("limit orders", () => {
  let exchange: FakeExchange;
  let account: TestAccount;

  beforeEach(async () => {
    exchange = installFakeExchange("gemini");
    exchange.setTicker(SYMBOL, { bid: 9_990, ask: 10_000 });
    account = await createAccount();
  });

  async function cash(): Promise<number> {
    return (await findPortfolioById(account.portfolioId))!.cashBalance;
  }

  const place = (input: { side: "buy" | "sell"; quantity: number; limitPrice: number }) =>
    tradingService.placeLimitOrder(account.userId, account.portfolioId, {
      symbol: SYMBOL,
      ...input,
    });

  it("a buy below the ask rests without touching cash, then fills at its limit once crossed", async () => {
    const { order, execution } = await place({ side: "buy", quantity: 2, limitPrice: 9_500 });
    assert.equal(execution, null);
    assert.equal(order.status, "open");
    assert.equal(await cash(), 100_000);

    // Not crossed yet: nothing happens.
    assert.deepEqual(await tradingService.matchOpenOrders(), { checked: 1, filled: 0, rejected: 0 });

    // The ask gaps through the limit; a resting order fills at its own price.
    exchange.setTicker(SYMBOL, { bid: 9_380, ask: 9_400 });
    assert.deepEqual(await tradingService.matchOpenOrders(), { checked: 1, filled: 1, rejected: 0 });

    const [filled] = await findOrdersByPortfolioId(account.portfolioId);
    assert.equal(filled.status, "filled");
    assert.equal(filled.fillPrice, 9_500);
    assert.ok(filled.tradeId);
    assert.ok(filled.closedAt);
    assert.equal(await cash(), 81_000);
    const [position] = await findPositionsByPortfolioId(account.portfolioId);
    assert.equal(position.quantity, 2);
    assert.equal(position.averageCost, 9_500);
  });

  it("a marketable limit fills on arrival at the quote, like a taker", async () => {
    const { order, execution } = await place({ side: "buy", quantity: 1, limitPrice: 10_500 });
    assert.equal(order.status, "filled");
    assert.equal(order.fillPrice, 10_000);
    assert.equal(execution?.trade.executionPrice, 10_000);
    assert.equal(execution?.trade.id, order.tradeId);
    assert.equal(await cash(), 90_000);
  });

  it("a sell limit rests above the bid and fills with realised PnL", async () => {
    await tradingService.executeBuy(account.userId, account.portfolioId, {
      symbol: SYMBOL,
      quantity: 1,
    });
    await place({ side: "sell", quantity: 1, limitPrice: 11_000 });
    exchange.setTicker(SYMBOL, { bid: 11_050, ask: 11_060 });
    await tradingService.matchOpenOrders();

    const [order] = await findOrdersByPortfolioId(account.portfolioId);
    assert.equal(order.status, "filled");
    assert.deepEqual(await findPositionsByPortfolioId(account.portfolioId), []);
    assert.equal(await cash(), 101_000);
  });

  it("open buys commit cash: a second buy beyond what is left is refused", async () => {
    await place({ side: "buy", quantity: 6, limitPrice: 9_000 }); // 54k committed
    await assert.rejects(
      place({ side: "buy", quantity: 6, limitPrice: 9_000 }),
      rejectsWith("INSUFFICIENT_FUNDS"),
    );
    await place({ side: "buy", quantity: 5, limitPrice: 9_000 }); // 45k fits in 46k
  });

  it("open sells commit the position", async () => {
    await tradingService.executeBuy(account.userId, account.portfolioId, {
      symbol: SYMBOL,
      quantity: 1,
    });
    await place({ side: "sell", quantity: 0.6, limitPrice: 12_000 });
    await assert.rejects(
      place({ side: "sell", quantity: 0.6, limitPrice: 12_000 }),
      rejectsWith("INSUFFICIENT_POSITION"),
    );
  });

  it("a crossed order whose cash is gone by then is rejected, not filled", async () => {
    await place({ side: "buy", quantity: 5, limitPrice: 9_000 });
    // Market buys do not see limit commitments; spend the cash.
    await tradingService.executeBuy(account.userId, account.portfolioId, {
      symbol: SYMBOL,
      quantity: 9,
    });
    exchange.setTicker(SYMBOL, { bid: 8_900, ask: 8_950 });
    assert.deepEqual(await tradingService.matchOpenOrders(), { checked: 1, filled: 0, rejected: 1 });

    const [order] = await findOrdersByPortfolioId(account.portfolioId);
    assert.equal(order.status, "rejected");
    assert.match(order.rejectReason ?? "", /Insufficient cash/);
    assert.equal(await cash(), 10_000);
  });

  it("concurrent matchers fill an order exactly once", async () => {
    await place({ side: "buy", quantity: 1, limitPrice: 9_500 });
    exchange.setTicker(SYMBOL, { bid: 9_400, ask: 9_450 });

    const results = await Promise.all([
      tradingService.matchOpenOrders(),
      tradingService.matchOpenOrders(),
      tradingService.matchOpenOrders(),
    ]);
    assert.equal(results.reduce((sum, r) => sum + r.filled, 0), 1);
    const trades = await pool.query("SELECT 1 FROM trades WHERE portfolio_id = $1", [
      account.portfolioId,
    ]);
    assert.equal(trades.rowCount, 1);
    assert.equal(await cash(), 90_500);
  });

  it("cancel closes an open order once; it cannot fill afterwards", async () => {
    const { order } = await place({ side: "buy", quantity: 1, limitPrice: 9_500 });
    const cancelled = await tradingService.cancelOrder(account.userId, account.portfolioId, order.id);
    assert.equal(cancelled.status, "cancelled");

    await assert.rejects(
      tradingService.cancelOrder(account.userId, account.portfolioId, order.id),
      rejectsWith("ORDER_NOT_OPEN"),
    );
    exchange.setTicker(SYMBOL, { bid: 9_000, ask: 9_010 });
    assert.equal((await tradingService.matchOpenOrders()).checked, 0);
    assert.equal(await cash(), 100_000);
  });

  it("another user's order cannot be cancelled", async () => {
    const { order } = await place({ side: "buy", quantity: 1, limitPrice: 9_500 });
    const other = await createAccount();
    await assert.rejects(
      tradingService.cancelOrder(other.userId, other.portfolioId, order.id),
      rejectsWith("ORDER_NOT_FOUND"),
    );
    await assert.rejects(
      tradingService.cancelOrder(other.userId, account.portfolioId, order.id),
      rejectsWith("PORTFOLIO_NOT_FOUND"),
    );
  });

  it("resetting the portfolio clears its orders", async () => {
    await place({ side: "buy", quantity: 1, limitPrice: 9_500 });
    await portfolioService.resetPortfolio(account.userId, account.portfolioId);
    assert.deepEqual(await findOrdersByPortfolioId(account.portfolioId), []);
  });

  describe("order book slippage", () => {
    beforeEach(async () => {
      exchange.setOrderBook(SYMBOL, {
        bids: [
          [9_980, 1],
          [9_990, 1],
          [9_950, 5],
        ],
        asks: [
          [10_050, 5],
          [10_000, 1],
          [10_010, 1],
        ],
      });
      await portfolioService.updatePortfolio(account.userId, account.portfolioId, {
        slippageModel: "book",
      });
    });

    it("market buys walk the asks and pay the volume-weighted price", async () => {
      const result = await tradingService.executeBuy(account.userId, account.portfolioId, {
        symbol: SYMBOL,
        quantity: 3,
      });
      // 1 @ 10000 + 1 @ 10010 + 1 @ 10050
      assert.equal(result.trade.executionPrice, 10_020);
      assert.equal(result.fill?.referencePrice, 10_000);
      assert.equal(result.fill?.worstPrice, 10_050);
      assert.equal(result.fill?.levelsConsumed, 3);
      assert.equal(result.fill?.slippageBps, 20);
      assert.equal(await cash(), 100_000 - 30_060);
    });

    it("market sells walk the bids", async () => {
      await tradingService.executeBuyAtPrice(account.userId, account.portfolioId, {
        symbol: SYMBOL,
        quantity: 2,
        price: 9_000,
      });
      const result = await tradingService.executeSell(account.userId, account.portfolioId, {
        symbol: SYMBOL,
        quantity: 2,
      });
      assert.equal(result.trade.executionPrice, 9_985);
    });

    it("orders larger than the fetched depth are refused", async () => {
      await assert.rejects(
        tradingService.executeBuy(account.userId, account.portfolioId, {
          symbol: SYMBOL,
          quantity: 8,
        }),
        rejectsWith("INSUFFICIENT_LIQUIDITY"),
      );
      assert.equal(await cash(), 100_000);
    });

    it("a marketable limit only takes levels inside its limit, or rests", async () => {
      const inside = await place({ side: "buy", quantity: 2, limitPrice: 10_010 });
      assert.equal(inside.order.status, "filled");
      assert.equal(inside.execution?.trade.executionPrice, 10_005);
      assert.equal(inside.execution?.fill?.levelsConsumed, 2);

      // Only 2 units sit at or below 10010: a 3-unit order rests instead of partially filling.
      const rests = await place({ side: "buy", quantity: 3, limitPrice: 10_010 });
      assert.equal(rests.order.status, "open");
      assert.equal(rests.execution, null);
    });
  });
});

describe("orders over HTTP", () => {
  let account: TestAccount;

  beforeEach(async () => {
    const exchange = installFakeExchange("gemini");
    exchange.setTicker(SYMBOL, { bid: 100, ask: 101 });
    account = await createAccount();
  });

  it("place, list and cancel a limit order", async () => {
    const placed = await api.request<ApiResponse<PlaceLimitOrderResult>>(
      "POST",
      `/portfolios/${account.portfolioId}/orders`,
      { body: { symbol: SYMBOL, side: "buy", quantity: 2, limitPrice: 90 }, token: account.token },
    );
    assert.equal(placed.status, 201);
    assert.equal(placed.body.data.order.status, "open");
    assert.equal(placed.body.data.order.limitPrice, 90);
    assert.equal(typeof placed.body.data.order.createdAt, "string");

    const open = await api.request<ApiResponse<LimitOrder[]>>(
      "GET",
      `/portfolios/${account.portfolioId}/orders?status=open`,
      { token: account.token },
    );
    assert.equal(open.status, 200);
    assert.deepEqual(open.body.data.map((o) => o.id), [placed.body.data.order.id]);

    const cancelled = await api.request<ApiResponse<LimitOrder>>(
      "POST",
      `/portfolios/${account.portfolioId}/orders/${placed.body.data.order.id}/cancel`,
      { token: account.token },
    );
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.data.status, "cancelled");
  });

  it("validates the order body", async () => {
    const res = await api.request<ApiErrorBody>(
      "POST",
      `/portfolios/${account.portfolioId}/orders`,
      { body: { symbol: SYMBOL, side: "hold", quantity: 1, limitPrice: -5 }, token: account.token },
    );
    assert.equal(res.status, 400);
    const paths = (res.body.error.issues ?? []).map((issue) => issue.path).sort();
    assert.deepEqual(paths, ["limitPrice", "side"]);
  });

  it("cancelling an unknown or malformed order id is a 404", async () => {
    for (const id of ["not-a-uuid", "00000000-0000-4000-8000-000000000000"]) {
      const res = await api.request<ApiErrorBody>(
        "POST",
        `/portfolios/${account.portfolioId}/orders/${id}/cancel`,
        { token: account.token },
      );
      assert.equal(res.status, 404);
    }
  });

  it("the slippage model is a portfolio setting", async () => {
    const res = await api.request<ApiResponse<{ slippageModel: string }>>(
      "PATCH",
      `/portfolios/${account.portfolioId}`,
      { body: { slippageModel: "book" }, token: account.token },
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.data.slippageModel, "book");
  });
});
