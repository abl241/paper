import { defineConfig, devices } from "@playwright/test";

const BACKEND_PORT = 3101;
const FRONTEND_PORT = 4173;
const isCI = Boolean(process.env.CI);

/**
 * End-to-end suite. Starts the real backend against a throwaway Postgres database
 * (`paper_e2e` on the test server, recreated each run) with synthetic market data,
 * and the Vite dev server pointed at it. See README "Tests".
 */
export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1,
  forbidOnly: isCI,
  retries: isCI ? 1 : 0,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: isCI ? [["github"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: `http://localhost:${FRONTEND_PORT}`,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        // Set PLAYWRIGHT_CHANNEL=chrome to use an installed Google Chrome instead of
        // downloading Playwright's Chromium.
        channel: process.env.PLAYWRIGHT_CHANNEL || undefined,
      },
    },
  ],
  webServer: [
    {
      command: "npm run e2e:server -w backend",
      cwd: "..",
      url: `http://localhost:${BACKEND_PORT}/health`,
      env: {
        PORT: String(BACKEND_PORT),
        CORS_ORIGIN: `http://localhost:${FRONTEND_PORT}`,
      },
      reuseExistingServer: false,
      timeout: 60_000,
      stdout: "pipe",
    },
    {
      command: `npx vite --port ${FRONTEND_PORT} --strictPort`,
      url: `http://localhost:${FRONTEND_PORT}`,
      env: { VITE_API_BASE_URL: `http://localhost:${BACKEND_PORT}` },
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});
