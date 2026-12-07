import { pool } from "../../config/database.js";
import { updateStrategyRunState } from "../../models/strategy-run.model.js";
import type { Candle } from "../../types/market.js";
import type { StrategyDetail } from "../../types/strategy.js";
import { logger } from "../../utils/logger.js";
import { marketService } from "../market/market.service.js";
import { portfolioService } from "../portfolio/portfolio.service.js";
import { researchService } from "../research/research.service.js";
import { liveRunnerService } from "../strategy/liveRunner.service.js";
import { tradingService } from "../trading/trading.service.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** How far back the demo book's history starts. */
export const DEMO_HISTORY_DAYS = 14;
/** How many days of closed bars the demo strategy replays on first load. */
const DEMO_CATCH_UP_DAYS = 10;

interface ManualFill {
  symbol: string;
  side: "buy" | "sell";
  daysAgo: number;
  /** Dollar amount for buys; fraction of the held quantity for sells. */
  amount: number;
}

/**
 * A handful of manual trades so the book has positions in more than one coin,
 * a realised gain or loss, and an equity curve with some shape to it.
 */
const MANUAL_FILLS: ManualFill[] = [
  { symbol: "ETH-USD", side: "buy", daysAgo: 13, amount: 18_000 },
  { symbol: "SOL-USD", side: "buy", daysAgo: 11, amount: 12_000 },
  { symbol: "ETH-USD", side: "sell", daysAgo: 6, amount: 0.4 },
  { symbol: "LINK-USD", side: "buy", daysAgo: 4, amount: 6_000 },
];

function closeAt(candles: Candle[], timeMs: number): { price: number; time: Date } | null {
  let best: Candle | null = null;
  for (const candle of candles) {
    if (candle.timestamp.getTime() <= timeMs) best = candle;
    else break;
  }
  return best ? { price: best.close, time: best.timestamp } : null;
}

/**
 * Give a new demo account something to look at: two weeks of portfolio history
 * built from real historical prices, a live strategy run that has already replayed
 * its missed bars, and one finished backtest.
 *
 * Everything goes through the same services a real user hits (fill path, live
 * runner catch-up, backtest engine). Each step is best-effort: if the exchange is
 * unreachable the demo still works, just with less history.
 */
export async function seedDemoAccount(
  userId: string,
  strategies: StrategyDetail[],
): Promise<void> {
  const [portfolio] = await portfolioService.listPortfolios(userId);
  if (!portfolio) return;

  const historyStart = new Date(Date.now() - DEMO_HISTORY_DAYS * DAY_MS);
  await pool.query(
    `UPDATE portfolios SET created_at = $2 WHERE id = $1`,
    [portfolio.id, historyStart],
  );
  await pool.query(
    `UPDATE cash_ledger SET created_at = $2 WHERE portfolio_id = $1`,
    [portfolio.id, historyStart],
  );

  await step("manual fills", () => seedManualFills(userId, portfolio.id));

  const smaCross = strategies.find((s) => s.name === "SMA Crossover");
  if (smaCross) {
    await step("live run", () => seedLiveRun(userId, portfolio.id, smaCross));
    await step("backtest", async () => {
      await researchService.runBacktest(userId, {
        strategyId: smaCross.id,
        symbol: "BTC-USD",
        range: "30d",
        feeBps: 10,
      });
    });
  }
}

async function step(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (error) {
    logger.warn("demo", `seed step failed: ${name}`, {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function seedManualFills(userId: string, portfolioId: string): Promise<void> {
  const candlesBySymbol = new Map<string, Candle[]>();
  for (const fill of MANUAL_FILLS) {
    if (!candlesBySymbol.has(fill.symbol)) {
      candlesBySymbol.set(fill.symbol, await marketService.getCandles(fill.symbol, "1h"));
    }
  }

  const held = new Map<string, number>();
  for (const fill of MANUAL_FILLS) {
    const at = closeAt(candlesBySymbol.get(fill.symbol) ?? [], Date.now() - fill.daysAgo * DAY_MS);
    if (!at) continue;

    if (fill.side === "buy") {
      const quantity = Number((fill.amount / at.price).toFixed(6));
      await tradingService.executeBuyAtPrice(userId, portfolioId, {
        symbol: fill.symbol,
        quantity,
        price: at.price,
        executedAt: at.time,
      });
      held.set(fill.symbol, (held.get(fill.symbol) ?? 0) + quantity);
    } else {
      const quantity = Number(((held.get(fill.symbol) ?? 0) * fill.amount).toFixed(6));
      if (quantity <= 0) continue;
      await tradingService.executeSellAtPrice(userId, portfolioId, {
        symbol: fill.symbol,
        quantity,
        price: at.price,
        executedAt: at.time,
      });
      held.set(fill.symbol, (held.get(fill.symbol) ?? 0) - quantity);
    }
  }
}

/**
 * Arm the strategy, move its baseline back, and run one tick. The tick is the
 * ordinary catch-up path a returning user gets: every closed bar since the
 * baseline is evaluated in order and filled at the next bar's open.
 */
async function seedLiveRun(
  userId: string,
  portfolioId: string,
  strategy: StrategyDetail,
): Promise<void> {
  const run = await liveRunnerService.start(userId, portfolioId, {
    strategyId: strategy.id,
    symbol: "BTC-USD",
    protectManualPositions: true,
  });

  const baseline = new Date(Date.now() - DEMO_CATCH_UP_DAYS * DAY_MS);
  const armed = await updateStrategyRunState(run.id, userId, {
    lastProcessedBarTime: baseline,
    lastHeartbeatAt: new Date(),
  });
  if (armed) {
    await liveRunnerService.tick(userId, portfolioId, armed);
  }
}
