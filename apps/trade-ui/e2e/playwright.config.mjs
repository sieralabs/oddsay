import { defineConfig } from "@playwright/test";

/**
 * Devnet e2e config. Builds the app, serves the production build on 3199
 * (the deployed placeholder owns 3104 on the demo droplet), then runs the
 * single judge-flow spec with one worker.
 *
 * Requires: ODDSAY_E2E_AUTHORITY (path to a devnet keypair JSON that can
 * create markets, e.g. the ODDSAY builder wallet on the droplet).
 */
export default defineConfig({
  testDir: ".",
  testMatch: /devnet\.spec\.mjs$/,
  workers: 1,
  retries: 1,
  timeout: 15 * 60_000,
  expect: { timeout: 120_000 },
  reporter: [["list"]],
  use: {
    baseURL: "http://127.0.0.1:3199",
    trace: "off",
    video: "off",
    screenshot: "off",
  },
  webServer: {
    command: "node serve.mjs",
    url: "http://127.0.0.1:3199",
    reuseExistingServer: true,
    timeout: 420_000,
  },
});
