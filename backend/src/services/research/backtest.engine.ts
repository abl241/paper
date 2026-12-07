import type {
  OrderIntent,
  SandboxedStrategy,
  StrategyBar,
  StrategyParams,
} from "../strategy/runtime.js";
import { StrategySandboxError } from "../strategy/sandbox.js";
import { markEquity as markHoldings, resolveBuyQty } from "../strategy/sizing.js";
import { limitFillOnBar } from "../trading/slippage.js";

import type { BacktestEquityPoint, BacktestStats, BacktestTrade } from "@paper/shared";

export type { BacktestEquityPoint, BacktestStats, BacktestTrade };

export interface BacktestEngineInput {
  strategy: SandboxedStrategy;
  params: StrategyParams;
  bars: StrategyBar[];
  symbol: string;
  startingCapital: number;
  feeBps: number;
  maxLogs?: number;
}

export interface BacktestEngineResult {
  equityCurve: BacktestEquityPoint[];
  trades: BacktestTrade[];
  stats: BacktestStats;
  logs: string[];
}

interface RestingLimit {
  id: string;
  side: "buy" | "sell";
  quantity: number;
  limitPrice: number;
}

/** Log prefix: market fills keep their original wording. */
const tag = (orderType: "market" | "limit") => (orderType === "limit" ? "limit " : "");

const MAX_EQUITY_POINTS = 500;
/** Wall-clock cap for a whole backtest, on top of the sandbox's per-bar limit. */
const BACKTEST_TIME_BUDGET_MS = 15_000;

const SECONDS_PER_YEAR = 365 * 24 * 60 * 60;

/** Median spacing between bars, in seconds. Robust to the odd missing candle. */
function barSpacingSec(bars: StrategyBar[]): number {
  const gaps: number[] = [];
  for (let i = 1; i < bars.length; i += 1) gaps.push(bars[i].time - bars[i - 1].time);
  gaps.sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)] ?? 0;
}

/** Annualised Sharpe ratio of per-bar returns, risk-free rate 0. Null when undefined. */
export function sharpeRatio(equity: number[], barSec: number): number | null {
  if (equity.length < 3 || barSec <= 0) return null;
  const returns: number[] = [];
  for (let i = 1; i < equity.length; i += 1) {
    if (equity[i - 1] > 0) returns.push(equity[i] / equity[i - 1] - 1);
  }
  if (returns.length < 2) return null;
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance =
    returns.reduce((a, r) => a + (r - mean) ** 2, 0) / (returns.length - 1);
  const sd = Math.sqrt(variance);
  if (!(sd > 1e-12)) return null;
  return (mean / sd) * Math.sqrt(SECONDS_PER_YEAR / barSec);
}

function downsampleEquity(
  points: BacktestEquityPoint[],
): BacktestEquityPoint[] {
  if (points.length <= MAX_EQUITY_POINTS) return points;
  const step = Math.ceil(points.length / MAX_EQUITY_POINTS);
  const sampled: BacktestEquityPoint[] = [];
  for (let i = 0; i < points.length; i += step) {
    sampled.push(points[i]);
  }
  const last = points[points.length - 1];
  if (sampled[sampled.length - 1] !== last) {
    sampled.push(last);
  }
  return sampled;
}

