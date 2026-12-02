import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LAB_ID_OFFSET,
  labRoundIdFor,
  PriceEvidence,
  productionRoundIdFor,
  RoundRecord,
  priceDecimal,
  recompute,
  roundIdFor,
  roundName,
  winnerFrom,
} from "../src/rounds";

function ev(
  priceRaw: string,
  expo = -8,
  publishTime = 1_800_000_000,
  source = "pyth-devnet-receiver" as const,
): PriceEvidence {
  return {
    source,
    priceRaw,
    confRaw: "1000",
    expo,
    priceDecimal: priceDecimal(priceRaw, expo),
    publishTime,
    prevPublishTime: publishTime - 1,
    feedId: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
    account: "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE",
    slot: 100,
    accountSha256: "0".repeat(64),
    fetchedAt: publishTime + 1,
  };
}

function rec(
  status: RoundRecord["status"],
  open?: PriceEvidence,
  close?: PriceEvidence,
): RoundRecord {
  return {
    roundId: 1,
    kind: "round",
    T: 1_800_000_000,
    endTs: 1_800_000_900,
    marketId: 1,
    market: "11111111111111111111111111111111",
    name: "test",
    status,
    open,
    close,
    tradeSignatures: [],
    history: [],
    createdAt: 0,
    updatedAt: 0,
  };
}

test("priceDecimal renders exact 6- and 8-decimal values", () => {
  assert.equal(priceDecimal("15012345678", -8), "150.12345678");
  assert.equal(priceDecimal(1n, -8), "0.00000001");
  assert.equal(priceDecimal("150000000", -6), "150.000000");
  assert.equal(priceDecimal("150", 0), "150");
  assert.equal(priceDecimal("150", 2), "15000");
  assert.equal(priceDecimal("-150000000", -6), "-150.000000");
});

test("roundIdFor floors the boundary into the alignment", () => {
  assert.equal(roundIdFor(1_800_000_000, 900), 2_000_000);
  assert.equal(roundIdFor(1_800_000_899, 900), 2_000_000);
  assert.equal(roundIdFor(1_800_000_900, 900), 2_000_001);
  const id = roundIdFor(1_800_000_000, 300) % 1_000_000;
  assert.ok(LAB_ID_OFFSET + id < Number.MAX_SAFE_INTEGER);
});

test("roundName marks the kind and UTC boundary", () => {
  assert.equal(roundName(1_800_000_000, 900, "round"), "ODDSAY SOL/USD 15m 2027-01-15T08:00:00Z");
  assert.equal(
    roundName(1_800_000_300, 1800, "lab"),
    "ODDSAY SOL/USD 30m lab 2027-01-15T08:05:00Z",
  );
});

test("winnerFrom is UP on a tie and DOWN only on a strictly lower close", () => {
  assert.equal(winnerFrom(ev("15000000000"), ev("15000000000")), "yes");
  assert.equal(winnerFrom(ev("15000000000"), ev("15100000000")), "yes");
  assert.equal(winnerFrom(ev("15000000000"), ev("14900000000")), "no");
});

test("winnerFrom compares exactly across different Pyth exponents", () => {
  const open = ev("15000000000", -8);
  const close = ev("1500000000", -7);
  assert.equal(winnerFrom(open, close), "yes");
  assert.equal(winnerFrom(open, ev("1499999999", -7)), "no");
});

test("recompute reports the stored winner separately from the price-derived winner", () => {
  const open = ev("15000000000");
  const close = ev("15100000000");
  const round = rec("closed", open, close);
  round.winner = "yes";
  const s = recompute(round);
  assert.equal(s.open?.price, "150.00000000");
  assert.equal(s.close?.price, "151.00000000");
  assert.equal(s.winner, "yes");
  assert.equal(s.recomputedWinner, "yes");
  assert.equal(s.winnerMismatch, false);
  assert.equal(s.roundId, 1);
});

test("recompute displays the same raw-derived prices used for comparison", () => {
  const open = ev("15000000000");
  const close = ev("14900000000");
  close.priceDecimal = "151.00000000";
  const s = recompute(rec("resolved", open, close));
  assert.equal(s.close?.price, "149.00000000");
  assert.equal(s.recomputedWinner, "no");
});

