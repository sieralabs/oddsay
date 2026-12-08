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
const {
  recordPythTick,
  getChartSeries,
  seedFromRoundsData,
  resetChartStoreForTest,
  MAX_CANDLES_PER_SERIES,
} = await import(join(root, "src/lib/pyth-chart.ts"));
const { marketIdForRound, pairForMarketId, roundIdForMarketId, pairConfig, TRADE_PAIRS } =
  await import(join(root, "src/lib/pairs.ts"));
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
  evidenceMatchesPair,
} = await import(join(root, "src/lib/replay.ts"));
const { receiptFromWalletDeltas, solscanTx, tokenBalanceMicros } = await import(
  join(root, "src/lib/receipt.ts")
);
const {
  claimValue,
  sizeProtection,
  receiptFromDeltas,
  findUnsupportedClaims,
} = require("@oddsay/perp-shield");
const { discoverSolanaWallets, walletAvatarGradient } = await import(
  join(root, "src/lib/kit/solana-wallets.ts")
);
const {
  parseCaip10Account,
  walletConnectConfigured,
  SOLANA_DEVNET_CAIP2,
  SOLANA_DEVNET_CAIP2_SHORT,
} = await import(join(root, "src/lib/kit/solana-walletconnect.ts"));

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
    isOddsayRound(marketFixture({ startTs: new BN(now + 3) }), BUILDER, now),
    true,
    "pm-AMM clock confirmation lag of a few seconds is valid",
  );
  assert.equal(
    isOddsayRound(marketFixture({ startTs: new BN(now + 33) }), BUILDER, now),
    true,
    "keeper open tolerance (+33s block confirmation lag) is valid",
  );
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

test("multi-asset market id contract is pair-namespaced and reversible", () => {
  const roundId = 2_000_000;
  assert.equal(marketIdForRound("SOL/USD", roundId), roundId);
  assert.equal(marketIdForRound("BTC/USD", roundId), 100_000_000 + roundId);
  assert.equal(marketIdForRound("ETH/USD", roundId), 200_000_000 + roundId);
  assert.equal(marketIdForRound("XAU/USD", roundId), 300_000_000 + roundId);
  assert.equal(marketIdForRound("EUR/USD", roundId), 400_000_000 + roundId);
  for (const cfg of TRADE_PAIRS) {
    const marketId = marketIdForRound(cfg.pair, roundId);
    assert.equal(roundIdForMarketId(cfg.pair, marketId), roundId);
    assert.equal(pairForMarketId(marketId), cfg.pair);
  }
  assert.equal(roundIdForMarketId("SOL/USD", 102_000_000), null);
  assert.equal(pairForMarketId(500_000_000 + roundId), null);
  assert.equal(TRADE_PAIRS.length, 5);
});

test("round classification matches the selected pair namespace strictly", () => {
  const now = 1_800_000_000;
  const roundId = now / 900;
  const btc = marketFixture({ marketId: new BN(100_000_000 + roundId) });
  assert.equal(isOddsayRound(btc, BUILDER, now, "BTC/USD"), true);
  assert.equal(isOddsayRound(btc, BUILDER, now, "SOL/USD"), false, "no SOL namespace leakage");
  const sol = marketFixture({ marketId: new BN(roundId) });
  assert.equal(isOddsayRound(sol, BUILDER, now, "SOL/USD"), true);
  assert.equal(isOddsayRound(sol, BUILDER, now, "BTC/USD"), false, "no BTC namespace leakage");
});

