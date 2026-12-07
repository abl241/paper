import { countOpenOrders } from "../../models/order.model.js";
import { logger } from "../../utils/logger.js";
import { setOrderRestedListener, tradingService } from "./trading.service.js";

/** How often resting limit orders are checked against live quotes. */
export const MATCH_INTERVAL_MS = 5_000;

/**
 * Polls quotes for resting limit orders, and only while some exist: with no open orders
 * the timer stops, so an idle deployment never wakes the database (Neon free tier).
 * Placing a resting order restarts it. Listing a portfolio's orders also matches that
 * portfolio on the spot, so the UI is current even between sweeps.
 */
class OrderMatcher {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private started = false;

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    setOrderRestedListener(() => this.wake());
    if ((await countOpenOrders()) > 0) this.wake();
  }

  stop(): void {
    this.started = false;
    setOrderRestedListener(null);
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private wake(): void {
    if (!this.started || this.timer || this.running) return;
    this.timer = setTimeout(() => void this.sweep(), MATCH_INTERVAL_MS);
    this.timer.unref();
  }

  private async sweep(): Promise<void> {
    this.timer = null;
    this.running = true;
    let remaining = 1;
    try {
      const summary = await tradingService.matchOpenOrders();
      if (summary.filled || summary.rejected) {
        logger.info("orders", "matched resting orders", { ...summary });
      }
      remaining = summary.checked - summary.filled - summary.rejected;
    } catch (error) {
      logger.error("orders", "match sweep failed", error);
    } finally {
      this.running = false;
    }
    if (remaining > 0) this.wake();
  }
}

export const orderMatcher = new OrderMatcher();
