/**
 * Test entry for apps/trade-ui (runs in CI via the root `npm test`).
 *
 * 1. Offline unit tests (always): round math, kit quote/fee math, receipt
 *    deltas, replay normalization — deterministic, no network.
 * 2. Devnet end-to-end flow (opt-in): set ODDSAY_E2E_DEVNET=1. Drives the
 *    BUILT app with Playwright and a real faucet-funded burner wallet on
 *    Solana devnet: quote → buy → Solscan → resolve → claim. Needs an
 *    authority keypair (market creator) via ODDSAY_E2E_AUTHORITY; skipped
 *    otherwise because CI has no devnet authority wallet and the faucet is
 *    rate-limited (1 claim per wallet per hour).
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

const offline = spawnSync(
  process.execPath,
  ["--import", "./ts-resolve.mjs", "--test", "offline.test.mjs", "server-rpc.test.mjs"],
  {
    cwd: here,
    stdio: "inherit",
  },
);
if (offline.status !== 0) {
  process.exit(offline.status ?? 1);
}

if (process.env.ODDSAY_E2E_DEVNET === "1") {
  // Absolute path: this Playwright version resolves a relative --config
  // against the workspace root, not the cwd.
  const devnet = spawnSync(
    "npx",
    ["playwright", "test", "--config", join(here, "playwright.config.mjs")],
    {
      cwd: here,
      stdio: "inherit",
    },
  );
  process.exit(devnet.status ?? 1);
} else {
  console.log(
    "[e2e] devnet flow skipped (set ODDSAY_E2E_DEVNET=1; see apps/trade-ui/README.md for the one-liner)",
  );
}
