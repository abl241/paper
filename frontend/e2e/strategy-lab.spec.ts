import { expect, test } from "@playwright/test";
import { startDemo } from "./fixtures";

test("Strategy Lab loads the code editor", async ({ page }) => {
  await startDemo(page);
  await page.goto("/strategy-lab");

  await expect(page.getByRole("heading", { level: 1, name: "Strategy Lab" })).toBeVisible();

  // The first saved strategy opens on load.
  // Monaco renders the strategy source into .view-lines once it has mounted.
  const editor = page.locator(".monaco-editor").first();
  await expect(editor).toBeVisible({ timeout: 30_000 });
  await expect(editor.locator(".view-lines")).toContainText("export default");
});
