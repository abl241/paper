import type { Candle, MarketTrade, OrderBook, Ticker } from "../../types/market.js";

/** Longest window one `getCandleRange` call may ask for; the candle store keeps asks under it. */
export const MAX_RANGE_BARS = 36_000;

export interface CandleFetchOptions {
  /** When true, fetch as much history as the venue provides (Focus "All"). */
  fullHistory?: boolean;
}

export interface Exchange {
  readonly name: string;
  listSymbols(): Promise<string[]>;
  getTicker(symbol: string): Promise<Ticker>;
  getOrderBook(symbol: string): Promise<OrderBook>;
  getTrades(symbol: string): Promise<MarketTrade[]>;
  getCandles(
    symbol: string,
    interval: string,
    options?: CandleFetchOptions,
  ): Promise<Candle[]>;
  /**
   * Bars with open time in [fromMs, toMs], for venues that can fetch an arbitrary window.
   * Venues without it (Gemini) only serve a fixed recent window through `getCandles`.
   */
  getCandleRange?(
    symbol: string,
    interval: string,
    fromMs: number,
    toMs: number,
  ): Promise<Candle[]>;
}
