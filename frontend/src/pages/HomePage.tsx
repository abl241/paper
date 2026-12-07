import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { getMarketSummaries } from "../api/markets";
import CoinIcon from "../components/CoinIcon";
import MiniLineChart from "../components/charts/MiniLineChart";
import TryDemoButton from "../components/TryDemoButton";
import { useAuth } from "../contexts/AuthContext";
import { useMarketStreams } from "../hooks/useMarketStreams";
import type { MarketSummary } from "../types/market";
import styles from "./HomePage.module.css";

const BOARD_SYMBOLS = ["BTC-USD", "ETH-USD", "SOL-USD", "DOGE-USD", "LINK-USD"];

const products = [
  {
    title: "Markets",
    to: "/markets",
    body: "Live quotes, spreads and 24h movers from Gemini or Coinbase, with candlestick charts and recent prints per symbol.",
  },
  {
    title: "Portfolio",
    to: "/portfolio",
    body: "Separate paper books with their own cash, positions and history. Market orders fill at the live bid or ask.",
  },
  {
    title: "Strategy Lab",
    to: "/strategy-lab",
    body: "Write strategies in TypeScript against a small typed API, with autocomplete, inline docs and a dry run.",
  },
  {
    title: "Research",
    to: "/research",
    body: "Backtest a strategy on historical candles and compare it to buying and holding, then run it live on a portfolio.",
  },
] as const;

const engineering = [
  {
    title: "Untrusted code runs in a V8 isolate",
    body: "Strategies are transpiled with esbuild and executed in isolated-vm: separate heap capped at 32 MB, a CPU timeout per call, and no access to Node, the network or the database.",
  },
  {
    title: "Backtest and live share one runtime",
    body: "The same evaluation loop drives historical backtests and live paper runs. Live runs replay missed closed bars on return and stamp fills with bar time, so charts and history line up.",
  },
  {
    title: "Fills are transactional",
    body: "Every order, manual or strategy, goes through one fill path that locks the portfolio and position rows, so overlapping orders cannot spend the same cash twice.",
  },
  {
    title: "One upstream socket, many browsers",
    body: "The backend holds a single Gemini WebSocket and fans updates out to subscribed clients. Subscriptions are reference-counted, so symbols nobody is watching drop off.",
  },
  {
    title: "Candles are cached in Postgres",
    body: "Closed candles are stored once and served from the database, with gaps filled from the exchange and older Gemini history backfilled from Coinbase.",
  },
  {
    title: "A typed contract, enforced in CI",
    body: "Request bodies are parsed with shared zod schemas, response types live in a shared package, and a compile-time check fails the build if the API drifts from them.",
  },
] as const;

const SAMPLE_STRATEGY = `export default function strategy(ctx: StrategyContext) {
  const fast = ctx.indicator.sma(ctx.bars, 10);
  const slow = ctx.indicator.sma(ctx.bars, 30);

  if (fast > slow && ctx.position.size === 0) {
    ctx.buy({ fractionOfEquity: 0.25 });
  } else if (fast < slow && ctx.position.size > 0) {
    ctx.sell();
  }
}`;

