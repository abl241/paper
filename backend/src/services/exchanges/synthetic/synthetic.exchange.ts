import type { Candle, MarketTrade, OrderBook, Ticker } from "../../../types/market.js";
import {
  INTERVAL_MS,
  barOpen,
  toStoredInterval,
} from "../../market/candleIntervals.js";
import type { CandleFetchOptions, Exchange } from "../types.js";

/**
 * Offline market data for end-to-end tests and demos without network access
 * (`MARKET_DATA=synthetic`). Prices are a closed-form function of time, so any window
 * asked for at any moment agrees with every other window: the candle store, backtests
 * and the live runner see one consistent history, and test runs are repeatable.
 */

const BASE_PRICES: Record<string, number> = {
  "BTC-USD": 64_000,
  "ETH-USD": 3_200,
  "SOL-USD": 150,
  "DOGE-USD": 0.15,
  "LINK-USD": 14,
  "AVAX-USD": 28,
  "LTC-USD": 80,
  "XRP-USD": 0.55,
};

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** Bars returned by `getCandles` without `fullHistory`, like a venue's default page. */
const RECENT_BARS = 300;
const FULL_HISTORY_BARS = 2_000;

function phaseOf(symbol: string): number {
  let hash = 0;
  for (const char of symbol) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return (hash % 1000) / 1000;
}

/** Deterministic price for `symbol` at `timeMs`: three overlapping waves around a base. */
export function syntheticPrice(symbol: string, timeMs: number): number {
  const base = BASE_PRICES[symbol] ?? 100;
  const phase = phaseOf(symbol) * 2 * Math.PI;
  const wave =
    0.06 * Math.sin((2 * Math.PI * timeMs) / (5 * DAY) + phase) +
    0.025 * Math.sin((2 * Math.PI * timeMs) / (19 * HOUR) + 2 * phase) +
    0.008 * Math.sin((2 * Math.PI * timeMs) / (3.3 * HOUR) + 3 * phase);
  return base * (1 + wave);
}

function round(value: number): number {
  return Number(value.toPrecision(8));
}

function bar(symbol: string, openMs: number, stepMs: number): Candle {
  const open = syntheticPrice(symbol, openMs);
  const close = syntheticPrice(symbol, openMs + stepMs);
  const mid = syntheticPrice(symbol, openMs + stepMs / 2);
  const wick = Math.abs(close - open) * 0.25 + open * 0.0005;
  return {
    symbol,
    open: round(open),
    high: round(Math.max(open, close, mid) + wick),
    low: round(Math.min(open, close, mid) - wick),
    close: round(close),
    volume: round(10 + 5 * Math.abs(Math.sin(openMs / HOUR))),
    timestamp: new Date(openMs),
  };
}

export class SyntheticExchange implements Exchange {
  constructor(readonly name: string) {}

  async listSymbols(): Promise<string[]> {
    return Object.keys(BASE_PRICES);
  }

  async getTicker(symbol: string): Promise<Ticker> {
    const now = Date.now();
    const last = round(syntheticPrice(symbol, now));
    return {
      symbol,
      bid: round(last * 0.9998),
      ask: round(last * 1.0002),
      last,
      volume24h: round((BASE_PRICES[symbol] ?? 100) * 1_000),
      timestamp: new Date(now),
    };
  }

  async getOrderBook(symbol: string): Promise<OrderBook> {
    const { bid, ask, timestamp } = await this.getTicker(symbol);
    const levels = Array.from({ length: 10 }, (_, i) => i);
    return {
      symbol,
      bids: levels.map((i) => ({ price: round(bid * (1 - i * 0.0005)), quantity: 1 + i })),
      asks: levels.map((i) => ({ price: round(ask * (1 + i * 0.0005)), quantity: 1 + i })),
      timestamp,
    };
  }

  async getTrades(symbol: string): Promise<MarketTrade[]> {
    const now = Date.now();
    return Array.from({ length: 20 }, (_, i) => {
      const time = now - i * 15_000;
      return {
        symbol,
        price: round(syntheticPrice(symbol, time)),
        quantity: 0.1 + (i % 5) * 0.05,
        side: i % 2 === 0 ? "buy" : "sell",
        timestamp: new Date(time),
      };
    });
  }

  async getCandles(
    symbol: string,
    interval: string,
    options: CandleFetchOptions = {},
  ): Promise<Candle[]> {
    const stored = toStoredInterval(interval);
    const step = INTERVAL_MS[stored];
    const count = options.fullHistory ? FULL_HISTORY_BARS : RECENT_BARS;
    const newest = barOpen(Date.now(), stored);
    return this.range(symbol, step, newest - (count - 1) * step, newest);
  }

  async getCandleRange(
    symbol: string,
    interval: string,
    fromMs: number,
    toMs: number,
  ): Promise<Candle[]> {
    const stored = toStoredInterval(interval);
    const step = INTERVAL_MS[stored];
    // Like a real venue, nothing past the bar that is forming now.
    const end = Math.min(toMs, barOpen(Date.now(), stored));
    return this.range(symbol, step, Math.ceil(fromMs / step) * step, end);
  }

  private range(symbol: string, step: number, fromMs: number, toMs: number): Candle[] {
    const bars: Candle[] = [];
    for (let t = fromMs; t <= toMs; t += step) bars.push(bar(symbol, t, step));
    return bars;
  }
}

export function createSyntheticExchange(name: string): Exchange {
  return new SyntheticExchange(name);
}
