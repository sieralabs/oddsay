import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

process.env.ODDSAY_RPC_URL ||= "https://api.devnet.solana.com";

const T = 1_796_379_300;
const END_TS = T + 900;
const ROUND_ID = T / 900;
const ISO_ROUND_ID = new Date(T * 1000).toISOString().replace(".000Z", "Z");
const CLOSE_US = END_TS * 1_000_000;

function evidence(priceDecimal: string, publishTime: number) {
  return {
    priceRaw: priceDecimal.replace(".", "").replace(/^0+/, ""),
    confRaw: "1000000",
    expo: -8,
    priceDecimal,
    publishTime,
    feedId: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
    account: "PythAccount",
  };
}

test("round-engine v2 proof store exposes claimed evidence and void records", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "oddsay-rounds-v2-test-"));
  try {
    const file = path.join(dir, "rounds.json");
    writeFileSync(
      file,
      JSON.stringify({
        version: 2,
        updatedAt: new Date(END_TS * 1000).toISOString(),
        rounds: [
          {
            roundId: ROUND_ID,
            pair: "SOL/USD",
            kind: "round",
            T,
            endTs: END_TS,
            marketId: ROUND_ID,
            market: "SolMarketPda",
            name: `ODDSAY SOL/USD 15m ${ISO_ROUND_ID}`,
            status: "claimed",
            winner: "yes",
            open: evidence("67.98", T),
            close: evidence("68.42", END_TS),
            resolveSignature: "resolve-sol",
            claimSignature: "claim-sol",
          },
          {
            roundId: ROUND_ID,
            pair: "ETH/USD",
            kind: "round",
            T,
            endTs: END_TS,
            marketId: 200_000_000 + ROUND_ID,
            market: "",
            name: `ODDSAY ETH/USD 15m ${ISO_ROUND_ID}`,
            status: "void",
            reason: "ETH/USD feed stale/off-hours at open; refusing to open on a substituted price",
            winner: null,
          },
          {
            roundId: ROUND_ID,
            pair: "BTC/USD",
            kind: "round",
            T,
            endTs: END_TS,
            marketId: ROUND_ID,
            market: "WrongNamespace",
            status: "void",
          },
          {
            roundId: 10_000_987_171,
            kind: "lab",
            T,
            endTs: T + 360,
            marketId: 10_000_987_171,
            market: "LabMarket",
            status: "claimed",
          },
        ],
      }),
    );
    process.env.ODDSAY_PROOF_STORE = file;
    const { loadProofs, lookupProof, lookupProofEntry } = await import("../src/lib/proofStore");
    const index = await loadProofs();
    assert.equal(index.configured, true);
    assert.equal(index.rounds, 2);
    assert.equal(index.records.length, 2);

    const sol = lookupProofEntry(index, "SOL/USD", ISO_ROUND_ID, CLOSE_US, "resolve-sol");
    assert.ok(sol);
    assert.equal(sol.status, "claimed");
    assert.equal(sol.marketPda, "SolMarketPda");
    assert.equal(sol.claimTxSignature, "claim-sol");
    assert.equal(sol.view.openPrice, "67.98");
    assert.equal(sol.view.closePrice, "68.42");
    assert.equal(sol.view.openFeedTime, new Date(T * 1000).toISOString());

    const eth = lookupProofEntry(index, "ETH/USD", ISO_ROUND_ID, CLOSE_US, null);
    assert.ok(eth);
    assert.equal(eth.status, "void");
    assert.equal(eth.marketPda, undefined);
    assert.equal(eth.reason?.includes("stale/off-hours"), true);
    assert.equal(eth.view.openPrice, null);
    assert.equal(eth.view.closePrice, null);
    assert.equal(lookupProof(index, "ETH/USD", ISO_ROUND_ID, CLOSE_US, null)?.proofStatus, "void");

    assert.equal(lookupProofEntry(index, "BTC/USD", ISO_ROUND_ID, CLOSE_US, null), null);
    assert.equal(
      index.records.some((record) => record.marketId === "10000987171"),
      false,
    );
    assert.equal(lookupProofEntry(index, "SOL/USD", ISO_ROUND_ID, CLOSE_US, "wrong-resolve"), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
