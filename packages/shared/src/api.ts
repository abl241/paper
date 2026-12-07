/**
 * JSON shapes the API sends. Dates are ISO strings and money is a plain number
 * (rounded server-side), exactly as they appear on the wire.
 */
import type {
  BacktestRange,
  ClockFormat,
  EquityDefaultRange,
  EquityResolution,
  EquityYAxis,
  OrderStatus,
  PreferredExchange,
  PriceRefreshMs,
  SlippageModel,
  StrategyTimeframe,
  TradeSide,
} from "./constants.js";

export interface ApiResponse<T> {
  data: T;
}

export interface ApiIssue {
  path: string;
  message: string;
}

export interface ApiErrorBody {
  error: {
    message: string;
    code?: string;
    /** Per-field problems when the request failed validation. */
    issues?: ApiIssue[];
  };
}

export interface HealthResponse {
  status: "ok" | "degraded";
  service: "backend";
  database: "ok" | "error";
}

// --- Auth ---------------------------------------------------------------

export interface PublicUser {
  id: string;
  username: string;
  email: string;
  emailVerified: boolean;
  /** Throwaway "Try demo" account; deleted after a day. */
  isDemo: boolean;
  createdAt: string;
}

export interface AuthResponse {
  token: string;
  user: PublicUser;
}

// --- Settings -----------------------------------------------------------

export interface PublicSettings {
  priceRefreshMs: PriceRefreshMs;
  exchange: PreferredExchange;
  equityResolution: EquityResolution;
  equityYAxis: EquityYAxis;
  equityDefaultRange: EquityDefaultRange;
  clockFormat: ClockFormat;
}

// --- Market data --------------------------------------------------------

export interface Ticker {
  symbol: string;
  bid: number;
  ask: number;
  last: number;
  volume24h: number;
  timestamp: string;
}

export interface MarketSummary {
  symbol: string;
  bid: number;
  ask: number;
  last: number;
  volume24h: number;
  change24h?: number;
  timestamp: string;
}

export interface MarketSummariesResponse {
  items: MarketSummary[];
  total: number;
}

export interface OrderBookLevel {
  price: number;
  quantity: number;
}

export interface OrderBook {
  symbol: string;
  bids: OrderBookLevel[];
  asks: OrderBookLevel[];
  timestamp: string;
}

export interface MarketTrade {
  symbol: string;
  price: number;
  quantity: number;
  side: TradeSide;
  timestamp: string;
}

export interface Candle {
  symbol: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  timestamp: string;
}

// --- Portfolios ---------------------------------------------------------

