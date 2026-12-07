-- Closed candles, fetched once from the exchange and read by every caller after that.
-- Prices are DOUBLE PRECISION: they round-trip JS numbers exactly, take 8 bytes a column
-- (Neon's free tier is ~0.5 GB), and keep sub-1e-10 prices that NUMERIC(28,10) would truncate.
CREATE TABLE candles (
  exchange  TEXT             NOT NULL,
  symbol    TEXT             NOT NULL,
  interval  TEXT             NOT NULL,
  open_time TIMESTAMPTZ      NOT NULL,
  open      DOUBLE PRECISION NOT NULL,
  high      DOUBLE PRECISION NOT NULL,
  low       DOUBLE PRECISION NOT NULL,
  close     DOUBLE PRECISION NOT NULL,
  volume    DOUBLE PRECISION NOT NULL,
  PRIMARY KEY (exchange, symbol, interval, open_time)
);

-- One row per series anything has asked for. [earliest, latest] is the window of bar
-- open times held locally with no unfetched gap; bars the venue omitted (no trades) are
-- simply absent inside it.
CREATE TABLE candle_series (
  exchange          TEXT        NOT NULL,
  symbol            TEXT        NOT NULL,
  interval          TEXT        NOT NULL,
  earliest          TIMESTAMPTZ,
  latest            TIMESTAMPTZ,
  -- The venue has nothing older than `earliest`, so don't ask it again.
  backfill_complete BOOLEAN     NOT NULL DEFAULT FALSE,
  last_requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_synced_at    TIMESTAMPTZ,
  PRIMARY KEY (exchange, symbol, interval)
);

CREATE INDEX idx_candle_series_last_requested ON candle_series (last_requested_at);

-- Single-row bookkeeping so retention runs at most once a day without a timer.
CREATE TABLE candle_maintenance (
  id         BOOLEAN     PRIMARY KEY DEFAULT TRUE CHECK (id),
  last_prune TIMESTAMPTZ NOT NULL
);