test("canonical Pyth Receiver accounts and feed ids mirror the round-engine registry", () => {
  assert.equal(pairConfig("SOL/USD").pythAccount, "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
  assert.equal(pairConfig("BTC/USD").pythAccount, "4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo");
  assert.equal(pairConfig("ETH/USD").pythAccount, "42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC");
  assert.equal(pairConfig("XAU/USD").pythAccount, "2uPQGpm8X4ZkxMHxrAW1QuhXcse1AHEgPih6Xp9NuEWW");
  assert.equal(pairConfig("EUR/USD").pythAccount, "11111111111111111111111111111111");
  for (const cfg of TRADE_PAIRS) assert.match(cfg.feedId, /^[0-9a-f]{64}$/);
  assert.equal(pairConfig("EUR/USD").available, false, "EUR has no devnet Receiver account");
  assert.equal(pairConfig("SOL/USD").staleAfterSecs, 300);
  assert.equal(pairConfig("BTC/USD").staleAfterSecs, 300);
  assert.equal(pairConfig("XAU/USD").staleAfterSecs, 2700);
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
  const leadRound = { ...pythRound, open: { ...pythOpen, publishTime: round.T - 1 } };
  assert.equal(trustedOpenEvidenceFor([leadRound], 1, "market-a"), leadRound.open);
  const lateRound = { ...pythRound, open: { ...pythOpen, publishTime: round.T + 61 } };
  assert.equal(trustedOpenEvidenceFor([lateRound], 1, "market-a"), null);
});

test("trusted open evidence validates the selected pair feed id strictly", () => {
  const T = 1_800_000_000;
  const btcOpen = {
    price: "53412.72913767",
    publishTime: T,
    conf: "0",
    expo: -8,
    feedId: pairConfig("BTC/USD").feedId,
    account: pairConfig("BTC/USD").pythAccount,
  };
  const round = {
    roundId: T / 900,
    T,
    endTs: T + 900,
    market: "btc-market",
    name: "ODDSAY BTC/USD 15m test",
    status: "open",
    pair: "BTC/USD",
    open: btcOpen,
  };
  assert.equal(trustedOpenEvidenceFor([round], T / 900, "btc-market", "BTC/USD"), btcOpen);
  assert.equal(trustedOpenEvidenceFor([round], T / 900, "btc-market", "SOL/USD"), null);
  const solFed = { ...round, open: { ...btcOpen, feedId: pairConfig("SOL/USD").feedId } };
  assert.equal(trustedOpenEvidenceFor([solFed], T / 900, "btc-market", "BTC/USD"), null);
  const inferred = normalizeRound({ ...round, pair: undefined, marketId: 102_000_000 });
  assert.equal(inferred.pair, "BTC/USD");
});

test("multi-asset UI invalidates stale pair state and custom-market deep links", async () => {
  const { readFile } = await import("node:fs/promises");
  const tradeApp = await readFile(join(root, "src/components/TradeApp.tsx"), "utf8");
  const replayPanel = await readFile(join(root, "src/components/ReplayPanel.tsx"), "utf8");
  const aiBrief = await readFile(join(root, "src/components/AiMarketBrief.tsx"), "utf8");
  const claimPanel = await readFile(join(root, "src/components/ClaimPanel.tsx"), "utf8");
  assert.match(tradeApp, /url\.searchParams\.delete\("market"\)/);
  assert.match(tradeApp, /delete nextSpots\[pair\]/);
  assert.match(tradeApp, /removals\.push\(cfg\.pair\)/);
  assert.match(tradeApp, /body\.pair === selectedPair/);
  assert.match(replayPanel, /records\?\.pair === pair \? records : null/);
  assert.match(aiBrief, /body\.facts\.pair\.pair !== requestPair/);
  assert.match(claimPanel, /pairPositionLabel\(p\.pair\)/);
  assert.match(claimPanel, /ORACLE STALE/);
  assert.match(claimPanel, /spotIsLive/);
});

test("oracle pause, direct-link pair binding, and shared rounds loading are enforced", async () => {
  const { readFile } = await import("node:fs/promises");
  const tradeApp = await readFile(join(root, "src/components/TradeApp.tsx"), "utf8");
  const liveRound = await readFile(join(root, "src/components/LiveRound.tsx"), "utf8");
  const roundsRoute = await readFile(join(root, "src/app/api/rounds/route.ts"), "utf8");
  const spotRoute = await readFile(join(root, "src/app/api/spot/route.ts"), "utf8");
  assert.match(tradeApp, /acceptSpotObservation/);
  assert.match(tradeApp, /generatedAt/);
  assert.match(tradeApp, /activeRound\.pair !== selectedPair/);
  assert.match(tradeApp, /oracle is not live; trading is paused/);
  assert.match(liveRound, /!round \|\| !quotesEnabled/);
  assert.match(roundsRoute, /allNormalized: normalizedRounds\(value\.raw\)/);
  assert.match(spotRoute, /process\.env\[cfg\.pythAccountEnv\]/);
  assert.equal(pairConfig("SOL/USD").pythAccountEnv, "ODDSAY_PYTH_SOL_USD_ACCOUNT");
  assert.equal(pairConfig("BTC/USD").pythAccountEnv, "ODDSAY_PYTH_BTC_USD_ACCOUNT");
  assert.match(tradeApp, /oracleLiveNow\(oraclePair\)/);
  assert.match(tradeApp, /legacySolResponse/);
  assert.match(liveRound, /customMarket \|\| oracleLive/);
  assert.match(liveRound, /no canonical pair/);
  assert.match(
    spotRoute,
    /pairParam === null && \(spot\.status !== "live" \|\| spot\.ageSecs > 120\)/,
  );
  assert.match(spotRoute, /getMultipleAccounts/);
  assert.match(spotRoute, /fetchAllSpots/);
  assert.match(spotRoute, /excludeParam/);
  assert.match(spotRoute, /cachedSpot/);
  assert.match(spotRoute, /rpcAccountInfo/);
  assert.match(spotRoute, /pendingSingles/);
  assert.match(spotRoute, /const key = "all"/);
  assert.match(spotRoute, /spotFailureAt/);
  assert.match(spotRoute, /FRESH_CACHE_MS = 1_000/);
  assert.match(spotRoute, /SPOT_FAILURE_COOLDOWN_MS = 3_000/);
  assert.match(spotRoute, /oracle read cooldown/);
  assert.match(spotRoute, /now - hit\.data\.generatedAt < FRESH_CACHE_MS/);
  assert.match(tradeApp, /oracleAdmissionByPairRef/);
  assert.match(tradeApp, /acceptAdmissionSpotObservation/);
  assert.match(tradeApp, /buyOraclePair/);
  assert.match(tradeApp, /recheckOracleAdmission\(oraclePair\)/);
  assert.match(tradeApp, /fresh=1/);
  assert.match(tradeApp, /AbortSignal\.timeout\(ORACLE_RECHECK_TIMEOUT_MS\)/);
  assert.match(tradeApp, /ORACLE_RECHECK_TIMEOUT_MS = 12_000/);
  assert.match(tradeApp, /watermarkAtStart/);
  assert.match(tradeApp, /Math\.min\(configuredBudget, 120\)/);
  assert.match(tradeApp, /exclude=\$\{encodeURIComponent\(selectedPair\)\}/);
  assert.match(tradeApp, /pair === selectedPair\) continue/);
  assert.match(spotRoute, /generatedAt: Date\.now\(\)/);
  assert.match(tradeApp, /legacySolRecords/);
  assert.match(tradeApp, /inferRecordPair\(round\) === selectedPair/);
  assert.match(tradeApp, /<PerpShieldPanel\n\s+key=\{selectedPair\}/);
  assert.match(roundsRoute, /r\.status === "open" && r\.market !== "" && r\.endTs > nowSecs/);
  assert.equal(roundsRoute.includes("rows.find((r) => r.endTs > nowSecs)"), false);
});

