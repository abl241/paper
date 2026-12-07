import { expect, test } from "@playwright/test";

test("landing page renders with the live market board", async ({ page }) => {
  await page.goto("/");

  await expect(
    page.getByRole("heading", { level: 1, name: /Test trading ideas/ }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Try the demo" }).first()).toBeVisible();

  // Board rows link to each market and show a USD price once quotes arrive.
  for (const symbol of ["BTC-USD", "ETH-USD", "SOL-USD", "DOGE-USD", "LINK-USD"]) {
    const row = page.locator(`a[href="/markets/${symbol}"]`).first();
    await expect(row).toBeVisible();
    await expect(row).toContainText(/\$[\d,]+\.\d+/);
  }
  await expect(page.getByText("Market data is unavailable right now.")).toHaveCount(0);
});
