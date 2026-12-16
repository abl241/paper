import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { getPortfolioPerformance } from "../../api/portfolios";
import DrawdownChart from "../../components/charts/DrawdownChart";
import EquityCurveChart from "../../components/charts/EquityCurveChart";
import { useActivePortfolio } from "../../contexts/ActivePortfolioContext";
import { useSettings } from "../../contexts/SettingsContext";
import type { PerformanceStats } from "../../types/portfolio";
import { formatMoney, formatPct, formatPnL } from "./format";
import styles from "./PortfolioHub.module.css";
import TradeJournal, { formatDuration } from "./TradeJournal";

function ratio(value: number | null | undefined): string {
  return value == null ? "—" : value.toFixed(2);
}

function signClass(value: number | null | undefined): string | undefined {
  if (value == null || value === 0) return undefined;
  return value > 0 ? styles.positive : styles.negative;
}

export default function PerformanceSection() {
  const { portfolioId } = useParams();
  const { setActivePortfolioId } = useActivePortfolio();
  const { equityResolution } = useSettings();
  const [stats, setStats] = useState<PerformanceStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (portfolioId) {
      setActivePortfolioId(portfolioId);
    }
  }, [portfolioId, setActivePortfolioId]);

  useEffect(() => {
    if (!portfolioId) {
      return;
    }

    let cancelled = false;
    setLoading(true);

    getPortfolioPerformance(portfolioId)
      .then((data) => {
        if (!cancelled) {
          setStats(data);
          setError(null);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(
            err instanceof Error ? err.message : "Failed to load performance",
          );
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [portfolioId, equityResolution]);

  if (loading) {
    return <p className={styles.message}>Loading performance…</p>;
  }

  if (error || !stats) {
    return (
      <div className={styles.error} role="alert">
        {error ?? "Performance unavailable"}
      </div>
    );
  }

  const { risk } = stats;
  const vsBenchmark =
    risk.benchmarkReturnPct == null
      ? null
      : stats.totalReturnPct - risk.benchmarkReturnPct;
  const benchmarkAsset = risk.benchmarkSymbol.split("-")[0];

  return (
    <>
      <p className={styles.lead}>
        Risk-adjusted return, closed round trips and every position from entry
        to exit.
      </p>

      <h2 className={styles.groupTitle}>Return and risk</h2>
      <div className={styles.summaryGrid}>
        <article className={styles.summaryCard}>
          <h2>Return</h2>
          <p className={signClass(stats.totalReturnPct)}>
            {formatPct(stats.totalReturnPct)}
          </p>
          <p className={styles.cardNote}>{formatMoney(stats.totalEquity)} equity</p>
        </article>
        <article className={styles.summaryCard}>
          <h2>vs {benchmarkAsset} hold</h2>
          <p className={signClass(vsBenchmark)}>
            {vsBenchmark == null ? "—" : formatPct(vsBenchmark)}
          </p>
          <p className={styles.cardNote}>
            {risk.benchmarkReturnPct == null
              ? "No benchmark data"
              : `${benchmarkAsset} ${formatPct(risk.benchmarkReturnPct)} since open`}
          </p>
        </article>
        <article className={styles.summaryCard}>
          <h2>Sharpe</h2>
          <p>{ratio(risk.sharpeRatio)}</p>
          <p className={styles.cardNote}>Sortino {ratio(risk.sortinoRatio)}</p>
        </article>
        <article className={styles.summaryCard}>
          <h2>Max drawdown</h2>
          <p className={signClass(risk.maxDrawdownPct)}>
            {formatPct(risk.maxDrawdownPct)}
          </p>
          <p className={styles.cardNote}>
            {formatPct(risk.currentDrawdownPct)} from peak now
          </p>
        </article>
        <article className={styles.summaryCard}>
          <h2>Volatility</h2>
          <p>{risk.volatilityPct == null ? "—" : `${risk.volatilityPct.toFixed(1)}%`}</p>
          <p className={styles.cardNote}>
            Annualised from {risk.sampleInterval === "1d" ? "daily" : "hourly"} returns
          </p>
        </article>
      </div>

      <h2 className={styles.groupTitle}>Closed round trips</h2>
      <div className={styles.summaryGrid}>
        <article className={styles.summaryCard}>
          <h2>Win rate</h2>
          <p>
            {stats.winRate == null
              ? "—"
              : `${(stats.winRate * 100).toFixed(1)}%`}
          </p>
          <p className={styles.cardNote}>
            {stats.closedTradeCount} closed · {stats.tradeCount} fills
          </p>
        </article>
        <article className={styles.summaryCard}>
          <h2>Profit factor</h2>
          <p>{ratio(stats.profitFactor)}</p>
          <p className={styles.cardNote}>Gross profit ÷ gross loss</p>
        </article>
        <article className={styles.summaryCard}>
          <h2>Expectancy</h2>
          <p className={signClass(stats.expectancy)}>
            {stats.expectancy == null ? "—" : formatPnL(stats.expectancy)}
          </p>
          <p className={styles.cardNote}>Average P&amp;L per round trip</p>
        </article>
        <article className={styles.summaryCard}>
          <h2>Avg win / loss</h2>
          <p>
            <span className={styles.positive}>
              {stats.avgWin == null ? "—" : formatPnL(stats.avgWin)}
            </span>
            {" / "}
            <span className={styles.negative}>
              {stats.avgLoss == null ? "—" : formatPnL(stats.avgLoss)}
            </span>
          </p>
          <p className={styles.cardNote}>
            Best {stats.bestTrade == null ? "—" : formatPnL(stats.bestTrade)} ·
            worst {stats.worstTrade == null ? "—" : formatPnL(stats.worstTrade)}
          </p>
        </article>
        <article className={styles.summaryCard}>
          <h2>Avg hold</h2>
          <p>{formatDuration(stats.avgHoldingSeconds)}</p>
          <p className={styles.cardNote}>First buy to closing sell</p>
        </article>
      </div>

      <div className={styles.section}>
        <h2 className={styles.sectionTitle}>Equity curve</h2>
        <EquityCurveChart
          points={stats.equityCurve}
          startingCash={stats.startingCash}
          benchmarkLabel={`${benchmarkAsset} hold`}
        />
        <p className={styles.hint}>
          Portfolio value (cash plus positions marked to market) against
          putting the starting cash into {benchmarkAsset} on day one. Change
          density and Y-axis zoom in Settings.
        </p>
      </div>

      <div className={styles.section}>
        <h2 className={styles.sectionTitle}>Drawdown</h2>
        <DrawdownChart points={stats.equityCurve} />
        <p className={styles.hint}>How far equity sat below its previous high.</p>
      </div>

      {portfolioId && <TradeJournal portfolioId={portfolioId} reloadKey={stats} />}
    </>
  );
}