export interface PortfolioRecord {
  id: string;
  userId: string;
  name: string;
  startingCash: number;
  cashBalance: number;
  exchange: PreferredExchange | null;
  slippageModel: SlippageModel;
  isDefault: boolean;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type PortfolioListItem = Omit<PortfolioRecord, "userId">;

export interface Position {
  id: string;
  portfolioId: string;
  symbol: string;
  quantity: number;
  averageCost: number;
  createdAt: string;
  updatedAt: string;
}

export interface PositionWithMetrics extends Position {
  currentPrice: number | null;
  marketValue: number | null;
  unrealizedPnL: number | null;
  allocationPct: number | null;
}

export interface Trade {
  id: string;
  portfolioId: string;
  symbol: string;
  side: TradeSide;
  quantity: number;
  executionPrice: number;
  realizedPnL: number | null;
  executedAt: string;
  /** Set when the fill came from a live paper strategy run. */
  strategyRunId: string | null;
}

export interface PortfolioSummary {
  totalEquity: number;
  totalUnrealizedPnL: number;
  totalRealizedPnL: number;
  totalReturnPct: number;
  cashAllocationPct: number;
}

export interface PortfolioAllocation {
  symbol: string;
  value: number;
  pct: number;
}

export interface PortfolioDetail {
  portfolio: PortfolioRecord;
  cashBalance: number;
  positions: PositionWithMetrics[];
  summary: PortfolioSummary;
  allocation: PortfolioAllocation[];
}

export interface EquityPoint {
  t: string;
  equity: number;
  kind: "cash_path" | "marked";
  /** Benchmark buy-and-hold value at t, scaled to starting cash. */
  benchmark?: number;
}

/** Risk numbers computed from the marked equity curve. */
export interface RiskStats {
  /** Annualised, risk-free rate 0. Null until there are enough samples. */
  sharpeRatio: number | null;
  /** Like Sharpe, but only downside volatility counts. */
  sortinoRatio: number | null;
  /** Annualised standard deviation of returns, in percent. */
  volatilityPct: number | null;
  /** Worst peak-to-trough fall, in percent (0 or negative). */
  maxDrawdownPct: number;
  /** Fall from the highest equity so far to now, in percent (0 or negative). */
  currentDrawdownPct: number;
  /** Symbol held in the benchmark, e.g. BTC-USD. */
  benchmarkSymbol: string;
  /** Return from holding the benchmark since the portfolio opened. */
  benchmarkReturnPct: number | null;
  /** Sample spacing the ratios were annualised from. */
  sampleInterval: "1h" | "1d";
}

export type RoundTripSource = "manual" | "strategy" | "mixed";

/**
 * One position from the first buy to the sell that brings it back to zero.
 * Partial sells along the way are part of the same round trip.
 */
export interface RoundTrip {
  id: string;
  symbol: string;
  status: "open" | "closed";
  source: RoundTripSource;
  /** Strategies that traded inside this round trip. */
  strategyNames: string[];
  openedAt: string;
  closedAt: string | null;
  /** Seconds from first buy to closing sell, or to now while open. */
  holdingSeconds: number;
  quantityBought: number;
  quantitySold: number;
  /** Quantity still held (open round trips only). */
  quantityOpen: number;
  avgEntryPrice: number;
  avgExitPrice: number | null;
  costBasis: number;
  realizedPnL: number;
  /** realizedPnL over the cost of the quantity sold, in percent. */
  returnPct: number | null;
  fillCount: number;
}

export interface PerformanceStats {
  totalEquity: number;
  startingCash: number;
  totalReturnPct: number;
  totalRealizedPnL: number;
  totalUnrealizedPnL: number;
  /** Win/loss figures below count closed round trips, not individual fills. */
  winRate: number | null;
  avgWin: number | null;
  avgLoss: number | null;
  bestTrade: number | null;
  worstTrade: number | null;
  /** Gross profit over gross loss of closed round trips; null when nothing lost. */
  profitFactor: number | null;
  /** Average realized P&L per closed round trip. */
  expectancy: number | null;
  avgHoldingSeconds: number | null;
  /** Fills. */
  tradeCount: number;
  /** Closed round trips. */
  closedTradeCount: number;
  risk: RiskStats;
  equityCurve: EquityPoint[];
}

/** How a market order was priced when the portfolio walks the order book. */
export interface FillDetail {
  /** Best bid/ask before the order: what a quote-priced fill would have paid. */
  referencePrice: number;
  /** Volume-weighted price across the levels consumed. */
  averagePrice: number;
  /** Price of the deepest level touched. */
  worstPrice: number;
  levelsConsumed: number;
  /** Adverse move from referencePrice, in basis points (never negative). */
  slippageBps: number;
}

export interface TradeExecutionResult {
  trade: Trade;
  cashBalance: number;
  /** Present when the fill walked the order book. */
  fill?: FillDetail;
}

export interface LimitOrder {
  id: string;
  portfolioId: string;
  symbol: string;
  side: TradeSide;
  quantity: number;
  limitPrice: number;
  status: OrderStatus;
  /** Price the order filled at; null until filled. */
  fillPrice: number | null;
  tradeId: string | null;
  /** Why a crossed order could not fill (cash or position gone by then). */
  rejectReason: string | null;
  strategyRunId: string | null;
  createdAt: string;
  /** When it left the book: filled, cancelled or rejected. */
  closedAt: string | null;
}

export interface PlaceLimitOrderResult {
  order: LimitOrder;
  /** Set when the order was marketable on arrival and filled at once. */
  execution: TradeExecutionResult | null;
}

// --- Watchlist ----------------------------------------------------------

export interface WatchlistItemWithQuote {
  id: string;
  symbol: string;
  last: number | null;
  bid: number | null;
  ask: number | null;
  addedAt: string;
}

export interface WatchlistView {
  id: string;
  name: string;
  items: WatchlistItemWithQuote[];
}

// --- Strategies ---------------------------------------------------------

export type StrategyValidationStatus = "unvalidated" | "valid" | "invalid";

export type StrategyMessageLevel = "error" | "warning" | "info";

export interface StrategyMessage {
  level: StrategyMessageLevel;
  message: string;
  line?: number;
}

export type StrategyParamValue = number | string | boolean;

export type StrategyParams = Record<string, StrategyParamValue>;

export interface StrategyRiskConfig {
  maxPositionPct?: number;
  stopLossPct?: number;
  takeProfitPct?: number;
  maxOpenPositions?: number;
}

export interface StrategySummary {
  id: string;
  name: string;
  description: string;
  tags: string[];
  isFavorite: boolean;
  validationStatus: StrategyValidationStatus;
  symbols: string[];
  timeframe: StrategyTimeframe;
  updatedAt: string;
}

export interface StrategyDetail extends StrategySummary {
  sourceCode: string;
  validationMessages: StrategyMessage[];
  exchange: PreferredExchange | null;
  startingCapital: number;
  params: StrategyParams;
  risk: StrategyRiskConfig;
  notes: string;
  createdAt: string;
}

export interface StrategyTemplate {
  id: string;
  name: string;
  description: string;
  tags: string[];
  sourceCode: string;
  symbols: string[];
  timeframe: StrategyTimeframe;
  params: StrategyParams;
  risk: StrategyRiskConfig;
}

export interface StrategyValidationResult {
  status: StrategyValidationStatus;
  messages: StrategyMessage[];
  logs: string[];
}

/** What `POST /strategies/:id/validate` returns: the result plus the saved strategy. */
export interface StrategyValidationResponse extends StrategyValidationResult {
  strategy: StrategyDetail;
}

// --- Live strategy runs -------------------------------------------------

export type StrategyRunStatus = "running" | "stopped";

/** Derived from heartbeat freshness while status is running. */
export type StrategyRunPresence = "active" | "idle" | "stopped";

/**
 * How a running run advances: "background" means the server evaluates every closed bar
 * with or without a browser open; "presence" means bars only process while the
 * Strategies tab is sending heartbeats (missed bars are caught up on return).
 */
export type StrategyRunEvaluation = "background" | "presence";

export interface StrategyRunTrade {
  id: string;
  symbol: string;
  side: TradeSide;
  quantity: number;
  executionPrice: number;
  realizedPnL: number | null;
  executedAt: string;
}

export interface StrategyRunStats {
  tradeCount: number;
  buyCount: number;
  sellCount: number;
  realizedPnL: number;
  winRate: number | null;
  closedTrades: number;
}

export interface StrategyRunView {
  id: string;
  portfolioId: string;
  strategyId: string;
  strategyName: string;
  symbol: string;
  timeframe: StrategyTimeframe;
  exchange: PreferredExchange | null;
  status: StrategyRunStatus;
  presence: StrategyRunPresence;
  evaluation: StrategyRunEvaluation;
  lastProcessedBarTime: string | null;
  lastHeartbeatAt: string | null;
  lastError: string | null;
  logs: string[];
  trades: StrategyRunTrade[];
  stats: StrategyRunStats;
  protectManualPositions: boolean;
  createdAt: string;
  updatedAt: string;
}

// --- Research -----------------------------------------------------------

export type BacktestStatus = "completed" | "failed";

export interface BacktestTrade {
  time: string;
  side: TradeSide;
  quantity: number;
  price: number;
  fee: number;
  /** Absent on backtests run before limit orders existed (all market). */
  orderType?: "market" | "limit";
}

export interface BacktestEquityPoint {
  t: string;
  equity: number;
  kind: "marked";
}

export interface BacktestStats {
  totalReturnPct: number;
  maxDrawdownPct: number;
  tradeCount: number;
  winRate: number;
  endingEquity: number;
  startingCapital: number;
  /** Return from holding the symbol over the same bars. Absent on backtests run before it existed. */
  buyHoldReturnPct?: number;
  /** Annualised Sharpe of per-bar equity returns (risk-free rate 0, crypto trades 365 days). */
  sharpeRatio?: number | null;
  /** Gross realised profit over gross realised loss; null when nothing lost. */
  profitFactor?: number | null;
  /** Share of bars that ended with an open position. */
  exposurePct?: number;
  feesPaid?: number;
}

export interface BacktestSummary {
  id: string;
  strategyId: string;
  strategyName: string;
  symbol: string;
  timeframe: StrategyTimeframe;
  rangeLabel: BacktestRange;
  status: BacktestStatus;
  stats: BacktestStats;
  createdAt: string;
}

export interface BacktestDetail extends BacktestSummary {
  exchange: PreferredExchange | null;
  startingCapital: number;
  feeBps: number;
  equityCurve: BacktestEquityPoint[];
  trades: BacktestTrade[];
  logs: string[];
  notes: string[];
  error: string | null;
}

// --- WebSocket ----------------------------------------------------------

export interface TickerUpdate {
  symbol: string;
  bid: number;
  ask: number;
  last?: number;
  timestamp: string;
}

export interface TradeUpdate {
  symbol: string;
  price: number;
  quantity: number;
  side: TradeSide;
  timestamp: string;
}

export type ServerMessage =
  | { type: "connected" }
  | { type: "subscribed"; symbol: string }
  | { type: "unsubscribed"; symbol: string }
  | { type: "ticker"; data: TickerUpdate }
  | { type: "trade"; data: TradeUpdate }
  | { type: "error"; message: string };

export type ClientMessage =
  | { type: "subscribe"; symbol: string }
  | { type: "unsubscribe"; symbol: string };

// --- Contract helpers ---------------------------------------------------

/** What a value becomes after `JSON.stringify`: Dates turn into strings. */
export type Jsonify<T> = T extends Date
  ? string
  : T extends (infer U)[]
    ? Jsonify<U>[]
    : T extends object
      ? { [K in keyof T]: Jsonify<T[K]> }
      : T;
