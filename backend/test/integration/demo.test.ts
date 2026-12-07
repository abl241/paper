import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ApiErrorBody, ApiResponse, AuthResponse, StrategySummary } from "@paper/shared";
import { pool } from "../../src/config/database.js";
import { authService } from "../../src/services/auth/auth.service.js";
import { STRATEGY_TEMPLATES } from "../../src/services/strategy/templates.js";
import { useTestDatabase } from "../helpers/db.js";
import { createAccount } from "../helpers/fixtures.js";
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
