/**
 * Operational runner for one agent-lane round. Two modes:
 *
 *   node dist/scripts/run-round.js --checks-only   pure-math checks (seconds)
 *   node dist/scripts/run-round.js                 full live round on devnet (~16 min)
 *
 * The live mode creates a real 900-second pm-AMM market, precommits both
 * forecasts, lets the A executor fill, has B re-quote and commit BUY/SKIP,
 * resolves from one price snapshot, claims, then verifies the receipt from
 * its files and proves the verifier catches a tampered commitment.
 */
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson, readCanonicalHash, sha256Hex, writeCanonical } from "../src/canonical";
import { loadDataset } from "../src/data/history";
import { buildSamples, featuresAt, VOL_WINDOW } from "../src/model/features";
import { evaluate, predict, train } from "../src/model/logistic";
import { FundingRequiredError, runRound } from "../src/round/engine";
import { SHIELD_EXAMPLE, SHIELD_EXPECTED, shieldTable } from "../src/score";
import { verifyRound } from "../src/verify";
import {
  decideA,
  decideB,
  participationKey,
  readRoundsFile,
  isEligibleSolRound,
} from "../src/daemon";

const checksOnly = process.argv.includes("--checks-only");

const dir0 = mkdtempSync(join(tmpdir(), "lane-checks-"));

function mathSelfChecks() {
  // 1. Shield table must equal the research spec's numbers, line by line.
  assert.deepEqual(
    shieldTable(SHIELD_EXAMPLE).map((r) => r.protectPnl),
    SHIELD_EXPECTED,
  );

  // 2. Canonical JSON is order-independent and tamper-evident.
  const a = canonicalHashOnce({ b: 1, a: [1, 2] });
  const b = canonicalHashOnce({ a: [1, 2], b: 1 });
  assert.equal(a.hash, b.hash);
  assert.equal(a.hash, a.read);
  assert.notEqual(a.hash, sha256Hex(canonicalJson({ b: 1, a: [2, 1] })));

  // 3. Model features use no future candles and training is deterministic.
  const { candles } = loadDataset("data/sol15m.json");
  const i = Math.max(VOL_WINDOW, Math.floor(candles.length / 2));
  assert.ok(i < candles.length - 1, "look-ahead check uses an interior candle");
  assert.deepEqual(featuresAt(candles, i), featuresAt(candles.slice(0, i + 1), i));
  const samples = buildSamples(candles);
  const cut = Math.floor(samples.x.length * 0.8);
  const m1 = train(samples.x.slice(0, cut), samples.y.slice(0, cut));
  const m2 = train(samples.x.slice(0, cut), samples.y.slice(0, cut));
  assert.deepEqual(m1.weights, m2.weights);
  const holdout = evaluate(m1, samples.x.slice(cut), samples.y.slice(cut));
  assert.ok(holdout.brier > 0.15 && holdout.brier < 0.35, `holdout brier ${holdout.brier}`);
  assert.ok(Number.isFinite(predict(m1, samples.x[samples.x.length - 1])));

  // 4. Daemon pure decisions: edge math, price cap, idempotency key, rounds parsing.
  assert.equal(decideA(0.6, 0.5, 0.03), "UP");
  assert.equal(decideA(0.4, 0.5, 0.03), "DOWN");
  assert.equal(decideA(0.51, 0.5, 0.03), null);
  assert.equal(decideB(true, "UP", 0.45, 0.48), "UP");
  assert.equal(decideB(true, "UP", 0.55, 0.48), null); // all-in price too expensive
  assert.equal(decideB(true, "DOWN", 0.55, 0.48), "DOWN"); // down side price = 1-0.55
  assert.equal(decideB(false, null, 0.45, 0.48), null);
  assert.equal(participationKey("123", "A"), "123-A");
  const roundsFixture = join(dir0, "rounds-fixture.json");
  writeFileSync(
    roundsFixture,
    JSON.stringify({
      rounds: [{ roundId: 5, market: "mkt", status: "open", endTs: 1, winner: "yes" }],
    }),
  );
  const parsed = readRoundsFile(roundsFixture);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].roundId, "5");
  assert.equal(parsed[0].winner, "yes");
  assert.deepEqual(readRoundsFile(join(dir0, "missing.json")), []);

  // 5. SOL/USD-only admission guard: multi-pair rounds.json rows must be ignored
  // until multi-pair models exist, labs are infrastructure, SOL keeps flowing.
  const solOpen = {
    roundId: "100",
    market: "m",
    status: "open",
    endTs: 1,
    pair: "SOL/USD",
    kind: "round",
    name: "ODDSAY SOL/USD 15m 2026-12-03T15:00:00Z",
  };
  assert.equal(isEligibleSolRound(solOpen), true);
  assert.equal(isEligibleSolRound({ ...solOpen, pair: undefined }), true); // legacy rows are SOL
  assert.equal(isEligibleSolRound({ ...solOpen, pair: "BTC/USD" }), false);
  assert.equal(isEligibleSolRound({ ...solOpen, pair: "ETH/USD" }), false);
  assert.equal(isEligibleSolRound({ ...solOpen, pair: "XAU/USD" }), false);
  assert.equal(isEligibleSolRound({ ...solOpen, pair: "EUR/USD" }), false);
  assert.equal(isEligibleSolRound({ ...solOpen, kind: "lab" }), false);
  assert.equal(
    isEligibleSolRound({ ...solOpen, name: "ODDSAY SOL/USD 6m lab 2026-12-03T15:00:00Z" }),
    false,
  );
  assert.equal(isEligibleSolRound({ ...solOpen, name: "ODDSAY BTC/USD 15m x" }), false);
  // Canonical legacy rounds without a pair label: marketId === roundId still passes.
  assert.equal(
    isEligibleSolRound({
      roundId: "777",
      market: "m",
      status: "open",
      endTs: 1,
      marketId: "777",
      name: "ODDSAY BTC-looking but canonical",
    }),
    true,
  );
  // participationKey stays legacy-shaped for SOL/USD so existing state files hold.
  assert.equal(participationKey("123", "A"), "123-A");
  assert.equal(participationKey("123", "A", "BTC/USD"), "BTC/USD:123-A");

  console.log(
    `checks ok: shield=${JSON.stringify(shieldTable(SHIELD_EXAMPLE).map((r) => r.protectPnl))} ` +
      `holdout_brier=${holdout.brier.toFixed(4)} n=${holdout.n}`,
  );
}

