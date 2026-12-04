import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  ASSET_PAIRS,
  hasUnsupportedPairQuestion,
  normalizeAssetPair,
  pairContractConflict,
  pairForMarket,
  pairFromMarketId,
  pairFromPythFeedId,
  pairFromQuestion,
  splitPairRoundId,
} from "../src/lib/pairs";

test("question parser recognizes every supported pair and rejects unsupported markets", () => {
  for (const pair of ASSET_PAIRS) {
    assert.equal(pairFromQuestion(`ODDSAY ${pair} 15m 2026-12-04T00:00:00Z`), pair);
  }
  assert.equal(pairFromQuestion("oddsay btc/usd 15m lowercase"), "BTC/USD");
  assert.equal(pairFromQuestion("ODDSAY DOGE/USD 15m nope"), undefined);
  assert.equal(pairFromQuestion("unrelated market"), undefined);
  assert.equal(pairFromQuestion("ODDSAY BTC/USD 10m not canonical"), undefined);
  assert.equal(hasUnsupportedPairQuestion("ODDSAY DOGE/USD 15m unsupported"), true);
  assert.equal(hasUnsupportedPairQuestion("ODDSAY BTC/EUR 15m unsupported"), true);
  assert.equal(hasUnsupportedPairQuestion("ODDSAY BTC/USD 15m supported"), false);
  assert.equal(hasUnsupportedPairQuestion("legacy ODDSAY round"), false);
});

test("market-id slots decode the shared production namespace", () => {
  const roundId = 2_000_000;
  assert.equal(pairFromMarketId(String(roundId)), "SOL/USD");
  assert.equal(pairFromMarketId(String(100_000_000 + roundId)), "BTC/USD");
  assert.equal(pairFromMarketId(String(200_000_000 + roundId)), "ETH/USD");
  assert.equal(pairFromMarketId(String(300_000_000 + roundId)), "XAU/USD");
  assert.equal(pairFromMarketId(String(400_000_000 + roundId)), "EUR/USD");
  assert.equal(pairFromMarketId("not-a-number"), undefined);
});

test("question beats market id and legacy rows default to SOL/USD", () => {
  assert.equal(pairForMarket("ODDSAY XAU/USD 15m x", "0"), "XAU/USD");
  assert.equal(pairForMarket("legacy ODDSAY round", "0"), "SOL/USD");
  // Legacy lab ids live outside the production 100m slots but are still SOL-only rows.
  assert.equal(pairForMarket("ODDSAY SOL/USD 6m lab x", "10005987285"), "SOL/USD");
  assert.equal(
    pairContractConflict("ODDSAY BTC/USD 15m x", String(100_000_000 + 2_000_000)),
    false,
  );
  assert.equal(pairContractConflict("ODDSAY BTC/USD 15m x", String(2_000_000)), true);
  assert.equal(pairContractConflict("ODDSAY SOL/USD 6m lab x", "10005987285"), false);
});

test("common proof pair spellings normalize only to the supported contract", () => {
  assert.equal(normalizeAssetPair("Crypto.BTC/USD"), "BTC/USD");
  assert.equal(normalizeAssetPair("Metal.XAU/USD"), "XAU/USD");
  assert.equal(normalizeAssetPair("FX.EUR/USD"), "EUR/USD");
  assert.equal(normalizeAssetPair("ethusd"), "ETH/USD");
  assert.equal(normalizeAssetPair("DOGE/USD"), undefined);
  assert.equal(pairFromPythFeedId(1), "BTC/USD");
  assert.equal(pairFromPythFeedId(2), "ETH/USD");
  assert.equal(pairFromPythFeedId(327), "EUR/USD");
  assert.equal(pairFromPythFeedId(346), "XAU/USD");
  assert.deepEqual(splitPairRoundId("BTC/USD:2026-12-04T00:00:00Z"), {
    pair: "BTC/USD",
    roundId: "2026-12-04T00:00:00Z",
  });
});

