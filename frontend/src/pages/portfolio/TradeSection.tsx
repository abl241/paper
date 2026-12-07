import { type FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import type { LimitOrder, SlippageModel } from "@paper/shared";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { getTicker, listSymbols } from "../../api/markets";
import {
  cancelOrder,
  executeBuy,
  executeSell,
  getPortfolioDetail,
  listOrders,
  placeLimitOrder,
  updatePortfolio,
} from "../../api/portfolios";
import CoinIcon from "../../components/CoinIcon";
import MarketSearchModal from "../../components/MarketSearchModal";
import { ChevronIcon, SearchIcon } from "../../components/icons";
import { useActivePortfolio } from "../../contexts/ActivePortfolioContext";
import { useSettings } from "../../contexts/SettingsContext";
import type { Ticker } from "../../types/market";
import { formatMoney } from "./format";
import styles from "./PortfolioHub.module.css";

const DEFAULT_SYMBOL = "BTC-USD";
const PRESETS = [0.25, 0.5, 0.75, 1] as const;

type Side = "buy" | "sell";
type AmountMode = "quantity" | "usd";
type OrderType = "market" | "limit";

/** While orders rest, re-read them this often; the read also matches them server-side. */
const ORDER_POLL_MS = 5_000;

function baseAsset(symbol: string): string {
  return symbol.split("-")[0] ?? symbol;
}

function formatQty(value: number): string {
  if (!Number.isFinite(value) || value === 0) {
    return "0";
  }
  if (value >= 1) {
    return value.toLocaleString(undefined, {
      maximumFractionDigits: 6,
    });
  }
  return value.toLocaleString(undefined, {
    maximumSignificantDigits: 6,
  });
}

function parseSideParam(value: string | null): Side {
  return value === "sell" ? "sell" : "buy";
}

export default function TradeSection() {
  const { portfolioId } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const { exchange } = useSettings();
  const { setActivePortfolioId, refreshPortfolios, activePortfolio } =
    useActivePortfolio();

  const [symbols, setSymbols] = useState<string[]>([]);
  const [selectedSymbol, setSelectedSymbol] = useState(DEFAULT_SYMBOL);
  const [side, setSide] = useState<Side>(() =>
    parseSideParam(searchParams.get("side")),
  );
  const [amountMode, setAmountMode] = useState<AmountMode>("usd");
  const [orderType, setOrderType] = useState<OrderType>("market");
  const [limitPrice, setLimitPrice] = useState("");
  const [slippageModel, setSlippageModel] = useState<SlippageModel>("quote");
  const [savingSlippage, setSavingSlippage] = useState(false);
  const [orders, setOrders] = useState<LimitOrder[]>([]);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [amount, setAmount] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [cashBalance, setCashBalance] = useState(0);
  const [availableQuantity, setAvailableQuantity] = useState(0);
  const [ticker, setTicker] = useState<Ticker | null>(null);
  const [tickerLoading, setTickerLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const asset = baseAsset(selectedSymbol);
  const quotePrice = side === "buy" ? ticker?.ask : ticker?.bid;
  const parsedLimit = Number(limitPrice);
  const validLimit = Number.isFinite(parsedLimit) && parsedLimit > 0;
  /** Price amounts convert at: the quote for market orders, the limit for limits. */
  const fillPrice =
    orderType === "limit" ? (validLimit ? parsedLimit : undefined) : quotePrice;
  /** A limit already through the quote fills at once as a taker. */
  const marketable =
    orderType === "limit" &&
    validLimit &&
    quotePrice !== undefined &&
    quotePrice > 0 &&
    (side === "buy" ? quotePrice <= parsedLimit : quotePrice >= parsedLimit);
  const openOrders = orders.filter((order) => order.status === "open");
  const recentClosed = orders.filter((order) => order.status !== "open").slice(0, 5);

  const refreshOrders = useCallback(async () => {
    if (!portfolioId) return;
    setOrders(await listOrders(portfolioId));
  }, [portfolioId]);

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

    Promise.all([listSymbols(), getPortfolioDetail(portfolioId)])
      .then(([nextSymbols, detail]) => {
        if (cancelled) {
          return;
        }

        const pref = searchParams.get("symbol")?.toUpperCase();
        const selected =
          (pref && nextSymbols.includes(pref) && pref) ||
          (nextSymbols.includes(DEFAULT_SYMBOL)
            ? DEFAULT_SYMBOL
            : (nextSymbols[0] ?? DEFAULT_SYMBOL));

        const position = detail.positions.find((item) => item.symbol === selected);

        setSymbols(nextSymbols);
        setSelectedSymbol(selected);
        setSlippageModel(detail.portfolio.slippageModel);
        setCashBalance(detail.cashBalance);
        setAvailableQuantity(position?.quantity ?? 0);
        setLoading(false);

        if (pref || searchParams.get("side")) {
          const next = new URLSearchParams(searchParams);
          next.delete("symbol");
          next.delete("side");
          setSearchParams(next, { replace: true });
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to load trade desk");
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
    // Only re-run when portfolio or exchange changes — not on every searchParams tweak
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [portfolioId, exchange]);

  useEffect(() => {
    if (!selectedSymbol) {
      return;
    }

    let cancelled = false;
    setTickerLoading(true);

    getTicker(selectedSymbol)
      .then((data) => {
        if (!cancelled) {
          setTicker(data);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to load price");
          setTicker(null);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setTickerLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [selectedSymbol, exchange]);

  useEffect(() => {
    void refreshOrders().catch(() => undefined);
  }, [refreshOrders]);

  const hasOpenOrders = openOrders.length > 0;
  useEffect(() => {
    if (!hasOpenOrders || !portfolioId) return;
    const timer = window.setInterval(() => {
      void (async () => {
        const before = orders.filter((order) => order.status === "open").length;
        const next = await listOrders(portfolioId);
        setOrders(next);
        if (next.filter((order) => order.status === "open").length !== before) {
          await refreshAccount(selectedSymbol);
        }
      })().catch(() => undefined);
    }, ORDER_POLL_MS);
    return () => window.clearInterval(timer);
    // refreshAccount is recreated each render; the poll only needs the latest symbol.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasOpenOrders, portfolioId, orders, selectedSymbol]);

  const parsedAmount = Number(amount);

  const resolvedQuantity = useMemo(() => {
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      return null;
    }
    if (amountMode === "quantity") {
      return parsedAmount;
    }
    if (!fillPrice || fillPrice <= 0) {
      return null;
    }
    return parsedAmount / fillPrice;
  }, [amountMode, parsedAmount, fillPrice]);

  const resolvedUsd = useMemo(() => {
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      return null;
    }
    if (amountMode === "usd") {
      return parsedAmount;
    }
    if (!fillPrice || fillPrice <= 0) {
      return null;
    }
    return parsedAmount * fillPrice;
  }, [amountMode, parsedAmount, fillPrice]);

  const canSubmit =
    resolvedQuantity !== null &&
    resolvedQuantity > 0 &&
    !tickerLoading &&
    !submitting &&
    ticker !== null &&
    (orderType === "market" || validLimit);

  function switchOrderType(next: OrderType) {
    if (next === orderType) return;
    setOrderType(next);
    setError(null);
    setMessage(null);
    // Start a limit at the current quote, rounded to cents, for the user to adjust.
    if (next === "limit" && !limitPrice && quotePrice) {
      setLimitPrice(quotePrice.toFixed(2));
    }
  }

  async function toggleSlippage() {
    if (!portfolioId) return;
    const next: SlippageModel = slippageModel === "book" ? "quote" : "book";
    setSavingSlippage(true);
    setError(null);
    try {
      const updated = await updatePortfolio(portfolioId, { slippageModel: next });
      setSlippageModel(updated.slippageModel);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update fill model");
    } finally {
      setSavingSlippage(false);
    }
  }

  async function handleCancel(orderId: string) {
    if (!portfolioId) return;
    setCancellingId(orderId);
    setError(null);
    try {
      await cancelOrder(portfolioId, orderId);
      await refreshOrders();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Cancel failed");
      await refreshOrders().catch(() => undefined);
    } finally {
      setCancellingId(null);
    }
  }

  async function refreshAccount(symbol: string) {
    if (!portfolioId) {
      return;
    }
    const detail = await getPortfolioDetail(portfolioId);
    const position = detail.positions.find((item) => item.symbol === symbol);
    setCashBalance(detail.cashBalance);
    setAvailableQuantity(position?.quantity ?? 0);
    await refreshPortfolios();
  }

  async function handleSymbolChange(nextSymbol: string) {
    if (!portfolioId) {
      return;
    }
    setError(null);
    setMessage(null);
    setAmount("");
    setSelectedSymbol(nextSymbol);
    try {
      const detail = await getPortfolioDetail(portfolioId);
      const position = detail.positions.find((item) => item.symbol === nextSymbol);
      setCashBalance(detail.cashBalance);
      setAvailableQuantity(position?.quantity ?? 0);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to refresh account");
    }
  }

  function applyPreset(fraction: number) {
    if (!fillPrice || fillPrice <= 0) {
      return;
    }

    if (side === "buy") {
      const usd = cashBalance * fraction;
      if (amountMode === "usd") {
        setAmount(usd > 0 ? usd.toFixed(2) : "");
      } else {
        const qty = usd / fillPrice;
        setAmount(qty > 0 ? formatQty(qty) : "");
      }
      return;
    }

    const qty = availableQuantity * fraction;
    if (amountMode === "quantity") {
      setAmount(qty > 0 ? formatQty(qty) : "");
    } else {
      const usd = qty * fillPrice;
      setAmount(usd > 0 ? usd.toFixed(2) : "");
    }
  }

  function switchAmountMode(nextMode: AmountMode) {
    if (nextMode === amountMode) {
      return;
    }

    if (Number.isFinite(parsedAmount) && parsedAmount > 0 && fillPrice && fillPrice > 0) {
      if (nextMode === "usd") {
        setAmount((parsedAmount * fillPrice).toFixed(2));
      } else {
        setAmount(formatQty(parsedAmount / fillPrice));
      }
    }

    setAmountMode(nextMode);
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!portfolioId || resolvedQuantity === null || !canSubmit) {
      return;
    }
    setError(null);
    setMessage(null);
    setConfirmOpen(true);
  }

  function closeConfirm() {
    if (submitting) {
      return;
    }
    setConfirmOpen(false);
  }

  useEffect(() => {
    if (!confirmOpen) {
      return;
    }

    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape" && !submitting) {
        setConfirmOpen(false);
      }
    }

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [confirmOpen, submitting]);

  async function confirmTrade() {
    if (!portfolioId || resolvedQuantity === null) {
      return;
    }

    setSubmitting(true);
    setError(null);
    setMessage(null);

    try {
      const input = { symbol: selectedSymbol, quantity: resolvedQuantity };
      if (orderType === "limit") {
        const placed = await placeLimitOrder(portfolioId, {
          ...input,
          side,
          limitPrice: parsedLimit,
        });
        await Promise.all([refreshAccount(selectedSymbol), refreshOrders()]);
        setAmount("");
        setConfirmOpen(false);
        setMessage(
          placed.execution
            ? `Limit ${side} filled on arrival: ${formatQty(placed.execution.trade.quantity)} ${asset} at ${formatMoney(placed.execution.trade.executionPrice)}.`
            : `Limit ${side} for ${formatQty(placed.order.quantity)} ${asset} resting at ${formatMoney(placed.order.limitPrice)}.`,
        );
        return;
      }

      const result =
        side === "buy"
          ? await executeBuy(portfolioId, input)
          : await executeSell(portfolioId, input);

      await refreshAccount(selectedSymbol);
      setAmount("");
      setConfirmOpen(false);
      const slip = result.fill
        ? ` (avg of ${result.fill.levelsConsumed} level${result.fill.levelsConsumed === 1 ? "" : "s"}, ${result.fill.slippageBps.toFixed(1)} bps slippage)`
        : "";
      setMessage(
        `${side === "buy" ? "Bought" : "Sold"} ${formatQty(result.trade.quantity)} ${asset} at ${formatMoney(result.trade.executionPrice)}${slip}. Cash: ${formatMoney(result.cashBalance)}`,
      );
    } catch (err) {
      setConfirmOpen(false);
      setError(err instanceof Error ? err.message : "Trade failed");
    } finally {
      setSubmitting(false);
    }
  }

  if (loading) {
    return <p className={styles.message}>Loading trade desk…</p>;
  }

  return (
    <div className={styles.tradeLayout}>
      <div className={styles.tradePanel}>
        {activePortfolio && (
          <p className={styles.chip}>Trading in: {activePortfolio.name}</p>
        )}

        <div className={styles.sideToggle} role="tablist" aria-label="Order side">
          <button
            type="button"
            role="tab"
            aria-selected={side === "buy"}
            className={
              side === "buy"
                ? `${styles.sideTab} ${styles.sideTabBuyActive}`
                : styles.sideTab
            }
            onClick={() => {
              setSide("buy");
              setError(null);
              setMessage(null);
            }}
          >
            Buy
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={side === "sell"}
            className={
              side === "sell"
                ? `${styles.sideTab} ${styles.sideTabSellActive}`
                : styles.sideTab
            }
            onClick={() => {
              setSide("sell");
              setError(null);
              setMessage(null);
            }}
          >
            Sell
          </button>
        </div>

        <button
          type="button"
          className={styles.symbolPicker}
          onClick={() => setPickerOpen(true)}
          aria-haspopup="dialog"
          aria-expanded={pickerOpen}
        >
          <span className={styles.symbolPickerMain}>
            <CoinIcon symbol={selectedSymbol} size="sm" />
            <span>
              <span className={styles.symbolPickerAsset}>{asset}</span>
              <span className={styles.symbolPickerPair}>{selectedSymbol}</span>
            </span>
          </span>
          <span className={styles.symbolPickerAction}>
            <SearchIcon />
            Change
            <ChevronIcon />
          </span>
        </button>

        <div className={styles.accountGrid}>
          <article className={styles.summaryCard}>
            <h2>Cash available</h2>
            <p>{formatMoney(cashBalance)}</p>
          </article>
          <article className={styles.summaryCard}>
            <h2>{asset} available</h2>
            <p>{formatQty(availableQuantity)}</p>
          </article>
        </div>

        <form className={styles.tradeForm} onSubmit={(event) => void handleSubmit(event)}>
          <div className={styles.modeToggle} role="group" aria-label="Order type">
            {(["market", "limit"] as const).map((type) => (
              <button
                key={type}
                type="button"
                aria-pressed={orderType === type}
                className={
                  orderType === type
                    ? `${styles.modeTab} ${styles.modeTabActive}`
                    : styles.modeTab
                }
                onClick={() => switchOrderType(type)}
              >
                {type === "market" ? "Market" : "Limit"}
              </button>
            ))}
          </div>

          {orderType === "limit" && (
            <label className={styles.amountField}>
              <span className={styles.label}>Limit price (USD)</span>
              <div className={styles.amountInputWrap}>
                <span className={styles.amountPrefix} aria-hidden="true">
                  $
                </span>
                <input
                  className={styles.amountInput}
                  type="number"
                  min="0"
                  step="any"
                  inputMode="decimal"
                  placeholder="0.00"
                  value={limitPrice}
                  onChange={(event) => setLimitPrice(event.target.value)}
                  required
                />
              </div>
            </label>
          )}

          <div className={styles.modeToggle} role="group" aria-label="Amount unit">
            <button
              type="button"
              className={
                amountMode === "usd"
                  ? `${styles.modeTab} ${styles.modeTabActive}`
                  : styles.modeTab
              }
              onClick={() => switchAmountMode("usd")}
            >
              USD
            </button>
            <button
              type="button"
              className={
                amountMode === "quantity"
                  ? `${styles.modeTab} ${styles.modeTabActive}`
                  : styles.modeTab
              }
              onClick={() => switchAmountMode("quantity")}
            >
              {asset}
            </button>
          </div>

          <label className={styles.amountField}>
            <span className={styles.label}>
              {amountMode === "usd" ? "Amount in USD" : `Amount in ${asset}`}
            </span>
            <div className={styles.amountInputWrap}>
              <span className={styles.amountPrefix} aria-hidden="true">
                {amountMode === "usd" ? "$" : asset}
              </span>
              <input
                className={styles.amountInput}
                type="number"
                min="0"
                step="any"
                inputMode="decimal"
                placeholder="0.00"
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
                required
              />
            </div>
          </label>

          <div className={styles.presetRow} role="group" aria-label="Quick amounts">
            {PRESETS.map((fraction) => (
              <button
                key={fraction}
                type="button"
                className={styles.presetButton}
                disabled={tickerLoading || !fillPrice}
                onClick={() => applyPreset(fraction)}
              >
                {fraction === 1 ? "Max" : `${fraction * 100}%`}
              </button>
            ))}
          </div>

          <div className={styles.conversionCard}>
            {tickerLoading && <p className={styles.message}>Loading live quote…</p>}
            {ticker && !tickerLoading && (
              <>
                <div className={styles.conversionRow}>
                  <span>Market {side === "buy" ? "ask" : "bid"}</span>
                  <strong>{formatMoney(quotePrice ?? 0)}</strong>
                </div>
                {orderType === "limit" && (
                  <div className={styles.conversionRow}>
                    <span>Limit</span>
                    <strong>{validLimit ? formatMoney(parsedLimit) : "—"}</strong>
                  </div>
                )}
                <div className={styles.conversionRow}>
                  <span>You {side === "buy" ? "pay" : "receive"}</span>
                  <strong>
                    {resolvedUsd === null ? "—" : formatMoney(resolvedUsd)}
                  </strong>
                </div>
                <div className={styles.conversionRow}>
                  <span>You {side === "buy" ? "get" : "sell"}</span>
                  <strong>
                    {resolvedQuantity === null
                      ? "—"
                      : `${formatQty(resolvedQuantity)} ${asset}`}
                  </strong>
                </div>
                <p className={styles.conversionHint}>
                  {orderType === "limit"
                    ? marketable
                      ? `Marketable limit · fills now at the ${side === "buy" ? "ask" : "bid"} or better`
                      : `Rests until the ${side === "buy" ? "ask falls to" : "bid rises to"} your limit, then fills at the limit`
                    : slippageModel === "book"
                      ? `Market order · walks the live order book (${side === "buy" ? "asks" : "bids"})`
                      : `Market order · fills at the live ${side === "buy" ? "ask" : "bid"}`}
                </p>
              </>
            )}
          </div>

          <label className={styles.checkboxRow}>
            <input
              type="checkbox"
              checked={slippageModel === "book"}
              disabled={savingSlippage}
              onChange={() => void toggleSlippage()}
            />
            <span>
              Simulate slippage
              <span className={styles.checkboxHint}>
                Market orders walk order book depth instead of filling at the top of book.
                Applies to this portfolio, strategies included.
              </span>
            </span>
          </label>

          {error && (
            <div className={styles.error} role="alert">
              {error}
            </div>
          )}
          {message && <div className={styles.success}>{message}</div>}

          <button
            className={
              side === "buy" ? styles.buyButton : styles.sellButton
            }
            type="submit"
            disabled={!canSubmit}
          >
            {`${orderType === "limit" ? "Place limit " : ""}${side === "buy" ? "buy" : "sell"} ${asset}`.replace(
              /^./,
              (c) => c.toUpperCase(),
            )}
          </button>
        </form>
      </div>

      <aside className={styles.tradeAside}>
        <h2 className={styles.sectionTitle}>Open orders</h2>
        {openOrders.length === 0 ? (
          <p className={styles.hint}>
            No resting limit orders. Limits fill at their price once the live quote crosses
            them; cash and size are checked again at the fill.
          </p>
        ) : (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Side</th>
                  <th>Market</th>
                  <th>Qty</th>
                  <th>Limit</th>
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {openOrders.map((order) => (
                  <tr key={order.id}>
                    <td className={order.side === "buy" ? styles.buy : styles.sell}>
                      {order.side === "buy" ? "Buy" : "Sell"}
                      {order.strategyRunId && (
                        <span className={styles.orderTag}>strategy</span>
                      )}
                    </td>
                    <td>{order.symbol}</td>
                    <td>{formatQty(order.quantity)}</td>
                    <td>{formatMoney(order.limitPrice)}</td>
                    <td>
                      <button
                        type="button"
                        className={styles.ghostButton}
                        disabled={cancellingId === order.id}
                        onClick={() => void handleCancel(order.id)}
                      >
                        {cancellingId === order.id ? "Cancelling…" : "Cancel"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {recentClosed.length > 0 && (
          <ul className={styles.orderLog}>
            {recentClosed.map((order) => (
              <li key={order.id}>
                <span className={order.side === "buy" ? styles.buy : styles.sell}>
                  {order.side === "buy" ? "Buy" : "Sell"}
                </span>{" "}
                {formatQty(order.quantity)} {baseAsset(order.symbol)} @{" "}
                {formatMoney(order.limitPrice)} ·{" "}
                {order.status === "filled"
                  ? `filled at ${formatMoney(order.fillPrice ?? order.limitPrice)}`
                  : order.status === "rejected"
                    ? `rejected: ${order.rejectReason ?? "could not fill"}`
                    : "cancelled"}
              </li>
            ))}
          </ul>
        )}

        <h2 className={`${styles.sectionTitle} ${styles.asideSpaced}`}>Order preview</h2>
        <p className={styles.hint}>
          Enter a USD amount or an {asset} quantity. Presets use your available{" "}
          {side === "buy" ? "cash" : "position"}.
        </p>
        <p className={styles.hint}>
          Review fills on{" "}
          <Link className={styles.inlineLink} to={`/portfolio/${portfolioId}/history`}>
            History
          </Link>{" "}
          and performance on{" "}
          <Link
            className={styles.inlineLink}
            to={`/portfolio/${portfolioId}/performance`}
          >
            Performance
          </Link>
          .
        </p>
        <p className={styles.hint}>
          <Link
            className={styles.inlineLink}
            to={`/markets/${encodeURIComponent(selectedSymbol)}`}
          >
            Open {selectedSymbol} focus view
          </Link>{" "}
          for chart and order book.
        </p>
      </aside>

      {confirmOpen && resolvedQuantity !== null && (
        <div
          className={styles.modalBackdrop}
          role="presentation"
          onClick={closeConfirm}
        >
          <div
            className={styles.modal}
            role="dialog"
            aria-modal="true"
            aria-labelledby="confirm-trade-title"
            onClick={(event) => event.stopPropagation()}
          >
            <h2 id="confirm-trade-title">
              Confirm {side === "buy" ? "buy" : "sell"}
            </h2>
            <p className={styles.confirmLead}>
              Place a paper {orderType} order for{" "}
              <strong>{selectedSymbol}</strong>?
            </p>
            <dl className={styles.confirmDetails}>
              <div>
                <dt>Side</dt>
                <dd className={side === "buy" ? styles.buy : styles.sell}>
                  {side === "buy" ? "Buy" : "Sell"}
                </dd>
              </div>
              <div>
                <dt>Quantity</dt>
                <dd>
                  {formatQty(resolvedQuantity)} {asset}
                </dd>
              </div>
              <div>
                <dt>Est. {side === "buy" ? "cost" : "proceeds"}</dt>
                <dd>
                  {resolvedUsd === null ? "—" : formatMoney(resolvedUsd)}
                </dd>
              </div>
              {orderType === "limit" ? (
                <div>
                  <dt>Limit price</dt>
                  <dd>
                    {formatMoney(parsedLimit)}
                    {marketable ? " · fills now" : " · rests"}
                  </dd>
                </div>
              ) : (
                <div>
                  <dt>
                    {slippageModel === "book"
                      ? "Fill walks the book from"
                      : `Fill at live ${side === "buy" ? "ask" : "bid"}`}
                  </dt>
                  <dd>{formatMoney(quotePrice ?? 0)}</dd>
                </div>
              )}
            </dl>
            <p className={styles.confirmHint}>
              Simulated fill only — no real exchange order is sent.
            </p>
            <div className={styles.modalActions}>
              <button
                type="button"
                className={styles.ghostButton}
                onClick={closeConfirm}
                disabled={submitting}
              >
                Cancel
              </button>
              <button
                type="button"
                className={
                  side === "buy" ? styles.buyButton : styles.sellButton
                }
                onClick={() => void confirmTrade()}
                disabled={submitting}
                autoFocus
              >
                {submitting
                  ? side === "buy"
                    ? "Buying…"
                    : "Selling…"
                  : `Confirm ${side === "buy" ? "buy" : "sell"}`}
              </button>
            </div>
          </div>
        </div>
      )}

      <MarketSearchModal
        open={pickerOpen}
        symbols={symbols}
        onClose={() => setPickerOpen(false)}
        onSelect={(symbol) => void handleSymbolChange(symbol)}
        title="Select a market"
        subtitle="Search any pair to trade in this portfolio"
        actionLabel="Select"
      />
    </div>
  );
}
