#!/usr/bin/env node
/**
 * End-to-end test for the ODDSAY stats app.
 *
 * 1. builds the Next.js app,
 * 2. starts it on an isolated local port,
 * 3. waits for the collector to finish a sync cycle,
 * 4. asserts the page loads in under 3 seconds and shows the honest devnet
 *    labelling,
 * 5. runs e2e/verify-chain.mjs (an independent direct-RPC read) and asserts
 *    the page's swap count, volume, fees, wallets and rounds match it
 *    (rounds and resolved rounds tolerate +-1 — see below),
 * 6. shuts the server down.
 *
 * The page's collector refreshes every 60 s, so if the chain moved between
 * the two reads the comparison is retried until the page catches up (max 3
 * minutes). Rounds settle every 15 minutes, so the page and the
 * independent RPC read can legitimately differ by one round (or one
 * resolved round) when a round settles between the two reads — the
 * comparison therefore tolerates +-1 on rounds and resolved, while swaps,
 * volume, fees, wallets and cohorts must match exactly.
 *
 * Usage: node e2e/run-e2e.mjs   (or `npm test` in apps/stats)
 */
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.join(here, "..");
const nextBin = require.resolve("next/dist/bin/next");
const PAGE_BUDGET_MS = 3000;

// Keyless test paths must not rely on a silent fallback: when neither
// ODDSAY_RPC_URL nor HELIUS_API_KEY is configured (e.g. CI), the harness
// explicitly selects the public devnet RPC as its test URL and says so.
// The runtime paths still throw when unconfigured — this is the explicit
// override the configuration contract requires.
// Mirror the server and the verifier: load apps/stats/.env.local first, so an
// operator-configured Helius key there is honored before the keyless fallback.
// In GitHub Actions, run the full devnet Helius backfill E2E only on pushes to `main`
// (or when ODDSAY_STATS_E2E=1 is explicitly set) instead of every PR push.
const inGithubActions = process.env.GITHUB_ACTIONS === "true";
const isMainPush =
  process.env.GITHUB_EVENT_NAME === "push" && process.env.GITHUB_REF === "refs/heads/main";
if (inGithubActions && !isMainPush && process.env.ODDSAY_STATS_E2E !== "1") {
  console.log(
    "[e2e] skipping live devnet stats E2E on non-main GitHub Actions event (runs on main pushes or with ODDSAY_STATS_E2E=1)",
  );
  process.exit(0);
}

require("@next/env").loadEnvConfig(path.join(here, ".."), false);

if (!process.env.ODDSAY_RPC_URL?.trim() && !process.env.HELIUS_API_KEY?.trim()) {
  process.env.ODDSAY_RPC_URL = "https://api.devnet.solana.com";
  console.log(
    "[e2e] no ODDSAY_RPC_URL/HELIUS_API_KEY set; using the explicit keyless test URL https://api.devnet.solana.com",
  );
}

let PORT = "";
let BASE = "";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(message) {
  console.error(`E2E FAIL: ${message}`);
  process.exitCode = 1;
}

// Rounds settle every 15 minutes while the page collector refreshes every
// 60 s, so two reads taken moments apart can legitimately be one round
// (or one resolved round) apart. Money and wallet counts only move on
// trades, so those stay exact.
function withinOne(a, b) {
  return Math.abs(a - b) <= 1;
}

async function allocatePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = address && typeof address === "object" ? address.port : null;
      probe.close(() => {
        if (port) resolve(String(port));
        else reject(new Error("could not allocate a local test port"));
      });
    });
  });
}

