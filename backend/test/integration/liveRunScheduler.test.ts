import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import { pool } from "../../src/config/database.js";
import type { LiveRunPresenceGate } from "../../src/config/index.js";
import { LiveRunnerService } from "../../src/services/strategy/liveRunner.service.js";
import { LiveRunScheduler } from "../../src/worker/liveRunScheduler.js";
import { useTestDatabase } from "../helpers/db.js";
import { installFakeExchange, type FakeBar, type FakeExchange } from "../helpers/fakeExchange.js";
import {
  createAccount,
  createTestStrategy,
  hourlyTimes,
  type TestAccount,
} from "../helpers/fixtures.js";

useTestDatabase();

/** Buys 0.1 on every green bar, whatever it holds: a bar evaluated twice fills twice. */
const BUY_GREEN = `export default function strategy(ctx: StrategyContext) {
  const bar = ctx.bars[ctx.bars.length - 1];
  if (bar.close > bar.open) ctx.buy({ quantity: 0.1 });
}`;

const SYMBOL = "BTC-USD";
const INTERVAL = "1h";
const HOUR_MS = 3_600_000;
const GRACE_MS = 10_000;
const times = hourlyTimes(40);
const ARM_INDEX = 29;
const ARM_MS = times[ARM_INDEX] * 1000;

const flat = (time: number, price = 100): FakeBar => ({ time, open: price, close: price });
const green = (time: number): FakeBar => ({ time, open: 100, close: 110 });

/** Every runner built here; their isolates are freed after the file. */
const runners: LiveRunnerService[] = [];
function workerRunner(presenceGate: LiveRunPresenceGate = "demo"): LiveRunnerService {
  const runner = new LiveRunnerService({ mode: "worker", presenceGate });
  runners.push(runner);
  return runner;
}

function scheduler(runner: LiveRunnerService, now?: () => number): LiveRunScheduler {
  return new LiveRunScheduler({ runner, pollMs: 60_000, barCloseGraceMs: GRACE_MS, now });
}

after(() => {
  for (const runner of runners) runner.disposeStrategies();
});

