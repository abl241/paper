import type { OrderBookLevel } from "../../types/market.js";

export interface BookWalk {
  /** Volume-weighted price of the levels consumed. */
  averagePrice: number;
  /** Price of the deepest level touched. */
  worstPrice: number;
  /** Best price on the side the order takes from. */
  referencePrice: number;
  levelsConsumed: number;
  /** Adverse move from referencePrice in basis points, never negative. */
  slippageBps: number;
}

export class InsufficientLiquidityError extends Error {
  constructor(
    readonly requested: number,
    readonly available: number,
  ) {
    super(
      `Order book too thin: ${requested} requested, ${available} available in the fetched depth`,
    );
    this.name = "InsufficientLiquidityError";
  }
}

/**
 * Fill `quantity` against one side of the book, best level first. A buy takes asks
 * (ascending), a sell takes bids (descending). Levels are re-sorted here because venues
 * do not all promise an order, and empty or non-positive levels are ignored.
 *
 * Throws InsufficientLiquidityError when the fetched depth cannot cover the order: a
 * paper fill should not invent liquidity past what the venue showed.
 */
export function walkOrderBook(
  levels: OrderBookLevel[],
  side: "buy" | "sell",
  quantity: number,
): BookWalk {
  if (!(quantity > 0)) {
    throw new RangeError("quantity must be positive");
  }

  const book = levels
    .filter((level) => level.price > 0 && level.quantity > 0)
    .sort((a, b) => (side === "buy" ? a.price - b.price : b.price - a.price));

  let remaining = quantity;
  let notional = 0;
  let worstPrice = 0;
  let levelsConsumed = 0;
  for (const level of book) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, level.quantity);
    notional += take * level.price;
    remaining -= take;
    worstPrice = level.price;
    levelsConsumed += 1;
  }

  // Float dust from repeated subtraction should not fail an order the book covers.
  if (remaining > quantity * 1e-9) {
    const available = book.reduce((sum, level) => sum + level.quantity, 0);
    throw new InsufficientLiquidityError(quantity, available);
  }

  const referencePrice = book[0].price;
  const averagePrice = notional / quantity;
  const adverse =
    side === "buy" ? averagePrice - referencePrice : referencePrice - averagePrice;
  return {
    averagePrice,
    worstPrice,
    referencePrice,
    levelsConsumed,
    slippageBps: Math.max(0, (adverse / referencePrice) * 10_000),
  };
}

/**
 * Whether a resting limit order is crossed by the current quote, and at what price it
 * fills. A resting order is a maker: it fills at its own limit price, not the better
 * quote that crossed it (the quote may have gapped through between polls).
 */
export function limitCrossedByQuote(
  side: "buy" | "sell",
  limitPrice: number,
  quote: { bid: number; ask: number },
): boolean {
  return side === "buy"
    ? quote.ask > 0 && quote.ask <= limitPrice
    : quote.bid > 0 && quote.bid >= limitPrice;
}

/**
 * Whether a bar's range reaches a limit order, and the fill price. Gaps fill at the open,
 * which is already better than the limit; otherwise the order fills at its limit.
 */
export function limitFillOnBar(
  side: "buy" | "sell",
  limitPrice: number,
  bar: { open: number; high: number; low: number },
): number | null {
  if (side === "buy") {
    if (bar.low > limitPrice) return null;
    return Math.min(limitPrice, bar.open);
  }
  if (bar.high < limitPrice) return null;
  return Math.max(limitPrice, bar.open);
}