test("legacy numeric SOL feed marker remains valid only inside the SOL namespace", () => {
  const evidence = {
    price: "100",
    publishTime: 1_800_000_000,
    feedId: "5",
    account: "legacy",
  };
  assert.equal(evidenceMatchesPair(evidence, "SOL/USD"), true);
  assert.equal(evidenceMatchesPair(evidence, "BTC/USD"), false);
});

test("strict replay settlement rejects close evidence from another pair feed", () => {
  const T = 1_800_000_000;
  const close = {
    price: "101",
    publishTime: T + 900,
    conf: "0",
    expo: -8,
    feedId: pairConfig("SOL/USD").feedId,
    account: "account",
  };
  const round = {
    roundId: T / 900,
    T,
    endTs: T + 900,
    market: "btc-market",
    name: "ODDSAY BTC/USD 15m test",
    status: "resolved",
    pair: "BTC/USD",
    winner: "yes",
    close,
    resolveSignature: "resolve",
  };
  assert.equal(lastResolved([round], "BTC/USD"), null, "SOL close cannot settle BTC replay");
  const btcClose = { ...close, feedId: pairConfig("BTC/USD").feedId };
  assert.equal(
    lastResolved([{ ...round, open: close, close: btcClose }], "BTC/USD"),
    null,
    "SOL open evidence cannot back a BTC replay even when close is BTC",
  );
  assert.equal(
    lastResolved(
      [{ ...round, open: { ...close, feedId: pairConfig("BTC/USD").feedId }, close: btcClose }],
      "BTC/USD",
    )?.roundId,
    T / 900,
  );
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

test("partner ticker avoids raw 100vw overflow sizing", () => {
  const css = readFileSync(join(root, "src/app/globals.css"), "utf8");
  const match = css.match(/\.ticker-wrap\s*\{([\s\S]*?)\n\}/);
  assert.ok(match, "ticker-wrap rule exists");
  assert.equal(match[1].includes("width: 100vw"), false);
  assert.match(match[1], /var\(--viewport-inline-size, 100%\)/);
});

test("panel honesty copy contains no unsupported claims", () => {
  const copy = [
    "Real swap on devnet; perp position and PnL simulated.",
    "A limited binary payout against simulated perp exposure — not liquidation protection, not a stop-loss, not a margin top-up.",
  ].join("\n");
  assert.deepEqual(findUnsupportedClaims(copy), []);
});

test("wallet discovery deduplicates mirrored providers cleanly", () => {
  const shared = {
    isSolflare: true,
    connect: async () => ({}),
    disconnect: async () => {},
    signTransaction: async (t) => t,
  };
  const phantom = {
    isPhantom: true,
    connect: async () => ({}),
    disconnect: async () => {},
    signTransaction: async (t) => t,
  };
  const list = discoverSolanaWallets({
    solflare: shared,
    phantom: { solana: phantom },
    solana: shared,
  });
  assert.deepEqual(
    list.map((w) => w.id),
    ["solflare", "phantom"],
  );
});

test("walletAvatarGradient returns deterministic duotone gradient", () => {
  const addr = "4P27XqtyGqDNiXG4Ca9ag7iDrQ5VXQzsL9FJaqX55dEF";
  assert.equal(walletAvatarGradient(addr), walletAvatarGradient(addr));
  assert.match(
    walletAvatarGradient(addr),
    /^linear-gradient\(\d+deg, #[0-9a-f]{6}, #[0-9a-f]{6}\)$/i,
  );
});

test("parseCaip10Account parses canonical solana devnet CAIP-10 accounts", () => {
  const pubkey = "4P27XqtyGqDNiXG4Ca9ag7iDrQ5VXQzsL9FJaqX55dEF";
  const parsed = parseCaip10Account("solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1:" + pubkey);
  assert.equal(parsed?.toBase58(), pubkey);
  // The full 44-char genesis hash is not a valid CAIP-2 reference and must be
  // rejected, as must any other chain.
  assert.equal(
    parseCaip10Account("solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG:" + pubkey),
    null,
  );
});

test("parseCaip10Account rejects malformed or non-solana accounts", () => {
  assert.equal(parseCaip10Account(""), null);
  assert.equal(parseCaip10Account("solana"), null);
  assert.equal(parseCaip10Account("eip155:1:0xabcdef"), null);
  assert.equal(parseCaip10Account("solana:chainref:not-a-pubkey"), null);
  assert.equal(parseCaip10Account("solana:chainref:" + "x".repeat(60)), null);
});

test("canonical short devnet CAIP-2 reference is exactly 32 chars", () => {
  // CAIP-2 chain references are capped at 32 characters; the canonical devnet
  // form is the first 32 of the genesis hash — no more, no fewer.
  const short = SOLANA_DEVNET_CAIP2_SHORT.split(":")[1];
  const full = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
  assert.equal(short.length, 32);
  assert.equal(full.startsWith(short), true);
  const pubkey = "4P27XqtyGqDNiXG4Ca9ag7iDrQ5VXQzsL9FJaqX55dEF";
  assert.equal(parseCaip10Account(SOLANA_DEVNET_CAIP2_SHORT + ":" + pubkey)?.toBase58(), pubkey);
});

test("solana devnet CAIP-2 chain id uses the devnet genesis hash", () => {
  assert.equal(SOLANA_DEVNET_CAIP2, "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG");
});

test("walletConnectConfigured is false when the project id env is empty", () => {
  // The test harness never sets NEXT_PUBLIC_REOWN_PROJECT_ID, so the feature
  // must report unconfigured instead of throwing or half-enabling.
  assert.equal(process.env.NEXT_PUBLIC_REOWN_PROJECT_ID ?? "", "");
  assert.equal(walletConnectConfigured(), false);
});

const { getMarketSummary, resetSummaryCacheForTest, parseModelBrief, redactSummarySecrets } =
  await import(join(root, "src/lib/summary.ts"));

function summaryRoundFixture() {
  const T = 1_800_000_000;
  const evidence = {
    price: "100.00000000",
    publishTime: T,
    conf: "1000000",
    expo: -8,
    feedId: pairConfig("SOL/USD").feedId,
    account: "account",
  };
  return {
    source: "operator rounds JSON (file)",
    fixture: false,
    missingExample: null,
    missingExampleFixture: false,
    rounds: [
      {
        roundId: T / 900,
        T,
        endTs: T + 900,
        market: "active-market",
        name: "active",
        status: "open",
        open: evidence,
      },
      {
        roundId: (T - 900) / 900,
        T: T - 900,
        endTs: T,
        market: "settled-market",
        name: "settled",
        status: "claimed",
        winner: "UP",
        open: evidence,
        close: { ...evidence, price: "101.00000000", publishTime: T },
        resolveSignature: "resolve",
        claimSignature: "claim",
      },
    ],
  };
}

function summaryFetchFixture({ metaImpl }) {
  const calls = [];
  const stats = {
    totals: {
      rounds: 106,
      roundsLive: 1,
      roundsPending: 11,
      roundsResolved: 5,
      roundsClaimed: 89,
      swaps: 112,
      wallets: 35,
      volumeMusdc: 260.55,
      feesMusdc: 4.45,
    },
  };
  const fetchImpl = async (url, init) => {
    const u = String(url);
    calls.push({ url: u, init });
    if (u.includes("/api/rounds?")) return Response.json(summaryRoundFixture());
    if (u.includes("/api/spot?"))
      return Response.json({
        price: 102.5,
        priceStr: "102.5000",
        conf: 0.01,
        publishTime: 1_800_000_100,
        account: "pyth",
      });
    if (u.endsWith("/api/stats")) return Response.json(stats);
    if (u.endsWith("/chat/completions")) return metaImpl(init);
    throw new Error(`unexpected test fetch ${u}`);
  };
  return { fetchImpl, calls };
}

test("summary model parser accepts only structured factual brief JSON", () => {
  assert.deepEqual(parseModelBrief('noise {"headline":"h","points":["a","b"]} tail'), {
    headline: "h",
    points: ["a", "b"],
  });
  assert.equal(parseModelBrief("plain text, no object"), null);
  assert.equal(parseModelBrief('{"headline":"h","points":["too few"]}'), null);
});

test("summary secret redaction covers exact, encoded, bearer, and api-key forms", () => {
  const secret = "meta secret/key+123";
  const redacted = redactSummarySecrets(
    `Bearer ${secret}; api-key=${encodeURIComponent(secret)}; raw=${secret}`,
    { META_MODEL_API_KEY: secret },
  );
  assert.equal(redacted.includes(secret), false);
  assert.equal(redacted.includes(encodeURIComponent(secret)), false);
  assert.match(redacted, /\[redacted\]/);
});

test("summary deterministic fallback is honest when Meta key is absent", async () => {
  resetSummaryCacheForTest();
  let metaCalls = 0;
  const { fetchImpl } = summaryFetchFixture({
    metaImpl: async () => {
      metaCalls += 1;
      return Response.json({});
    },
  });
  const body = await getMarketSummary({
    origin: "http://summary.test",
    env: { META_MODEL_API_KEY: "", META_MODEL_ID: "muse-spark-1.3-contributor" },
    fetchImpl,
    now: 1_800_000_100_000,
  });
  assert.equal(body.mode, "deterministic-fallback");
  assert.equal(body.model, null);
  assert.equal(metaCalls, 0);
  assert.match(body.fallbackReason, /META_MODEL_API_KEY/);
  assert.match(body.points.join("\n"), /Active SOL\/USD round/);
  assert.match(body.caution, /does not execute trades/);
});

test("summary parses mocked Muse Spark response and coalesces/caches repeat viewers", async () => {
  resetSummaryCacheForTest();
  let metaCalls = 0;
  const authHeaders = [];
  const { fetchImpl } = summaryFetchFixture({
    metaImpl: async (init) => {
      metaCalls += 1;
      authHeaders.push(init.headers.authorization);
      return Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                headline: "Round brief from supplied facts",
                points: ["Strike is $100.", "Spot is $102.50.", "Latest settlement closed UP."],
              }),
            },
          },
        ],
      });
    },
  });
  const opts = {
    origin: "http://summary.test",
    env: { META_MODEL_API_KEY: "test-meta-key", META_MODEL_ID: "muse-spark-1.3-contributor" },
    fetchImpl,
    now: 1_800_000_100_000,
  };
  const [a, b] = await Promise.all([getMarketSummary(opts), getMarketSummary(opts)]);
  assert.equal(a.mode, "ai");
  assert.equal(b.mode, "ai");
  assert.equal(a.model, "ai-brief");
  assert.equal(JSON.stringify(a).toLowerCase().includes("muse-spark"), false);
  assert.equal(a.facts.latestSettled?.winner, "UP");
  assert.equal(a.facts.pair.pair, "SOL/USD");
  assert.equal(metaCalls, 1);
  assert.deepEqual(authHeaders, ["Bearer test-meta-key"]);
  const c = await getMarketSummary(opts);
  assert.equal(c.cached, true);
  assert.equal(metaCalls, 1);
  assert.equal(JSON.stringify(c).includes("test-meta-key"), false);
});

