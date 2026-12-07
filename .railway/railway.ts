import { defineRailway, github, preserve, project, service } from "railway/iac";
// This repository manages only its own resources in the environment. Other
// repositories export their own partial name.
// See https://docs.railway.com/infrastructure-as-code#multi-repo-projects
export const partial = "api";

// Live strategy runs are evaluated by a separate always-on worker service, not inside the
// API: the API sleeps when idle (sleepApplication), and a run must advance on bar close
// whether or not anyone has the site open. Both services build from the same repo and
// package and differ only in start command. They share state only through Postgres, and
// the worker holds a pg advisory lock, so a deploy overlap never runs two schedulers.
//
// Deploy order for the cutover: ship this config (API and worker both on
// LIVE_RUNNER_MODE=worker). Until the worker is up, runs simply wait and then catch up on
// every missed bar, so there is no gap in fills, only delay.
//
// Cost notes:
// - The worker polls Postgres every LIVE_RUNNER_POLL_MS (15 s), which keeps Neon's compute
//   awake while it runs. Raise the interval, or scale the worker to 0 replicas, to let Neon
//   suspend when nobody is trading.
// - Exchange traffic is one candle sync per (exchange, symbol, interval) per bar, plus one
//   ticker read per run that signals on the newest bar. Demo accounts stay presence-gated
//   (LIVE_RUN_PRESENCE_GATE=demo), so abandoned demos cost nothing.
// - Connections: API pool 6 + worker pool 4 stays under Neon's free-tier limit.
const liveRunnerEnv = {
  LIVE_RUNNER_MODE: "worker",
  LIVE_RUN_PRESENCE_GATE: "demo",
};

export default defineRailway(() => {
  const api = service("api", {
    source: github("abl241/paper", { branch: "main", checkSuites: false }),
    build: { buildEnvironment: "V3", builder: "NIXPACKS" },
    start: "npm run start -w backend",
    replicas: { "sfo": 1 },
    deploy: { sleepApplication: true, restartPolicyType: "ON_FAILURE", restartPolicyMaxRetries: 10 },
    env: {
      ...liveRunnerEnv,
      DATABASE_URL: preserve(),
      JWT_SECRET: preserve(),
      NODE_ENV: preserve(),
      CORS_ORIGIN: preserve(),
      JWT_EXPIRES_IN: preserve(),
      DATABASE_POOL_MAX: "6",
    },
  });

  const worker = service("worker", {
    source: github("abl241/paper", { branch: "main", checkSuites: false }),
    build: { buildEnvironment: "V3", builder: "NIXPACKS" },
    start: "npm run start:worker -w backend",
    replicas: { "sfo": 1 },
    // No public port and never asleep: it is the clock that advances live runs.
    deploy: { sleepApplication: false, restartPolicyType: "ALWAYS" },
    // Secrets come from the API service, so there is one place to rotate them.
    env: {
      ...liveRunnerEnv,
      DATABASE_URL: api.env.DATABASE_URL,
      JWT_SECRET: api.env.JWT_SECRET,
      NODE_ENV: api.env.NODE_ENV,
      DATABASE_POOL_MAX: "4",
    },
  });

  return project("paper", {
    variables: { managed: true },
    resources: [api, worker],
  });
});