test("recompute flags a recorded on-chain winner that differs from the prices", () => {
  const round = rec("resolved", ev("15000000000"), ev("15100000000"));
  round.winner = "no";
  const s = recompute(round);
  assert.equal(s.winner, "no");
  assert.equal(s.recomputedWinner, "yes");
  assert.equal(s.winnerMismatch, true);
});

test("recompute leaves winner unset without both prints", () => {
  assert.equal(recompute(rec("open", ev("15000000000"))).winner, undefined);
  assert.equal(recompute(rec("pending")).winner, undefined);
});

test("recompute preserves the recorded outcome when stored evidence is malformed", () => {
  const round = {
    roundId: 1,
    kind: "round" as const,
    T: 0,
    endTs: 900,
    marketId: 1,
    market: "m",
    name: "r",
    status: "resolved" as const,
    winner: "yes" as const,
    reason: "adopted on-chain outcome",
    open: {
      source: "pyth-devnet-receiver" as const,
      priceRaw: "invalid",
      confRaw: "1",
      expo: -8,
      priceDecimal: "invalid",
      publishTime: 1,
      prevPublishTime: 0,
      feedId: "f",
      account: "a",
      slot: 1,
      accountSha256: "0".repeat(64),
      fetchedAt: 1,
    },
    close: {
      source: "pyth-devnet-receiver" as const,
      priceRaw: "also-invalid",
      confRaw: "1",
      expo: -8,
      priceDecimal: "invalid",
      publishTime: 900,
      prevPublishTime: 899,
      feedId: "f",
      account: "a",
      slot: 2,
      accountSha256: "0".repeat(64),
      fetchedAt: 901,
    },
    tradeSignatures: [],
    createdAt: 1,
    updatedAt: 1,
    history: [],
  };
  const out = recompute(round);
  assert.equal(out.winner, "yes");
  assert.equal(out.recomputedWinner, undefined);
  assert.match(out.recomputeError ?? "", /Cannot convert|invalid/);
});
test("recompute reports malformed evidence exponents without aborting the row", () => {
  const open = ev("15000000000");
  const close = ev("15100000000");
  const round = rec("resolved", open, close);
  round.winner = "yes";
  open.expo = 2_147_483_647;
  const settlement = recompute(round);
  assert.equal(settlement.winner, "yes");
  assert.match(settlement.open?.price ?? "", /invalid exponent/);
});

test("productionRoundIdFor validates boundaries and keeps namespaces disjoint", () => {
  assert.equal(productionRoundIdFor(1_800_000_000, 900), 2_000_000);
  assert.throws(() => productionRoundIdFor(-900, 900), /invalid round boundary/);
  assert.throws(() => productionRoundIdFor(Number.NaN, 900), /invalid round boundary/);
  assert.throws(() => productionRoundIdFor(9_000_000_000_000, 900), /overflows/);
  assert.equal(productionRoundIdFor(1_802_000_000, 901), 901 * 1_000_000_000 + 2_000_000);
  assert.throws(() => productionRoundIdFor(1_800_001_500, 6_000_005), /lab namespace/);
  assert.throws(
    () => productionRoundIdFor(1_800_000_000, 304),
    /invalid production round duration/,
  );
});

test("labRoundIdFor preserves canonical 300s ids and isolates changed alignments", () => {
  assert.equal(labRoundIdFor(1_800_000_000, 300), 10_000_000_000 + 6_000_000);
  const custom = labRoundIdFor(1_800_000_000, 600);
  assert.equal(custom, 6_000_000_000_000_000 + 600 * 1_000_000_000 + 3_000_000);
  assert.ok(custom > 3_000_000_000_000_000, "custom lab ids stay above production namespaces");
  assert.throws(() => labRoundIdFor(-1, 300), /invalid round boundary/);
  assert.throws(() => labRoundIdFor(1_800_000_000, Number.NaN), /invalid lab alignment/);
});