test("summary omits an active strike when open evidence is from another pair feed", async () => {
  resetSummaryCacheForTest();
  const { fetchImpl: inner } = summaryFetchFixture({
    metaImpl: async () => Response.json({ choices: [] }),
  });
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.includes("/api/rounds?")) {
      const payload = summaryRoundFixture();
      payload.rounds[0].open.feedId = pairConfig("BTC/USD").feedId;
      return Response.json(payload);
    }
    return inner(url, init);
  };
  const body = await getMarketSummary({
    origin: "http://summary.test",
    env: { META_MODEL_API_KEY: "", META_MODEL_ID: "muse-spark-1.3-contributor" },
    fetchImpl,
    now: 1_800_000_100_000,
  });
  assert.equal(body.facts.activeRound?.roundId, 1_800_000_000 / 900);
  assert.equal(body.facts.activeRound?.strike, null);
  assert.equal(body.facts.strikeVsSpot, null);
});

test("summary upstream errors are redacted and degrade to deterministic fallback", async () => {
  resetSummaryCacheForTest();
  const secret = "meta-secret-never-print";
  const { fetchImpl } = summaryFetchFixture({
    metaImpl: async () => {
      throw new Error(`upstream echo Bearer ${secret} api-key=${secret}`);
    },
  });
  const body = await getMarketSummary({
    origin: "http://summary.test",
    env: { META_MODEL_API_KEY: secret, META_MODEL_ID: "muse-spark-1.3-contributor" },
    fetchImpl,
    now: 1_800_000_100_000,
  });
  assert.equal(body.mode, "deterministic-fallback");
  assert.equal(JSON.stringify(body).includes(secret), false);
  assert.match(body.fallbackReason ?? "", /\[redacted\]/);
});

