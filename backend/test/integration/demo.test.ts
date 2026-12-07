import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  ApiErrorBody,
  ApiResponse,
  AuthResponse,
  PerformanceStats,
  RoundTrip,
  StrategySummary,
} from "@paper/shared";
import { pool } from "../../src/config/database.js";
import { authService } from "../../src/services/auth/auth.service.js";
import { STRATEGY_TEMPLATES } from "../../src/services/strategy/templates.js";
import { useTestDatabase } from "../helpers/db.js";
import { installFakeExchange } from "../helpers/fakeExchange.js";
import { createAccount, hourlyTimes } from "../helpers/fixtures.js";
import { useTestServer } from "../helpers/http.js";

useTestDatabase();
const api = useTestServer();

async function countUsers(): Promise<number> {
  const result = await pool.query<{ n: string }>("SELECT COUNT(*) AS n FROM users");
  return Number(result.rows[0].n);
}

describe("demo accounts", () => {
  it("POST /auth/demo signs in a fresh demo user seeded with every template", async () => {
    const res = await api.request<ApiResponse<AuthResponse>>("POST", "/auth/demo");
    assert.equal(res.status, 201);
    const { token, user } = res.body.data;
    assert.equal(user.isDemo, true);
    assert.match(user.username, /^demo_[0-9a-f]{12}$/);

    const strategies = await api.request<ApiResponse<StrategySummary[]>>("GET", "/strategies", {
      token,
    });
    assert.equal(strategies.body.data.length, STRATEGY_TEMPLATES.length);

    const portfolios = await api.request<ApiResponse<unknown[]>>("GET", "/portfolios", { token });
    assert.equal(portfolios.body.data.length, 1);
  });

  it("seeds two weeks of history through the real fill, catch-up and backtest paths", async () => {
    const exchange = installFakeExchange("gemini");
    // 20 days of hourly bars; a slow sine wave so the SMA crossover flips a few times.
    const times = hourlyTimes(20 * 24, 20 * 24);
    for (const [symbol, base] of [["BTC-USD", 60_000], ["ETH-USD", 3_000], ["SOL-USD", 150], ["LINK-USD", 15]] as const) {
      exchange.setTicker(symbol, { bid: base, ask: base * 1.0005 });
      exchange.setBars(
        symbol,
        "1h",
        times.map((time, i) => {
          const close = base * (1 + 0.08 * Math.sin(i / 30));
          return { time, open: close * 0.999, close };
        }),
      );
    }

    const { user, token } = await authService.createDemoAccount();

    const trades = await pool.query<{ symbol: string; strategy_run_id: string | null; executed_at: Date }>(
      `SELECT t.symbol, t.strategy_run_id, t.executed_at FROM trades t
       JOIN portfolios p ON p.id = t.portfolio_id WHERE p.user_id = $1`,
      [user.id],
    );
    const manual = trades.rows.filter((t) => t.strategy_run_id === null);
    const fromStrategy = trades.rows.filter((t) => t.strategy_run_id !== null);
    assert.equal(manual.length, 4);
    assert.ok(fromStrategy.length > 0, "the live run should have replayed bars into fills");
    const dayAgo = Date.now() - 24 * 3600 * 1000;
    assert.ok(manual.every((t) => t.executed_at.getTime() < dayAgo), "manual fills are stamped in the past");

    const runs = await pool.query("SELECT 1 FROM strategy_runs WHERE user_id = $1 AND status = 'running'", [user.id]);
    assert.equal(runs.rowCount, 1);
    const backtests = await pool.query("SELECT 1 FROM backtests WHERE user_id = $1", [user.id]);
    assert.equal(backtests.rowCount, 1);
    const unvalidated = await pool.query(
      "SELECT 1 FROM strategies WHERE user_id = $1 AND validation_status <> 'valid'",
      [user.id],
    );
    assert.equal(unvalidated.rowCount, 0);

    // The analytics endpoints read the same history.
    const portfolio = await pool.query<{ id: string }>(
      "SELECT id FROM portfolios WHERE user_id = $1",
      [user.id],
    );
    const portfolioId = portfolio.rows[0].id;
    const journal = await api.request<ApiResponse<RoundTrip[]>>(
      "GET",
      `/portfolios/${portfolioId}/journal`,
      { token },
    );
    assert.equal(journal.status, 200);
    const eth = journal.body.data.find((t) => t.symbol === "ETH-USD" && t.source === "manual");
    assert.ok(eth, "the manual ETH position shows up as a round trip");
    assert.equal(eth.status, "open", "selling 40% leaves the ETH round trip open");
    assert.ok(eth.quantitySold > 0 && eth.quantityOpen > 0);
    const fills = journal.body.data.reduce((n, t) => n + t.fillCount, 0);
    assert.equal(fills, trades.rows.length, "every fill lands in exactly one round trip");

    const perf = await api.request<ApiResponse<PerformanceStats>>(
      "GET",
      `/portfolios/${portfolioId}/performance`,
      { token },
    );
    assert.equal(perf.status, 200);
    const { risk } = perf.body.data;
    assert.equal(risk.benchmarkSymbol, "BTC-USD");
    assert.ok(risk.maxDrawdownPct <= 0);
    assert.equal(risk.sampleInterval, "1d");
    assert.ok(perf.body.data.equityCurve.some((p) => p.benchmark != null));
  });

  it("each visitor gets a separate account", async () => {
    const a = await authService.createDemoAccount();
    const b = await authService.createDemoAccount();
    assert.notEqual(a.user.id, b.user.id);
  });

  it("demo accounts cannot be logged into with a password", async () => {
    const { user } = await authService.createDemoAccount();
    const res = await api.request<ApiErrorBody>("POST", "/auth/login", {
      body: { email: user.email, password: "anything-at-all" },
    });
    assert.equal(res.status, 401);
  });

  it("cleanup deletes expired demo accounts and everything they own, nothing else", async () => {
    const regular = await createAccount();
    const old = await authService.createDemoAccount();
    const fresh = await authService.createDemoAccount();
    await pool.query("UPDATE users SET created_at = NOW() - INTERVAL '25 hours' WHERE id = ANY($1)", [
      [old.user.id, regular.userId],
    ]);

    assert.equal(await authService.deleteExpiredDemoAccounts(), 1);

    const remaining = await pool.query<{ id: string }>("SELECT id FROM users ORDER BY id");
    assert.deepEqual(
      remaining.rows.map((row) => row.id).sort(),
      [regular.userId, fresh.user.id].sort(),
    );
    const orphans = await pool.query("SELECT 1 FROM strategies WHERE user_id = $1", [old.user.id]);
    assert.equal(orphans.rowCount, 0);
    assert.equal(await countUsers(), 2);
  });
});
