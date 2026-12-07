import type { PoolClient } from "pg";
import { pool, type Queryable } from "../config/database.js";
import type { LimitOrder, OrdersQuery } from "../types/orders.js";
import { parseDecimal } from "../utils/decimal.js";

interface OrderRow {
  id: string;
  portfolio_id: string;
  symbol: string;
  side: "buy" | "sell";
  quantity: string;
  limit_price: string;
  status: LimitOrder["status"];
  fill_price: string | null;
  trade_id: string | null;
  reject_reason: string | null;
  strategy_run_id: string | null;
  created_at: Date;
  closed_at: Date | null;
}

const ORDER_SELECT = `id, portfolio_id, symbol, side, quantity, limit_price, status,
  fill_price, trade_id, reject_reason, strategy_run_id, created_at, closed_at`;

function mapOrder(row: OrderRow): LimitOrder {
  return {
    id: row.id,
    portfolioId: row.portfolio_id,
    symbol: row.symbol,
    side: row.side,
    quantity: parseDecimal(row.quantity),
    limitPrice: parseDecimal(row.limit_price),
    status: row.status,
    fillPrice: row.fill_price === null ? null : parseDecimal(row.fill_price),
    tradeId: row.trade_id,
    rejectReason: row.reject_reason,
    strategyRunId: row.strategy_run_id,
    createdAt: row.created_at,
    closedAt: row.closed_at,
  };
}

export async function insertOrder(
  client: PoolClient,
  input: {
    portfolioId: string;
    symbol: string;
    side: "buy" | "sell";
    quantity: number;
    limitPrice: number;
    strategyRunId?: string | null;
  },
): Promise<LimitOrder> {
  const result = await client.query<OrderRow>(
    `INSERT INTO orders (portfolio_id, symbol, side, quantity, limit_price, strategy_run_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING ${ORDER_SELECT}`,
    [
      input.portfolioId,
      input.symbol,
      input.side,
      input.quantity,
      input.limitPrice,
      input.strategyRunId ?? null,
    ],
  );
  return mapOrder(result.rows[0]);
}

export async function findOrderForUpdate(
  client: PoolClient,
  orderId: string,
): Promise<LimitOrder | null> {
  const result = await client.query<OrderRow>(
    `SELECT ${ORDER_SELECT} FROM orders WHERE id = $1 FOR UPDATE`,
    [orderId],
  );
  return result.rows[0] ? mapOrder(result.rows[0]) : null;
}

export async function findOrdersByPortfolioId(
  portfolioId: string,
  filters: OrdersQuery = {},
  db: Queryable = pool,
): Promise<LimitOrder[]> {
  const clauses = ["portfolio_id = $1"];
  const params: unknown[] = [portfolioId];
  if (filters.status) {
    params.push(filters.status);
    clauses.push(`status = $${params.length}`);
  }
  if (filters.symbol) {
    params.push(filters.symbol);
    clauses.push(`symbol = $${params.length}`);
  }
  const result = await db.query<OrderRow>(
    `SELECT ${ORDER_SELECT}
     FROM orders
     WHERE ${clauses.join(" AND ")}
     ORDER BY created_at DESC
     LIMIT 200`,
    params,
  );
  return result.rows.map(mapOrder);
}

/**
 * Every open order, with the owner and venue the matcher needs to fill it. The venue is
 * the portfolio's, else the user's default (as PortfolioService.resolveExchange decides).
 */
export async function findAllOpenOrders(): Promise<
  { order: LimitOrder; userId: string; exchange: string }[]
> {
  const result = await pool.query<OrderRow & { user_id: string; exchange: string }>(
    `SELECT o.id, o.portfolio_id, o.symbol, o.side, o.quantity, o.limit_price, o.status,
            o.fill_price, o.trade_id, o.reject_reason, o.strategy_run_id, o.created_at,
            o.closed_at, p.user_id,
            COALESCE(p.exchange, s.exchange, 'gemini') AS exchange
     FROM orders o
     JOIN portfolios p ON p.id = o.portfolio_id
     LEFT JOIN settings s ON s.user_id = p.user_id
     WHERE o.status = 'open' AND p.archived_at IS NULL
     ORDER BY o.created_at ASC`,
  );
  return result.rows.map((row) => ({
    order: mapOrder(row),
    userId: row.user_id,
    exchange: row.exchange,
  }));
}

/** Notional of open buys and quantity of open sells per symbol, i.e. what is spoken for. */
export async function sumOpenCommitments(
  client: PoolClient,
  portfolioId: string,
  symbol: string,
): Promise<{ buyNotional: number; sellQuantity: number; openCount: number }> {
  const result = await client.query<{
    buy_notional: string | null;
    sell_quantity: string | null;
    open_count: string;
  }>(
    `SELECT
       SUM(quantity * limit_price) FILTER (WHERE side = 'buy') AS buy_notional,
       SUM(quantity) FILTER (WHERE side = 'sell' AND symbol = $2) AS sell_quantity,
       COUNT(*) AS open_count
     FROM orders
     WHERE portfolio_id = $1 AND status = 'open'`,
    [portfolioId, symbol],
  );
  const row = result.rows[0];
  return {
    buyNotional: parseDecimal(row.buy_notional),
    sellQuantity: parseDecimal(row.sell_quantity),
    openCount: Number(row.open_count),
  };
}

export async function closeOrder(
  client: PoolClient,
  orderId: string,
  update:
    | { status: "filled"; fillPrice: number; tradeId: string }
    | { status: "cancelled" }
    | { status: "rejected"; reason: string },
): Promise<LimitOrder> {
  const result = await client.query<OrderRow>(
    `UPDATE orders
     SET status = $2,
         fill_price = $3,
         trade_id = $4,
         reject_reason = $5,
         closed_at = NOW()
     WHERE id = $1
     RETURNING ${ORDER_SELECT}`,
    [
      orderId,
      update.status,
      update.status === "filled" ? update.fillPrice : null,
      update.status === "filled" ? update.tradeId : null,
      update.status === "rejected" ? update.reason : null,
    ],
  );
  return mapOrder(result.rows[0]);
}

/** Cancel a strategy run's open orders (run stopped, or the strategy asked). */
export async function cancelOpenOrdersForRun(
  strategyRunId: string,
  db: Queryable = pool,
): Promise<number> {
  const result = await db.query(
    `UPDATE orders SET status = 'cancelled', closed_at = NOW()
     WHERE strategy_run_id = $1 AND status = 'open'`,
    [strategyRunId],
  );
  return result.rowCount ?? 0;
}

export async function countOpenOrders(): Promise<number> {
  const result = await pool.query<{ count: string }>(
    `SELECT COUNT(*) AS count FROM orders WHERE status = 'open'`,
  );
  return Number(result.rows[0].count);
}

/** Cancel every open order a strategy placed in this portfolio (runs are being replaced). */
export async function cancelOpenStrategyOrdersForPortfolio(
  portfolioId: string,
  db: Queryable = pool,
): Promise<number> {
  const result = await db.query(
    `UPDATE orders SET status = 'cancelled', closed_at = NOW()
     WHERE portfolio_id = $1 AND strategy_run_id IS NOT NULL AND status = 'open'`,
    [portfolioId],
  );
  return result.rowCount ?? 0;
}