test("summary self-fetch falls back to the IPv4 loopback listener when request origin fails", async () => {
  resetSummaryCacheForTest();
  const { fetchImpl: inner } = summaryFetchFixture({
    metaImpl: async () => Response.json({ choices: [] }),
  });
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith("http://odd-self-origin.test/") && /\/api\/(rounds|spot)\?/.test(u)) {
      throw new Error("simulated IPv6 localhost refusal");
    }
    return inner(url, init);
  };
  const body = await getMarketSummary({
    origin: "http://odd-self-origin.test",
    env: { META_MODEL_API_KEY: "", META_MODEL_ID: "muse-spark-1.3-contributor" },
    fetchImpl,
    now: 1_800_000_100_000,
  });
  assert.equal(body.sources.rounds, "live");
  assert.equal(body.sources.spot, "live");
  assert.equal(body.mode, "deterministic-fallback");
});

const { LegacySendTransactionError } = (() => {
  const { SendTransactionError } = require("@solana/web3.js");
  return { LegacySendTransactionError: SendTransactionError };
})();

const {
  formatFailedSubmission,
  formatTransactionErrorMessage,
  isConfirmedOnChainFailure,
  isPreflightRejection,
  mapTransactionAnchorError,
  resolveConfirmedTransactionFailure,
} = await import(join(root, "src/lib/tx-error.ts"));

