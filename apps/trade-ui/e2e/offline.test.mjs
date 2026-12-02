/**
 * Offline unit tests for the trade UI's pure logic. No network, no chain.
 * Run: node --test e2e/offline.test.mjs (or `npm test` in apps/trade-ui).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

// @anchor-lang/core is CJS; under raw Node use the CJS interop.
const anchor = require("@anchor-lang/core");
const { BN } = anchor;

const { currentRoundWindow, formatCountdown, isOddsayRound, roundIdAt, roundWindowLabel } =
  await import(join(root, "src/lib/rounds.ts"));
const { quoteSwap, minOutput, marketState } = await import(
  join(root, "src/lib/kit/pm-amm-helpers.ts")
);
const { amountInForTokens } = await import(join(root, "src/lib/quote.ts"));
const {
  normalizeRound,
  lastResolved,
  missingDataExample,
  openEvidenceFor,
  trustedOpenEvidenceFor,
} = await import(join(root, "src/lib/replay.ts"));
const { receiptFromWalletDeltas, solscanTx, tokenBalanceMicros } = await import(
  join(root, "src/lib/receipt.ts")
);
const {
  isWalletStored,
  keypairWallet,
  listArchivedBurners,
  loadOrCreateBurner,
  replaceBurner,
  restoreArchivedBurner,
} = await import(join(root, "src/lib/kit/burner.ts"));
const { Keypair, SystemProgram, Transaction } = require("@solana/web3.js");
const { default: bs58 } = await import("bs58");
const {
  claimValue,
  sizeProtection,
  receiptFromDeltas,
  findUnsupportedClaims,
} = require("@oddsay/perp-shield");

const BUILDER = "4P27XqtyGqDNiXG4Ca9ag7iDrQ5VXQzsL9FJaqX55dEF";

/** i80f48 (Q32.48 fixed point, 48 fractional bits) from a decimal value. */
const i80f48 = (v) => new BN(((BigInt(Math.round(v * 1e6)) * 2n ** 48n) / 10n ** 6n).toString());

/** Minimal MarketAccount fixture: a fresh 50/50 market seeded with 50 mUSDC. */
function marketFixture(overrides = {}) {
  const now = 1_800_000_000;
  const end = now + 900;
  // x = y = lZero*sqrt(900)*phi(0) = pool value at P=0.5 → 50 mUSDC (raw micros)
  const seedMicros = 50_000_000;
  const lZero = seedMicros / (30 * 0.3989422804014327);
  return {
    authority: { toBase58: () => BUILDER },
    marketId: new BN(now / 900),
    startTs: new BN(now),
    endTs: new BN(end),
    lZero: i80f48(lZero),
    reserveYes: i80f48(seedMicros),
    reserveNo: i80f48(seedMicros),
    lastAccrualTs: new BN(now),
    resolved: false,
    winningSide: 0,
    ...overrides,
  };
}

test("round identity follows the shared 900 s grid", () => {
  const now = 1_800_000_123; // not on the boundary
  const w = currentRoundWindow(now);
  assert.equal(w.T % 900, 0);
  assert.equal(w.endTs - w.T, 900);
  assert.ok(w.T <= now && now < w.endTs);
  assert.equal(roundIdAt(w.T), w.roundId);
  assert.equal(roundWindowLabel(w.T, w.endTs), "08:00–08:15 UTC");
});

test("countdown formatting", () => {
  assert.equal(formatCountdown(754), "12m 34s");
  assert.equal(formatCountdown(0), "0m 00s");
  assert.equal(formatCountdown(-5), "0m 00s");
});

test("round classification: only builder-authority 900 s grid rounds", () => {
  const now = 1_800_000_000;
  assert.equal(isOddsayRound(marketFixture(), BUILDER, now), true);
  assert.equal(
    isOddsayRound(marketFixture({ endTs: new BN(now + 600) }), BUILDER, now),
    false,
    "not 900 s long",
  );
  assert.equal(
    isOddsayRound(marketFixture({ startTs: new BN(now + 60) }), BUILDER, now),
    false,
    "not aligned to the grid",
  );
  assert.equal(
    isOddsayRound(
      marketFixture({
        authority: { toBase58: () => "SomeoneElse1111111111111111111111111111111" },
      }),
      BUILDER,
      now,
    ),
    false,
    "not the ODDSAY authority",
  );
});

