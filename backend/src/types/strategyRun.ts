import type { PreferredExchange, StrategyRunStatus, StrategyTimeframe } from "@paper/shared";

export type {
  StartStrategyRunInput,
  StrategyRunEvaluation,
  StrategyRunPresence,
  StrategyRunStats,
  StrategyRunStatus,
  StrategyRunTrade,
  StrategyRunView,
} from "@paper/shared";

export interface StrategyRunRecord {
  id: string;
  userId: string;
  portfolioId: string;
  strategyId: string;
  strategyName: string;
  symbol: string;
  timeframe: StrategyTimeframe;
  exchange: PreferredExchange | null;
  status: StrategyRunStatus;
  lastProcessedBarTime: Date | null;
  lastHeartbeatAt: Date | null;
  lastError: string | null;
  logs: string[];
  /** When true, sells only close size this run bought. */
  protectManualPositions: boolean;
  /** Owner is a throwaway demo account (used for presence gating). */
  userIsDemo: boolean;
  createdAt: Date;
  updatedAt: Date;
}