const SAMPLE_SIG =
  "4d2cpywCHTb3juWJyTTH6FGTHPfq9wh53WcGPcoPy5YJBBkMbipztojzbXM2yBEhBwPEux1dpU9RdbKWLtXQEcWB";

test("raw InstructionError from web3 confirmTransaction maps SlippageExceeded without unlocking on processed status", async () => {
  const err = { InstructionError: [3, { Custom: 6007 }] };
  const mapped = mapTransactionAnchorError(err);
  assert.equal(mapped?.name, "SlippageExceeded");
  assert.equal(isConfirmedOnChainFailure(err), false);

  const processedCheck = await resolveConfirmedTransactionFailure(
    {
      getSignatureStatus: async () => ({
        context: { slot: 1 },
        value: { slot: 1, confirmations: 0, err, confirmationStatus: "processed" },
      }),
    },
    SAMPLE_SIG,
    err,
  );
  assert.equal(processedCheck.confirmedFailure, false);
  assert.equal(processedCheck.mapped?.name, "SlippageExceeded");
  const lockedMsg = formatFailedSubmission({
    err: processedCheck.displayErr,
    mapped: processedCheck.mapped,
    fallbackLabel: "swap failed",
    postBalanceMsg: "but the post-swap balance snapshot failed.",
    sendReturned: false,
    needsRecovery: true,
    effectiveSig: SAMPLE_SIG,
  });
  assert.equal(lockedMsg.includes("[object Object]"), false);
  assert.match(lockedMsg, /SlippageExceeded/);
  assert.match(lockedMsg, /outcome is unknown and trading stays locked/);

  const confirmedCheck = await resolveConfirmedTransactionFailure(
    {
      getSignatureStatus: async () => ({
        context: { slot: 1 },
        value: { slot: 1, confirmations: 1, err, confirmationStatus: "confirmed" },
      }),
    },
    SAMPLE_SIG,
    err,
  );
  assert.equal(confirmedCheck.confirmedFailure, true);
  assert.equal(confirmedCheck.mapped?.name, "SlippageExceeded");
  const unlockedMsg = formatFailedSubmission({
    err: confirmedCheck.displayErr,
    mapped: confirmedCheck.mapped,
    fallbackLabel: "swap failed",
    postBalanceMsg: "but the post-swap balance snapshot failed.",
    sendReturned: false,
    needsRecovery: false,
    effectiveSig: SAMPLE_SIG,
  });
  assert.equal(unlockedMsg.includes("outcome is unknown"), false);
  assert.match(unlockedMsg, /SlippageExceeded/);
});

