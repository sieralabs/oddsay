/**
 * Serves the BUILT trade UI on 127.0.0.1:3199 for the devnet e2e run.
 * Always rebuilds first (unless ODDSAY_E2E_SKIP_BUILD=1) so the test drives
 * the current code, then `next start`s the production build.
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const app = join(here, "..");

if (process.env.ODDSAY_E2E_SKIP_BUILD !== "1") {
  const build = spawnSync("npm", ["run", "build"], { cwd: app, stdio: "inherit" });
  if (build.status !== 0) process.exit(build.status ?? 1);
}

const serve = spawnSync("npx", ["next", "start", "-p", "3199"], { cwd: app, stdio: "inherit" });
process.exit(serve.status ?? 0);
