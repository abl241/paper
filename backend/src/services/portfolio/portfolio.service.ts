import { config } from "../../config/index.js";
import { type Queryable, withTransaction } from "../../config/database.js";
import { insertCashLedger } from "../../models/cash-ledger.model.js";
import {
  archivePortfolio,
  createPortfolio,
  findDefaultPortfolio,
  findPortfolioForUpdate,
  findPortfolioForUser,
  findPortfoliosByUserId,
  resetPortfolioBooks,
  updatePortfolioCash,
  updatePortfolioMeta,
} from "../../models/portfolio.model.js";
import { findPositionsByPortfolioId } from "../../models/position.model.js";
import { findStrategyNamesByPortfolio } from "../../models/strategy-run.model.js";
import {
  findTradesByPortfolioId,
  findTradesChronological,
} from "../../models/trade.model.js";
import { AppError } from "../../types/api.js";
import type {
  CreatePortfolioInput,
  FundsInput,
  PerformanceStats,
  PortfolioAllocation,
  PortfolioDetail,
  PortfolioListItem,
  PortfolioRecord,
  PortfolioSummary,
  Position,
  PositionWithMetrics,
  RoundTrip,
  Trade,
  TradeFilters,
  UpdatePortfolioInput,
} from "../../types/portfolio.js";
import { EXCHANGE_OPTIONS } from "../../types/settings.js";
import { roundUsd } from "../../utils/decimal.js";
import { marketService } from "../market/market.service.js";
import { settingsService } from "../settings/settings.service.js";
import { buildRoundTrips, closedTripStats, computeRiskStats } from "./analytics.js";
import { buildMarkedEquityCurve } from "./equityCurve.builder.js";

/** What the portfolio's return is compared against. */
const BENCHMARK_SYMBOL = "BTC-USD";

function toListItem(portfolio: PortfolioRecord): PortfolioListItem {
  return {
    id: portfolio.id,
    name: portfolio.name,
    cashBalance: portfolio.cashBalance,
    startingCash: portfolio.startingCash,
    exchange: portfolio.exchange,
    slippageModel: portfolio.slippageModel,
    isDefault: portfolio.isDefault,
    archivedAt: portfolio.archivedAt?.toISOString() ?? null,
    createdAt: portfolio.createdAt.toISOString(),
    updatedAt: portfolio.updatedAt.toISOString(),
  };
}

export class PortfolioService {
  async ensureDefaultPortfolio(
    userId: string,
    db?: Queryable,
  ): Promise<PortfolioRecord> {
    const existing = await findDefaultPortfolio(userId, db);
    if (existing) {
      return existing;
    }

    return createPortfolio(
      {
        userId,
        name: "Main",
        startingCash: config.startingCashBalance,
        isDefault: true,
      },
      db,
    );
  }

  async listPortfolios(
    userId: string,
    includeArchived = false,
  ): Promise<PortfolioListItem[]> {
    await this.ensureDefaultPortfolio(userId);
    const portfolios = await findPortfoliosByUserId(userId, { includeArchived });
    return portfolios.map(toListItem);
  }

  async createPortfolio(
    userId: string,
    input: CreatePortfolioInput,
  ): Promise<PortfolioListItem> {
    const name = input.name?.trim();
    if (!name || name.length > 64) {
      throw new AppError(
        "Portfolio name is required (max 64 characters)",
        400,
        "INVALID_PORTFOLIO",
      );
    }

    const startingCash =
      input.startingCash !== undefined
        ? input.startingCash
        : config.startingCashBalance;

    if (!Number.isFinite(startingCash) || startingCash < 0) {
      throw new AppError("Invalid starting cash", 400, "INVALID_PORTFOLIO");
    }

    if (
      input.exchange != null &&
      !(EXCHANGE_OPTIONS as readonly string[]).includes(input.exchange)
    ) {
      throw new AppError("Invalid exchange", 400, "INVALID_PORTFOLIO");
    }

    await this.ensureDefaultPortfolio(userId);

    const portfolio = await createPortfolio({
      userId,
      name,
      startingCash,
      exchange: input.exchange ?? null,
      isDefault: false,
    });

    return toListItem(portfolio);
  }

  async requireOwnedPortfolio(
    userId: string,
    portfolioId: string,
    options: { allowArchived?: boolean } = {},
    db?: Queryable,
  ): Promise<PortfolioRecord> {
    const portfolio = await findPortfolioForUser(portfolioId, userId, db);
    if (!portfolio) {
      throw new AppError("Portfolio not found", 404, "PORTFOLIO_NOT_FOUND");
    }
    if (!options.allowArchived && portfolio.archivedAt) {
      throw new AppError("Portfolio is archived", 400, "PORTFOLIO_ARCHIVED");
    }
    return portfolio;
  }

  async resolveExchange(
    userId: string,
    portfolio: PortfolioRecord,
  ): Promise<string> {
    if (portfolio.exchange) {
      return portfolio.exchange;
    }
    const settings = await settingsService.getSettings(userId);
    return settings.exchange;
  }

