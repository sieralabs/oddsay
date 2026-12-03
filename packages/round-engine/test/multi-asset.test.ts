/**
 * Multi-asset round-engine contracts:
 *  - marketIdFor namespaces are deterministic, backward-compatible and collision-free
 *  - pre-multi-asset rounds.json entries parse as SOL/USD
 *  - a stale/off-hours feed voids only its own pair, never the others
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "path";
import test from "node:test";

import {
  ASSETS,
  marketIdFor,
  pairSlotForMarketId,
  assetForPair,
  feedStaleSecs,
} from "../src/config";
import { pairOf, roundName, type RoundRecord } from "../src/rounds";
import { RoundStore } from "../src/store";

test("marketIdFor keeps SOL/USD identical to roundId (backward compatibility)", () => {
  const roundId = 1995901;
  assert.equal(marketIdFor(0, roundId), roundId);
  assert.equal(marketIdFor(1, roundId), 100_000_000 + roundId);
  assert.equal(marketIdFor(2, roundId), 200_000_000 + roundId);
  assert.equal(marketIdFor(3, roundId), 300_000_000 + roundId);
  assert.equal(marketIdFor(4, roundId), 400_000_000 + roundId);
});

test("marketId namespaces never collide across the registered pairs", () => {
  const seen = new Set<number>();
  for (const asset of ASSETS) {
    for (const roundId of [1, 1995901, 99_999_999]) {
      const id = marketIdFor(asset.pairSlot, roundId);
      assert.ok(!seen.has(id), `collision at ${id}`);
      seen.add(id);
      assert.ok(Number.isSafeInteger(id));
    }
  }
  // Historical lab namespace (10_000_000_000) stays unreachable for slots 0-4.
  for (const asset of ASSETS) {
    assert.ok(marketIdFor(asset.pairSlot, 100) < 10_000_000_000 || asset.pairSlot === 0);
  }
});

test("pairSlotForMarketId inverts marketIdFor for registered pairs", () => {
  for (const asset of ASSETS) {
    assert.equal(pairSlotForMarketId(marketIdFor(asset.pairSlot, 42), 42), asset.pairSlot);
  }
  assert.equal(pairSlotForMarketId(42, 42), 0); // legacy SOL/USD identity
  assert.throws(() => pairSlotForMarketId(123456789, 42));
});

test("registered feeds pin scan-verified devnet accounts and EUR/USD fails loudly", () => {
  const byPair = Object.fromEntries(ASSETS.map((a) => [a.pair, a]));
  assert.equal(
    byPair["SOL/USD"].pythAccount.toBase58(),
    "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE",
  );
  assert.equal(
    byPair["BTC/USD"].pythAccount.toBase58(),
    "3YS63W2VRk5WhNfjmDd2j1bzPCVcBTXWJs5AFvcN1G4N",
  );
  assert.equal(
    byPair["ETH/USD"].pythAccount.toBase58(),
    "42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC",
  );
  assert.equal(
    byPair["XAU/USD"].pythAccount.toBase58(),
    "5eDvQZX64pBywK1UcT2fiWHvrrB1P93MT64i8ZhgQvS6",
  );
  // EUR/USD has no devnet receiver account: registered unavailable, never silently enabled.
  assert.equal(byPair["EUR/USD"].available, false);
  for (const a of ASSETS) assert.match(a.feedId, /^[0-9a-f]{64}$/);
});

test("pre-multi-asset rounds parse as SOL/USD and multi-pair records coexist", () => {
  const dir = mkdtempSync(join(tmpdir(), "oddsay-multi-asset-"));
  try {
    const legacy: RoundRecord = {
      roundId: 1995900,
      kind: "round",
      T: 1796310000,
      endTs: 1796310900,
      marketId: 1995900,
      market: "legacy-mkt",
      name: "ODDSAY SOL/USD 15m 2026-12-03T15:00:00Z",
      status: "claimed",
      tradeSignatures: [],
      createdAt: 1,
      updatedAt: 1,
      history: [],
    };
    writeFileSync(
      join(dir, "rounds.json"),
      JSON.stringify({ version: 2, updatedAt: 1, rounds: [legacy], signingWallet: "w" }),
    );
    const store = new RoundStore(dir);
    const loaded = store.load();
    assert.equal(loaded.length, 1);
    // Backward compatibility: no pair field means SOL/USD everywhere.
    assert.equal(pairOf(loaded[0]), "SOL/USD");
    assert.equal(store.get(1995900)?.market, "legacy-mkt");
    assert.equal(store.getByPair("SOL/USD", 1995900)?.market, "legacy-mkt");
    assert.equal(store.getByPair("BTC/USD", 1995900), undefined);

    // A BTC round with the same roundId must not overwrite the SOL record.
    const btc: RoundRecord = {
      ...legacy,
      pair: "BTC/USD",
      marketId: marketIdFor(1, 1995900),
      market: "btc-mkt",
      name: roundName(1796310000, 900, "round", "BTC/USD"),
      history: [],
    };
    store.assertSigningWallet("w");
    store.save(btc);
    assert.equal(store.all().length, 2);
    assert.equal(store.getByPair("SOL/USD", 1995900)?.market, "legacy-mkt");
    assert.equal(store.getByPair("BTC/USD", 1995900)?.market, "btc-mkt");
    assert.match(btc.name, /^ODDSAY BTC\/USD 15m /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("staleness budgets follow the asset class and the gate arithmetic is sound", () => {
  // Crypto feeds stream continuously; metals/fx pause off-hours so they get a
  // session-sized budget. The keeper compares boundary - publishTime against it.
  assert.ok(feedStaleSecs(assetForPair("SOL/USD")) <= 300);
  assert.ok(feedStaleSecs(assetForPair("XAU/USD")) >= 1800);
  assert.ok(feedStaleSecs(assetForPair("EUR/USD")) >= 1800);
  // Gate arithmetic: a publish 10 minutes before the boundary is fine for
  // metals but stale for crypto; a publish after the boundary is never stale.
  const boundary = 1_800_000_000;
  assert.ok(boundary - (boundary - 600) > feedStaleSecs(assetForPair("SOL/USD")));
  assert.ok(boundary - (boundary - 600) < feedStaleSecs(assetForPair("XAU/USD")));
  assert.ok(boundary - (boundary + 5) < 0);
});

test("stale-feed void reasoning is per-pair and never fabricates a price", async () => {
  // Contract-level check: the keeper gate produces a void record for the stale
  // pair only. The full async pass is covered by the keeper suite; here we pin
  // the arithmetic the isolation guarantee relies on.
  const crypto = assetForPair("BTC/USD");
  const metal = assetForPair("XAU/USD");
  const boundary = 1_800_000_000;
  const lastTradFiPublish = boundary - 3600; // gold market closed an hour ago
  assert.ok(boundary - lastTradFiPublish > feedStaleSecs(metal), "XAU stale off-hours");
  const lastBtcPublish = boundary - 30;
  assert.ok(boundary - lastBtcPublish < feedStaleSecs(crypto), "BTC fresh");
});
