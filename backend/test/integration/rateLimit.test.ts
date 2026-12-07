import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ApiErrorBody } from "@paper/shared";
import { config } from "../../src/config/index.js";
import { useTestDatabase } from "../helpers/db.js";
import { useTestServer } from "../helpers/http.js";

// Each test file runs in its own process, so these counters start at zero.
useTestDatabase();
const api = useTestServer();

describe("rate limits", () => {
  it("login attempts past the limit get a JSON 429", async () => {
    const attempt = () =>
      api.request<ApiErrorBody>("POST", "/auth/login", {
        body: { email: "nobody@example.com", password: "wrong-password" },
      });

    for (let i = 0; i < config.rateLimits.loginsPer15Min; i += 1) {
      assert.equal((await attempt()).status, 401);
    }
    const blocked = await attempt();
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error.code, "RATE_LIMITED");
  });

  it("the login limit does not block sign-ups", async () => {
    const res = await api.request("POST", "/auth/demo");
    assert.equal(res.status, 201);
  });
});
