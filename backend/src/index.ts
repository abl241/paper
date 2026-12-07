import { createServer } from "node:http";
import { createApp } from "./app.js";
import { config } from "./config/index.js";
import { closePool, verifyDatabaseConnection } from "./config/database.js";
import { logger } from "./utils/logger.js";
import { authService } from "./services/auth/auth.service.js";
import { candleService } from "./services/market/candle.service.js";
import { liveRunnerService } from "./services/strategy/liveRunner.service.js";
import { orderMatcher } from "./services/trading/orderMatcher.js";
import { runMigrations } from "./db/migrate.js";
import { LiveRunScheduler } from "./worker/liveRunScheduler.js";
import {
  attachWebSocketServer,
  shutdownWebSocketServer,
} from "./websocket/server.js";

async function start(): Promise<void> {
  await verifyDatabaseConnection();
  logger.info("database", "connected");

  await runMigrations();

  // Expired demos are also swept whenever a new demo starts. No timer: on Neon's free
  // tier an hourly query would wake the database around the clock.
  await authService.deleteExpiredDemoAccounts();
  // Candle retention: at most once a day, here and after candle syncs (same reason, no timer).
  await candleService.pruneIfDue();
  // Polls quotes only while resting limit orders exist.
  await orderMatcher.start();

  const app = createApp();
  const server = createServer(app);
  const wss = attachWebSocketServer(server);

  server.listen(config.port, () => {
    logger.info("backend", "listening", { port: config.port, env: config.nodeEnv });
  });

  // "inline": evaluate live runs on bar close inside this process. "worker" leaves that to
  // `worker.ts`; "heartbeat" evaluates only inside heartbeat requests.
  const scheduler =
    config.liveRunner.mode === "inline" ? new LiveRunScheduler() : null;
  await scheduler?.start();

  const shutdown = async (signal: string) => {
    logger.info("backend", `received ${signal}, shutting down`);
    await shutdownWebSocketServer(wss);
    server.close();
    orderMatcher.stop();
    liveRunnerService.disposeStrategies();
    await closePool();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

start().catch((err) => {
  logger.error("backend", "failed to start", err);
  process.exit(1);
});
