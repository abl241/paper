import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load repo-root .env first, then backend-local overrides.
dotenv.config({ path: path.resolve(__dirname, "../../../.env") });
dotenv.config({ path: path.resolve(__dirname, "../../.env") });

function parsePort(value: string | undefined, fallback: number): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid PORT: ${value}`);
  }
  return parsed;
}

function requireDatabaseUrl(): string {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) {
    throw new Error("DATABASE_URL is required");
  }
  return url;
}

function requireJwtSecret(): string {
  const secret = process.env.JWT_SECRET?.trim();
  if (!secret) {
    throw new Error("JWT_SECRET is required");
  }
  return secret;
}

function parseStartingCashBalance(value: string | undefined): number {
  const parsed = Number(value ?? 100_000);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid STARTING_CASH_BALANCE: ${value}`);
  }
  return parsed;
}

function parseCorsOrigins(value: string | undefined): string | string[] {
  const raw = (value ?? "http://localhost:5173").trim();
  if (raw === "*") {
    return "*";
  }
  const origins = raw
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  if (origins.length === 0) {
    return "http://localhost:5173";
  }
  return origins.length === 1 ? origins[0]! : origins;
}

function parsePositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  const parsed = Number(raw ?? fallback);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${name}: ${raw}`);
  }
  return parsed;
}

/** Express "trust proxy": hops of reverse proxy in front of the app (Railway has one). */
function parseTrustProxy(value: string | undefined, isProd: boolean): number | boolean {
  if (value === undefined || value.trim() === "") return isProd ? 1 : false;
  if (value === "true") return true;
  if (value === "false") return false;
  const hops = Number(value);
  if (!Number.isInteger(hops) || hops < 0) {
    throw new Error(`Invalid TRUST_PROXY: ${value}`);
  }
  return hops;
}

/**
 * Where live strategy runs are evaluated:
 * - "inline": a scheduler inside the API process (default; simplest for local dev).
 * - "worker": a separate `worker.ts` process; the API only records heartbeats.
 * - "heartbeat": legacy, evaluated inside `POST .../heartbeat` while a browser has the tab open.
 */
export type LiveRunnerMode = "inline" | "worker" | "heartbeat";

function parseLiveRunnerMode(value: string | undefined): LiveRunnerMode {
  const mode = (value ?? "inline").trim();
  if (mode === "inline" || mode === "worker" || mode === "heartbeat") return mode;
  throw new Error(`Invalid LIVE_RUNNER_MODE: ${value}`);
}

/**
 * Which running runs the scheduler skips while nobody has the Strategies tab open:
 * - "demo": only throwaway demo accounts (default), so idle demos don't poll exchanges.
 * - "all": every run, like the old heartbeat-only behaviour.
 * - "none": every run advances on bar close regardless of presence.
 */
export type LiveRunPresenceGate = "demo" | "all" | "none";

function parsePresenceGate(value: string | undefined): LiveRunPresenceGate {
  const gate = (value ?? "demo").trim();
  if (gate === "demo" || gate === "all" || gate === "none") return gate;
  throw new Error(`Invalid LIVE_RUN_PRESENCE_GATE: ${value}`);
}

const isProd = process.env.NODE_ENV === "production";

export const config = {
  port: parsePort(process.env.PORT, 3001),
  nodeEnv: process.env.NODE_ENV ?? "development",
  databaseUrl: requireDatabaseUrl(),
  corsOrigin: parseCorsOrigins(process.env.CORS_ORIGIN),
  exchange: process.env.EXCHANGE ?? "gemini",
  /**
   * "synthetic" swaps every exchange for deterministic offline prices and skips the
   * upstream Gemini socket. Used by the end-to-end suite; never set in production.
   */
  marketData: process.env.MARKET_DATA === "synthetic" ? "synthetic" : "live",
  geminiBaseUrl: process.env.GEMINI_BASE_URL ?? "https://api.gemini.com",
  geminiWsUrl: process.env.GEMINI_WS_URL ?? "wss://ws.gemini.com",
  coinbaseBaseUrl: process.env.COINBASE_BASE_URL ?? "https://api.coinbase.com",
  jwtSecret: requireJwtSecret(),
  jwtExpiresIn: process.env.JWT_EXPIRES_IN ?? "7d",
  startingCashBalance: parseStartingCashBalance(process.env.STARTING_CASH_BALANCE),
  isDev: (process.env.NODE_ENV ?? "development") !== "production",
  isProd,
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY, isProd),
  /** "Try demo" creates throwaway accounts that are deleted after demoTtlHours. */
  demoEnabled: process.env.DEMO_ENABLED !== "false",
  demoTtlHours: parsePositiveInt("DEMO_TTL_HOURS", 24),
  /** Postgres pool size per process. Keep API + worker under the database's connection limit. */
  databasePoolMax: parsePositiveInt("DATABASE_POOL_MAX", 10),
  liveRunner: {
    mode: parseLiveRunnerMode(process.env.LIVE_RUNNER_MODE),
    presenceGate: parsePresenceGate(process.env.LIVE_RUN_PRESENCE_GATE),
    /** How often the scheduler checks for runs whose next bar has closed. */
    pollMs: parsePositiveInt("LIVE_RUNNER_POLL_MS", 15_000),
    /** Wait this long after a bar's close before reading it, so the exchange has published it. */
    barCloseGraceMs: parsePositiveInt("LIVE_RUNNER_GRACE_MS", 10_000),
  },
  rateLimits: {
    /** New accounts (register + demo) per IP per hour. */
    signupsPerHour: parsePositiveInt("RATE_LIMIT_SIGNUPS_PER_HOUR", 10),
    /** Login attempts per IP per 15 minutes. */
    loginsPer15Min: parsePositiveInt("RATE_LIMIT_LOGINS_PER_15_MIN", 20),
    /** Backtests per user per hour (each can use up to 15s of CPU). */
    backtestsPerHour: parsePositiveInt("RATE_LIMIT_BACKTESTS_PER_HOUR", 30),
    /** Strategy validations (sandbox dry runs) per user per 10 minutes. */
    validationsPer10Min: parsePositiveInt("RATE_LIMIT_VALIDATIONS_PER_10_MIN", 60),
  },
} as const;

export type Config = typeof config;
