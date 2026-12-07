import { config } from "../../config/index.js";
import { AppError } from "../../types/api.js";
import { createCoinbaseExchange } from "./coinbase/coinbase.exchange.js";
import { createGeminiExchange } from "./gemini/gemini.exchange.js";
import { createSyntheticExchange } from "./synthetic/synthetic.exchange.js";
import type { Exchange } from "./types.js";

export const EXCHANGE_NAMES = ["gemini", "coinbase"] as const;
export type ExchangeName = (typeof EXCHANGE_NAMES)[number];

export function isExchangeName(value: unknown): value is ExchangeName {
  return (
    typeof value === "string" &&
    (EXCHANGE_NAMES as readonly string[]).includes(value)
  );
}

export function parseExchangeName(
  value: unknown,
  fallback: ExchangeName = config.exchange as ExchangeName,
): ExchangeName {
  if (isExchangeName(value)) {
    return value;
  }
  if (isExchangeName(fallback)) {
    return fallback;
  }
  return "gemini";
}

export function createExchange(name: ExchangeName): Exchange {
  if (config.marketData === "synthetic") {
    return createSyntheticExchange(name);
  }
  switch (name) {
    case "gemini":
      return createGeminiExchange(config.geminiBaseUrl);
    case "coinbase":
      return createCoinbaseExchange(config.coinbaseBaseUrl);
    default:
      throw new AppError(`Unsupported exchange: ${name}`, 500, "UNSUPPORTED_EXCHANGE");
  }
}

const exchangeInstances = new Map<ExchangeName, Exchange>();

export function getExchange(name?: ExchangeName | string): Exchange {
  const resolved = parseExchangeName(name ?? config.exchange);
  let instance = exchangeInstances.get(resolved);
  if (!instance) {
    instance = createExchange(resolved);
    exchangeInstances.set(resolved, instance);
  }
  return instance;
}

/** Replace (or with `undefined`, reset) the adapter used for `name`. Intended for tests. */
export function setExchangeInstance(
  name: ExchangeName,
  exchange: Exchange | undefined,
): void {
  if (exchange) {
    exchangeInstances.set(name, exchange);
  } else {
    exchangeInstances.delete(name);
  }
}

export type { Exchange } from "./types.js";
