import type { PoolClient } from "pg";
import { MAX_OPEN_ORDERS } from "@paper/shared";
import { withTransaction } from "../../config/database.js";
import {
  closeOrder,
  findAllOpenOrders,
  findOrderForUpdate,
  findOrdersByPortfolioId,
  insertOrder,
  sumOpenCommitments,
} from "../../models/order.model.js";
import {
  findPortfolioForUpdate,
  updatePortfolioCash,
} from "../../models/portfolio.model.js";
import {
  deletePosition,
  findPositionForUpdate,
  upsertPosition,
} from "../../models/position.model.js";
import { insertTrade } from "../../models/trade.model.js";
import { AppError } from "../../types/api.js";
import type { LimitOrder, LimitOrderInput, OrdersQuery } from "../../types/orders.js";
import type { PortfolioRecord } from "../../types/portfolio.js";
import type {
  ExecuteOrderAtPriceInput,
  ExecuteOrderInput,
  FillDetail,
  MatchSummary,
  PlaceLimitOrderResult,
  TradeExecutionResult,
} from "../../types/trading.js";
import { roundAmount, roundUsd } from "../../utils/decimal.js";
import { normalizeSymbol } from "../../utils/symbols.js";
import { marketService } from "../market/market.service.js";
import { portfolioService } from "../portfolio/portfolio.service.js";
import {
  computeBuyFill,
  computeSellFill,
  hasSufficientCash,
  hasSufficientPosition,
} from "./portfolioMath.js";
import {
  InsufficientLiquidityError,
  limitCrossedByQuote,
  walkOrderBook,
  type BookWalk,
} from "./slippage.js";

type Side = "buy" | "sell";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Hook the background matcher installs so new resting orders wake it. */
let onOrderRested: (() => void) | null = null;
export function setOrderRestedListener(listener: (() => void) | null): void {
  onOrderRested = listener;
}

function toFillDetail(walk: BookWalk): FillDetail {
  return {
    referencePrice: walk.referencePrice,
    averagePrice: roundAmount(walk.averagePrice),
    worstPrice: walk.worstPrice,
    levelsConsumed: walk.levelsConsumed,
    slippageBps: Number(walk.slippageBps.toFixed(2)),
  };
}

export class TradingService {
  async executeBuy(
    userId: string,
    portfolioId: string,
    input: ExecuteOrderInput,
    client?: PoolClient,
  ): Promise<TradeExecutionResult> {
    return this.executeOrder(userId, portfolioId, input, "buy", undefined, client);
  }

  async executeSell(
    userId: string,
    portfolioId: string,
    input: ExecuteOrderInput,
    client?: PoolClient,
  ): Promise<TradeExecutionResult> {
    return this.executeOrder(userId, portfolioId, input, "sell", undefined, client);
  }

  async executeBuyAtPrice(
    userId: string,
    portfolioId: string,
    input: ExecuteOrderAtPriceInput,
    client?: PoolClient,
  ): Promise<TradeExecutionResult> {
    return this.executeOrder(userId, portfolioId, input, "buy", input.price, client);
  }

  async executeSellAtPrice(
    userId: string,
    portfolioId: string,
    input: ExecuteOrderAtPriceInput,
    client?: PoolClient,
  ): Promise<TradeExecutionResult> {
    return this.executeOrder(userId, portfolioId, input, "sell", input.price, client);
  }

  private async executeOrder(
    userId: string,
    portfolioId: string,
    input: ExecuteOrderInput,
    side: "buy" | "sell",
    priceOverride?: number,
    /** Join an existing transaction (nested via savepoint) instead of opening one. */
    outerClient?: PoolClient,
  ): Promise<TradeExecutionResult> {
    const symbol = this.parseSymbol(input.symbol);
    const quantity = this.parseQuantity(input.quantity);

    const portfolio = await portfolioService.requireOwnedPortfolio(
      userId,
      portfolioId,
      {},
      outerClient,
    );

    let executionPrice: number;
    let fillDetail: FillDetail | undefined;
    if (priceOverride !== undefined) {
      if (!Number.isFinite(priceOverride) || priceOverride <= 0) {
        throw new AppError(
          "Execution price must be greater than zero",
          400,
          "INVALID_PRICE",
        );
      }
      executionPrice = roundAmount(priceOverride);
    } else if (portfolio.slippageModel === "book") {
      const walk = await this.walkBook(userId, portfolio, symbol, side, quantity);
      executionPrice = roundAmount(walk.averagePrice);
      fillDetail = toFillDetail(walk);
    } else {
      const exchange = await portfolioService.resolveExchange(userId, portfolio);
      const ticker = await marketService.getTicker(symbol, exchange);
      executionPrice =
        side === "buy"
          ? roundAmount(ticker.ask || ticker.last)
          : roundAmount(ticker.bid || ticker.last);
    }

    const result = await this.fillLocked(
      portfolioId,
      side,
      {
        symbol,
        quantity,
        executionPrice,
        strategyRunId: input.strategyRunId ?? null,
        executedAt: input.executedAt,
      },
      outerClient,
    );
    return fillDetail ? { ...result, fill: fillDetail } : result;
  }

