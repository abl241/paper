# Paper

Paper trading for crypto, with a strategy engine that backtests and runs live on the same code.

Prices stream from Gemini and Coinbase. Orders fill at the real bid and ask against a simulated book, so you can trade, write a strategy in TypeScript, backtest it, and then let it trade a paper portfolio as new candles close. No exchange keys and no real money.

**[Try the live demo](https://paper-tau-ten.vercel.app/)**: one click, no sign-up. It opens a portfolio with two weeks of trades and a strategy already running. The account is deleted after 24 hours.

![Landing page with a live market board](docs/screenshots/landing.png)

## What it does

- **Markets.** Live quotes for every listed pair, 24h movers, sortable tables with sparklines, and a candlestick view per symbol with recent prints and your own fills overlaid.
- **Portfolios.** Separate paper books, each with its own cash, positions, trade history and marked-to-market equity curve. Market orders fill at the live ask (buys) or bid (sells), or, with slippage on, walk the venue's order book and pay the volume-weighted price of the levels they consume. Limit orders rest until the live quote crosses them and fill at their limit; they can be cancelled while open.
- **Strategy Lab.** A Monaco editor with typed autocomplete and hover docs for the strategy API, templates to start from, and a validate/dry-run step.
- **Research.** Backtests on historical candles with fees, reporting return against buy-and-hold, max drawdown, annualised Sharpe, profit factor, win rate and time in market.
- **Live runs.** Arm a strategy on a portfolio and it trades each closed candle. Come back after a few hours and it replays the bars it missed, in order, before carrying on.

| Portfolio | Backtest |
|---|---|
| ![Portfolio overview](docs/screenshots/portfolio.png) | ![Backtest results](docs/screenshots/research.png) |
| **Strategy Lab** | **Live strategy run** |
| ![Strategy editor](docs/screenshots/strategy-lab.png) | ![Live run with fills](docs/screenshots/live-run.png) |

## A strategy

A strategy is one exported function. It is called once per closed candle and may call `buy` or `sell`:

```ts
export default function strategy(ctx: StrategyContext) {
  const fast = ctx.indicator.sma(ctx.bars, Number(ctx.params.fastPeriod ?? 10));
  const slow = ctx.indicator.sma(ctx.bars, Number(ctx.params.slowPeriod ?? 30));

  if (fast > slow && ctx.position.size === 0) {
    ctx.buy({ fractionOfEquity: 0.25 });
  } else if (fast < slow && ctx.position.size > 0) {
    ctx.sell();
  }
}
```

An order placed on one bar fills at the next bar's open, in backtests and in live catch-up alike, so a strategy never trades on a price it could not have known.

Add `limitPrice` to rest a limit order instead, e.g. `ctx.buy({ fractionOfCash: 0.25, limitPrice: 60_000 })`. It stays open across bars until price reaches it; `ctx.openOrders` lists the strategy's resting orders and `ctx.cancelOrders()` pulls them.

## How it works

```
 Browser (React)                    API (Node, Express)                       Exchanges
 ───────────────                    ───────────────────                       ─────────
 Markets, charts  ◄── WebSocket ──  stream broker ◄─── one socket ─────────── Gemini WS
 Portfolio, Lab   ◄──── REST ─────  routes → services                         Gemini REST
 Research                           ├─ trading      (row-locked fills)        Coinbase REST
                                    ├─ live runner  (bar-close scheduler, catch-up fills)
                                    ├─ research     (backtest engine)
                                    ├─ strategy sandbox (isolated-vm)
                                    └─ candle store ──────► PostgreSQL
```

The parts that took the most thought:

**Running untrusted code.** Strategies are user-written TypeScript. They are transpiled with esbuild and run inside an `isolated-vm` isolate: a separate V8 heap capped at 32 MB, a CPU timeout on every call, and no `require`, network or filesystem. A backtest also has a wall-clock budget. The strategy sees a frozen `StrategyContext` and nothing else.

**One runtime for backtest and live.** Backtests and live runs share the sandbox, the indicator library and the order sizing code. Live runs are evaluated by a scheduler outside the request path: shortly after each bar closes it syncs that candle series once for every run on it, then evaluates each run. It runs inside the API process locally and as a separate worker process in production, with a Postgres advisory lock so only one scheduler is ever active. Demo accounts stay presence-gated (they only advance while the Strategies tab sends heartbeats), so abandoned demos make no exchange calls. Whenever a run falls behind, every closed bar since the last one processed is evaluated in order, filled at the next bar's open, and stamped with the bar's time, which keeps the history table and chart markers aligned with the candle that produced each signal.

**Keeping the books right.** Manual orders and strategy fills go through the same path, which takes row locks on the portfolio and position inside a transaction. Two orders racing for the same cash cannot both succeed. A live tick holds a lock on its run row, so the scheduler, a second scheduler during a deploy, or a legacy heartbeat never fill the same bar twice; if any fill in a tick fails, the whole tick rolls back and the error is recorded on the run.

**Market data.** The backend holds one upstream Gemini WebSocket and fans updates out to browsers, reference-counting subscriptions so symbols nobody is watching are dropped. Closed candles are written to Postgres once and read from there afterwards; gaps are fetched from the exchange, and Gemini's short history is extended with Coinbase candles for longer backtests.

**A shared contract.** `packages/shared` holds zod schemas for every request and TypeScript types for every response. The backend parses input with the schemas before a service runs, and a compile-time check (`backend/test/types/contract.ts`) fails the build if what the API returns drifts from the shared types.

## Stack

| | |
|---|---|
| Frontend | React 19, TypeScript, Vite, React Router, CSS Modules, Monaco, Lightweight Charts |
| Backend | Node 24, Express 5, TypeScript, zod, `ws`, isolated-vm, esbuild |
| Data | PostgreSQL with versioned SQL migrations |
| Testing | Node test runner, 110+ unit and integration tests against a real Postgres, Playwright end-to-end tests, GitHub Actions |
| Deploy | Railway (API, config as code in `.railway/`), Vercel (frontend), Neon (Postgres) |

## Tests

Unit tests cover the backtest engine (characterised against fixed series), indicator and sizing math, portfolio arithmetic and the sandbox. Integration tests run the HTTP API and services against a throwaway Postgres with a fake exchange, including concurrent fills, live-run catch-up, rate limits and demo seeding. CI runs typecheck, lint, tests, a production build and the end-to-end suite on every push.

```bash
docker compose up -d     # test Postgres on :5433
npm test
npm run lint
npm run typecheck
```

The suite truncates every table, so it refuses any database whose name does not end in `_test`. Point it elsewhere with `TEST_DATABASE_URL`.

End-to-end tests (`frontend/e2e`, Playwright) drive the real app in Chromium: the landing page and its market board, "Try the demo" landing on a seeded portfolio with positions and a moving equity curve, the seeded backtest's Sharpe and buy-and-hold stats in Research, and the Strategy Lab editor. Playwright starts the backend with `MARKET_DATA=synthetic`, an offline exchange whose prices are a fixed function of time, so runs never touch Gemini or Coinbase and seeding is deterministic. It uses a `paper_e2e` database on the same Postgres, dropped and recreated each run (override with `E2E_DATABASE_URL`; the name must end in `_e2e`).

```bash
docker compose up -d                          # same Postgres on :5433
npx playwright install chromium -w frontend   # once; or set PLAYWRIGHT_CHANNEL=chrome to use installed Chrome
npm run test:e2e
```

## Running locally

Needs Node 24 (`nvm use`) and PostgreSQL.

```bash
createdb paper_trading
cp .env.example .env     # set DATABASE_URL and JWT_SECRET
npm install
npm run dev              # API on :3001, web on :5173
```

Migrations run when the backend starts. A few things worth knowing:

- `@paper/shared` builds on `npm install`. If you change it while `npm run dev` is running, run `npm run build:shared`.
- `isolated-vm` is a native module tied to the Node version. After switching Node, run `npm rebuild isolated-vm`.
- Node must start with `--no-node-snapshot` for the sandbox. The `dev`, `start` and test scripts already pass it.
- Live strategy runs advance on bar close from a scheduler inside the API (`LIVE_RUNNER_MODE=inline`, the default). To run it as its own process like production, set `LIVE_RUNNER_MODE=worker` and start `npm run dev:worker -w backend` next to `npm run dev`.

## Layout

```
packages/shared/   request schemas and response types shared by both sides
backend/           API, exchange adapters, stream broker, sandbox, backtest engine, live runner
frontend/          React app
docs/              design notes and screenshots
```

## Limits

Slippage is opt-in per portfolio and only as deep as the book snapshot the venue returns: a market order larger than that depth is refused rather than filled at an invented price, and the book is read once, so the order's own impact on later quotes is not modelled. Limit orders fill whole or not at all (no partial fills), at their limit even when the quote gapped through, and only when a poll sees the quote cross: the matcher checks every 5 seconds while open orders exist, so a brief touch between polls can be missed. Cash and position size are not reserved while an order rests; placement refuses orders that the free balance after other open orders can't cover, and a crossed order whose cash or size has gone by then is rejected. In backtests a limit fills on the first later bar whose range reaches it; live strategy runs place limits only from the newest bar, not while replaying missed bars. Live runs advance on bar close with no browser open, except on demo accounts, which only advance while their Strategies tab is open so abandoned demos make no exchange calls (`LIVE_RUN_PRESENCE_GATE`). Bars are evaluated after they close, so a run reacts at most once per bar of its timeframe, not to moves inside a bar.