async function fetchJson(pathname, timeoutMs = 30_000, tries = 3) {
  let lastError = null;
  for (let attempt = 0; attempt < tries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${BASE}${pathname}`, { signal: controller.signal });
      const body = await response.json();
      return { status: response.status, body };
    } catch (error) {
      lastError = error;
      await sleep(2000);
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error("fetch failed");
}

function runVerifier() {
  const result = spawnSync(process.execPath, [path.join(here, "verify-chain.mjs")], {
    encoding: "utf8",
    timeout: 600_000,
  });
  if (result.status !== 0) {
    throw new Error(`verify-chain.mjs failed: ${result.stderr || result.stdout}`);
  }
  return JSON.parse(result.stdout);
}

function startServer() {
  const server = spawn(process.execPath, [nextBin, "start", "-p", PORT], {
    cwd: appDir,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  let output = "";
  let exitState = null;
  let settleExit;
  const exitPromise = new Promise((resolve) => {
    settleExit = resolve;
  });
  const capture = (chunk) => {
    output = `${output}${chunk}`.slice(-4000);
  };
  server.stdout.on("data", capture);
  server.stderr.on("data", capture);
  server.once("error", (error) => {
    exitState = { error };
    settleExit(true);
  });
  server.once("exit", (code, signal) => {
    exitState = { code, signal };
    settleExit(true);
  });
  return {
    server,
    exitPromise,
    exitState: () => exitState,
    output: () => output,
  };
}

function describeExit(handle) {
  const state = handle.exitState();
  if (!state) return "unknown exit";
  if (state.error) return state.error.message;
  return `code ${state.code ?? "null"} signal ${state.signal ?? "null"}`;
}

function terminateServer(handle, signal) {
  const pid = handle.server.pid;
  if (process.platform !== "win32" && pid) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall back to the direct child if the process group is already gone.
    }
  }
  try {
    handle.server.kill(signal);
  } catch {
    // Already gone.
  }
}

async function stopServer(handle) {
  terminateServer(handle, "SIGTERM");
  const finished = await Promise.race([
    handle.exitPromise.then(() => true),
    sleep(1000).then(() => false),
  ]);
  if (!finished) {
    terminateServer(handle, "SIGKILL");
    await Promise.race([handle.exitPromise.then(() => true), sleep(1000).then(() => false)]);
  }
}

async function waitForServer(handle) {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (handle.exitState()) {
      throw new Error(
        `stats server exited before becoming ready (${describeExit(handle)}): ${handle.output()}`,
      );
    }
    try {
      const response = await fetch(`${BASE}/api/stats`, { cache: "no-store" });
      if (response.ok) {
        const body = await response.json();
        if (body && typeof body === "object" && "collector" in body) return true;
      }
    } catch {
      // not up yet
    }
    await sleep(1000);
  }
  return false;
}

async function waitForSync() {
  // Wait until the collector reports a completed sync cycle.
  // 10 minutes: devnet RPC can be slow, and 5 minutes was flaky (CI failed twice).
  const deadline = Date.now() + 600_000;
  while (Date.now() < deadline) {
    const { body } = await fetchJson("/api/stats");
    if (body.collector?.syncStatus === "synced" && body.collector.lastSyncAt) return body;
    await sleep(3000);
  }
  throw new Error("collector did not finish a sync cycle within 10 minutes");
}

async function main() {
  PORT = process.env.ODDSAY_STATS_PORT || (await allocatePort());
  BASE = `http://127.0.0.1:${PORT}`;

  if (process.env.ODDSAY_E2E_SKIP_BUILD !== "1") {
    console.log("[e2e] building the app...");
    const build = spawnSync("npx", ["next", "build"], {
      cwd: appDir,
      encoding: "utf8",
      timeout: 600_000,
    });
    if (build.status !== 0) {
      fail(`next build failed:\n${build.stdout}\n${build.stderr}`);
      return;
    }
  }

  console.log(`[e2e] starting server on isolated port ${PORT}...`);
  const handle = startServer();

  let pageLoadMs = null;
  let pageBody = null;
  let apiBody = null;
  try {
    if (!(await waitForServer(handle))) {
      fail("server did not come up within 2 minutes");
      return;
    }
    console.log("[e2e] server up; waiting for the first collector sync...");
    apiBody = await waitForSync();
    console.log(
      `[e2e] collector synced: ${apiBody.totals.swaps} swaps, ${apiBody.totals.wallets} wallets, ${apiBody.totals.rounds} rounds`,
    );

    // Page load budget: cold hit after sync must be under 3 s.
    const started = performance.now();
    const pageResponse = await fetch(`${BASE}/`);
    pageBody = await pageResponse.text();
    pageLoadMs = performance.now() - started;
    console.log(`[e2e] page load: ${Math.round(pageLoadMs)} ms (HTTP ${pageResponse.status})`);

    let checks = [];
    if (pageResponse.status !== 200) checks.push("page did not return 200");
    if (pageLoadMs >= PAGE_BUDGET_MS)
      checks.push(`page load ${Math.round(pageLoadMs)} ms >= 3000 ms budget`);
    if (!/Devnet telemetry — .*test assets, not mainnet TVL/.test(pageBody)) {
      checks.push("page is missing the honest devnet labelling banner");
    }
    if (checks.length > 0) {
      fail(checks.join("; "));
      return;
    }
    console.log("[e2e] page checks passed (200, under 3 s, honest devnet labelling)");

    // Independent verification: page numbers must equal a direct RPC read.
    const deadline = Date.now() + 600_000;
    for (let attempt = 1; ; attempt += 1) {
      console.log(`[e2e] independent RPC read (attempt ${attempt})...`);
      const expected = runVerifier();
      const { body: actual } = await fetchJson("/api/stats");
      const matches =
        actual.totals.swaps === expected.swaps &&
        BigInt(Math.round(actual.totals.volumeMusdc * 1_000_000)) === BigInt(expected.volumeRaw) &&
        BigInt(Math.round(actual.totals.feesMusdc * 1_000_000)) === BigInt(expected.feeRaw) &&
        actual.totals.wallets === expected.wallets &&
        withinOne(actual.totals.rounds, expected.marketsTracked) &&
        withinOne(
          actual.totals.roundsResolved + actual.totals.roundsClaimed,
          expected.roundsResolved,
        ) &&
        actual.cohorts.builder.wallets === expected.cohorts.builder &&
        actual.cohorts.agent.wallets === expected.cohorts.agent &&
        actual.cohorts.external.wallets === expected.cohorts.external;
      if (matches) {
        console.log(
          `[e2e] PASS: page {swaps=${actual.totals.swaps}, volume=${actual.totals.volumeMusdc} mUSDC, fees=${actual.totals.feesMusdc} mUSDC, wallets=${actual.totals.wallets}, rounds=${actual.totals.rounds}} equals the independent RPC read`,
        );
        if (expected.sampleMarketPda && !pageBody.includes(expected.sampleMarketPda.slice(0, 20))) {
          // The sample market PDA appears truncated in links; check the API instead.
          const found = actual.rounds.some((r) => r.marketPda === expected.sampleMarketPda);
          if (!found)
            fail("page round list does not contain the market found by the independent read");
        }
        console.log("[e2e] ALL CHECKS PASSED");
        return;
      }
      console.log(
        `[e2e] mismatch: page {swaps=${actual.totals.swaps}/${expected.swaps}, volume=${actual.totals.volumeMusdc}/${Number(expected.volumeRaw) / 1e6}, fees=${actual.totals.feesMusdc}/${Number(expected.feeRaw) / 1e6}, wallets=${actual.totals.wallets}/${expected.wallets}, rounds=${actual.totals.rounds}/${expected.marketsTracked}, resolved=${actual.totals.roundsResolved + actual.totals.roundsClaimed}/${expected.roundsResolved}, cohorts=${actual.cohorts.builder.wallets}/${actual.cohorts.agent.wallets}/${actual.cohorts.external.wallets} vs ${expected.cohorts.builder}/${expected.cohorts.agent}/${expected.cohorts.external}} (page/chain); chain may have moved while the page refreshes (rounds/resolved tolerate +-1)`,
      );
      if (Date.now() > deadline) {
        fail(
          `page numbers do not match the independent read after 10 minutes: page {swaps=${actual.totals.swaps}, volumeMusdc=${actual.totals.volumeMusdc}, feesMusdc=${actual.totals.feesMusdc}, wallets=${actual.totals.wallets}, rounds=${actual.totals.rounds}} vs chain {swaps=${expected.swaps}, volumeMusdc=${Number(expected.volumeRaw) / 1e6}, feesMusdc=${Number(expected.feeRaw) / 1e6}, wallets=${expected.wallets}, rounds=${expected.marketsTracked}}`,
        );
        return;
      }
      await sleep(65_000); // one collector refresh cycle
    }
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  } finally {
    await stopServer(handle);
  }
}

main();