  /**
   * The one fill path every order takes: lock the portfolio row, then the position row,
   * check cash or size, and write position, cash and trade in one transaction.
   */
  private async fillLocked(
    portfolioId: string,
    side: Side,
    input: {
      symbol: string;
      quantity: number;
      executionPrice: number;
      strategyRunId: string | null;
      executedAt?: Date;
    },
    outerClient?: PoolClient,
  ): Promise<TradeExecutionResult> {
    const { symbol, quantity, executionPrice } = input;
    return withTransaction(async (client) => {
      const locked = await findPortfolioForUpdate(client, portfolioId);
      if (!locked) {
        throw new AppError("Portfolio not found", 404, "PORTFOLIO_NOT_FOUND");
      }
      if (locked.archivedAt) {
        throw new AppError("Portfolio is archived", 400, "PORTFOLIO_ARCHIVED");
      }

      const fill = {
        portfolioId,
        symbol,
        quantity,
        executionPrice,
        cashBalance: locked.cashBalance,
        strategyRunId: input.strategyRunId,
        executedAt: input.executedAt,
      };
      return side === "buy"
        ? this.processBuy(client, fill)
        : this.processSell(client, fill);
    }, outerClient);
  }

  private async processBuy(
    client: PoolClient,
    input: {
      portfolioId: string;
      symbol: string;
      quantity: number;
      executionPrice: number;
      cashBalance: number;
      strategyRunId?: string | null;
      executedAt?: Date;
    },
  ): Promise<TradeExecutionResult> {
    const totalCost = roundUsd(input.quantity * input.executionPrice);

    if (!hasSufficientCash(input.cashBalance, totalCost)) {
      throw new AppError("Insufficient cash balance", 400, "INSUFFICIENT_FUNDS");
    }

    const existingPosition = await findPositionForUpdate(
      client,
      input.portfolioId,
      input.symbol,
    );

    const fill = computeBuyFill({
      cashBalance: input.cashBalance,
      quantity: input.quantity,
      executionPrice: input.executionPrice,
      existingPosition: existingPosition
        ? {
            quantity: existingPosition.quantity,
            averageCost: existingPosition.averageCost,
          }
        : null,
    });

    await upsertPosition(client, {
      portfolioId: input.portfolioId,
      symbol: input.symbol,
      quantity: fill.quantity,
      averageCost: fill.averageCost,
    });

    const updated = await updatePortfolioCash(
      client,
      input.portfolioId,
      fill.cashBalance,
    );

    const trade = await insertTrade(client, {
      portfolioId: input.portfolioId,
      symbol: input.symbol,
      side: "buy",
      quantity: input.quantity,
      executionPrice: input.executionPrice,
      realizedPnL: null,
      strategyRunId: input.strategyRunId ?? null,
      executedAt: input.executedAt,
    });

    return { trade, cashBalance: updated.cashBalance };
  }

  private async processSell(
    client: PoolClient,
    input: {
      portfolioId: string;
      symbol: string;
      quantity: number;
      executionPrice: number;
      cashBalance: number;
      strategyRunId?: string | null;
      executedAt?: Date;
    },
  ): Promise<TradeExecutionResult> {
    const position = await findPositionForUpdate(
      client,
      input.portfolioId,
      input.symbol,
    );

    if (!hasSufficientPosition(position, input.quantity)) {
      throw new AppError(
        "Insufficient position quantity",
        400,
        "INSUFFICIENT_POSITION",
      );
    }

    const fill = computeSellFill({
      cashBalance: input.cashBalance,
      quantity: input.quantity,
      executionPrice: input.executionPrice,
      position: {
        quantity: position.quantity,
        averageCost: position.averageCost,
      },
    });

    if (fill.shouldDeletePosition) {
      await deletePosition(client, input.portfolioId, input.symbol);
    } else {
      await upsertPosition(client, {
        portfolioId: input.portfolioId,
        symbol: input.symbol,
        quantity: fill.remainingQuantity,
        averageCost: position.averageCost,
      });
    }

    const updated = await updatePortfolioCash(
      client,
      input.portfolioId,
      fill.cashBalance,
    );

    const trade = await insertTrade(client, {
      portfolioId: input.portfolioId,
      symbol: input.symbol,
      side: "sell",
      quantity: input.quantity,
      executionPrice: input.executionPrice,
      realizedPnL: fill.realizedPnL,
      strategyRunId: input.strategyRunId ?? null,
      executedAt: input.executedAt,
    });

    return { trade, cashBalance: updated.cashBalance };
  }