describe("LiveRunScheduler", () => {
  let exchange: FakeExchange;
  let account: TestAccount;

  beforeEach(async () => {
    exchange = installFakeExchange("gemini");
    exchange.setTicker(SYMBOL, { bid: 200, ask: 201 });
    exchange.setBars(SYMBOL, INTERVAL, times.slice(0, ARM_INDEX + 1).map((t) => flat(t)));
    account = await createAccount();
  });

  async function arm(runner: LiveRunnerService, target: TestAccount = account) {
    const strategy = await createTestStrategy(target.userId, BUY_GREEN);
    return runner.start(target.userId, target.portfolioId, {
      strategyId: strategy.id,
      symbol: SYMBOL,
    });
  }

  /** Pretend the browser closed long ago. */
  async function closeBrowser(runId: string) {
    await pool.query(
      "UPDATE strategy_runs SET last_heartbeat_at = NOW() - INTERVAL '1 hour' WHERE id = $1",
      [runId],
    );
  }

  async function makeDemo(target: TestAccount) {
    await pool.query("UPDATE users SET is_demo = TRUE WHERE id = $1", [target.userId]);
  }

  it("advances a run on bar close with no browser open, without faking presence", async () => {
    const runner = workerRunner();
    const run = await arm(runner);
    await closeBrowser(run.id);
    exchange.appendBars(SYMBOL, INTERVAL, [green(times[30]), flat(times[31])]);

    const pass = await scheduler(runner).runOnce();
    assert.deepEqual(pass, { running: 1, awaitingPresence: 0, evaluated: 1, failed: 0 });

    const view = await runner.getActive(account.userId, account.portfolioId);
    assert.equal(view?.trades.length, 1, view?.logs.join("\n"));
    assert.equal(view?.trades[0].executionPrice, 100); // catch-up fill at bar 31's open
    assert.equal(view?.lastProcessedBarTime, new Date(times[31] * 1000).toISOString());
    assert.equal(view?.presence, "idle");
    assert.equal(view?.evaluation, "background");
  });

  it("waits for the next bar's close plus the grace period", async () => {
    const runner = workerRunner();
    const run = await arm(runner);
    await closeBrowser(run.id);
    exchange.appendBars(SYMBOL, INTERVAL, [green(times[30])]);

    const nextClose = ARM_MS + 2 * HOUR_MS;
    const early = await scheduler(runner, () => nextClose + GRACE_MS - 1).runOnce();
    assert.equal(early.evaluated, 0);

    const due = await scheduler(runner, () => nextClose + GRACE_MS).runOnce();
    assert.equal(due.evaluated, 1);
    const view = await runner.getActive(account.userId, account.portfolioId);
    assert.equal(view?.trades.length, 1);
  });

  it("syncs each candle series once for every run on it", async () => {
    const runner = workerRunner();
    const other = await createAccount();
    await arm(runner);
    await arm(runner, other);
    exchange.appendBars(SYMBOL, INTERVAL, [green(times[30]), flat(times[31])]);

    const before = exchange.calls.getCandles;
    const pass = await scheduler(runner).runOnce();
    assert.equal(pass.evaluated, 2);
    assert.equal(exchange.calls.getCandles - before, 1);

    for (const target of [account, other]) {
      const view = await runner.getActive(target.userId, target.portfolioId);
      assert.equal(view?.trades.length, 1);
    }
  });

  it("does not reprocess a bar, and waits before re-checking for an unpublished bar", async () => {
    const runner = workerRunner();
    await arm(runner);
    exchange.appendBars(SYMBOL, INTERVAL, [green(times[30]), flat(times[31])]);

    let now = Date.now();
    const tasks = scheduler(runner, () => now);
    assert.equal((await tasks.runOnce()).evaluated, 1);
    // By the wall clock bar 32 has closed, but the fake exchange never publishes it.
    assert.equal((await tasks.runOnce()).evaluated, 1);
    assert.equal((await tasks.runOnce()).evaluated, 0);
    now += 60_000;
    assert.equal((await tasks.runOnce()).evaluated, 1);

    const view = await runner.getActive(account.userId, account.portfolioId);
    assert.equal(view?.trades.length, 1);
    assert.equal(view?.lastProcessedBarTime, new Date(times[31] * 1000).toISOString());
  });

  it("two schedulers racing fill each bar once", async () => {
    const runner = workerRunner();
    await arm(runner);
    exchange.appendBars(SYMBOL, INTERVAL, [green(times[30]), flat(times[31])]);

    await Promise.all([scheduler(runner).runOnce(), scheduler(workerRunner()).runOnce()]);

    const view = await runner.getActive(account.userId, account.portfolioId);
    assert.equal(view?.trades.length, 1);
  });

  it("a heartbeat racing the scheduler fills each bar once", async () => {
    const runner = workerRunner();
    const legacy = new LiveRunnerService({ mode: "heartbeat", presenceGate: "all" });
    runners.push(legacy);
    await arm(runner);
    exchange.appendBars(SYMBOL, INTERVAL, [green(times[30]), flat(times[31])]);

    await Promise.all([
      scheduler(runner).runOnce(),
      legacy.heartbeat(account.userId, account.portfolioId),
    ]);

    const view = await runner.getActive(account.userId, account.portfolioId);
    assert.equal(view?.trades.length, 1);
  });

  it("in worker mode a heartbeat records presence but never evaluates", async () => {
    const runner = workerRunner();
    const run = await arm(runner);
    await closeBrowser(run.id);
    exchange.appendBars(SYMBOL, INTERVAL, [green(times[30]), flat(times[31])]);

    const beat = await runner.heartbeat(account.userId, account.portfolioId);
    assert.equal(beat?.trades.length, 0);
    assert.equal(beat?.presence, "active");
    assert.equal(beat?.lastProcessedBarTime, new Date(ARM_MS).toISOString());
  });

  describe("presence gate", () => {
    it('"demo": idle demo runs wait for a browser; other runs advance', async () => {
      const runner = workerRunner("demo");
      const demo = await createAccount();
      await makeDemo(demo);
      const demoRun = await arm(runner, demo);
      const realRun = await arm(runner);
      await closeBrowser(demoRun.id);
      await closeBrowser(realRun.id);
      exchange.appendBars(SYMBOL, INTERVAL, [green(times[30]), flat(times[31])]);

      const tasks = scheduler(runner);
      const idle = await tasks.runOnce();
      assert.equal(idle.awaitingPresence, 1);
      assert.equal(idle.evaluated, 1);
      const demoView = await runner.getActive(demo.userId, demo.portfolioId);
      assert.equal(demoView?.trades.length, 0);
      assert.equal(demoView?.evaluation, "presence");

      // The demo user opens the Strategies tab: the next pass catches the run up.
      await runner.heartbeat(demo.userId, demo.portfolioId);
      const present = await tasks.runOnce();
      assert.equal(present.awaitingPresence, 0);
      const caughtUp = await runner.getActive(demo.userId, demo.portfolioId);
      assert.equal(caughtUp?.trades.length, 1);
    });

    it('"all": every idle run waits', async () => {
      const runner = workerRunner("all");
      const run = await arm(runner);
      await closeBrowser(run.id);
      exchange.appendBars(SYMBOL, INTERVAL, [green(times[30]), flat(times[31])]);

      const pass = await scheduler(runner).runOnce();
      assert.equal(pass.awaitingPresence, 1);
      assert.equal(pass.evaluated, 0);
    });

    it('"none": idle demo runs advance too', async () => {
      const runner = workerRunner("none");
      await makeDemo(account);
      const run = await arm(runner);
      await closeBrowser(run.id);
      exchange.appendBars(SYMBOL, INTERVAL, [green(times[30]), flat(times[31])]);

      const pass = await scheduler(runner).runOnce();
      assert.equal(pass.evaluated, 1);
      const view = await runner.getActive(account.userId, account.portfolioId);
      assert.equal(view?.evaluation, "background");
    });
  });

  it("records strategy errors and backs off before retrying", async () => {
    const runner = workerRunner();
    const strategy = await createTestStrategy(
      account.userId,
      `export default function strategy(ctx: StrategyContext) {
        if (ctx.bars.length > 30) throw new Error("kaboom");
      }`,
    );
    await runner.start(account.userId, account.portfolioId, {
      strategyId: strategy.id,
      symbol: SYMBOL,
    });
    exchange.appendBars(SYMBOL, INTERVAL, [flat(times[30]), flat(times[31])]);

    let now = Date.now();
    const tasks = scheduler(runner, () => now);
    const first = await tasks.runOnce();
    assert.equal(first.failed, 1);
    const view = await runner.getActive(account.userId, account.portfolioId);
    assert.equal(view?.lastError, "kaboom");
    assert.equal(view?.lastProcessedBarTime, new Date(ARM_MS).toISOString());

    const soon = await tasks.runOnce();
    assert.equal(soon.evaluated, 0);

    now += 5 * 60 * 1000;
    const later = await tasks.runOnce();
    assert.equal(later.evaluated, 1);
  });

  it("skips stopped runs", async () => {
    const runner = workerRunner();
    await arm(runner);
    await runner.stop(account.userId, account.portfolioId);
    exchange.appendBars(SYMBOL, INTERVAL, [green(times[30]), flat(times[31])]);

    const pass = await scheduler(runner).runOnce();
    assert.equal(pass.running, 0);
  });

  it("only one scheduler holds the advisory lock at a time", async () => {
    const first = scheduler(workerRunner());
    const second = scheduler(workerRunner());
    try {
      await first.start();
      await second.start();
      assert.equal(first.active, true);
      assert.equal(second.active, false);
    } finally {
      await second.stop();
      await first.stop();
    }
    assert.equal(first.active, false);
  });
});
