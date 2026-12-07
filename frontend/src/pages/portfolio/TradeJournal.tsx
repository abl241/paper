import { useEffect, useMemo, useState } from "react";
import { getPortfolioJournal } from "../../api/portfolios";
import { useSettings } from "../../contexts/SettingsContext";
import type { RoundTrip } from "../../types/portfolio";
import { formatDateTime } from "../../utils/datetime";
import { formatQty } from "../../utils/format";
import { formatMoney, formatPct, formatPnL } from "./format";
import styles from "./PortfolioHub.module.css";

type StatusFilter = "" | "open" | "closed";
type SourceFilter = "" | "manual" | "strategy" | "mixed";

export function formatDuration(seconds: number | null): string {
  if (seconds == null) return "—";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = minutes / 60;
  if (hours < 48) return `${hours.toFixed(hours < 10 ? 1 : 0)}h`;
  return `${(hours / 24).toFixed(1)}d`;
}

function sourceLabel(trip: RoundTrip): string {
  if (trip.source === "manual") return "Manual";
  const names = trip.strategyNames.join(", ") || "Strategy";
  return trip.source === "mixed" ? `Manual + ${names}` : names;
}

function csvCell(value: string | number | null): string {
  if (value == null) return "";
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function downloadCsv(trips: RoundTrip[], fileName: string) {
  const header = [
    "symbol",
    "status",
    "source",
    "opened_at",
    "closed_at",
    "holding_hours",
    "quantity_bought",
    "quantity_sold",
    "quantity_open",
    "avg_entry_price",
    "avg_exit_price",
    "cost_basis",
    "realized_pnl",
    "return_pct",
    "fills",
  ];
  const rows = trips.map((t) =>
    [
      t.symbol,
      t.status,
      sourceLabel(t),
      t.openedAt,
      t.closedAt,
      (t.holdingSeconds / 3600).toFixed(2),
      t.quantityBought,
      t.quantitySold,
      t.quantityOpen,
      t.avgEntryPrice.toFixed(6),
      t.avgExitPrice?.toFixed(6) ?? null,
      t.costBasis.toFixed(2),
      t.realizedPnL.toFixed(2),
      t.returnPct?.toFixed(4) ?? null,
      t.fillCount,
    ]
      .map(csvCell)
      .join(","),
  );
  const blob = new Blob([[header.join(","), ...rows].join("\n")], {
    type: "text/csv",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  URL.revokeObjectURL(url);
}

interface TradeJournalProps {
  portfolioId: string;
  /** Changes whenever the parent reloads, so the journal refetches with it. */
  reloadKey?: unknown;
}

export default function TradeJournal({ portfolioId, reloadKey }: TradeJournalProps) {
  const { clockFormat } = useSettings();
  const [trips, setTrips] = useState<RoundTrip[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<StatusFilter>("");
  const [source, setSource] = useState<SourceFilter>("");
  const [symbol, setSymbol] = useState("");

  useEffect(() => {
    let cancelled = false;
    getPortfolioJournal(portfolioId)
      .then((data) => {
        if (!cancelled) {
          setTrips(data);
          setError(null);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to load journal");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [portfolioId, reloadKey]);

  const symbols = useMemo(
    () => [...new Set((trips ?? []).map((t) => t.symbol))].sort(),
    [trips],
  );

  const visible = useMemo(
    () =>
      (trips ?? []).filter(
        (t) =>
          (!status || t.status === status) &&
          (!source || t.source === source) &&
          (!symbol || t.symbol === symbol),
      ),
    [trips, status, source, symbol],
  );

  return (
    <div className={styles.section}>
      <div className={styles.sectionHeader}>
        <h2 className={styles.sectionTitle}>Trade journal</h2>
        <button
          type="button"
          className={styles.ghostButton}
          disabled={visible.length === 0}
          onClick={() => downloadCsv(visible, `trade-journal-${portfolioId.slice(0, 8)}.csv`)}
        >
          Export CSV
        </button>
      </div>
      <p className={`${styles.hint} ${styles.journalHint}`}>
        Each row is one position from its first buy to the sell that closes it.
        Partial sells stay in the same row. P&amp;L uses average cost, the same
        as your positions.
      </p>

      <div className={styles.filters}>
        <label className={styles.field}>
          <span className={styles.label}>Symbol</span>
          <select
            className={styles.select}
            value={symbol}
            onChange={(e) => setSymbol(e.target.value)}
          >
            <option value="">All</option>
            {symbols.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
        <label className={styles.field}>
          <span className={styles.label}>Status</span>
          <select
            className={styles.select}
            value={status}
            onChange={(e) => setStatus(e.target.value as StatusFilter)}
          >
            <option value="">All</option>
            <option value="open">Open</option>
            <option value="closed">Closed</option>
          </select>
        </label>
        <label className={styles.field}>
          <span className={styles.label}>Source</span>
          <select
            className={styles.select}
            value={source}
            onChange={(e) => setSource(e.target.value as SourceFilter)}
          >
            <option value="">All</option>
            <option value="manual">Manual</option>
            <option value="strategy">Strategy</option>
            <option value="mixed">Mixed</option>
          </select>
        </label>
      </div>

      {error && (
        <div className={styles.error} role="alert">
          {error}
        </div>
      )}
      {!error && trips == null && <p className={styles.message}>Loading journal…</p>}
      {trips != null && visible.length === 0 && (
        <p className={styles.message}>
          {trips.length === 0 ? "No trades yet." : "No round trips match these filters."}
        </p>
      )}

      {visible.length > 0 && (
        <div className={styles.tableWrap}>
          <table className={`${styles.table} ${styles.journalTable}`}>
            <thead>
              <tr>
                <th>Symbol</th>
                <th>Source</th>
                <th>Opened</th>
                <th>Held</th>
                <th>Qty</th>
                <th>Entry</th>
                <th>Exit</th>
                <th>Realized</th>
                <th>Return</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((trip) => (
                <tr key={trip.id}>
                  <td>
                    {trip.symbol}
                    {trip.status === "open" && (
                      <span className={styles.tripBadge}>Open</span>
                    )}
                  </td>
                  <td>{sourceLabel(trip)}</td>
                  <td>{formatDateTime(trip.openedAt, clockFormat)}</td>
                  <td>{formatDuration(trip.holdingSeconds)}</td>
                  <td>
                    {formatQty(trip.quantityBought)}
                    {trip.status === "open" && trip.quantitySold > 0 && (
                      <span className={styles.meta}>
                        {" "}
                        ({formatQty(trip.quantityOpen)} held)
                      </span>
                    )}
                  </td>
                  <td>{formatMoney(trip.avgEntryPrice)}</td>
                  <td>{trip.avgExitPrice == null ? "—" : formatMoney(trip.avgExitPrice)}</td>
                  <td
                    className={
                      trip.quantitySold === 0
                        ? undefined
                        : trip.realizedPnL >= 0
                          ? styles.positive
                          : styles.negative
                    }
                  >
                    {trip.quantitySold === 0 ? "—" : formatPnL(trip.realizedPnL)}
                  </td>
                  <td
                    className={
                      trip.returnPct == null
                        ? undefined
                        : trip.returnPct >= 0
                          ? styles.positive
                          : styles.negative
                    }
                  >
                    {trip.returnPct == null ? "—" : formatPct(trip.returnPct)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