  // --- Order book --------------------------------------------------------

  private async walkBook(
    userId: string,
    portfolio: PortfolioRecord,
    symbol: string,
    side: Side,
    quantity: number,
    limitPrice?: number,
  ): Promise<BookWalk> {
    const exchange = await portfolioService.resolveExchange(userId, portfolio);
    const book = await marketService.getOrderBook(symbol, exchange);
    let levels = side === "buy" ? book.asks : book.bids;
    if (limitPrice !== undefined) {
      levels = levels.filter((level) =>
        side === "buy" ? level.price <= limitPrice : level.price >= limitPrice,
      );
    }
    if (levels.length === 0 && limitPrice === undefined) {
      throw new AppError(
        `No ${side === "buy" ? "asks" : "bids"} in the ${symbol} order book`,
        503,
        "ORDER_BOOK_EMPTY",
      );
    }
    try {
      return walkOrderBook(levels, side, quantity);
    } catch (error) {
      if (error instanceof InsufficientLiquidityError) {
        throw new AppError(error.message, 400, "INSUFFICIENT_LIQUIDITY");
      }
      throw error;
    }
  }

  // --- Limit orders ------------------------------------------------------

  /**
   * Place a limit order. One that is marketable on arrival fills at once as a taker (at
   * the quote, or the book's average within the limit when the portfolio walks depth);
   * otherwise it rests until the matcher sees the quote cross it.
   */
  async placeLimitOrder(
    userId: string,
    portfolioId: string,
    input: LimitOrderInput & { strategyRunId?: string },
    outerClient?: PoolClient,
  ): Promise<PlaceLimitOrderResult> {
    const symbol = this.parseSymbol(input.symbol);
    const quantity = this.parseQuantity(input.quantity);
    const limitPrice = this.parseLimitPrice(input.limitPrice);
    const side = input.side;

    const portfolio = await portfolioService.requireOwnedPortfolio(
      userId,
      portfolioId,
      {},
      outerClient,
    );
    const exchange = await portfolioService.resolveExchange(userId, portfolio);
    const ticker = await marketService.getTicker(symbol, exchange);

    let takerPrice: number | null = null;
    let fillDetail: FillDetail | undefined;
    if (limitCrossedByQuote(side, limitPrice, ticker)) {
      if (portfolio.slippageModel === "book") {
        try {
          const walk = await this.walkBook(
            userId,
            portfolio,
            symbol,
            side,
            quantity,
            limitPrice,
          );
          takerPrice = roundAmount(walk.averagePrice);
          fillDetail = toFillDetail(walk);
        } catch (error) {
          // Not enough depth inside the limit: the whole order rests (no partial fills).
          if (!(error instanceof AppError) || error.code !== "INSUFFICIENT_LIQUIDITY") {
            throw error;
          }
        }
      } else {
        takerPrice = roundAmount(side === "buy" ? ticker.ask : ticker.bid);
      }
    }

    const strategyRunId = input.strategyRunId ?? null;
    const result = await withTransaction(async (client) => {
      if (takerPrice !== null) {
        const order = await insertOrder(client, {
          portfolioId,
          symbol,
          side,
          quantity,
          limitPrice,
          strategyRunId,
        });
        const execution = await this.fillLocked(
          portfolioId,
          side,
          { symbol, quantity, executionPrice: takerPrice, strategyRunId },
          client,
        );
        const filled = await closeOrder(client, order.id, {
          status: "filled",
          fillPrice: takerPrice,
          tradeId: execution.trade.id,
        });
        return {
          order: filled,
          execution: fillDetail ? { ...execution, fill: fillDetail } : execution,
        };
      }

      const locked = await findPortfolioForUpdate(client, portfolioId);
      if (!locked) {
        throw new AppError("Portfolio not found", 404, "PORTFOLIO_NOT_FOUND");
      }
      if (locked.archivedAt) {
        throw new AppError("Portfolio is archived", 400, "PORTFOLIO_ARCHIVED");
      }
      const committed = await sumOpenCommitments(client, portfolioId, symbol);
      if (committed.openCount >= MAX_OPEN_ORDERS) {
        throw new AppError(
          `At most ${MAX_OPEN_ORDERS} open orders per portfolio`,
          400,
          "TOO_MANY_ORDERS",
        );
      }
      if (side === "buy") {
        const free = locked.cashBalance - committed.buyNotional;
        if (!hasSufficientCash(free, roundUsd(quantity * limitPrice))) {
          throw new AppError(
            "Insufficient cash balance after open buy orders",
            400,
            "INSUFFICIENT_FUNDS",
          );
        }
      } else {
        const position = await findPositionForUpdate(client, portfolioId, symbol);
        const free = (position?.quantity ?? 0) - committed.sellQuantity;
        if (roundAmount(free) < quantity) {
          throw new AppError(
            "Insufficient position quantity after open sell orders",
            400,
            "INSUFFICIENT_POSITION",
          );
        }
      }
      const order = await insertOrder(client, {
        portfolioId,
        symbol,
        side,
        quantity,
        limitPrice,
        strategyRunId,
      });
      return { order, execution: null };
    }, outerClient);

    if (result.execution === null) onOrderRested?.();
    return result;
  }

