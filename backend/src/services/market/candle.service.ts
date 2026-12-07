import {
  claimDailyPrune,
  deleteIdleSeries,
  findCandles,
  pruneIntervalBefore,
  recordCoverage,
  touchSeries,
  upsertCandles,
  type CandleSeriesRecord,
  type SeriesKey,
} from "../../models/candle.model.js";
import { config } from "../../config/index.js";
import type { Candle } from "../../types/market.js";
import { logger } from "../../utils/logger.js";
import { getExchange, parseExchangeName, type ExchangeName } from "../exchanges/index.js";
import { MAX_RANGE_BARS, type Exchange } from "../exchanges/types.js";
import {
  DEFAULT_LOOKBACK_MS,
  INTERVAL_MS,
  RETENTION_MS,
  SERIES_IDLE_MS,
  STORED_INTERVALS,
  barOpen,
  lastClosedOpen,
  toStoredInterval,
  type StoredInterval,
} from "./candleIntervals.js";

export interface GetCandlesOptions {
  /** Oldest bar open time wanted (ms). Defaults to the interval's usual lookback. */
  from?: number;
  /** Newest bar open time wanted (ms). Defaults to now. */
  to?: number;
  /** Append the still-forming bar when the window reaches now. Never stored. */
  includeForming?: boolean;
  /** Clock override for tests. */
  now?: number;
}

/** A forming bar changes every tick, so it is only reused briefly. */
const FORMING_TTL_MS = 10_000;
/** An older window that comes back empty and is at least this long means the venue has no more history. */
const EMPTY_BACKFILL_MIN_BARS = 30;

interface FormingEntry {
  expiresAt: number;
  candle: Promise<Candle | null>;
}

function seriesId(key: SeriesKey): string {
  return `${key.exchange}:${key.symbol}:${key.interval}`;
}

function closedOnly(candles: Candle[], toMs: number): Candle[] {
  return candles.filter((candle) => candle.timestamp.getTime() <= toMs);
}

/**
 * Serves candles from the `candles` table, fetching from the exchange only what the
 * table doesn't hold yet. Closed bars only are stored; the forming bar is fetched live.
 */
export class CandleService {
  /** Per-series sync queue, so concurrent reads of one series fetch once. */
  private readonly syncs = new Map<string, Promise<void>>();
  private readonly forming = new Map<string, FormingEntry>();
  private pruning: Promise<void> | null = null;

  async getCandles(
    exchangeName: ExchangeName | string,
    symbol: string,
    interval: string,
    options: GetCandlesOptions = {},
  ): Promise<Candle[]> {
    const stored = toStoredInterval(interval);
    const step = INTERVAL_MS[stored];
    const exchange = getExchange(parseExchangeName(exchangeName));
    const key: SeriesKey = {
      exchange: exchange.name,
      symbol: symbol.trim().toUpperCase(),
      interval: stored,
    };

    const now = options.now ?? Date.now();
    const newestClosed = lastClosedOpen(now, stored);
    const toMs = Math.min(barOpen(options.to ?? now, stored), newestClosed);
    let fromMs = barOpen(options.from ?? now - DEFAULT_LOOKBACK_MS[stored], stored);
    // One sync never asks the venue for more than MAX_RANGE_BARS; keep the newest end.
    fromMs = Math.max(fromMs, toMs - (MAX_RANGE_BARS - 1) * step);

    let candles: Candle[] = [];
    if (fromMs <= toMs) {
      await this.sync(exchange, key, stored, fromMs, toMs);
      candles = await findCandles(key, fromMs, toMs);
    }

    const wantsNow = options.to === undefined || options.to >= now;
    if (options.includeForming && wantsNow) {
      const bar = await this.formingBar(exchange, key, stored, now);
      const last = candles.at(-1);
      if (bar && (!last || bar.timestamp.getTime() > last.timestamp.getTime())) {
        candles.push(bar);
      }
    }

    return candles;
  }

  /** Drop caches. Tests call this after truncating the tables. */
  reset(): void {
    this.syncs.clear();
    this.forming.clear();
  }

  /**
   * Retention: delete rows past each interval's window and series nobody read for 30 days.
   * Runs at most once a day across all processes (claimed in the database), triggered by
   * startup and by candle syncs rather than a timer, so an idle Neon database can sleep.
   */
  async pruneIfDue(): Promise<void> {
    if (this.pruning) return this.pruning;
    this.pruning = (async () => {
      try {
        if (!(await claimDailyPrune())) return;
        const now = Date.now();
        let removed = await deleteIdleSeries(new Date(now - SERIES_IDLE_MS));
        for (const interval of STORED_INTERVALS) {
          const keep = RETENTION_MS[interval];
          if (keep !== null) {
            removed += await pruneIntervalBefore(interval, new Date(now - keep));
          }
        }
        logger.info("candles", "pruned", { rows: removed });
      } catch (error) {
        logger.error("candles", "prune failed", error);
      } finally {
        this.pruning = null;
      }
    })();
    return this.pruning;
  }

  private async sync(
    exchange: Exchange,
    key: SeriesKey,
    interval: StoredInterval,
    fromMs: number,
    toMs: number,
  ): Promise<void> {
    const id = seriesId(key);
    const previous = this.syncs.get(id) ?? Promise.resolve();
    // Chain behind any sync already running for this series, then re-check coverage:
    // the earlier one has usually fetched what this read needs.
    const run = previous
      .catch(() => undefined)
      .then(() => this.syncWindow(exchange, key, interval, fromMs, toMs));
    this.syncs.set(id, run);
    try {
      await run;
    } finally {
      if (this.syncs.get(id) === run) this.syncs.delete(id);
    }
  }

