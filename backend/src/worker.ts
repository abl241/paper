import { closePool, verifyDatabaseConnection } from "./config/database.js";
import { config } from "./config/index.js";
import { liveRunnerService } from "./services/strategy/liveRunner.service.js";
import { logger } from "./utils/logger.js";
import { LiveRunScheduler } from "./worker/liveRunScheduler.js";

/**
 * Background worker: evaluates live strategy runs on bar close, with or without a browser
 * open. Same package and database as the API; they share state only through Postgres.
 * Migrations stay with the API, so start the API (or run it once) before the worker.
 */
async function start(): Promise<void> {
  if (config.liveRunner.mode !== "worker") {
    logger.warn(
      "worker",
      `LIVE_RUNNER_MODE is "${config.liveRunner.mode}": set it to "worker" on both the API and the worker, or the API will also evaluate runs`,
    );
  }

  await verifyDatabaseConnection();
  logger.info("worker", "database connected");

  const scheduler = new LiveRunScheduler();
  await scheduler.start();

  const shutdown = async (signal: string) => {
    logger.info("worker", `received ${signal}, shutting down`);
    await scheduler.stop();
    liveRunnerService.disposeStrategies();
    await closePool();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

start().catch((err) => {
  logger.error("worker", "failed to start", err);
  process.exit(1);
});