test("quoteSwap charges the 2% fee on the USDC leg and minOutput bounds it", () => {
  const now = 1_800_000_000;
  const m = marketFixture();
  const amountIn = 5_000_000; // 5 mUSDC
  const q = quoteSwap(m, "usdcToYes", amountIn, now);
  assert.equal(q.fee, Math.floor((amountIn * 200) / 10_000), "fee is exactly 2% of the input");
  assert.ok(q.out > 0, "output is positive");
  assert.equal(q.avgPrice, q.out / amountIn, "avgPrice is out/amountIn");
  // symmetric: DOWN quote works the same way
  const qd = quoteSwap(m, "usdcToNo", amountIn, now);
  assert.equal(qd.fee, q.fee);
});

test("quoteSwap refuses expired/resolved markets", () => {
  const now = 1_800_000_000;
  const m = marketFixture({ lastAccrualTs: new BN(now) });
  assert.throws(() => quoteSwap(m, "usdcToYes", 1_000_000, now + 901));
  assert.throws(() => quoteSwap({ ...m, resolved: true }, "usdcToYes", 1_000_000, now));
});

test("amountInForTokens inverts the curve: the guard and the fill agree", () => {
  const now = 1_800_000_000;
  const m = marketFixture();
  const tokens = 4_000_000; // 4 tickets in micros
  const gross = amountInForTokens(m, "usdcToNo", tokens, now);
  assert.ok(gross !== null, "found an amount");
  const q = quoteSwap(m, "usdcToNo", gross, now);
  assert.ok(q.out >= tokens, "gross buys at least the requested tokens");
  assert.ok(quoteSwap(m, "usdcToNo", gross - 1, now).out < tokens, "it is the minimum such amount");
});

test("marketState rescales reserves and prices a 50/50 seed at 50%", () => {
  const now = 1_800_000_000;
  const s = marketState(marketFixture(), now);
  assert.ok(Math.abs(s.price - 0.5) < 0.02, `price ~0.5, got ${s.price}`);
  assert.equal(s.secondsLeft, 900);
  assert.equal(s.winner, null);
  // stored reserves date from lastAccrualTs: keep them consistent with
  // lLast = lZero*sqrt(end - lastAccrual), then rescaling returns them to now.
  const stored = 50_000_000 * Math.sqrt(1200 / 900); // x = y at P=0.5, 300 s stale
  const stale = marketState(
    marketFixture({
      reserveYes: i80f48(stored),
      reserveNo: i80f48(stored),
      lastAccrualTs: new BN(now - 300),
    }),
    now,
  );
  assert.ok(Math.abs(stale.price - 0.5) < 0.02, `stale price ~0.5, got ${stale.price}`);
  assert.ok(
    Math.abs(stale.x - 50_000_000) / 50_000_000 < 0.001,
    `rescaled to the fresh reserves, got ${stale.x}`,
  );
});

test("token balance reads return zero only for confirmed-absent accounts", async () => {
  const absent = {
    getAccountInfo: async () => null,
    getTokenAccountBalance: async () => {
      throw new Error("balance RPC must not be needed for an absent account");
    },
  };
  assert.equal(await tokenBalanceMicros(absent, {}), 0n);

  const failing = {
    getAccountInfo: async () => ({ data: Buffer.alloc(0) }),
    getTokenAccountBalance: async () => {
      throw new Error("rpc unavailable");
    },
  };
  await assert.rejects(tokenBalanceMicros(failing, {}), /rpc unavailable/);
});

test("receipt from wallet deltas reports the real debit and tokens", () => {
  const r = receiptFromWalletDeltas(
    { mUsdc: 1000_000_000n, tickets: 0n },
    { mUsdc: 995_000_000n, tickets: 4_012_000n },
    4.05,
  );
  assert.equal(r.debit, 5_000_000n);
  assert.equal(r.tokensReceived, 4.012);
  assert.equal(r.shield.actualDebit, 5);
  // under-delivery is reported, not hidden
  const r2 = receiptFromWalletDeltas(
    { mUsdc: 1000_000_000n, tickets: 0n },
    { mUsdc: 995_000_000n, tickets: 3_900_000n },
    4.05,
  );
  assert.equal(r2.shield.matchesExpectation, false);
  // perp-shield direct: same numbers (micros in, human mUSDC out)
  const r3 = receiptFromDeltas({
    mUsdcBefore: 1000_000_000n,
    mUsdcAfter: 995_000_000n,
    tokensBefore: 0n,
    tokensAfter: 4_000_000n,
    expectedTokens: 4,
  });
  assert.equal(r3.actualDebit, 5);
  assert.equal(r3.matchesExpectation, true);
});