  async getPortfolioDetail(
    userId: string,
    portfolioId: string,
  ): Promise<PortfolioDetail> {
    const portfolio = await this.requireOwnedPortfolio(userId, portfolioId, {
      allowArchived: true,
    });
    const exchange = await this.resolveExchange(userId, portfolio);
    const positions = await findPositionsByPortfolioId(portfolioId);
    const trades = await findTradesByPortfolioId(portfolioId);
    const enriched = await this.enrichPositions(
      positions,
      exchange,
      portfolio.cashBalance,
    );
    const summary = this.buildSummary(
      portfolio.cashBalance,
      portfolio.startingCash,
      enriched,
      trades,
    );
    const allocation = this.buildAllocation(portfolio.cashBalance, enriched);

    return {
      portfolio,
      cashBalance: portfolio.cashBalance,
      positions: enriched,
      summary,
      allocation,
    };
  }

  async updatePortfolio(
    userId: string,
    portfolioId: string,
    input: UpdatePortfolioInput,
  ): Promise<PortfolioListItem> {
    await this.requireOwnedPortfolio(userId, portfolioId);

    if (input.name !== undefined) {
      const name = input.name.trim();
      if (!name || name.length > 64) {
        throw new AppError(
          "Portfolio name is required (max 64 characters)",
          400,
          "INVALID_PORTFOLIO",
        );
      }
    }

    if (
      input.exchange !== undefined &&
      input.exchange !== null &&
      !(EXCHANGE_OPTIONS as readonly string[]).includes(input.exchange)
    ) {
      throw new AppError("Invalid exchange", 400, "INVALID_PORTFOLIO");
    }

    const updated = await updatePortfolioMeta(portfolioId, {
      name: input.name?.trim(),
      exchange: input.exchange,
      slippageModel: input.slippageModel,
    });
    return toListItem(updated);
  }

  async archivePortfolio(
    userId: string,
    portfolioId: string,
  ): Promise<PortfolioListItem> {
    const portfolio = await this.requireOwnedPortfolio(userId, portfolioId);
    const active = await findPortfoliosByUserId(userId, {
      includeArchived: false,
    });
    if (active.length <= 1) {
      throw new AppError(
        "Cannot archive your only active portfolio",
        400,
        "LAST_PORTFOLIO",
      );
    }

    const archived = await archivePortfolio(portfolio.id);
    return toListItem(archived);
  }

  async resetPortfolio(
    userId: string,
    portfolioId: string,
  ): Promise<PortfolioDetail> {
    await this.requireOwnedPortfolio(userId, portfolioId);

    await withTransaction(async (client) => {
      const locked = await findPortfolioForUpdate(client, portfolioId);
      if (!locked) {
        throw new AppError("Portfolio not found", 404, "PORTFOLIO_NOT_FOUND");
      }

      await resetPortfolioBooks(client, portfolioId, locked.startingCash);
      await insertCashLedger(client, {
        portfolioId,
        type: "reset",
        amount: locked.startingCash,
        balanceAfter: locked.startingCash,
        note: "Portfolio reset",
      });
    });

    return this.getPortfolioDetail(userId, portfolioId);
  }

  async adjustFunds(
    userId: string,
    portfolioId: string,
    input: FundsInput,
  ): Promise<PortfolioDetail> {
    await this.requireOwnedPortfolio(userId, portfolioId);
    const amount = Number(input.amount);

    if (!Number.isFinite(amount) || amount <= 0) {
      throw new AppError("Amount must be greater than zero", 400, "INVALID_FUNDS");
    }

    if (input.type !== "deposit" && input.type !== "withdraw") {
      throw new AppError("Invalid funds type", 400, "INVALID_FUNDS");
    }

    await withTransaction(async (client) => {
      const locked = await findPortfolioForUpdate(client, portfolioId);
      if (!locked) {
        throw new AppError("Portfolio not found", 404, "PORTFOLIO_NOT_FOUND");
      }

      const nextBalance =
        input.type === "deposit"
          ? roundUsd(locked.cashBalance + amount)
          : roundUsd(locked.cashBalance - amount);

      if (nextBalance < 0) {
        throw new AppError("Insufficient cash balance", 400, "INSUFFICIENT_FUNDS");
      }

      await updatePortfolioCash(client, portfolioId, nextBalance);
      await insertCashLedger(client, {
        portfolioId,
        type: input.type,
        amount: roundUsd(amount),
        balanceAfter: nextBalance,
        note: input.note ?? null,
      });
    });

    return this.getPortfolioDetail(userId, portfolioId);
  }

  async getTrades(
    userId: string,
    portfolioId: string,
    filters: TradeFilters = {},
  ): Promise<Trade[]> {
    await this.requireOwnedPortfolio(userId, portfolioId, {
      allowArchived: true,
    });
    return findTradesByPortfolioId(portfolioId, filters);
  }

