-- Resting limit orders. Cash and positions are not reserved while an order rests: placement
-- checks what is free after other open orders, and the fill re-checks under the same row
-- locks as a market order. An order that can no longer fill when crossed is rejected.
CREATE TABLE orders (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  portfolio_id    UUID NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  symbol          TEXT NOT NULL,
  side            TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
  quantity        NUMERIC(20, 8) NOT NULL CHECK (quantity > 0),
  limit_price     NUMERIC(20, 8) NOT NULL CHECK (limit_price > 0),
  status          TEXT NOT NULL DEFAULT 'open'
                    CHECK (status IN ('open', 'filled', 'cancelled', 'rejected')),
  fill_price      NUMERIC(20, 8),
  trade_id        UUID REFERENCES trades(id) ON DELETE SET NULL,
  reject_reason   TEXT,
  strategy_run_id UUID REFERENCES strategy_runs(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at       TIMESTAMPTZ
);

CREATE INDEX idx_orders_portfolio_created ON orders (portfolio_id, created_at DESC);
-- The matcher only ever scans open orders.
CREATE INDEX idx_orders_open ON orders (symbol) WHERE status = 'open';

-- Market-order pricing per portfolio: 'quote' (top of book) or 'book' (walk depth).
ALTER TABLE portfolios
  ADD COLUMN slippage_model TEXT NOT NULL DEFAULT 'quote'
    CHECK (slippage_model IN ('quote', 'book'));
