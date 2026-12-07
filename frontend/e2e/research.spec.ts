import { expect, test } from "@playwright/test";
import { startDemo } from "./fixtures";

test("Research shows the seeded backtest with Sharpe and buy-and-hold", async ({ page }) => {
  await startDemo(page);
  await page.goto("/research");

  await expect(page.getByRole("heading", { level: 1, name: "Research" })).toBeVisible();
  await expect(page.getByRole("button", { name: /SMA Crossover · BTC-USD/ })).toBeVisible();

  const results = page
    .locator("section")
    .filter({ has: page.getByRole("heading", { name: "Results" }) })
    .last();
  for (const label of ["Return", "Buy & hold", "vs buy & hold", "Sharpe", "Profit factor"]) {
    await expect(results.getByText(label, { exact: true })).toBeVisible();
  }
  await expect(results.getByRole("alert")).toHaveCount(0);
});