test("claim value: 1 mUSDC per winning token, zero fee", () => {
  const c = claimValue(4);
  assert.equal(c.payout, 4);
  assert.equal(c.fee, 0);
  assert.equal(c.net, 4);
});

test("perp-shield reference example reproduces exactly (all-in 0.40 x 4)", () => {
  const shield = sizeProtection({
    side: "DOWN",
    sizeSol: 1,
    entryPrice: 100,
    openPrice: 100,
    quote: { ticketPrice: 0.4, feeMode: "all-in", grossBudget: 2, minTokensAccepted: 4 },
  });
  assert.equal(shield.tickets, 4);
  assert.equal(shield.totalDebit, 1.6);
  assert.equal(shield.maxPayout, 4);
  assert.equal(shield.objectives.bot.breakEvenPercent, 40);
  assert.equal(shield.hedgedPnl(95), -2.6);
  assert.equal(shield.hedgedPnl(101), -0.6);
  assert.equal(shield.unhedgedPnl(95), -5);
});

test("replay: normalization, last resolved, and the missing-data example", () => {
  const raw = JSON.parse(readFileSync(join(root, "replay/rounds-fixture.json"), "utf8"));
  const rounds = raw.rounds.map(normalizeRound);
  assert.equal(rounds.length, 2);
  const resolved = lastResolved(rounds);
  assert.ok(resolved, "fixture has a resolved round");
  assert.equal(resolved.status, "resolved");
  assert.ok(resolved.close && resolved.close.publishTime > 0);
  const missing = missingDataExample(rounds);
  assert.ok(missing, "fixture has a pending example");
  assert.equal(missing.status, "pending");
  assert.equal(missing.close, undefined, "missing close stays missing");
  // a PENDING round is never promoted to resolved
  assert.equal(lastResolved([missing]), null);
  // normalizeRound rejects junk, null-coercible values, and impossible dates
  assert.equal(normalizeRound({ nope: 1 }), null);
  assert.equal(normalizeRound({ roundId: 1, T: null, endTs: 1_800_000_900 }), null);
  assert.equal(normalizeRound({ roundId: 1, T: 1_800_000_000, endTs: null }), null);
  assert.equal(normalizeRound({ roundId: 1, T: 8.64e12 + 1, endTs: 8.64e12 + 901 }), null);
  assert.ok(normalizeRound({ roundId: 2_000_000, T: 1_800_000_000, endTs: 1_800_000_900 }));
  assert.equal(
    normalizeRound({ roundId: 2_000_000, T: 1_800_000_001, endTs: 1_800_000_901 }),
    null,
  );
});

test("open evidence is keyed by round and verified market", () => {
  const open = {
    price: "100.1",
    publishTime: 1_800_000_000,
    conf: "0",
    expo: -8,
    feedId: "feed",
    account: "account",
  };
  const round = {
    roundId: 1,
    T: 1_800_000_000,
    endTs: 1_800_000_900,
    market: "market-a",
    name: "round",
    status: "open",
    open,
  };
  assert.equal(openEvidenceFor([round], 1, "market-b"), null);
  assert.equal(openEvidenceFor([round], 2, "market-a"), null);
  assert.equal(openEvidenceFor([round], 1, "market-a"), open);
  assert.equal(trustedOpenEvidenceFor([round], 1, "market-a"), null, "unknown feed rejected");
  const pythOpen = {
    ...open,
    feedId: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
  };
  const pythRound = { ...round, open: pythOpen };
  assert.equal(trustedOpenEvidenceFor([pythRound], 1, "market-a"), pythOpen);
  const lateRound = { ...pythRound, open: { ...pythOpen, publishTime: round.T + 61 } };
  assert.equal(trustedOpenEvidenceFor([lateRound], 1, "market-a"), null);
});