  async cancelOrder(
    userId: string,
    portfolioId: string,
    orderId: string,
  ): Promise<LimitOrder> {
    await portfolioService.requireOwnedPortfolio(userId, portfolioId, {
      allowArchived: true,
    });
    if (!UUID_PATTERN.test(orderId)) {
      throw new AppError("Order not found", 404, "ORDER_NOT_FOUND");
    }
    return withTransaction(async (client) => {
      const order = await findOrderForUpdate(client, orderId);
      if (!order || order.portfolioId !== portfolioId) {
        throw new AppError("Order not found", 404, "ORDER_NOT_FOUND");
      }
      if (order.status !== "open") {
        throw new AppError(`Order is already ${order.status}`, 409, "ORDER_NOT_OPEN");
      }
      return closeOrder(client, order.id, { status: "cancelled" });
    });
  }

  /** Orders for a portfolio, newest first. Matches this portfolio's open orders first. */
  async listOrders(
    userId: string,
    portfolioId: string,
    query: OrdersQuery = {},
  ): Promise<LimitOrder[]> {
    await portfolioService.requireOwnedPortfolio(userId, portfolioId, {
      allowArchived: true,
    });
    await this.matchOpenOrders({ portfolioId });
    return findOrdersByPortfolioId(portfolioId, query);
  }

  /**
   * Check every open order (or one portfolio's) against the live quote and fill those it
   * crosses, at their limit price. One ticker read per venue and symbol. A crossed order
   * that can no longer fill (cash or position spent since it was placed) is rejected.
   */
  async matchOpenOrders(scope: { portfolioId?: string } = {}): Promise<MatchSummary> {
    const open = (await findAllOpenOrders()).filter(
      (row) => !scope.portfolioId || row.order.portfolioId === scope.portfolioId,
    );
    const summary: MatchSummary = { checked: open.length, filled: 0, rejected: 0 };
    if (open.length === 0) return summary;

    const quotes = new Map<string, Promise<{ bid: number; ask: number } | null>>();

    for (const { order, exchange: venue } of open) {
      const key = `${venue}:${order.symbol}`;
      if (!quotes.has(key)) {
        quotes.set(
          key,
          marketService.getTicker(order.symbol, venue).catch(() => null),
        );
      }
      const quote = await quotes.get(key)!;
      if (!quote || !limitCrossedByQuote(order.side, order.limitPrice, quote)) continue;

      const outcome = await this.fillRestingOrder(order.id);
      if (outcome === "filled") summary.filled += 1;
      if (outcome === "rejected") summary.rejected += 1;
    }
    return summary;
  }

  /** Fill a crossed resting order at its limit, under its row lock. */
  async fillRestingOrder(
    orderId: string,
    options: { price?: number; executedAt?: Date } = {},
  ): Promise<"filled" | "rejected" | "skipped"> {
    return withTransaction(async (client) => {
      const order = await findOrderForUpdate(client, orderId);
      if (!order || order.status !== "open") return "skipped";
      const price = options.price ?? order.limitPrice;
      try {
        const execution = await this.fillLocked(
          order.portfolioId,
          order.side,
          {
            symbol: order.symbol,
            quantity: order.quantity,
            executionPrice: price,
            strategyRunId: order.strategyRunId,
            executedAt: options.executedAt,
          },
          client,
        );
        await closeOrder(client, order.id, {
          status: "filled",
          fillPrice: price,
          tradeId: execution.trade.id,
        });
        return "filled";
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        await closeOrder(client, order.id, { status: "rejected", reason: error.message });
        return "rejected";
      }
    });
  }

  private parseLimitPrice(price: number): number {
    if (!Number.isFinite(price) || price <= 0) {
      throw new AppError("Limit price must be greater than zero", 400, "INVALID_PRICE");
    }
    return roundAmount(price);
  }

  private parseSymbol(symbolInput: string): string {
    try {
      return normalizeSymbol(symbolInput);
    } catch {
      throw new AppError(
        `Invalid symbol: ${symbolInput}`,
        400,
        "INVALID_SYMBOL",
      );
    }
  }

  private parseQuantity(quantity: number): number {
    if (!Number.isFinite(quantity) || quantity <= 0) {
      throw new AppError(
        "Quantity must be greater than zero",
        400,
        "INVALID_QUANTITY",
      );
    }

    return roundAmount(quantity);
  }
}

export const tradingService = new TradingService();