  async getPerformance(
    userId: string,
    portfolioId: string,
  ): Promise<PerformanceStats> {
    const detail = await this.getPortfolioDetail(userId, portfolioId);
    const chronological = await findTradesChronological(portfolioId);
    const strategyNames = await findStrategyNamesByPortfolio(portfolioId);
    const trips = closedTripStats(buildRoundTrips(chronological, strategyNames));

    const exchange = await this.resolveExchange(userId, detail.portfolio);
    const settings = await settingsService.getSettings(userId);
    const equityCurve = await buildMarkedEquityCurve({
      startingCash: detail.portfolio.startingCash,
      createdAt: detail.portfolio.createdAt,
      trades: chronological,
      exchange,
      resolution: settings.equityResolution,
      currentEquity: detail.summary.totalEquity,
      benchmarkSymbol: BENCHMARK_SYMBOL,
    });

    return {
      totalEquity: detail.summary.totalEquity,
      startingCash: detail.portfolio.startingCash,
      totalReturnPct: detail.summary.totalReturnPct,
      totalRealizedPnL: detail.summary.totalRealizedPnL,
      totalUnrealizedPnL: detail.summary.totalUnrealizedPnL,
      winRate: trips.winRate,
      avgWin: trips.avgWin,
      avgLoss: trips.avgLoss,
      bestTrade: trips.bestTrade,
      worstTrade: trips.worstTrade,
      profitFactor: trips.profitFactor,
      expectancy: trips.expectancy,
      avgHoldingSeconds: trips.avgHoldingSeconds,
      tradeCount: chronological.length,
      closedTradeCount: trips.closedCount,
      risk: computeRiskStats(
        equityCurve,
        detail.portfolio.startingCash,
        BENCHMARK_SYMBOL,
      ),
      equityCurve,
    };
  }

  /** Every fill grouped into round trips, newest first. */
  async getJournal(userId: string, portfolioId: string): Promise<RoundTrip[]> {
    await this.requireOwnedPortfolio(userId, portfolioId, {
      allowArchived: true,
    });
    const [chronological, strategyNames] = await Promise.all([
      findTradesChronological(portfolioId),
      findStrategyNamesByPortfolio(portfolioId),
    ]);
    return buildRoundTrips(chronological, strategyNames);
  }

  private async enrichPositions(
    positions: Position[],
    exchange: string,
    cashBalance: number,
  ): Promise<PositionWithMetrics[]> {
    const enriched = await Promise.all(
      positions.map(async (position) => {
        try {
          const ticker = await marketService.getTicker(position.symbol, exchange);
          const currentPrice = ticker.last;
          const marketValue = position.quantity * currentPrice;
          const costBasis = position.quantity * position.averageCost;
          const unrealizedPnL = marketValue - costBasis;

          return {
            ...position,
            currentPrice,
            marketValue,
            unrealizedPnL,
            allocationPct: null as number | null,
          };
        } catch {
          return {
            ...position,
            currentPrice: null,
            marketValue: null,
            unrealizedPnL: null,
            allocationPct: null,
          };
        }
      }),
    );

    const positionsValue = enriched.reduce(
      (total, position) => total + (position.marketValue ?? 0),
      0,
    );
    const equity = cashBalance + positionsValue;

    return enriched.map((position) => ({
      ...position,
      allocationPct:
        equity > 0 && position.marketValue != null
          ? (position.marketValue / equity) * 100
          : null,
    }));
  }

  private buildSummary(
    cashBalance: number,
    startingCash: number,
    positions: PositionWithMetrics[],
    trades: Trade[],
  ): PortfolioSummary {
    const positionsValue = positions.reduce(
      (total, position) => total + (position.marketValue ?? 0),
      0,
    );
    const totalEquity = cashBalance + positionsValue;
    const totalUnrealizedPnL = positions.reduce(
      (total, position) => total + (position.unrealizedPnL ?? 0),
      0,
    );
    const totalRealizedPnL = trades.reduce(
      (total, trade) => total + (trade.realizedPnL ?? 0),
      0,
    );

    return {
      totalEquity,
      totalUnrealizedPnL,
      totalRealizedPnL,
      totalReturnPct:
        startingCash > 0 ? ((totalEquity - startingCash) / startingCash) * 100 : 0,
      cashAllocationPct: totalEquity > 0 ? (cashBalance / totalEquity) * 100 : 100,
    };
  }

  private buildAllocation(
    cashBalance: number,
    positions: PositionWithMetrics[],
  ): PortfolioAllocation[] {
    const positionsValue = positions.reduce(
      (total, position) => total + (position.marketValue ?? 0),
      0,
    );
    const equity = cashBalance + positionsValue;
    if (equity <= 0) {
      return [{ symbol: "CASH", value: cashBalance, pct: 100 }];
    }

    const items: PortfolioAllocation[] = positions
      .filter((p) => p.marketValue != null && p.marketValue > 0)
      .map((p) => ({
        symbol: p.symbol,
        value: p.marketValue!,
        pct: (p.marketValue! / equity) * 100,
      }));

    items.push({
      symbol: "CASH",
      value: cashBalance,
      pct: (cashBalance / equity) * 100,
    });

    return items.sort((a, b) => b.pct - a.pct);
  }
}

export const portfolioService = new PortfolioService();