export function runBacktest(input: BacktestEngineInput): BacktestEngineResult {
  const {
    strategy,
    params,
    bars,
    symbol,
    startingCapital,
    feeBps,
    maxLogs = 200,
  } = input;

  if (bars.length < 2) {
    return {
      equityCurve: [],
      trades: [],
      stats: {
        totalReturnPct: 0,
        maxDrawdownPct: 0,
        tradeCount: 0,
        winRate: 0,
        endingEquity: startingCapital,
        startingCapital,
        buyHoldReturnPct: 0,
        sharpeRatio: null,
        profitFactor: null,
        exposurePct: 0,
        feesPaid: 0,
      },
      logs: ["Need at least 2 bars to backtest"],
    };
  }

  let cash = startingCapital;
  let positionSize = 0;
  let averageCost = 0;
  /** Boxed so TS CFA does not treat assignments inside strategy buy/sell as unreachable. */
  const queue: {
    pending: { side: "buy" | "sell"; intent: OrderIntent } | null;
  } = { pending: null };
  /** Resting limit orders, oldest first. Size is fixed when placed. */
  let openLimits: RestingLimit[] = [];
  let nextLimitId = 1;
  const trades: BacktestTrade[] = [];
  const equityCurve: BacktestEquityPoint[] = [];
  const logs: string[] = [];
  const feeRate = Math.max(0, feeBps) / 10_000;

  const pushLog = (message: string) => {
    if (logs.length < maxLogs) {
      logs.push(message);
    }
  };

  let peakEquity = startingCapital;
  let maxDrawdownPct = 0;
  let closedWins = 0;
  let closedTrades = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  let feesPaid = 0;
  let barsInMarket = 0;
  const equitySeries: number[] = [];

  const markEquity = (price: number) =>
    markHoldings(
      cash,
      positionSize > 0 ? [{ symbol, quantity: positionSize, averageCost }] : [],
      symbol,
      price,
    );

  /** Buy `qty` at `price` if cash covers it with fees. Returns whether it filled. */
  const fillBuy = (
    qty: number,
    price: number,
    bar: StrategyBar,
    orderType: "market" | "limit",
  ): boolean => {
    const notional = qty * price;
    const fee = notional * feeRate;
    const total = notional + fee;
    if (!(qty > 0) || total > cash) {
      pushLog(`${tag(orderType)}buy skipped — insufficient cash`);
      return false;
    }
    const newSize = positionSize + qty;
    averageCost = newSize > 0 ? (averageCost * positionSize + notional) / newSize : 0;
    positionSize = newSize;
    cash -= total;
    feesPaid += fee;
    trades.push({
      time: new Date(bar.time * 1000).toISOString(),
      side: "buy",
      quantity: qty,
      price,
      fee,
      orderType,
    });
    pushLog(
      `fill ${tag(orderType)}buy ${qty.toFixed(6)} ${symbol} @ ${price.toFixed(2)} fee=${fee.toFixed(2)}`,
    );
    return true;
  };

  /** Sell up to `requested` (capped at the position) at `price`. Returns whether it filled. */
  const fillSell = (
    requested: number,
    price: number,
    bar: StrategyBar,
    orderType: "market" | "limit",
  ): boolean => {
    const qty = Math.min(requested, positionSize);
    if (!(qty > 0)) {
      pushLog(`${tag(orderType)}sell skipped — flat`);
      return false;
    }
    const notional = qty * price;
    const fee = notional * feeRate;
    const proceeds = notional - fee;
    const pnl = proceeds - averageCost * qty;
    cash += proceeds;
    positionSize -= qty;
    if (positionSize <= 1e-12) {
      positionSize = 0;
      averageCost = 0;
    }
    closedTrades += 1;
    feesPaid += fee;
    if (pnl > 0) {
      closedWins += 1;
      grossProfit += pnl;
    } else {
      grossLoss -= pnl;
    }
    trades.push({
      time: new Date(bar.time * 1000).toISOString(),
      side: "sell",
      quantity: qty,
      price,
      fee,
      orderType,
    });
    pushLog(
      `fill ${tag(orderType)}sell ${qty.toFixed(6)} ${symbol} @ ${price.toFixed(2)} fee=${fee.toFixed(2)}`,
    );
    return true;
  };

  const startedAt = Date.now();

  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i];
    if (Date.now() - startedAt > BACKTEST_TIME_BUDGET_MS) {
      throw new StrategySandboxError(
        `Backtest exceeded its ${BACKTEST_TIME_BUDGET_MS / 1000}s time budget at bar ${i} of ${bars.length}`,
      );
    }

    // Fill market orders queued on the previous bar at this bar's open.
    const toFill = i > 0 ? queue.pending : null;
    if (toFill) {
      queue.pending = null;
      const fillPrice = bar.open;
      if (toFill.side === "buy") {
        const qty = resolveBuyQty(toFill.intent, cash, markEquity(fillPrice), fillPrice);
        fillBuy(qty, fillPrice, bar, "market");
      } else {
        const requested =
          toFill.intent.quantity !== undefined && Number.isFinite(toFill.intent.quantity)
            ? toFill.intent.quantity
            : positionSize;
        fillSell(requested, fillPrice, bar, "market");
      }
    }

    // Resting limits placed on earlier bars fill when this bar's range reaches them.
    if (openLimits.length > 0) {
      const stillOpen: RestingLimit[] = [];
      for (const order of openLimits) {
        const fillPrice = limitFillOnBar(order.side, order.limitPrice, bar);
        if (fillPrice === null) {
          stillOpen.push(order);
          continue;
        }
        if (order.side === "buy") fillBuy(order.quantity, fillPrice, bar, "limit");
        else fillSell(order.quantity, fillPrice, bar, "limit");
      }
      openLimits = stillOpen;
    }

    const price = bar.close;
    const equity = markEquity(price);
    const unrealizedPnL =
      positionSize > 0 ? (price - averageCost) * positionSize : 0;

    const position = {
      symbol,
      size: positionSize,
      averageCost,
      unrealizedPnL,
    };

    const placeLimit = (side: "buy" | "sell", intent: OrderIntent) => {
      const limitPrice = intent.limitPrice!;
      if (!(Number.isFinite(limitPrice) && limitPrice > 0)) {
        pushLog(`limit ${side} rejected — limitPrice must be positive`);
        return;
      }
      const quantity =
        side === "buy"
          ? resolveBuyQty(intent, cash, equity, limitPrice)
          : intent.quantity !== undefined && Number.isFinite(intent.quantity)
            ? Math.min(intent.quantity, positionSize)
            : positionSize;
      if (!(quantity > 0)) {
        pushLog(`limit ${side} skipped — zero quantity`);
        return;
      }
      openLimits.push({ id: `bt-${nextLimitId++}`, side, quantity, limitPrice });
    };

    strategy.evaluate(
      {
        symbol,
        bars,
        barCount: i + 1,
        price,
        position,
        cash,
        equity,
        portfolio: {
          cash,
          equity,
          positions: positionSize > 0 ? [position] : [],
        },
        params,
        openOrders: openLimits.map((order) => ({ ...order })),
      },
      {
        buy(order) {
          if (order.limitPrice !== undefined) placeLimit("buy", order);
          else queue.pending = { side: "buy", intent: order };
        },
        sell(order) {
          if (order.limitPrice !== undefined) placeLimit("sell", order);
          else queue.pending = { side: "sell", intent: order };
        },
        cancelOrders() {
          openLimits = [];
        },
        log(message) {
          pushLog(message);
        },
      },
    );

    const marked = markEquity(price);
    if (marked > peakEquity) peakEquity = marked;
    const dd =
      peakEquity > 0 ? ((peakEquity - marked) / peakEquity) * 100 : 0;
    if (dd > maxDrawdownPct) maxDrawdownPct = dd;
    if (positionSize > 0) barsInMarket += 1;
    equitySeries.push(marked);

    equityCurve.push({
      t: new Date(bar.time * 1000).toISOString(),
      equity: marked,
      kind: "marked",
    });
  }

  if (openLimits.length > 0) {
    pushLog(`${openLimits.length} limit order(s) still open at end of series`);
  }
  // Drop unfilled pending at end of series (no next bar).
  if (queue.pending) {
    pushLog("pending order dropped — no next bar to fill");
  }

  const endingEquity =
    equityCurve.length > 0
      ? equityCurve[equityCurve.length - 1].equity
      : startingCapital;
  const totalReturnPct =
    startingCapital > 0
      ? ((endingEquity - startingCapital) / startingCapital) * 100
      : 0;
  const firstClose = bars[0].close;
  const lastClose = bars[bars.length - 1].close;

  return {
    equityCurve: downsampleEquity(equityCurve),
    trades,
    stats: {
      totalReturnPct,
      maxDrawdownPct,
      tradeCount: trades.length,
      winRate: closedTrades > 0 ? (closedWins / closedTrades) * 100 : 0,
      endingEquity,
      startingCapital,
      buyHoldReturnPct: firstClose > 0 ? ((lastClose - firstClose) / firstClose) * 100 : 0,
      sharpeRatio: sharpeRatio(equitySeries, barSpacingSec(bars)),
      profitFactor: grossLoss > 0 ? grossProfit / grossLoss : null,
      exposurePct: (barsInMarket / bars.length) * 100,
      feesPaid,
    },
    logs,
  };
}