test("replay preserves missing oracle metadata and accepts closed winner records", () => {
  const base = { roundId: 2_000_000, T: 1_800_000_000, endTs: 1_800_000_900, market: "market-a" };
  const missingMeta = normalizeRound({
    ...base,
    open: { price: "100.1", publishTime: 1_800_000_000 },
  });
  assert.equal(missingMeta.open.conf, undefined);
  assert.equal(missingMeta.open.expo, undefined);

  const close = {
    price: "100.2",
    publishTime: 1_800_000_900,
    conf: "0",
    expo: -8,
    feedId: "feed",
    account: "account",
  };
  const closedWinner = normalizeRound({
    ...base,
    status: "closed",
    winner: "yes",
    close,
    resolveSignature: "resolve-sig",
  });
  assert.equal(lastResolved([closedWinner]), closedWinner);
  const pending = normalizeRound({ ...base, status: "pending", winner: "yes", close });
  assert.equal(lastResolved([pending]), null);
  const incompleteResolved = normalizeRound({ ...base, status: "resolved", winner: "yes" });
  assert.equal(missingDataExample([incompleteResolved]), incompleteResolved);
});

test("solscan links point at devnet", () => {
  assert.equal(solscanTx("abc123"), "https://solscan.io/tx/abc123?cluster=devnet");
});

test("panel honesty copy contains no unsupported claims", () => {
  const copy = [
    "Real swap on devnet; perp position and PnL simulated.",
    "A limited binary payout against simulated perp exposure — not liquidation protection, not a stop-loss, not a margin top-up.",
  ].join("\n");
  assert.deepEqual(findUnsupportedClaims(copy), []);
});

function withMemoryStorage(fn) {
  const prev = globalThis.localStorage;
  const map = new Map();
  let throwOnArchive = false;
  globalThis.localStorage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      if (throwOnArchive && k.endsWith("-archive")) throw new Error("quota exceeded");
      map.set(k, String(v));
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
  try {
    return fn({ setThrowOnArchive: (v) => (throwOnArchive = v) });
  } finally {
    if (prev === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prev;
  }
}

test("replaceBurner archives previous keys safely and restoreArchivedBurner recovers them", () => {
  withMemoryStorage(({ setThrowOnArchive }) => {
    const key = "oddsay-burner-test";
    const kp1 = loadOrCreateBurner(key);
    assert.equal(isWalletStored(kp1.publicKey.toBase58(), key), true);

    setThrowOnArchive(true);
    assert.throws(() => replaceBurner(key), /quota exceeded/);
    assert.equal(
      isWalletStored(kp1.publicKey.toBase58(), key),
      true,
      "active key stays intact if archiving fails",
    );
    setThrowOnArchive(false);

    const kp2 = replaceBurner(key);
    assert.notEqual(kp2.publicKey.toBase58(), kp1.publicKey.toBase58());
    const kp3 = replaceBurner(key);
    const archived = listArchivedBurners(key).map((a) => a.address);
    assert.deepEqual(archived, [kp2.publicKey.toBase58(), kp1.publicKey.toBase58()]);
    assert.equal(isWalletStored(kp3.publicKey.toBase58(), key), true);

    const restored = restoreArchivedBurner(kp1.publicKey.toBase58(), key);
    assert.equal(restored.publicKey.toBase58(), kp1.publicKey.toBase58());
    assert.equal(isWalletStored(kp1.publicKey.toBase58(), key), true);
    assert.ok(
      listArchivedBurners(key).some((a) => a.address === kp3.publicKey.toBase58()),
      "previous active key is archived before restore",
    );
  });
});

test("keypairWallet reports signature and blockhash to onSigned before returning signed tx", async () => {
  const kp = Keypair.generate();
  const blockhash = "11111111111111111111111111111111";
  const makeTx = () => {
    const tx = new Transaction({ feePayer: kp.publicKey, recentBlockhash: blockhash });
    tx.add(
      SystemProgram.transfer({
        fromPubkey: kp.publicKey,
        toPubkey: kp.publicKey,
        lamports: 1,
      }),
    );
    return tx;
  };

  let captured = null;
  const wallet = keypairWallet(
    kp,
    () => true,
    (info) => {
      captured = info;
    },
  );
  const signedTx = await wallet.signTransaction(makeTx());
  assert.ok(captured !== null);
  assert.equal(captured.blockhash, blockhash);
  assert.equal(captured.signature, bs58.encode(signedTx.signature));

  const abortingWallet = keypairWallet(
    kp,
    () => true,
    () => {
      throw new Error("persist failed");
    },
  );
  await assert.rejects(abortingWallet.signTransaction(makeTx()), /persist failed/);
});
