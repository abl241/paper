import { expect, type Page } from "@playwright/test";

/** Click "Try the demo" on the landing page and wait for the seeded portfolio to open. */
export async function startDemo(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByRole("button", { name: "Try the demo" }).first().click();
  // Seeding replays two weeks of trades, a live run and a backtest before it responds.
  await expect(page).toHaveURL(/\/portfolio\/[^/]+$/, { timeout: 30_000 });
}
