import type { PoolClient } from "pg";
import { pool } from "../config/database.js";
import { config } from "../config/index.js";
import { findAllRunningStrategyRuns } from "../models/strategy-run.model.js";
import { marketService } from "../services/market/market.service.js";
import { resolveBacktestInterval } from "../services/research/candleInterval.js";
import {
  candlesToBars,
  intervalSeconds,
  liveRunnerService,
  type LiveRunnerService,
  type PrefetchedBars,
} from "../services/strategy/liveRunner.service.js";
import type { PreferredExchange } from "../types/settings.js";
import type { StrategyRunRecord } from "../types/strategyRun.js";
import { logger } from "../utils/logger.js";

/** `pg_try_advisory_lock` key held by the one active scheduler ("paper" in ASCII). */
export const LIVE_RUN_SCHEDULER_LOCK_ID = 0x7061706572;

/** After a failed evaluation, wait this long (or one bar, if shorter) before retrying a run. */
const MAX_ERROR_BACKOFF_MS = 5 * 60 * 1000;
/**
 * A due run whose next bar the exchange hasn't published yet (lag, or no trades in the
 * bar) is checked again after this long (or one bar, if shorter), not on every poll.
 */
const MAX_MISSING_BAR_RETRY_MS = 60 * 1000;

export interface SchedulerPassResult {
  /** Running runs seen this pass. */
  running: number;
  /** Runs skipped because they need a browser open and none is. */
  awaitingPresence: number;
  /** Runs whose next bar had closed and were evaluated. */
  evaluated: number;
  /** Evaluated runs that recorded an error. */
  failed: number;
}

export interface LiveRunSchedulerOptions {
  runner?: LiveRunnerService;
  pollMs?: number;
  barCloseGraceMs?: number;
  now?: () => number;
}

/**
 * Evaluates running strategy runs on bar close, outside any HTTP request.
 *
 * Every `pollMs` it loads running runs, drops the ones that need a browser open and don't
 * have one, and keeps those whose next bar has closed (plus a grace period for the exchange
 * to publish it). Due runs are grouped by (exchange, symbol, interval) so each candle series
 * is synced once, then each run goes through `liveRunnerService.advanceRun`, which takes the
 * run's row lock: a bar is never filled twice even if a heartbeat or a second scheduler races.
 *
 * `start()` also takes a session advisory lock so only one scheduler is active across API
 * replicas and worker processes; the others idle and retry (e.g. during a deploy overlap).
 */
export class LiveRunScheduler {
  private readonly runner: LiveRunnerService;
  private readonly pollMs: number;
  private readonly graceMs: number;
  private readonly now: () => number;
  /** runId → epoch ms before which a failing run is not retried. */
  private readonly retryAfter = new Map<string, number>();

  private timer: NodeJS.Timeout | null = null;
  private lockClient: PoolClient | null = null;
  private stopped = true;
  /** Set by stop(); a pass in progress finishes its current run and returns. */
  private stopping = false;
  private inFlight: Promise<unknown> | null = null;

  constructor(options: LiveRunSchedulerOptions = {}) {
    this.runner = options.runner ?? liveRunnerService;
    this.pollMs = options.pollMs ?? config.liveRunner.pollMs;
    this.graceMs = options.barCloseGraceMs ?? config.liveRunner.barCloseGraceMs;
    this.now = options.now ?? Date.now;
  }

  /** True while this instance holds the advisory lock and is the one evaluating runs. */
  get active(): boolean {
    return this.lockClient !== null;
  }