function formatPrice(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return "—";
  const digits = value >= 1000 ? 2 : value >= 1 ? 2 : 4;
  return value.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function LiveBoard() {
  const [summaries, setSummaries] = useState<Record<string, MarketSummary>>({});
  const [failed, setFailed] = useState(false);
  const { quotes, connectionState } = useMarketStreams(BOARD_SYMBOLS);
  const prevRef = useRef<Record<string, number>>({});
  const [flash, setFlash] = useState<Record<string, "up" | "down">>({});

  useEffect(() => {
    let cancelled = false;
    getMarketSummaries({ symbols: BOARD_SYMBOLS, limit: BOARD_SYMBOLS.length })
      .then((res) => {
        if (cancelled) return;
        setSummaries(Object.fromEntries(res.items.map((item) => [item.symbol, item])));
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const rows = useMemo(
    () =>
      BOARD_SYMBOLS.filter((symbol) => summaries[symbol] || quotes[symbol]).map((symbol) => {
        const summary = summaries[symbol];
        const last = quotes[symbol]?.last ?? summary?.last;
        return { symbol, last, change: summary?.change24h };
      }),
    [summaries, quotes],
  );

  useEffect(() => {
    const next: Record<string, "up" | "down"> = {};
    for (const row of rows) {
      const prev = prevRef.current[row.symbol];
      if (row.last !== undefined && prev !== undefined && row.last !== prev) {
        next[row.symbol] = row.last > prev ? "up" : "down";
      }
      if (row.last !== undefined) prevRef.current[row.symbol] = row.last;
    }
    if (Object.keys(next).length === 0) return;
    setFlash(next);
    const id = window.setTimeout(() => setFlash({}), 700);
    return () => window.clearTimeout(id);
  }, [rows]);

  const live = connectionState === "connected";

  return (
    <div className={styles.board}>
      <div className={styles.boardHead}>
        <span className={styles.boardTitle}>Market</span>
        <span className={live ? styles.livePill : styles.idlePill}>
          <span className={styles.liveDot} aria-hidden="true" />
          {live ? "Live" : "Connecting"}
        </span>
      </div>
      {failed && rows.length === 0 ? (
        <p className={styles.boardEmpty}>Market data is unavailable right now.</p>
      ) : rows.length === 0 ? (
        <ul className={styles.boardList} aria-busy="true">
          {BOARD_SYMBOLS.map((s) => (
            <li key={s} className={styles.boardRowSkeleton} />
          ))}
        </ul>
      ) : (
        <ul className={styles.boardList}>
          {rows.map((row) => (
            <li key={row.symbol}>
              <Link to={`/markets/${row.symbol}`} className={styles.boardRow}>
                <span className={styles.boardSymbol}>
                  <CoinIcon symbol={row.symbol} size="sm" />
                  <span>
                    <strong>{row.symbol.split("-")[0]}</strong>
                    <small>{row.symbol}</small>
                  </span>
                </span>
                <span className={styles.boardSpark}>
                  <MiniLineChart symbol={row.symbol} />
                </span>
                <span
                  className={`${styles.boardPrice} ${
                    flash[row.symbol] === "up"
                      ? styles.flashUp
                      : flash[row.symbol] === "down"
                        ? styles.flashDown
                        : ""
                  }`}
                >
                  {formatPrice(row.last)}
                </span>
                <span
                  className={
                    (row.change ?? 0) >= 0 ? styles.changeUp : styles.changeDown
                  }
                >
                  {row.change === undefined
                    ? "—"
                    : `${row.change >= 0 ? "+" : ""}${row.change.toFixed(2)}%`}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export default function HomePage() {
  const { isAuthenticated } = useAuth();

  return (
    <div className={styles.page}>
      <section className={styles.hero}>
        <div className={styles.heroInner}>
          <div className={styles.heroCopy}>
            <p className={styles.eyebrow}>Crypto paper trading · Strategy research</p>
            <h1 className={styles.headline}>
              Test trading ideas against the live market, without real money.
            </h1>
            <p className={styles.lead}>
              Paper streams live prices from Gemini and Coinbase and fills simulated orders at the
              real bid and ask. Write a strategy in TypeScript, backtest it on historical candles,
              then run it live on a paper portfolio.
            </p>
            <div className={styles.ctaGroup}>
              {isAuthenticated ? (
                <>
                  <Link className={styles.ctaPrimary} to="/portfolio">
                    Open portfolio
                  </Link>
                  <Link className={styles.ctaSecondary} to="/strategy-lab">
                    Strategy Lab
                  </Link>
                </>
              ) : (
                <>
                  <TryDemoButton
                    className={styles.ctaPrimary}
                    errorClassName={styles.ctaError}
                    label="Try the demo"
                  />
                  <Link className={styles.ctaSecondary} to="/register">
                    Create an account
                  </Link>
                </>
              )}
            </div>
            {!isAuthenticated && (
              <p className={styles.ctaNote}>
                The demo needs no sign-up. It opens a portfolio with trades and a live strategy
                already running, and is deleted after 24 hours.
              </p>
            )}
          </div>
          <LiveBoard />
        </div>
      </section>

      <section className={styles.section} aria-labelledby="product-heading">
        <div className={styles.sectionInner}>
          <h2 className={styles.sectionTitle} id="product-heading">
            What you can do
          </h2>
          <div className={styles.productGrid}>
            {products.map((p) => (
              <Link key={p.title} to={p.to} className={styles.productCard}>
                <h3>{p.title}</h3>
                <p>{p.body}</p>
                <span className={styles.productArrow} aria-hidden="true">
                  →
                </span>
              </Link>
            ))}
          </div>
        </div>
      </section>

      <section className={styles.section} aria-labelledby="strategy-heading">
        <div className={`${styles.sectionInner} ${styles.split}`}>
          <div>
            <h2 className={styles.sectionTitle} id="strategy-heading">
              A strategy is one function
            </h2>
            <p className={styles.sectionLead}>
              It receives the bars so far, a few indicators, the current position and your
              parameters, and it may call <code>buy</code> or <code>sell</code>. That is the whole
              surface. The editor knows the types, so autocomplete and hover docs work out of the
              box.
            </p>
            <p className={styles.sectionLead}>
              The function runs once per closed candle, in a backtest or on a live portfolio. Both
              use the same runtime and the same order sizing.
            </p>
          </div>
          <pre className={styles.code} aria-label="Example strategy">
            <code>{SAMPLE_STRATEGY}</code>
          </pre>
        </div>
      </section>

      <section className={`${styles.section} ${styles.sectionTint}`} aria-labelledby="eng-heading">
        <div className={styles.sectionInner}>
          <h2 className={styles.sectionTitle} id="eng-heading">
            How it is built
          </h2>
          <p className={styles.sectionLead}>
            React and TypeScript on the front, Node, Express and PostgreSQL behind it. A few of the
            problems that took the most care:
          </p>
          <div className={styles.engGrid}>
            {engineering.map((item) => (
              <div key={item.title} className={styles.engItem}>
                <h3>{item.title}</h3>
                <p>{item.body}</p>
              </div>
            ))}
          </div>
          <a
            className={styles.sourceLink}
            href="https://github.com/abl241/paper"
            target="_blank"
            rel="noreferrer"
          >
            Read the source on GitHub →
          </a>
        </div>
      </section>
    </div>
  );
}