  private async syncWindow(
    exchange: Exchange,
    key: SeriesKey,
    interval: StoredInterval,
    fromMs: number,
    toMs: number,
  ): Promise<void> {
    const series = await touchSeries(key);
    const fetched = exchange.getCandleRange
      ? await this.syncRange(exchange, key, interval, series, fromMs, toMs)
      : await this.syncFixedWindow(exchange, key, interval, series, fromMs, toMs);
    // Tests truncate tables underneath; they call pruneIfDue directly instead.
    if (fetched && config.nodeEnv !== "test") void this.pruneIfDue();
  }

  /** Venues that take start/end (Coinbase): fetch exactly the gaps next to what's held. */
  private async syncRange(
    exchange: Exchange,
    key: SeriesKey,
    interval: StoredInterval,
    series: CandleSeriesRecord,
    fromMs: number,
    toMs: number,
  ): Promise<boolean> {
    const step = INTERVAL_MS[interval];
    const fetchRange = exchange.getCandleRange!.bind(exchange);
    const earliest = series.earliest?.getTime();
    const latest = series.latest?.getTime();

    // Nothing held, or the ask doesn't touch what is: fetch the ask and start over from it.
    // Keeping [earliest, latest] gap-free is what lets a read trust it.
    if (
      earliest === undefined ||
      latest === undefined ||
      toMs < earliest - step ||
      fromMs > latest + step
    ) {
      const bars = closedOnly(await fetchRange(key.symbol, interval, fromMs, toMs), toMs);
      await upsertCandles(key, bars);
      await recordCoverage(key, {
        earliest: new Date(fromMs),
        latest: new Date(toMs),
        reset: true,
        backfillComplete: bars.length === 0 && toMs - fromMs >= EMPTY_BACKFILL_MIN_BARS * step,
      });
      return true;
    }

    let fetched = false;
    if (fromMs < earliest && !series.backfillComplete) {
      const olderTo = earliest - step;
      const bars = await fetchRange(key.symbol, interval, fromMs, olderTo);
      await upsertCandles(key, bars);
      await recordCoverage(key, {
        earliest: new Date(fromMs),
        latest: new Date(latest),
        backfillComplete:
          bars.length === 0 && olderTo - fromMs >= EMPTY_BACKFILL_MIN_BARS * step,
      });
      fetched = true;
    }
    if (toMs > latest) {
      const bars = closedOnly(
        await fetchRange(key.symbol, interval, latest + step, toMs),
        toMs,
      );
      await upsertCandles(key, bars);
      await recordCoverage(key, { earliest: new Date(earliest), latest: new Date(toMs) });
      fetched = true;
    }
    return fetched;
  }

  /**
   * Venues that only return a fixed recent window (Gemini): one call gets everything they
   * have. Store the part of it this read asked for, so storage tracks demand, and accept
   * that history only grows forward.
   */
  private async syncFixedWindow(
    exchange: Exchange,
    key: SeriesKey,
    interval: StoredInterval,
    series: CandleSeriesRecord,
    fromMs: number,
    toMs: number,
  ): Promise<boolean> {
    const step = INTERVAL_MS[interval];
    const earliest = series.earliest?.getTime();
    const latest = series.latest?.getTime();
    const needsNewer = latest === undefined || latest < toMs;
    const needsOlder =
      earliest === undefined || (fromMs < earliest && !series.backfillComplete);
    if (!needsNewer && !needsOlder) return false;

    const all = await exchange.getCandles(key.symbol, interval, { fullHistory: true });
    const bars = closedOnly(all, toMs).sort(
      (a, b) => a.timestamp.getTime() - b.timestamp.getTime(),
    );
    if (bars.length === 0) return true;

    const venueFirst = bars[0].timestamp.getTime();
    const venueLast = bars[bars.length - 1].timestamp.getTime();
    const touches =
      earliest !== undefined &&
      latest !== undefined &&
      venueFirst <= latest + step &&
      fromMs <= latest + step;
    // Store from the ask, extended back to what's held so coverage stays gap-free.
    const storeFrom = touches ? Math.min(fromMs, latest + step) : fromMs;
    const kept = bars.filter((bar) => bar.timestamp.getTime() >= storeFrom);
    await upsertCandles(key, kept);

    // `latest` is the newest bar actually returned, not the clock: if the venue hasn't
    // published the newest closed bar yet, the next read asks again.
    await recordCoverage(key, {
      earliest: new Date(Math.max(storeFrom, venueFirst)),
      latest: new Date(venueLast),
      reset: !touches,
      backfillComplete: venueFirst > fromMs,
    });
    return true;
  }

  private formingBar(
    exchange: Exchange,
    key: SeriesKey,
    interval: StoredInterval,
    now: number,
  ): Promise<Candle | null> {
    const id = seriesId(key);
    const openMs = barOpen(now, interval);
    const cached = this.forming.get(id);
    if (cached && cached.expiresAt > now) return cached.candle;

    const candle = (async () => {
      const bars = exchange.getCandleRange
        ? await exchange.getCandleRange(key.symbol, interval, openMs, now)
        : await exchange.getCandles(key.symbol, interval);
      return bars.find((bar) => bar.timestamp.getTime() === openMs) ?? null;
    })().catch(() => null);
    this.forming.set(id, { expiresAt: now + FORMING_TTL_MS, candle });
    return candle;
  }
}

export const candleService = new CandleService();
