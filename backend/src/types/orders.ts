import type { OrderStatus, TradeSide } from "@paper/shared";

export type { LimitOrderInput, OrdersQuery } from "@paper/shared";

export interface LimitOrder {
  id: string;
  portfolioId: string;
  symbol: string;
  side: TradeSide;
  quantity: number;
  limitPrice: number;
  status: OrderStatus;
  fillPrice: number | null;
  tradeId: string | null;
  rejectReason: string | null;
  strategyRunId: string | null;
  createdAt: Date;
  closedAt: Date | null;
}
