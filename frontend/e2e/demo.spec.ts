import { expect, test } from "@playwright/test";
import type { ApiResponse, PerformanceStats } from "@paper/shared";
import { startDemo } from "./fixtures";

test("Try the demo opens a seeded portfolio with positions and an equity curve", async ({
  page,
}) => {
  const performance = page.waitForResponse(
    (res) => /\/portfolios\/[^/]+\/performance/.test(res.url()) && res.ok(),
  );
  await startDemo(page);

  const positions = page
    .locator("section, div")
    .filter({ has: page.getByRole("heading", { name: "Positions" }) })
    .last();
  // Seeded manual buys (ETH partly sold) plus the SMA live run's BTC.
  for (const symbol of ["ETH-USD", "SOL-USD", "LINK-USD"]) {
    await expect(positions.getByRole("cell", { name: symbol, exact: true })).toBeVisible();
  }

  await expect(page.getByRole("heading", { name: "Equity curve" })).toBeVisible();
  await expect(page.getByText("Equity history unavailable.")).toHaveCount(0);

  const { data } = (await (await performance).json()) as ApiResponse<PerformanceStats>;
  const values = data.equityCurve.map((point) => point.equity);
  expect(values.length).toBeGreaterThan(2);
  expect(Math.max(...values) - Math.min(...values)).toBeGreaterThan(1);
});

test("Performance shows risk stats and a trade journal of the seeded history", async ({
  page,
}) => {
  await startDemo(page);
  await page.getByRole("link", { name: "Performance", exact: true }).click();

  await expect(page.getByRole("heading", { name: "Sharpe" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Max drawdown" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Trade journal" })).toBeVisible();

  const journal = page.locator("table").last();
  // The seeded ETH buy was partly sold, so it stays one open round trip.
  const eth = journal.getByRole("row").filter({ hasText: "ETH-USD" }).first();
  await expect(eth).toContainText("Open");
  await expect(eth).toContainText("held");

  await page.getByLabel("Status").selectOption("closed");
  await expect(journal.getByText("Open", { exact: true })).toHaveCount(0);
});