  /** Begin polling. Resolves once the first attempt to become the active scheduler finishes. */
  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    this.stopping = false;
    logger.info("scheduler", "live run scheduler starting", {
      pollMs: this.pollMs,
      presenceGate: this.runner.options.presenceGate,
    });
    await this.loop();
  }

  /** Stop polling, wait for the current pass, and release the advisory lock. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.inFlight?.catch(() => undefined);
    await this.releaseLock();
  }

  /** Earliest time (epoch ms) at which this run has a new closed bar worth reading. */
  nextDueAt(run: StrategyRunRecord, interval: string): number {
    if (!run.lastProcessedBarTime) return 0;
    const intervalMs = intervalSeconds(interval) * 1000;
    // Bar after the last processed one opens at +1 interval and closes at +2.
    return run.lastProcessedBarTime.getTime() + 2 * intervalMs + this.graceMs;
  }

  /** One scheduling pass. Public so tests (and a one-shot CLI) can drive it directly. */
  async runOnce(): Promise<SchedulerPassResult> {
    const result: SchedulerPassResult = {
      running: 0,
      awaitingPresence: 0,
      evaluated: 0,
      failed: 0,
    };
    const now = this.now();
    const runs = await findAllRunningStrategyRuns();
    result.running = runs.length;

    const live = new Set(runs.map((run) => run.id));
    for (const runId of this.retryAfter.keys()) {
      if (!live.has(runId)) this.retryAfter.delete(runId);
    }

    const groups = new Map<
      string,
      { exchange: PreferredExchange; symbol: string; interval: string; runs: StrategyRunRecord[] }
    >();
    for (const run of runs) {
      if (!this.runner.shouldScheduleRun(run)) {
        result.awaitingPresence += 1;
        continue;
      }
      // Best guess from the run row; advanceRun re-resolves and refetches if the
      // portfolio's exchange changed since the run started.
      const exchange = (run.exchange ?? config.exchange) as PreferredExchange;
      const { interval } = resolveBacktestInterval(run.timeframe, exchange);
      if (now < this.nextDueAt(run, interval)) continue;
      if (now < (this.retryAfter.get(run.id) ?? 0)) continue;

      const key = `${exchange}|${run.symbol}|${interval}`;
      const group = groups.get(key) ?? { exchange, symbol: run.symbol, interval, runs: [] };
      group.runs.push(run);
      groups.set(key, group);
    }

    for (const group of groups.values()) {
      let prefetched: PrefetchedBars | undefined;
      try {
        const candles = await marketService.getCandles(
          group.symbol,
          group.interval,
          group.exchange,
        );
        prefetched = {
          exchange: group.exchange,
          interval: group.interval,
          bars: candlesToBars(candles),
        };
      } catch (error) {
        // Let each run fetch on its own: advanceRun records the failure on the run.
        logger.warn("scheduler", "candle sync failed", {
          exchange: group.exchange,
          symbol: group.symbol,
          interval: group.interval,
          error: error instanceof Error ? error.message : String(error),
        });
      }

      for (const run of group.runs) {
        if (this.stopping) {
          // Shutting down mid-pass: leave the rest for the next active scheduler.
          return result;
        }
        result.evaluated += 1;
        try {
          const saved = await this.runner.advanceRun(run, prefetched);
          const advanced =
            saved.lastProcessedBarTime?.getTime() !==
            run.lastProcessedBarTime?.getTime();
          const intervalMs = intervalSeconds(group.interval) * 1000;
          if (advanced) {
            this.retryAfter.delete(run.id);
          } else if (
            saved.lastError &&
            saved.updatedAt.getTime() !== run.updatedAt.getTime()
          ) {
            // Only the error path writes the row without advancing it.
            result.failed += 1;
            this.retryAfter.set(run.id, now + Math.min(intervalMs, MAX_ERROR_BACKOFF_MS));
          } else {
            this.retryAfter.set(run.id, now + Math.min(intervalMs, MAX_MISSING_BAR_RETRY_MS));
          }
        } catch (error) {
          result.failed += 1;
          this.retryAfter.set(run.id, now + MAX_ERROR_BACKOFF_MS);
          logger.error("scheduler", "run evaluation crashed", error);
        }
      }
    }

    return result;
  }

  private async loop(): Promise<void> {
    if (this.stopped) return;
    const pass = this.tryPass();
    this.inFlight = pass;
    await pass;
    this.inFlight = null;
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.loop(), this.pollMs);
    this.timer.unref?.();
  }

  private async tryPass(): Promise<void> {
    try {
      if (!(await this.ensureLock())) return;
      const result = await this.runOnce();
      if (result.evaluated > 0) {
        logger.info("scheduler", "pass complete", { ...result });
      }
    } catch (error) {
      logger.error("scheduler", "pass failed", error);
    }
  }

  /** Hold the advisory lock on a dedicated connection; false while another scheduler has it. */
  private async ensureLock(): Promise<boolean> {
    if (this.lockClient) return true;
    const client = await pool.connect();
    try {
      const { rows } = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_lock($1) AS locked",
        [LIVE_RUN_SCHEDULER_LOCK_ID],
      );
      if (!rows[0]?.locked) {
        client.release();
        return false;
      }
    } catch (error) {
      client.release();
      throw error;
    }
    client.on("error", (error) => {
      // Lost the connection, and with it the lock: reacquire on the next pass.
      logger.error("scheduler", "lock connection lost", error);
      if (this.lockClient === client) this.lockClient = null;
      client.release(error);
    });
    this.lockClient = client;
    logger.info("scheduler", "became the active live run scheduler");
    return true;
  }

  private async releaseLock(): Promise<void> {
    const client = this.lockClient;
    this.lockClient = null;
    if (!client) return;
    try {
      await client.query("SELECT pg_advisory_unlock($1)", [LIVE_RUN_SCHEDULER_LOCK_ID]);
    } finally {
      client.release();
    }
  }
}
