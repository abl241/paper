/**
 * Backend for the Playwright suite (frontend/e2e). Recreates a throwaway `*_e2e`
 * database, switches market data to the offline synthetic exchange, then starts the
 * normal server entrypoint. Settings come from env with test-friendly defaults.
 */
import pg from "pg";

const databaseUrl =
  process.env.E2E_DATABASE_URL ?? "postgresql://paper:paper@localhost:5433/paper_e2e";
const url = new URL(databaseUrl);
const databaseName = url.pathname.replace(/^\//, "");

// The database is dropped on every start; refuse anything that isn't clearly disposable.
if (!/^[a-z0-9_]+_e2e$/.test(databaseName)) {
  throw new Error(
    `Refusing to use database "${databaseName}" for e2e: name must end with "_e2e"`,
  );
}

const adminUrl = new URL(databaseUrl);
adminUrl.pathname = "/postgres";
const admin = new pg.Client({ connectionString: adminUrl.toString() });
await admin.connect();
await admin.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`);
await admin.query(`CREATE DATABASE ${databaseName}`);
await admin.end();

process.env.DATABASE_URL = databaseUrl;
process.env.MARKET_DATA = "synthetic";
process.env.PORT ??= "3101";
process.env.JWT_SECRET ??= "e2e-secret";
process.env.CORS_ORIGIN ??= "http://localhost:4173";
process.env.NODE_ENV ??= "development";
// Every test starts its own demo account from the same IP.
process.env.RATE_LIMIT_SIGNUPS_PER_HOUR ??= "1000";

await import("../src/index.js");