test("real positional Anchor SendTransactionError(msg, logs) does not auto-unlock alone and recovers SlippageExceeded from tx logs", async () => {
  const logs = [
    "Program GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y invoke [1]",
    "Program log: AnchorError thrown in programs/pm_amm/src/instructions/swap.rs:171. Error Code: SlippageExceeded. Error Number: 6007. Error Message: Slippage tolerance exceeded.",
    "Program GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y failed: custom program error: 0x1777",
  ];
  // Reproduce @anchor-lang/core's positional call against web3.js 1.98 SendTransactionError.
  const err = new LegacySendTransactionError(
    `Raw transaction ${SAMPLE_SIG} failed ({"err":{"InstructionError":[3,{"Custom":6007}]}})`,
    logs,
  );
  assert.equal(err.message, "Unknown action 'undefined'");
  assert.equal(err.transactionLogs, undefined);
  assert.equal(isConfirmedOnChainFailure(err), false);

  const verified = await resolveConfirmedTransactionFailure(
    {
      getSignatureStatus: async () => ({
        context: { slot: 10 },
        value: {
          slot: 10,
          confirmations: null,
          err: { InstructionError: [3, { Custom: 6007 }] },
          confirmationStatus: "finalized",
        },
      }),
      getTransaction: async () => ({
        meta: { err: { InstructionError: [3, { Custom: 6007 }] }, logMessages: logs },
      }),
    },
    SAMPLE_SIG,
    err,
  );
  assert.equal(verified.confirmedFailure, true);
  assert.equal(verified.mapped?.name, "SlippageExceeded");
  const msg = formatFailedSubmission({
    err: verified.displayErr,
    mapped: verified.mapped,
    fallbackLabel: "swap failed",
    postBalanceMsg: "but the post-swap balance snapshot failed.",
    sendReturned: false,
    needsRecovery: false,
    effectiveSig: SAMPLE_SIG,
  });
  assert.equal(msg.includes("Unknown action"), false);
  assert.equal(msg.includes("outcome is unknown"), false);
  assert.match(msg, /SlippageExceeded/);
});

test("circular error objects do not throw during error formatting or mapping", () => {
  const circular = {};
  circular.self = circular;
  assert.equal(mapTransactionAnchorError(circular), null);
  assert.equal(formatTransactionErrorMessage(circular), "[unserializable value]");
  assert.equal(isConfirmedOnChainFailure(circular), false);
});