function canonicalHashOnce(value: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "lane-canon-"));
  const file = join(dir, "x.json");
  const hash = writeCanonical(file, value);
  const read = readCanonicalHash(file);
  rmSync(dir, { recursive: true, force: true });
  return { hash, read };
}

async function main() {
  mathSelfChecks();
  if (checksOnly) return;

  const { state, receiptPath } = await runRound({});
  const dir = receiptPath.replace(/\/receipt\.json$/, "");
  const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as Record<string, any>;

  // --- live round invariants ---
  const ledgerEntries = JSON.parse(readFileSync(join(dir, "ledger.json"), "utf8")) as {
    action: string;
    market: string;
  }[];
  if (state.decisionB) {
    assert.ok(["BUY", "SKIP"].includes(state.decisionB.action), "B decision is BUY or SKIP");
    assert.ok(state.decisionB.ts < state.endTs, "B decision before expiry");
  } else {
    assert.ok(
      ledgerEntries.some((e) => e.action === "noop-expired" && e.market === state.market),
      "an expired resume without a B decision must record noop-expired",
    );
    assert.equal(state.fillB, null, "an expired resume without a B decision must have no B fill");
  }
  if (state.fillA) {
    assert.ok(state.fillA.signature, "A's fill carries a real signature");
    if (state.decisionB)
      assert.ok(state.decisionB.ts >= state.fillA.confirmedAt, "B decision after A's fill");
  } else {
    assert.equal(state.plans.A.side, null, "A skipped only because its plan had no side");
  }
  if (state.decisionB?.action === "SKIP")
    assert.equal(state.fillB, null, "a skip must show no fill");
  assert.ok(state.settlement?.resolveSignature, "operator resolution signature recorded");
  assert.equal(state.settlement!.claims.length, 2, "both agents' claim outcomes recorded");

  // commitments never changed after A's fill; decisions cite the same hash
  assert.equal(readCanonicalHash(state.commitments.file), state.commitments.sha256);
  if (state.decisions) {
    const decisions = JSON.parse(readFileSync(state.decisions.file, "utf8")) as {
      commitmentsSha256: string;
    };
    assert.equal(decisions.commitmentsSha256, state.commitments.sha256);
    assert.equal(readCanonicalHash(state.decisions.file), state.decisions.sha256);
  } else {
    assert.equal(state.decisionB, null, "only an expired no-op may omit the decisions file");
  }

  // score separation
  const scores = receipt.scores as {
    outcome: string;
    agents: { agent: string; pUp: number; brier: number; pnl: number; filled: boolean }[];
  };
  const y = scores.outcome === "UP" ? 1 : 0;
  for (const a of scores.agents) {
    assert.ok(Math.abs((a.pUp - y) ** 2 - a.brier) < 1e-9, `Brier ${a.agent} recomputes`);
  }
  const pnl = receipt.pnl as {
    A: { debitUsdc: number; realizedUsdc: number };
    B: { realizedUsdc: number };
  };
  if (state.fillA) {
    const expected =
      state.fillA.side === scores.outcome
        ? state.fillA.receivedOutMicro / 1e6 - state.fillA.amountInMicro / 1e6
        : -state.fillA.amountInMicro / 1e6;
    assert.ok(Math.abs(pnl.A.realizedUsdc - expected) < 1e-6, "A PnL equals credit − debit");
  }
  const shield = receipt.shield as { table: unknown[] };
  assert.equal(shield.table.length, 6, "shield table present");

  // --- verify from files, then prove the verifier catches tampering ---
  const checks = verifyRound(dir);
  for (const c of checks) console.log(`${c.ok ? "OK  " : "FAIL"} ${c.name} — ${c.detail}`);
  const failed = checks.filter((c) => !c.ok);
  assert.equal(failed.length, 0, `verifier failed: ${failed.map((c) => c.name).join(", ")}`);

  const copy = mkdtempSync(join(tmpdir(), "lane-tamper-"));
  cpSync(dir, copy, { recursive: true });
  const tampered = join(copy, "commitments.json");
  const body = JSON.parse(readFileSync(tampered, "utf8")) as { plans: { B: { pUp: number } } };
  body.plans.B.pUp = 0.99;
  writeCanonical(tampered, body);
  const tamperChecks = verifyRound(copy);
  assert.ok(
    tamperChecks.some((c) => !c.ok),
    "the verifier must reject a commitments file edited after the fact",
  );
  unlinkSync(tampered);
  rmSync(copy, { recursive: true, force: true });

  const aScore = scores.agents.find((a) => a.agent === "A")!;
  const bScore = scores.agents.find((a) => a.agent === "B")!;
  console.log("");
  console.log(`round complete: ${state.market}`);
  console.log(`  outcome ${scores.outcome}`);
  console.log(
    `  A p(UP)=${aScore.pUp} brier=${aScore.brier} pnl=${aScore.pnl} filled=${aScore.filled}`,
  );
  console.log(
    `  B ${state.decisionB?.action ?? "NOOP"} p(UP)=${bScore.pUp} brier=${bScore.brier} pnl=${bScore.pnl} filled=${bScore.filled}`,
  );
  console.log(`  receipt ${receiptPath}`);
}

main().catch((err) => {
  if (err instanceof FundingRequiredError) {
    console.error(`\nFUNDING REQUIRED: ${err.reason}\n`);
    process.exit(2);
  }
  console.error(err);
  process.exit(1);
});