function proofRecord(options: {
  roundId: string;
  pair?: string;
  feedId?: number;
  closeAtUs: string;
  price: string;
  resolveSignature?: string;
}) {
  return {
    roundId: options.roundId,
    pair: options.pair,
    status: "authority_resolved",
    proofHash: "ab".repeat(32),
    rule: { closeAtUs: options.closeAtUs, feedId: options.feedId },
    resolution: {
      resolveTx: options.resolveSignature ? { signature: options.resolveSignature } : null,
    },
    evidence: {
      open: {
        feedId: options.feedId,
        channelTimestampUs: options.closeAtUs,
        feedUpdateTimestampUs: options.closeAtUs,
        price: { mantissa: options.price, exponent: -8 },
        confidence: { mantissa: "1000", exponent: -8 },
      },
      close: {
        feedId: options.feedId,
        channelTimestampUs: options.closeAtUs,
        feedUpdateTimestampUs: options.closeAtUs,
        price: { mantissa: options.price, exponent: -8 },
        confidence: { mantissa: "1000", exponent: -8 },
      },
    },
  };
}

test("proof store indexes five pairs independently and preserves legacy SOL keys", async () => {
  process.env.ODDSAY_RPC_URL ||= "https://api.devnet.solana.com";
  const dir = mkdtempSync(path.join(tmpdir(), "oddsay-proof-test-"));
  try {
    const file = path.join(dir, "proofs.json");
    const roundId = "2026-12-04T00:00:00Z";
    const closeAtUs = "1780010100000000";
    writeFileSync(
      file,
      JSON.stringify([
        proofRecord({
          roundId,
          feedId: 6,
          closeAtUs,
          price: "20000000000",
          resolveSignature: "resolve-sol",
        }),
        proofRecord({
          roundId: `BTC/USD:${roundId}`,
          feedId: 1,
          closeAtUs,
          price: "9000000000000",
        }),
        proofRecord({ roundId, feedId: 2, closeAtUs, price: "300000000000" }),
        proofRecord({ roundId, pair: "Metal.XAU/USD", closeAtUs, price: "420000000000" }),
        proofRecord({ roundId, pair: "FX.EUR/USD", closeAtUs, price: "110000000" }),
        // Conflicting pair/feed metadata must be ignored rather than overwriting the valid row.
        proofRecord({
          roundId: `BTC/USD:${roundId}`,
          pair: "BTC/USD",
          feedId: 2,
          closeAtUs,
          price: "1",
        }),
        // Unsupported explicit pair declarations are ignored rather than defaulted to SOL.
        proofRecord({ roundId, pair: "DOGE/USD", closeAtUs, price: "3" }),
        // Unsupported feed ids are not evidence for a supported pair even if labels claim one.
        proofRecord({
          roundId: `BTC/USD:${roundId}`,
          pair: "BTC/USD",
          feedId: 999,
          closeAtUs,
          price: "2",
        }),
        // Pyth Pro feed 5 is NEIRO/USD; it must not overwrite or become SOL evidence.
        proofRecord({
          roundId,
          pair: "SOL/USD",
          feedId: 5,
          closeAtUs,
          price: "1",
        }),
      ]),
    );
    process.env.ODDSAY_PROOF_STORE = file;
    const { loadProofs, lookupProof } = await import("../src/lib/proofStore");
    const index = await loadProofs();
    assert.equal(index.configured, true);
    assert.equal(index.rounds, 5);
    const closeTs = Number(closeAtUs);
    assert.equal(
      lookupProof(index, "SOL/USD", roundId, closeTs, "resolve-sol")?.closePrice,
      "200.00000000",
    );
    assert.equal(
      lookupProof(index, "BTC/USD", roundId, closeTs, null)?.closePrice,
      "90000.00000000",
    );
    assert.equal(
      lookupProof(index, "ETH/USD", roundId, closeTs, null)?.closePrice,
      "3000.00000000",
    );
    assert.equal(
      lookupProof(index, "XAU/USD", roundId, closeTs, null)?.closePrice,
      "4200.00000000",
    );
    assert.equal(lookupProof(index, "EUR/USD", roundId, closeTs, null)?.closePrice, "1.10000000");
    assert.equal(
      lookupProof(index, "SOL/USD", "unknown-round", closeTs, "resolve-sol")?.closePrice,
      "200.00000000",
    );
    assert.equal(
      lookupProof(index, "BTC/USD", "unknown-round", closeTs, null)?.closePrice,
      "90000.00000000",
    );
    // A same-start lab round with a different close window must not inherit the 15m proof.
    assert.equal(lookupProof(index, "SOL/USD", roundId, closeTs + 1, "resolve-sol"), null);
    assert.equal(lookupProof(index, "BTC/USD", roundId, closeTs + 1, null), null);
    assert.equal(
      lookupProof(index, "SOL/USD", roundId, closeTs, "resolve-sol")?.closePrice,
      "200.00000000",
    );
    assert.equal(lookupProof(index, "SOL/USD", roundId, closeTs, "wrong-market-resolve"), null);
    // A same-start shorter lab round can still use its own close-time proof when
    // the exact round candidate belongs to the longer window.
    const solProof = index.byPairRoundId.get(`SOL/USD:${roundId}`);
    assert.ok(solProof);
    const labProof = {
      ...solProof,
      closeTsUs: closeTs + 1,
      resolveTxSignature: "resolve-lab",
      view: { ...solProof.view, closePrice: "210.00000000" },
    };
    index.byPairCloseTs.set(`SOL/USD:${closeTs + 1}`, labProof);
    index.byCloseTs.set(closeTs + 1, labProof);
    assert.equal(
      lookupProof(index, "SOL/USD", roundId, closeTs + 1, "resolve-lab")?.closePrice,
      "210.00000000",
    );
    assert.equal(lookupProof(index, "SOL/USD", roundId, closeTs + 1, "resolve-lab", false), null);
    // Resolved markets do not fall back to unbound evidence merely because pair,
    // round id and close timestamp match.
    assert.equal(lookupProof(index, "BTC/USD", roundId, closeTs, "resolve-btc"), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("proof store reads round-engine v2 rounds.json format including void status", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "oddsay-round-engine-proof-"));
  try {
    const file = path.join(dir, "rounds.json");
    const T = 1796376600;
    const endTs = 1796377500;
    writeFileSync(
      file,
      JSON.stringify({
        version: 2,
        updatedAt: Date.now(),
        rounds: [
          {
            roundId: 1995974,
            pair: "BTC/USD",
            kind: "round",
            T,
            endTs,
            marketId: 101995974,
            status: "claimed",
            resolveSignature: "resolve-btc-974",
            open: {
              priceRaw: "5084295632449",
              confRaw: "5984367551",
              expo: -8,
              publishTime: T - 5,
            },
            close: {
              priceRaw: "5071301881136",
              confRaw: "6058118864",
              expo: -8,
              publishTime: endTs,
            },
          },
          {
            roundId: 1995971,
            pair: "BTC/USD",
            kind: "round",
            T: T - 2700,
            endTs: endTs - 2700,
            marketId: 101995971,
            status: "void",
          },
        ],
      }),
    );
    process.env.ODDSAY_PROOF_STORE = file;
    const { loadProofs, lookupProof } = await import("../src/lib/proofStore");
    const index = await loadProofs();
    assert.equal(index.configured, true);
    assert.equal(index.rounds, 2);
    const btc = lookupProof(
      index,
      "BTC/USD",
      new Date(T * 1000).toISOString().replace(".000Z", "Z"),
      endTs * 1_000_000,
      "resolve-btc-974",
    );
    assert.equal(btc?.openPrice, "50842.95632449");
    assert.equal(btc?.closePrice, "50713.01881136");
    assert.equal(btc?.proofStatus, "claimed");

    const voidRow = lookupProof(
      index,
      "BTC/USD",
      new Date((T - 2700) * 1000).toISOString().replace(".000Z", "Z"),
      (endTs - 2700) * 1_000_000,
      null,
    );
    assert.equal(voidRow?.proofStatus, "void");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