test("unknown confirmation timeout stays uncertain and formats clearly", async () => {
  const err = new Error("Transaction was not confirmed in 60.00 seconds");
  const verified = await resolveConfirmedTransactionFailure(
    {
      getSignatureStatus: async () => ({ context: { slot: 1 }, value: null }),
    },
    "5xSigTimeoutExample",
    err,
  );
  assert.equal(verified.confirmedFailure, false);
  assert.equal(verified.mapped, null);
  const msg = formatFailedSubmission({
    err: verified.displayErr,
    mapped: verified.mapped,
    fallbackLabel: "swap failed",
    postBalanceMsg: "but the post-swap balance snapshot failed.",
    sendReturned: false,
    needsRecovery: true,
    effectiveSig: "5xSigTimeoutExample",
  });
  assert.match(msg, /outcome is unknown and trading stays locked/);
});

test("pyth-chart aggregates OHLC candles, deduplicates ticks, and caps ring buffer", () => {
  resetChartStoreForTest();
  assert.equal(recordPythTick("SOL/USD", 60.0, 1_700_000_010, { skipDisk: true }), true);
  assert.equal(recordPythTick("SOL/USD", 60.0, 1_700_000_010, { skipDisk: true }), false);
  assert.equal(recordPythTick("SOL/USD", 61.5, 1_700_000_014, { skipDisk: true }), true);
  assert.equal(recordPythTick("SOL/USD", 59.2, 1_700_000_018, { skipDisk: true }), true);
  assert.equal(recordPythTick("SOL/USD", 60.8, 1_700_000_022, { skipDisk: true }), true);

  const s15m = getChartSeries("SOL/USD", "15m");
  assert.equal(s15m.candles.length, 1);
  assert.deepEqual(s15m.candles[0], {
    time: Math.floor(1_700_000_010 / 900) * 900,
    open: 60.0,
    high: 61.5,
    low: 59.2,
    close: 60.8,
    ticks: 4,
  });

  // Ring buffer cap at MAX_CANDLES_PER_SERIES (240)
  for (let i = 1; i <= 260; i++) {
    recordPythTick("BTC/USD", 60_000 + i, 1_700_000_000 + i * 900, { skipDisk: true });
  }
  const btc15m = getChartSeries("BTC/USD", "15m");
  assert.equal(btc15m.candles.length, MAX_CANDLES_PER_SERIES);
  assert.equal(btc15m.candles[btc15m.candles.length - 1].close, 60_260);
});

test("pyth-chart seeds candles chronologically from rounds data", () => {
  resetChartStoreForTest();
  const count = seedFromRoundsData([
    {
      pair: "ETH/USD",
      open: { price: "2400.5", publishTime: 1_700_001_000 },
      close: { price: "2410.0", publishTime: 1_700_001_900 },
    },
    {
      pair: "ETH/USD",
      open: { price: "2390.0", publishTime: 1_700_000_100 },
    },
  ]);
  assert.equal(count, 3);
  const eth15m = getChartSeries("ETH/USD", "15m");
  assert.equal(eth15m.seeded, true);
  assert.equal(eth15m.candles.length, 3);
  assert.equal(eth15m.candles[0].open, 2390.0);
  assert.equal(eth15m.candles[2].close, 2410.0);
});

test("pyth-chart isolates new bucket OHLC from prior close and preserves newer closes", () => {
  resetChartStoreForTest();
  const baseBucket = Math.floor(1_700_000_000 / 3600) * 3600;
  recordPythTick("SOL/USD", 100, baseBucket + 60, { skipDisk: true });
  recordPythTick("SOL/USD", 103, baseBucket + 3660, { skipDisk: true });
  const s1h = getChartSeries("SOL/USD", "1h");
  assert.equal(s1h.candles.length, 2);
  assert.deepEqual(s1h.candles[1], {
    time: baseBucket + 3600,
    open: 103,
    high: 103,
    low: 103,
    close: 103,
    ticks: 1,
  });

  // Newer close at +3500 inside bucket 1 must not be overwritten by older +2700 observation
  recordPythTick("SOL/USD", 104, baseBucket + 3500, { skipDisk: true });
  recordPythTick("SOL/USD", 102, baseBucket + 2700, { skipDisk: true });
  const updated = getChartSeries("SOL/USD", "1h");
  assert.equal(updated.candles[0].close, 104);
});
