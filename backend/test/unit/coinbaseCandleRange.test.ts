import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CoinbaseClient } from "../../src/services/exchanges/coinbase/coinbase.client.js";
import { CoinbaseExchange } from "../../src/services/exchanges/coinbase/coinbase.exchange.js";

const HOUR = 3600;

/** Records each candles request and answers with every hourly bar in [start, end]. */
function stubClient() {
  const requests: { start: number; end: number }[] = [];
  const client = {
    async get(_path: string, params: { start: number; end: number }) {
      requests.push({ start: params.start, end: params.end });
      const candles = [];
      for (let t = Math.ceil(params.start / HOUR) * HOUR; t <= params.end; t += HOUR) {
        candles.push({ start: String(t), open: "1", high: "1", low: "1", close: "1", volume: "1" });
      }
      return { candles: candles.reverse() };
    },
  };
  return { client: client as unknown as CoinbaseClient, requests };
}

describe("CoinbaseExchange.getCandleRange", () => {
  it("pages a 90-day 1h window in 300-bar requests with no gaps or overlaps", async () => {
    const { client, requests } = stubClient();
    const exchange = new CoinbaseExchange(client);
    const from = 1_700_000_000 - (1_700_000_000 % HOUR);
    const to = from + (90 * 24 - 1) * HOUR;

    const candles = await exchange.getCandleRange("BTC-USD", "1h", from * 1000, to * 1000);

    assert.equal(candles.length, 90 * 24);
    assert.equal(requests.length, Math.ceil((90 * 24) / 300));
    for (const request of requests) {
      assert.ok((request.end - request.start) / HOUR + 1 <= 300);
    }
    for (let i = 1; i < requests.length; i += 1) {
      assert.equal(requests[i].start, requests[i - 1].end + HOUR);
    }
    assert.equal(requests.at(-1)!.end, to);
  });

  it("refuses windows past the range cap", async () => {
    const { client } = stubClient();
    const exchange = new CoinbaseExchange(client);
    await assert.rejects(
      exchange.getCandleRange("BTC-USD", "1m", 0, 40_000 * 60_000),
      /too large/,
    );
  });
});
