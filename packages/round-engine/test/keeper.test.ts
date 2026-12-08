import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { executeManualTrade, parseCommandArgs, reconcileManualTrades } from "../src/cli";
import { Keeper, keeperLoopDelayMs } from "../src/keeper";
import type { KeeperOptions } from "../src/keeper";
import { MarketOps } from "../src/market";
import { PythDevnetSource } from "../src/pyth";
import { RoundStore } from "../src/store";
import { PriceEvidence, RoundRecord, Side, priceDecimal, roundKey } from "../src/rounds";
import {
  COLLATERAL_MINT,
  TX_EXPIRY_GRACE_BLOCKS,
  assetForPair,
  marketIdFor,
  assertCompatibleLabAlignment,
  parseSeedRaw,
} from "../src/config";
import { signEvidence } from "../src/evidence-attestation";
import type { LegacyConnection } from "@oddsay/web3-legacy";
import { stringifyRpcValue, toLegacyPublicKey } from "../src/web3-v3";
import { ORACLE_PROOF_TTL_SECS } from "../src/oracle-retry";

function testKeypair(): Keypair {
  const generated = crypto.generateKeyPairSync("ed25519");
  const spki = generated.publicKey.export({ format: "der", type: "spki" });
  const pkcs8 = generated.privateKey.export({ format: "der", type: "pkcs8" });
  const publicBytes = spki.subarray(spki.length - 32);
  const seed = pkcs8.subarray(pkcs8.length - 32);
  return {
    publicKey: new PublicKey(publicBytes),
    secretKey: Buffer.concat([seed, publicBytes]),
  } as unknown as Keypair;
}

function ev(priceRaw: string, publishTime: number): PriceEvidence {
  return {
    source: "pyth-devnet-receiver",
    priceRaw,
    confRaw: "1000",
    expo: -8,
    priceDecimal: priceDecimal(priceRaw, -8),
    publishTime,
    prevPublishTime: publishTime - 1,
    feedId: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
    account: "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE",
    slot: 1,
    postedSlot: 42,
    writeAuthority: "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE",
    emaPriceRaw: priceRaw,
    emaConfRaw: "99",
    writeTxSignature: "sig-oracle-write",
    writeTxSlot: 42,
    writeVerification: "push-post-update-v1",
    accountSha256: "0".repeat(64),
    fetchedAt: publishTime + 1,
  };
}

function attestEvidenceForTest(rec: RoundRecord, label: "open" | "close", signer: Keypair): void {
  const evidence = rec[label];
  if (!evidence) throw new Error(`missing ${label} evidence in test`);
  evidence.evidenceAttestation = signEvidence(rec, label, evidence, signer);
}

class FakePyth {
  open?: PriceEvidence;
  close?: PriceEvidence;
  openCalls = 0;
  closeCalls = 0;
  /** Staleness-gate probe: fresh unless a test pins a stale publish time. */
  latestPublishTime?: number;
  async read(): Promise<{ publishTime: number }> {
    return {
      publishTime: this.latestPublishTime ?? this.open?.publishTime ?? Number.MAX_SAFE_INTEGER,
    };
  }
  async captureOpen(): Promise<PriceEvidence | undefined> {
    this.openCalls++;
    return this.open;
  }
  async captureClose(): Promise<PriceEvidence | undefined> {
    this.closeCalls++;
    return this.close;
  }
  proofAvailable = true;
  proofInconclusive = false;
  async verifyEvidenceWriteDetailed(
    evidence: PriceEvidence,
  ): Promise<
    | { state: "verified"; signature: string; slot: number }
    | { state: "missing" }
    | { state: "inconclusive" }
  > {
    const verified = await this.verifyEvidenceWrite(evidence);
    if (verified) return { state: "verified", ...verified };
    return { state: this.proofInconclusive ? "inconclusive" : "missing" };
  }
  async verifyEvidenceWrite(
    evidence: PriceEvidence,
  ): Promise<{ signature: string; slot: number } | undefined> {
    if (
      !this.proofAvailable ||
      evidence.postedSlot === undefined ||
      evidence.writeAuthority === undefined ||
      evidence.emaPriceRaw === undefined ||
      evidence.emaConfRaw === undefined
    ) {
      return undefined;
    }
    return {
      signature: evidence.writeTxSignature ?? "sig-oracle-write",
      slot: evidence.postedSlot,
    };
  }
}

class FakeOps {
  market = PublicKey.default;
  payer = testKeypair();
  payerPubkey = this.payer.publicKey;
  yesMint = testKeypair().publicKey;
  noMint = testKeypair().publicKey;
  onchain: {
    resolved: boolean;
    winningSide: number;
    authority: PublicKey;
    collateralMint: PublicKey;
    marketId: { toString(): string };
    endTs: number;
    yesMint: PublicKey;
    noMint: PublicKey;
  } | null = null;
  created: { marketId: number; endTs: number; seedRaw: bigint }[] = [];
  trades: Side[] = [];
  tradeAttempts = 0;
  resolved: Side[] = [];
  claims = 0;
  residualClaims = 0;
  residualFloors: (number | undefined)[] = [];
  height = 50;
  statuses: Record<string, { err?: unknown; confirmationStatus?: string; slot?: number } | null> =
    {};
  slots: Record<string, number | undefined> = {};
  createRoundError?: string;
  tradeError?: string;
  resolveError?: string;
  residualReturnsNone = false;
  recoverVoidError?: string;
  recoverVoidCalls: {
    minWithdrawalSlot?: number;
    options?: { skipWithdraw?: boolean; skipRedeem?: boolean };
  }[] = [];
  claimCalls: (number | undefined)[] = [];
  claimMinSlot?: number;
  claimReturnsZero = false;
  recoveredSeedEvidence?: { signature: string; slot: number; seedRaw: string };
  lpObservationSlot?: number;
  externalClaim?: { signature: string; slot: number };
  viewSlot = 1000;
  statusCalls: Record<string, number> = {};

  setOnchain(marketId: number, endTs: number, resolved = false, winningSide = 0) {
    this.onchain = {
      resolved,
      winningSide,
      authority: this.payerPubkey,
      collateralMint: COLLATERAL_MINT,
      marketId: { toString: () => marketId.toString() },
      endTs,
      yesMint: this.yesMint,
      noMint: this.noMint,
    };
  }

  marketPda(_marketId: number): PublicKey {
    return this.market;
  }
  async fetchMarket() {
    return this.onchain;
  }
  async createRound(
    args: { marketId: number; endTs: number; seedRaw: bigint },
    onSignature?: (signature: string, lastValidBlockHeight: number) => void,
  ) {
    onSignature?.("sig-seed", 100);
    if (this.createRoundError) throw new Error(this.createRoundError);
    this.created.push(args);
    this.setOnchain(args.marketId, args.endTs);
    return { market: this.market, signature: "sig-seed" };
  }
  async trade(
    { side }: { market: PublicKey; side: Side; musdc: number },
    onSignature?: (signature: string, lastValidBlockHeight: number) => void,
  ) {
    const signature = `sig-trade-${++this.tradeAttempts}`;
    onSignature?.(signature, 100);
    if (this.tradeError) throw new Error(this.tradeError);
    this.trades.push(side);
    this.statuses[signature] ??= {
      err: null,
      confirmationStatus: "confirmed",
      slot: 400 + this.tradeAttempts,
    };
    return {
      signature,
      minOutputRaw: 1n,
      expected: 1,
    };
  }
  async resolve(
    _market: PublicKey,
    winner: Side,
    onSignature?: (signature: string, lastValidBlockHeight: number) => void,
  ): Promise<string> {
    onSignature?.("sig-resolve", 100);
    if (this.resolveError) throw new Error(this.resolveError);
    this.resolved.push(winner);
    if (this.onchain) {
      this.onchain.resolved = true;
      this.onchain.winningSide = winner === "yes" ? 1 : 2;
    }
    return "sig-resolve";
  }
  async recoverVoid(
    _market?: PublicKey,
    _onWithdraw?: unknown,
    _onRedeem?: unknown,
    minWithdrawalSlot?: number,
    options?: { skipWithdraw?: boolean; skipRedeem?: boolean },
  ) {
    this.recoverVoidCalls.push({ minWithdrawalSlot, options });
    if (this.recoverVoidError) throw new Error(this.recoverVoidError);
    if (minWithdrawalSlot !== undefined && this.viewSlot < minWithdrawalSlot) {
      throw new Error(
        `RPC view slot ${this.viewSlot} is behind required transaction slot ${minWithdrawalSlot}`,
      );
    }
    return { sharesRaw: 0n, pairRaw: 0n, yesRaw: 0n, noRaw: 0n };
  }
  async claimLpResiduals(
    _market?: PublicKey,
    onSignature?: (signature: string, lastValidBlockHeight: number) => void,
    minLpSlot?: number,
    lpObservation?: { slot?: number },
  ) {
    this.residualFloors.push(minLpSlot);
    if (lpObservation) lpObservation.slot = this.lpObservationSlot;
    if (this.residualReturnsNone) return undefined;
    onSignature?.("sig-residual", 100);
    this.residualClaims++;
    return { signature: "sig-residual", yesRaw: 6n, noRaw: 5n };
  }
  async claim(
    _market?: PublicKey,
    onSignature?: (signature: string, lastValidBlockHeight: number) => void,
    minBalanceSlot?: number,
  ) {
    this.claimCalls.push(minBalanceSlot);
    if (minBalanceSlot !== undefined && this.viewSlot < minBalanceSlot) {
      throw new Error(
        `RPC view slot ${this.viewSlot} is behind required transaction slot ${minBalanceSlot}`,
      );
    }
    if (this.claimReturnsZero) return { winningRaw: 0n, losingRaw: 0n };
    onSignature?.("sig-claim", 100);
    this.claims++;
    return { signature: "sig-claim", winningRaw: 5n, losingRaw: 4n };
  }
  async recoverCreateSeedEvidence() {
    return this.recoveredSeedEvidence;
  }
  async signatureStatus(signature: string) {
    this.statusCalls[signature] = (this.statusCalls[signature] ?? 0) + 1;
    return this.statuses[signature] ?? null;
  }
  async signatureSlot(signature: string) {
    if (Object.prototype.hasOwnProperty.call(this.slots, signature)) {
      return this.slots[signature];
    }
    const status = this.statuses[signature];
    if (status?.slot !== undefined) return status.slot;
    return 42;
  }
  async findClaimWinningsSignature() {
    return this.externalClaim;
  }
  async blockHeight() {
    return this.height;
  }
}

function fixture(keeperOptions: KeeperOptions = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oddsay-keeper-"));
  const store = new RoundStore(dir);
  const pyth = new FakePyth();
  const ops = new FakeOps();
  const keeper = new Keeper(
    ops as unknown as MarketOps,
    pyth as unknown as PythDevnetSource,
    store,
    {
      tradeMusdc: 1,
      seedRaw: 10_000_000n,
      ...keeperOptions,
    },
  );
  return { dir, store, pyth, ops, keeper };
}

test("full lab cycle: open+seed, two swaps, close, resolve, residuals+claim", async () => {
  const { dir, store, pyth, ops, keeper } = fixture();
  try {
    const now = 1_800_000_000;
    const queued = keeper.queueLab(now);
    assert.ok(queued);
    assert.equal(queued.T, 1_800_000_000);
    assert.equal(queued.endTs, queued.T + 360);

    pyth.open = ev("15000000000", queued.T + 1);
    await keeper.pass(queued.T - 5);
    assert.equal(store.get(queued.roundId)!.status, "pending");
    assert.equal(ops.created.length, 0, "must not open before the boundary");

    await keeper.pass(queued.T + 1);
    let r = store.get(queued.roundId)!;
    assert.equal(r.status, "open");
    assert.equal(r.seedSignature, "sig-seed");
    assert.equal(r.seedRaw, "10000000");
    assert.equal(ops.created[0].seedRaw, 10_000_000n);

    await keeper.pass(queued.T + 2);
    await keeper.pass(queued.T + 3);
    await keeper.pass(queued.T + 4);
    assert.deepEqual(ops.trades, ["yes", "no"], "lab takes exactly one swap per leg");

    pyth.close = ev("15100000000", queued.endTs + 2);
    await keeper.pass(queued.endTs - 1);
    assert.equal(store.get(queued.roundId)!.status, "open");
    await keeper.pass(queued.endTs + 2);
    r = store.get(queued.roundId)!;
    assert.equal(r.status, "closed");
    assert.equal(r.close?.priceDecimal, "151.00000000");

    await keeper.pass(queued.endTs + 3);
    r = store.get(queued.roundId)!;
    assert.equal(r.status, "resolved");
    assert.equal(r.winner, "yes");
    assert.equal(r.resolveSignature, "sig-resolve");
    assert.deepEqual(ops.resolved, ["yes"]);

    await keeper.pass(queued.endTs + 4);
    r = store.get(queued.roundId)!;
    assert.equal(r.status, "claimed");
    assert.equal(r.residualSignature, "sig-residual");
    assert.equal(r.residualSlot, 42);
    assert.equal(r.claimSignature, "sig-claim");
    assert.equal(ops.residualClaims, 1);
    assert.equal(ops.claims, 1);
    assert.equal(r.history.at(-1)?.event, "claimed");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("no market is created without a valid open print", async () => {
  const { dir, store, pyth, ops, keeper } = fixture();
  try {
    const now = 1_800_000_000;
    const queued = keeper.queueLab(now)!;
    await keeper.pass(queued.T + 10);
    assert.equal(store.get(queued.roundId)!.status, "pending");
    assert.equal(ops.created.length, 0);
    assert.equal(pyth.openCalls, 1);

    // 360 s lab: at T+56 only 304 s remain, below the program minimum + margin.
    await keeper.pass(queued.T + 56);
    const r = store.get(queued.roundId)!;
    assert.equal(r.status, "void");
    assert.match(r.reason ?? "", /too late/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a round is voided after the open tolerance instead of waiting forever", async () => {
  const { dir, store, keeper } = fixture({ openToleranceSecs: 60, roundSecs: 900 });
  try {
    const queued = keeper.queueNext(1_800_000_000)!;
    await keeper.pass(queued.T + 76);
    const r = store.get(queued.roundId)!;
    assert.equal(r.status, "void");
    assert.match(r.reason ?? "", /no pyth publish within open tolerance/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the open creation cutoff is enforced with a fresh clock after the market lookup", async () => {
  const { dir, store, pyth, ops, keeper } = fixture();
  const realDateNow = Date.now;
  const T = 1_800_000_000;
  let clock = T + 119;
  Date.now = () => clock * 1000;
  try {
    const queued = keeper.queueNext(T)!;
    pyth.open = ev("15000000000", T + 1);
    ops.fetchMarket = async () => {
      clock = T + 121;
      return null;
    };

    await keeper.pass();
    const r = store.get(queued.roundId)!;
    assert.equal(r.status, "void");
    assert.match(r.reason ?? "", /open window missed/);
    assert.equal(ops.created.length, 0);
    assert.equal(pyth.openCalls, 0);
  } finally {
    Date.now = realDateNow;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("transaction expiry grace keeps automatic and manual swaps uncertain before replacement", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "open";
    r.market = PublicKey.default.toBase58();
    r.open = ev("15000000000", r.T);
    r.pendingTradeSide = "yes";
    r.pendingTradeSignature = "sig-auto-old";
    r.pendingTradeLastValidBlockHeight = 100;
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs, false, 0);
    ops.height = 100 + TX_EXPIRY_GRACE_BLOCKS;

    const uncertain = await keeper.pass(r.T + 10, r.roundId);
    assert.equal(uncertain.failures[roundKey(r.pair, r.roundId)], undefined);
    assert.equal(store.get(r.roundId)!.pendingTradeSignature, "sig-auto-old");
    assert.equal(ops.tradeAttempts, 0, "automatic pending survives inside expiry grace");

    ops.height = 100 + TX_EXPIRY_GRACE_BLOCKS + 1;
    const expired = await keeper.pass(r.T + 11, r.roundId);
    assert.equal(expired.failures[roundKey(r.pair, r.roundId)], undefined);
    assert.equal(store.get(r.roundId)!.pendingTradeSignature, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("manual swap retry waits for expiry grace before submitting a replacement", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "open";
    r.market = PublicKey.default.toBase58();
    r.manualTrades = [
      {
        requestId: "req-grace",
        side: "yes",
        musdc: 1,
        signature: "sig-manual-old",
        lastValidBlockHeight: 100,
        status: "pending",
        createdAt: 1,
      },
    ];
    store.save(r);
    ops.height = 100 + TX_EXPIRY_GRACE_BLOCKS;
    const uncertain = await executeManualTrade(
      ops as unknown as MarketOps,
      store,
      store.get(r.roundId)!,
      PublicKey.default,
      "yes",
      1,
      "req-grace",
      r.T + 10,
    );
    assert.equal(uncertain.exitCode, 1);
    assert.equal(ops.tradeAttempts, 0);

    ops.height = 100 + TX_EXPIRY_GRACE_BLOCKS + 1;
    const retry = await executeManualTrade(
      ops as unknown as MarketOps,
      store,
      store.get(r.roundId)!,
      PublicKey.default,
      "yes",
      1,
      "req-grace",
      r.T + 10,
    );
    assert.equal(retry.exitCode, 0);
    assert.equal(ops.tradeAttempts, 1, "replacement is allowed only after grace and a second null");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("manual and automatic pending swaps mutually exclude new submissions", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "open";
    r.market = PublicKey.default.toBase58();
    r.open = ev("15000000000", r.T);
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs, false, 0);

    r.pendingTradeSide = "yes";
    r.pendingTradeSignature = "sig-auto-pending";
    r.pendingTradeLastValidBlockHeight = 100;
    store.save(r);
    const blockedManual = await executeManualTrade(
      ops as unknown as MarketOps,
      store,
      store.get(r.roundId)!,
      PublicKey.default,
      "yes",
      1,
      "manual-blocked",
      r.T + 10,
    );
    assert.equal(blockedManual.exitCode, 1);
    assert.equal(ops.tradeAttempts, 0);

    const clean = store.get(r.roundId)!;
    clean.pendingTradeSide = undefined;
    clean.pendingTradeSignature = undefined;
    clean.pendingTradeLastValidBlockHeight = undefined;
    clean.manualTrades = [
      {
        requestId: "manual-pending",
        side: "yes",
        musdc: 1,
        signature: "sig-manual-pending",
        lastValidBlockHeight: 100,
        status: "pending",
        createdAt: 1,
      },
    ];
    store.save(clean);
    ops.height = 50;
    ops.statuses["sig-manual-pending"] = null;
    const pass = await keeper.pass(r.T + 10, r.roundId);
    assert.equal(pass.failures[roundKey(r.pair, r.roundId)], undefined);
    assert.equal(ops.tradeAttempts, 0, "live manual pending blocks automatic submission");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a round store rejects a different signing wallet", async () => {
  const { dir, store, pyth, ops } = fixture();
  try {
    const other = new FakeOps();
    assert.throws(
      () =>
        new Keeper(other as unknown as MarketOps, pyth as unknown as PythDevnetSource, store, {
          tradeMusdc: 0,
        }),
      /bound to signing wallet/,
    );
    assert.ok(ops.payerPubkey);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("void recovery adopts a market that became resolved on-chain", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "void";
    r.market = PublicKey.default.toBase58();
    r.voidRecoveryPending = true;
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs, true, 1);

    const pass = await keeper.pass(r.endTs + 1, r.roundId);
    assert.equal(pass.failures[roundKey(r.pair, r.roundId)], undefined);
    const after = store.get(r.roundId)!;
    assert.equal(after.status, "resolved");
    assert.equal(after.winner, "yes");
    assert.equal(after.voidRecoveryPending, false);
    assert.match(after.reason ?? "", /not treated as verified settlement/);
    assert.equal(
      ops.recoverVoidCalls.length,
      0,
      "must not withdraw as unresolved after resolution",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("overlapping service passes do not let a slow round starve another round's close", async () => {
  const { dir, store, pyth, ops, keeper } = fixture({ tradeMusdc: 0 });
  try {
    const now = Math.floor(Date.now() / 1000);
    const slowQueued = keeper.queueLab(now - 900)!;
    const closeQueued = keeper.queueLab(now - 600)!;
    assert.notEqual(slowQueued.roundId, closeQueued.roundId);

    const slow = store.get(slowQueued.roundId) as RoundRecord;
    slow.status = "resolved";
    slow.winner = "yes";
    slow.market = PublicKey.default.toBase58();
    slow.seedSignature = "sig-slow-seed";
    store.save(slow);
    ops.setOnchain(slow.marketId, slow.endTs, true, 1);

    const closing = store.get(closeQueued.roundId) as RoundRecord;
    closing.status = "open";
    closing.market = PublicKey.default.toBase58();
    closing.seedSignature = "sig-close-seed";
    closing.open = ev("15000000000", closing.T);
    store.save(closing);
    pyth.close = ev("15100000000", closing.endTs + 1);

    let slowEntered = false;
    const never = new Promise<undefined>(() => {});
    const originalResiduals = ops.claimLpResiduals.bind(ops);
    ops.claimLpResiduals = async () => {
      slowEntered = true;
      return never;
    };

    keeper.dispatchPass(closing.endTs - 1);
    for (let i = 0; i < 100 && !slowEntered; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(slowEntered, true, "first pass should enter the slow residual claim");

    assert.equal(pyth.closeCalls, 0, "the first pass runs before the close window opens");
    const second = await keeper.dispatchPass(closing.endTs + 1);
    assert.equal(second.failures[roundKey(closing.pair, closing.roundId)], undefined);
    assert.equal(pyth.closeCalls, 1, "close capture must start despite the unrelated slow round");
    assert.equal(store.get(closing.roundId)!.status, "closed");
    assert.equal(slowEntered, true);
    ops.claimLpResiduals = originalResiduals;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a round captures its close while its own swap submission is still in flight", async () => {
  const { dir, store, pyth, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "open";
    r.market = PublicKey.default.toBase58();
    r.open = ev("15000000000", r.T);
    attestEvidenceForTest(r, "open", ops.payer);
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs, false, 0);
    pyth.close = ev("15100000000", r.endTs + 1);

    let releaseTrade!: (value: {
      signature: string;
      expected: number;
      minOutputRaw: bigint;
    }) => void;
    const tradeGate = new Promise<{ signature: string; expected: number; minOutputRaw: bigint }>(
      (resolve) => {
        releaseTrade = resolve;
      },
    );
    let tradeEntered = false;
    const originalTrade = ops.trade.bind(ops);
    ops.trade = async (args, onSignature) => {
      tradeEntered = true;
      void args;
      onSignature?.("sig-slow-trade", 100);
      return tradeGate;
    };

    const first = keeper.dispatchPass(r.endTs - 1, r.roundId);
    for (let i = 0; i < 100 && !tradeEntered; i++) await new Promise((x) => setTimeout(x, 5));
    assert.equal(tradeEntered, true);

    const second = await keeper.dispatchPass(r.endTs + 1, r.roundId);
    assert.equal(second.failures[roundKey(r.pair, r.roundId)], undefined);
    const closed = store.get(r.roundId)!;
    assert.equal(closed.status, "closed");
    assert.equal(closed.close?.publishTime, r.endTs + 1);
    assert.ok(closed.close?.evidenceAttestation, "close lane attests before persistence");

    releaseTrade({ signature: "sig-slow-trade", expected: 1, minOutputRaw: 1n });
    await first.catch(() => undefined);
    ops.trade = originalTrade;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the open cutoff is enforced again after an in-flight price capture", async () => {
  const { dir, store, pyth, ops, keeper } = fixture();
  const realDateNow = Date.now;
  const T = 1_800_000_000;
  let clock = T + 119;
  Date.now = () => clock * 1000;
  try {
    const queued = keeper.queueNext(T)!;
    pyth.open = ev("15000000000", T + 1);
    pyth.captureOpen = async () => {
      clock = T + 121;
      return pyth.open;
    };

    await keeper.pass();
    const r = store.get(queued.roundId)!;
    assert.equal(r.status, "void");
    assert.match(r.reason ?? "", /open window missed/);
    assert.equal(ops.created.length, 0);
  } finally {
    Date.now = realDateNow;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the stored open evidence policy survives keeper restarts with different options", async () => {
  const { dir, store, pyth, ops, keeper } = fixture({ openToleranceSecs: 60, openSkewSecs: 5 });
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    assert.equal(r.openToleranceSecs, 60);
    assert.equal(r.openSkewSecs, 5);
    r.status = "closed";
    r.market = PublicKey.default.toBase58();
    r.seedSignature = "sig-seed";
    r.open = ev("15000000000", r.T + 30);
    r.close = ev("15100000000", r.endTs + 1);
    attestEvidenceForTest(r, "open", ops.payer);
    attestEvidenceForTest(r, "close", ops.payer);
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs, false, 0);

    const restarted = new Keeper(
      ops as unknown as MarketOps,
      pyth as unknown as PythDevnetSource,
      store,
      { tradeMusdc: 1, seedRaw: 10_000_000n, openToleranceSecs: 15 },
    );
    const pass = await restarted.pass(r.endTs + 2, r.roundId);
    assert.equal(pass.failures[roundKey(r.pair, r.roundId)], undefined);
    assert.equal(store.get(r.roundId)!.status, "resolved");
    assert.deepEqual(ops.resolved, ["yes"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("existing-market adoption recovers exact create and seed evidence", async () => {
  const { dir, store, pyth, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    pyth.open = ev("15000000000", r.T);
    ops.setOnchain(r.marketId, r.endTs, false, 0);
    ops.recoveredSeedEvidence = { signature: "sig-create-seed", slot: 777, seedRaw: "10000000" };

    const pass = await keeper.pass(r.T + 1, r.roundId);
    assert.equal(pass.failures[roundKey(r.pair, r.roundId)], undefined);
    const after = store.get(r.roundId)!;
    assert.equal(after.status, "open");
    assert.equal(after.seedSignature, "sig-create-seed");
    assert.equal(after.seedSlot, 777);
    assert.equal(after.seedRaw, "10000000");
    assert.match(
      after.history.find((entry) => entry.event === "market-exists")?.detail ?? "",
      /recovered create\+seed evidence/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("existing-market adoption retries instead of adopting without verified seed evidence", async () => {
  const { dir, store, pyth, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    pyth.open = ev("15000000000", r.T);
    ops.setOnchain(r.marketId, r.endTs, false, 0);

    const pass = await keeper.pass(r.T + 1, r.roundId);
    assert.match(
      pass.failures[roundKey(r.pair, r.roundId)] ?? "",
      /verified create\+seed evidence unavailable/,
    );
    assert.equal(store.get(r.roundId)!.status, "pending");
    assert.equal(store.get(r.roundId)!.seedSignature, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("residual reads use the confirmed seed slot as their LP visibility floor", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "resolved";
    r.winner = "yes";
    r.market = PublicKey.default.toBase58();
    r.seedSignature = "sig-seed";
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs, true, 1);
    ops.slots["sig-seed"] = 555;

    const pass = await keeper.pass(r.endTs + 1, r.roundId);
    assert.equal(pass.failures[roundKey(r.pair, r.roundId)], undefined);
    assert.equal(store.get(r.roundId)!.seedSlot, 555);
    assert.equal(ops.residualFloors[0], 555);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("zero residuals still floor post-claim balance reads at the LP observation slot", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "resolved";
    r.winner = "yes";
    r.market = PublicKey.default.toBase58();
    r.seedSignature = "sig-seed";
    r.seedSlot = 100;
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs, true, 1);
    ops.residualReturnsNone = true;
    ops.lpObservationSlot = 700;

    const pass = await keeper.pass(r.endTs + 1, r.roundId);
    assert.equal(pass.failures[roundKey(r.pair, r.roundId)], undefined);
    assert.equal(ops.claimCalls[0], 700);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a round that never held tokens completes as claimed instead of retrying forever", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "resolved";
    r.winner = "yes";
    r.market = PublicKey.default.toBase58();
    r.seedSignature = "sig-seed";
    r.seedSlot = 100;
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs, true, 1);
    ops.residualReturnsNone = true;
    ops.lpObservationSlot = 700;
    ops.claimReturnsZero = true;

    const pass = await keeper.pass(r.endTs + 1, r.roundId);
    assert.equal(pass.failures[roundKey(r.pair, r.roundId)], undefined);
    const after = store.get(queued.roundId) as RoundRecord;
    assert.equal(after.status, "claimed");
    assert.match(after.claimNote ?? "", /no token position held/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a zero read after a confirmed trade still retries instead of parking as claimed", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "resolved";
    r.winner = "yes";
    r.market = PublicKey.default.toBase58();
    r.seedSignature = "sig-seed";
    r.seedSlot = 100;
    r.lastTradeSlot = 500;
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs, true, 1);
    ops.residualReturnsNone = true;
    ops.lpObservationSlot = 700;
    ops.claimReturnsZero = true;

    const pass = await keeper.pass(r.endTs + 1, r.roundId);
    assert.ok(
      pass.failures[roundKey(r.pair, r.roundId)],
      "confirmed trade evidence must block the no-position shortcut",
    );
    const after = store.get(queued.roundId) as RoundRecord;
    assert.equal(after.status, "resolved");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a verified full void withdrawal bypasses LP residuals and floors winnings reads", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "resolved";
    r.winner = "yes";
    r.market = PublicKey.default.toBase58();
    r.voidWithdrawSignature = "sig-void-withdraw";
    r.voidWithdrawSlot = 650;
    r.voidWithdrawSharesRaw = "123456";
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs, true, 1);

    const pass = await keeper.pass(r.endTs + 1, r.roundId);
    assert.equal(pass.failures[roundKey(r.pair, r.roundId)], undefined);
    assert.equal(ops.residualFloors.length, 0, "fully withdrawn LP must not be required");
    assert.equal(ops.claimCalls[0], 650);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("missing seed evidence stops residual recovery instead of parking as claimed", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "resolved";
    r.winner = "yes";
    r.market = PublicKey.default.toBase58();
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs, true, 1);

    const pass = await keeper.pass(r.endTs + 1, r.roundId);
    assert.match(
      pass.failures[roundKey(r.pair, r.roundId)] ?? "",
      /seed transaction evidence missing/,
    );
    assert.equal(store.get(r.roundId)!.status, "resolved");
    assert.equal(ops.residualClaims, 0);
    assert.equal(ops.claims, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an already resolved market is adopted when stored close evidence is missing", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "closed";
    r.market = PublicKey.default.toBase58();
    r.open = ev("15000000000", r.T);
    r.seedSignature = "sig-seed";
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs, true, 1);

    await keeper.pass(r.endTs + 2);
    let current = store.get(r.roundId)!;
    assert.equal(current.status, "resolved");
    assert.equal(current.winner, "yes");
    assert.equal(ops.resolved.length, 0);
    assert.match(current.reason ?? "", /not treated as verified settlement/);
    assert.ok(current.history.some((entry) => entry.event === "resolved-onchain"));

    await keeper.pass(r.endTs + 3);
    current = store.get(r.roundId)!;
    assert.equal(current.status, "claimed");
    assert.equal(ops.claims, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an already resolved market is adopted when stored close evidence is invalid", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "closed";
    r.market = PublicKey.default.toBase58();
    r.open = ev("15000000000", r.T);
    r.close = ev("14900000000", r.endTs + 1);
    r.close.publishTime = r.endTs + 0.5;
    attestEvidenceForTest(r, "open", ops.payer);
    attestEvidenceForTest(r, "close", ops.payer);
    r.seedSignature = "sig-seed";
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs, true, 2);

    await keeper.pass(r.endTs + 2);
    const current = store.get(r.roundId)!;
    assert.equal(current.status, "resolved");
    assert.equal(current.winner, "no");
    assert.equal(ops.resolved.length, 0);
    assert.match(current.reason ?? "", /publish time is not a safe integer/);
    assert.match(current.reason ?? "", /not treated as verified settlement/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an unresolved market is never signed when stored close evidence is missing", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "closed";
    r.market = PublicKey.default.toBase58();
    r.open = ev("15000000000", r.T);
    r.seedSignature = "sig-seed";
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs, false, 0);

    await keeper.pass(r.endTs + 2);
    const current = store.get(r.roundId)!;
    assert.equal(current.status, "closed");
    assert.equal(current.winner, undefined);
    assert.equal(ops.resolved.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a missed close window voids the round; no substitute price resolves it", async () => {
  const { dir, store, pyth, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "open";
    r.market = PublicKey.default.toBase58();
    r.open = ev("15000000000", r.T);
    r.seedSignature = "sig-seed";
    r.closeWindowSecs = 60;
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs);

    await keeper.pass(r.endTs + 30);
    assert.equal(store.get(r.roundId)!.status, "open");
    assert.equal(ops.resolved.length, 0);

    await keeper.pass(r.endTs + 66);
    assert.equal(store.get(r.roundId)!.status, "void");
    assert.equal(ops.resolved.length, 0);
    assert.equal(pyth.closeCalls, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolve recovers the on-chain outcome after a crash instead of re-sending", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "closed";
    r.market = PublicKey.default.toBase58();
    r.open = ev("15000000000", r.T);
    r.close = ev("14900000000", r.endTs + 1);
    attestEvidenceForTest(r, "open", ops.payer);
    attestEvidenceForTest(r, "close", ops.payer);
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs, true, 2);

    await keeper.pass(r.endTs + 2);
    const saved = store.get(r.roundId)!;
    assert.equal(saved.status, "resolved");
    assert.equal(saved.winner, "no");
    assert.equal(ops.resolved.length, 0, "must not send a second resolve");
    assert.match(saved.history.at(-1)?.detail ?? "", /recovered/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("on-chain winningSide 1 is YES and is not inverted during recovery", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "closed";
    r.market = PublicKey.default.toBase58();
    r.open = ev("15000000000", r.T);
    r.close = ev("15100000000", r.endTs + 1);
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs, true, 1);

    await keeper.pass(r.endTs + 2);
    const saved = store.get(r.roundId)!;
    assert.equal(saved.status, "resolved");
    assert.equal(saved.winner, "yes");
    assert.equal(ops.resolved.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a mismatched on-chain authority is never adopted or resolved", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "closed";
    r.market = PublicKey.default.toBase58();
    r.open = ev("15000000000", r.T);
    r.close = ev("15100000000", r.endTs + 1);
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs);
    ops.onchain!.authority = testKeypair().publicKey;

    await keeper.pass(r.endTs + 2);
    const saved = store.get(r.roundId)!;
    assert.equal(saved.status, "closed");
    assert.match(saved.reason ?? "", /authority mismatch/);
    assert.equal(ops.resolved.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a confirmed pre-submit swap signature is adopted without resubmitting", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "open";
    r.market = PublicKey.default.toBase58();
    r.open = ev("15000000000", r.T);
    r.seedSignature = "sig-seed";
    r.pendingTradeSide = "yes";
    r.pendingTradeSignature = "sig-crash-trade";
    r.pendingTradeLastValidBlockHeight = 100;
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs);
    ops.statuses["sig-crash-trade"] = { err: null, confirmationStatus: "confirmed", slot: 650 };

    await keeper.pass(r.T + 2);
    const after = store.get(r.roundId)!;
    assert.deepEqual(after.tradeSignatures, ["sig-crash-trade"]);
    assert.equal(after.lastTradeSlot, 650);
    assert.equal(after.pendingTradeSide, undefined);
    assert.equal(after.pendingTradeSignature, undefined);
    assert.equal(ops.trades.length, 0, "confirmed swap must not be resubmitted");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a pending trade without a pre-submit signature is retried, not guessed from token accounts", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "open";
    r.market = PublicKey.default.toBase58();
    r.open = ev("15000000000", r.T);
    r.seedSignature = "sig-seed";
    r.pendingTradeSide = "yes";
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs);

    await keeper.pass(r.T + 2);
    let after = store.get(r.roundId)!;
    assert.equal(after.pendingTradeSide, undefined);
    assert.equal(ops.trades.length, 0, "reconciliation does not submit a trade by itself");

    await keeper.pass(r.T + 3);
    after = store.get(r.roundId)!;
    assert.equal(ops.trades.length, 1, "after clearing the unsigned marker the leg may retry");
    assert.equal(after.pendingTradeSignature, undefined);
    assert.deepEqual(after.tradeSignatures, ["sig-trade-1"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a processed swap error remains pending instead of being retried", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "open";
    r.market = PublicKey.default.toBase58();
    r.open = ev("15000000000", r.T);
    r.seedSignature = "sig-seed";
    r.pendingTradeSide = "yes";
    r.pendingTradeSignature = "sig-processed-error";
    r.pendingTradeLastValidBlockHeight = 10;
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs);
    ops.height = 50;
    ops.statuses["sig-processed-error"] = {
      err: { InstructionError: [0, "Custom"] },
      confirmationStatus: "processed",
    };

    await keeper.pass(r.T + 2);
    const after = store.get(r.roundId)!;
    assert.equal(after.pendingTradeSignature, "sig-processed-error");
    assert.equal(after.pendingTradeSide, "yes");
    assert.equal(ops.trades.length, 0, "processed fork results must never be blindly retried");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("seed amount persisted with pendingSeedSignature is recovered across a config change", async () => {
  const { dir, store, pyth, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    pyth.open = ev("15000000000", queued.T + 1);
    ops.createRoundError = "confirmation timed out after submit";

    // First process persists pendingSeedSignature + pendingSeedRaw=10000000, then crashes/errors.
    await keeper.pass(queued.T + 1);
    const crashed = store.get(queued.roundId)!;
    assert.equal(crashed.pendingSeedSignature, "sig-seed");
    assert.equal(crashed.pendingSeedRaw, "10000000");
    assert.equal(crashed.seedRaw, undefined);

    // Restart with a different configured seed amount (12 mUSDC).
    ops.createRoundError = undefined;
    ops.setOnchain(queued.marketId, queued.endTs);
    ops.statuses["sig-seed"] = { err: null, confirmationStatus: "confirmed", slot: 99 };
    const restartedStore = new RoundStore(dir);
    const restartedKeeper = new Keeper(
      ops as unknown as MarketOps,
      pyth as unknown as PythDevnetSource,
      restartedStore,
      { tradeMusdc: 1, seedRaw: 12_000_000n },
    );

    await restartedKeeper.pass(queued.T + 2);
    const recovered = restartedStore.get(queued.roundId)!;
    assert.equal(recovered.status, "open");
    assert.equal(recovered.seedSignature, "sig-seed");
    assert.equal(recovered.seedRaw, "10000000");
    assert.equal(recovered.pendingSeedRaw, undefined);
    assert.equal(ops.created.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy pending seed recovery without saved seed amount leaves seedRaw unknown", async () => {
  const { dir, store, pyth, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.open = ev("15000000000", queued.T + 1);
    r.market = PublicKey.default.toBase58();
    r.pendingSeedSignature = "sig-legacy-seed";
    r.pendingSeedLastValidBlockHeight = 100;
    store.save(r);

    ops.setOnchain(queued.marketId, queued.endTs);
    ops.statuses["sig-legacy-seed"] = { err: null, confirmationStatus: "confirmed", slot: 88 };
    const restarted = new Keeper(
      ops as unknown as MarketOps,
      pyth as unknown as PythDevnetSource,
      new RoundStore(dir),
      { tradeMusdc: 1, seedRaw: 12_000_000n },
    );

    await restarted.pass(queued.T + 2);
    const after = new RoundStore(dir).get(queued.roundId)!;
    assert.equal(after.status, "open");
    assert.equal(after.seedSignature, "sig-legacy-seed");
    assert.equal(after.seedRaw, undefined, "must not substitute current config for legacy seed");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("processed errors remain pending for void redemption, residual, and winnings claim", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    // 1. Void redemption
    const voidRec = keeper.queueLab(1_800_000_000)!;
    const vr = store.get(voidRec.roundId) as RoundRecord;
    vr.status = "void";
    vr.reason = "close window missed";
    vr.market = PublicKey.default.toBase58();
    vr.voidRecoveryPending = true;
    vr.pendingVoidRedeemSignature = "sig-proc-void-redeem";
    vr.pendingVoidRedeemLastValidBlockHeight = 10;
    store.save(vr);
    ops.setOnchain(vr.marketId, vr.endTs);
    ops.height = 50;
    ops.statuses["sig-proc-void-redeem"] = {
      err: { InstructionError: [0, "Custom"] },
      confirmationStatus: "processed",
    };

    await keeper.pass(vr.endTs + 1, vr.roundId);
    const vrAfter = store.get(vr.roundId)!;
    assert.equal(vrAfter.pendingVoidRedeemSignature, "sig-proc-void-redeem");
    assert.equal(vrAfter.voidRecoveryPending, true);
    assert.equal(vrAfter.reason, "close window missed");
    assert.equal(ops.recoverVoidCalls.length, 0);

    // 2. Residual claim
    const resRec = keeper.queueLab(1_800_000_600)!;
    const rr = store.get(resRec.roundId) as RoundRecord;
    rr.status = "resolved";

    rr.seedSignature ??= "sig-seed";
    rr.winner = "yes";
    rr.market = PublicKey.default.toBase58();
    rr.pendingResidualSignature = "sig-proc-residual";
    rr.pendingResidualLastValidBlockHeight = 10;
    store.save(rr);
    ops.setOnchain(rr.marketId, rr.endTs, true, 1);
    ops.statuses["sig-proc-residual"] = {
      err: { InstructionError: [0, "Custom"] },
      confirmationStatus: "processed",
    };

    await keeper.pass(rr.endTs + 1, rr.roundId);
    const rrAfter = store.get(rr.roundId)!;
    assert.equal(rrAfter.pendingResidualSignature, "sig-proc-residual");
    assert.equal(rrAfter.status, "resolved");
    assert.equal(ops.residualClaims, 0);

    // 3. Winnings claim
    const clmRec = keeper.queueLab(1_800_001_200)!;
    const cr = store.get(clmRec.roundId) as RoundRecord;
    cr.status = "resolved";

    cr.seedSignature ??= "sig-seed";
    cr.winner = "yes";
    cr.market = PublicKey.default.toBase58();
    cr.residualSignature = "sig-res-done";
    cr.residualSlot = 10;
    cr.pendingClaimSignature = "sig-proc-claim";
    cr.pendingClaimLastValidBlockHeight = 10;
    store.save(cr);
    ops.setOnchain(cr.marketId, cr.endTs, true, 1);
    ops.statuses["sig-proc-claim"] = {
      err: { InstructionError: [0, "Custom"] },
      confirmationStatus: "processed",
    };

    await keeper.pass(cr.endTs + 1, cr.roundId);
    const crAfter = store.get(cr.roundId)!;
    assert.equal(crAfter.pendingClaimSignature, "sig-proc-claim");
    assert.equal(crAfter.status, "resolved");
    assert.equal(ops.claims, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("residual slot lag keeps round resolved across restart until RPC catches up", async () => {
  const { dir, store, pyth, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "resolved";

    r.seedSignature ??= "sig-seed";
    r.winner = "yes";
    r.market = PublicKey.default.toBase58();
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs, true, 1);
    ops.slots["sig-residual"] = 500;
    ops.viewSlot = 499;
    ops.claimReturnsZero = true;

    // Pass 1: residual confirms at slot 500, but claim sees lagging RPC slot 499 -> stays resolved.
    const pass1 = await keeper.pass(r.endTs + 1, r.roundId);
    assert.match(
      pass1.failures[roundKey(r.pair, r.roundId)] ?? "",
      /behind required transaction slot 500/,
    );
    const after1 = store.get(r.roundId)!;
    assert.equal(after1.status, "resolved");
    assert.equal(after1.residualSignature, "sig-residual");
    assert.equal(after1.residualSlot, 500);
    assert.equal(ops.residualClaims, 1);

    // Pass 2 after restart: RPC still lags -> must not re-claim residuals or falsely mark claimed.
    const restartedStore = new RoundStore(dir);
    const restarted = new Keeper(
      ops as unknown as MarketOps,
      pyth as unknown as PythDevnetSource,
      restartedStore,
      { tradeMusdc: 1, seedRaw: 10_000_000n },
    );
    const pass2 = await restarted.pass(r.endTs + 2, r.roundId);
    assert.match(
      pass2.failures[roundKey(r.pair, r.roundId)] ?? "",
      /behind required transaction slot 500/,
    );
    assert.equal(restartedStore.get(r.roundId)!.status, "resolved");
    assert.equal(ops.residualClaims, 1, "must not resubmit residual claim");

    // Pass 3: RPC catches up, but zero balances alone are not proof after a
    // position-minting residual. A verified external claim is required.
    ops.viewSlot = 500;
    const unproven = await restarted.pass(r.endTs + 3, r.roundId);
    assert.match(
      unproven.failures[roundKey(r.pair, r.roundId)] ?? "",
      /no verified external claim/,
    );
    assert.equal(restartedStore.get(r.roundId)!.status, "resolved");

    ops.externalClaim = { signature: "sig-external-residual", slot: 500 };
    const pass4 = await restarted.pass(r.endTs + 4, r.roundId);
    assert.equal(pass4.failures[roundKey(r.pair, r.roundId)], undefined);
    const after4 = restartedStore.get(r.roundId)!;
    assert.equal(after4.status, "claimed");
    assert.equal(after4.claimSignature, "sig-external-residual");
    assert.equal(ops.claims, 0);
    assert.deepEqual(ops.claimCalls, [500, 500, 500, 500]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("void recovery enforces withdrawal slot visibility including adopted withdrawals", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "void";
    r.reason = "close window missed";
    r.market = PublicKey.default.toBase58();
    r.voidRecoveryPending = true;
    r.pendingVoidWithdrawSignature = "sig-void-w";
    r.pendingVoidWithdrawLastValidBlockHeight = 100;
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs);
    ops.statuses["sig-void-w"] = { err: null, confirmationStatus: "confirmed", slot: 700 };
    ops.viewSlot = 699;

    // Pass 1: adopts confirmed withdrawal at slot 700, RPC lags -> stays pending, keeps void reason.
    const pass1 = await keeper.pass(r.endTs + 1, r.roundId);
    assert.match(
      pass1.failures[roundKey(r.pair, r.roundId)] ?? "",
      /behind required transaction slot 700/,
    );
    const after1 = store.get(r.roundId)!;
    assert.equal(after1.voidRecoveryPending, true);
    assert.equal(after1.voidWithdrawSignature, "sig-void-w");
    assert.equal(after1.voidWithdrawSlot, 700);
    assert.equal(after1.reason, "close window missed");
    assert.deepEqual(ops.recoverVoidCalls[0], {
      minWithdrawalSlot: 700,
      options: { skipWithdraw: true, skipRedeem: false },
    });

    // Pass 2: RPC catches up to slot 700 -> completes cleanly and clears voidRecoveryError only.
    ops.viewSlot = 700;
    const pass2 = await keeper.pass(r.endTs + 2, r.roundId);
    assert.equal(pass2.failures[roundKey(r.pair, r.roundId)], undefined);
    const after2 = store.get(r.roundId)!;
    assert.equal(after2.voidRecoveryPending, false);
    assert.equal(after2.voidRecoveryError, undefined);
    assert.equal(after2.reason, "close window missed");
    const complete = after2.history
      .filter((entry) => entry.event === "void-recovery-complete")
      .at(-1);
    assert.equal(complete?.detail, "void recovery pair=0 leftover=0");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("void recovery skips duplicate redemption when pendingVoidRedeemSignature confirms", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "void";
    r.reason = "close window missed";
    r.market = PublicKey.default.toBase58();
    r.voidRecoveryPending = true;
    r.voidWithdrawSignature = "sig-void-w";
    r.voidWithdrawSlot = 700;
    r.pendingVoidRedeemSignature = "sig-void-r";
    r.pendingVoidRedeemLastValidBlockHeight = 100;
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs);
    ops.statuses["sig-void-r"] = { err: null, confirmationStatus: "confirmed", slot: 705 };

    const result = await keeper.pass(r.endTs + 1, r.roundId);
    assert.equal(result.failures[roundKey(r.pair, r.roundId)], undefined);
    const after = store.get(r.roundId)!;
    assert.equal(after.voidRecoveryPending, false);
    assert.equal(after.voidRedeemSignature, "sig-void-r");
    assert.deepEqual(ops.recoverVoidCalls[0], {
      minWithdrawalSlot: 700,
      options: { skipWithdraw: true, skipRedeem: true },
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("parseSeedRaw enforces pm-AMM minimum and u64 maximum using exact integers", () => {
  assert.equal(parseSeedRaw("10"), 10_000_000n);
  assert.equal(parseSeedRaw("0.001"), 1_000n);
  assert.equal(parseSeedRaw("18446744073709.551615"), (1n << 64n) - 1n);
  assert.throws(() => parseSeedRaw("18446744073709.551616"), /u64 raw-unit maximum/);
  assert.throws(() => parseSeedRaw("0.000999"), /minimum deposit/);
});

test("manual CLI trade enforces requestId idempotency, rejects cross-request recovery, deduplicates audit retries, and reconciles after endTs", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "open";
    r.market = PublicKey.default.toBase58();
    store.save(r);
    const liveNow = r.T + 10;

    // 1. Confirmation timeout after onSignature persists pending manual intent with requestId.
    ops.tradeError = "TransactionExpiredTimeoutError";
    const first = await executeManualTrade(
      ops as unknown as MarketOps,
      store,
      store.get(r.roundId)!,
      PublicKey.default,
      "yes",
      1,
      "req-1",
      liveNow,
    );
    assert.equal(first.exitCode, 1);
    assert.equal(first.output.signature, "sig-trade-1");
    assert.equal(first.output.intentPersisted, true);
    const after1 = store.get(r.roundId)!;
    assert.equal(after1.tradeSignatures.length, 0, "manual trades stay separate from keeper count");
    assert.equal(after1.manualTrades?.length, 1);
    assert.equal(after1.manualTrades?.[0].requestId, "req-1");
    assert.equal(after1.manualTrades?.[0].status, "pending");

    // 2. Rerun while processed error is observed -> remains pending, refuses retry.
    ops.tradeError = undefined;
    ops.height = 200;
    ops.statuses["sig-trade-1"] = {
      err: { InstructionError: [0, "Custom"] },
      confirmationStatus: "processed",
    };
    const second = await executeManualTrade(
      ops as unknown as MarketOps,
      store,
      store.get(r.roundId)!,
      PublicKey.default,
      "yes",
      1,
      "req-1",
      liveNow,
    );
    assert.equal(second.exitCode, 1);
    assert.equal(ops.trades.length, 0);

    // 3. Different new request (NO 2 / req-2) when prior YES 1 confirmed -> reports recovery separately and does NOT return exit 0.
    ops.statuses["sig-trade-1"] = { err: null, confirmationStatus: "confirmed", slot: 321 };
    const crossReq = await executeManualTrade(
      ops as unknown as MarketOps,
      store,
      store.get(r.roundId)!,
      PublicKey.default,
      "no",
      2,
      "req-2",
      liveNow,
    );
    assert.equal(crossReq.exitCode, 1);
    assert.equal(crossReq.output.executed, false);
    assert.equal(
      ops.trades.length,
      0,
      "must not execute new NO swap or treat YES recovery as NO success",
    );
    assert.equal(store.get(r.roundId)!.manualTrades?.[0].status, "confirmed");

    // 4. Retrying the ORIGINAL request (YES 1 / req-1) after confirmation (e.g. crash before stdout) returns confirmed without resending.
    const sameIdRetry = await executeManualTrade(
      ops as unknown as MarketOps,
      store,
      store.get(r.roundId)!,
      PublicKey.default,
      "yes",
      1,
      "req-1",
      liveNow,
    );
    assert.equal(sameIdRetry.exitCode, 0);
    assert.equal(sameIdRetry.output.recovered, true);
    assert.equal(sameIdRetry.output.signature, "sig-trade-1");
    assert.equal(ops.trades.length, 0);

    // 5. Intentional second swap with a fresh requestId (req-2) succeeds.
    const fourth = await executeManualTrade(
      ops as unknown as MarketOps,
      store,
      store.get(r.roundId)!,
      PublicKey.default,
      "no",
      2,
      "req-2",
      liveNow,
    );
    assert.equal(fourth.exitCode, 0);
    assert.equal(ops.trades.length, 1);
    assert.equal(store.get(r.roundId)!.manualTrades?.[1].signature, "sig-trade-2");

    // 6. Concurrent reconciliation during swap logs manual-trade first -> retry does NOT duplicate history event.
    const competingStore = new RoundStore(dir);
    const conflictOps = {
      ...ops,
      async signatureStatus(sig: string) {
        return ops.signatureStatus(sig);
      },
      async blockHeight() {
        return ops.blockHeight();
      },
      async trade(
        args: { market: PublicKey; side: Side; musdc: number },
        onSignature?: (signature: string, lastValidBlockHeight: number) => void,
      ) {
        const res = await ops.trade(args, onSignature);
        const concurrent = competingStore.load().find((x) => x.roundId === r.roundId)!;
        const intent = concurrent.manualTrades?.find((i) => i.signature === res.signature);
        if (intent) intent.status = "confirmed";
        competingStore.log(concurrent, "manual-trade", "reconciled concurrently", res.signature);
        return res;
      },
    };
    const fifth = await executeManualTrade(
      conflictOps as unknown as MarketOps,
      store,
      store.get(r.roundId)!,
      PublicKey.default,
      "yes",
      1,
      "req-3",
      liveNow,
    );
    assert.equal(fifth.exitCode, 0);
    assert.equal(fifth.output.auditWrite, "retried");
    const after5 = new RoundStore(dir).get(r.roundId)!;
    const sig3Events = after5.history.filter(
      (h) => h.event === "manual-trade" && h.signature === "sig-trade-3",
    );
    assert.equal(
      sig3Events.length,
      1,
      "audit retry must not append a duplicate manual-trade event",
    );

    // 7. Pending intent can still be reconciled AFTER endTs, while new swaps remain blocked.
    ops.tradeError = "TransactionExpiredTimeoutError";
    const timedOut = await executeManualTrade(
      ops as unknown as MarketOps,
      store,
      new RoundStore(dir).get(r.roundId)!,
      PublicKey.default,
      "yes",
      1,
      "req-4",
      liveNow,
    );
    assert.equal(timedOut.exitCode, 1);
    ops.tradeError = undefined;
    ops.statuses["sig-trade-4"] = { err: null, confirmationStatus: "confirmed", slot: 450 };

    const afterEndRecover = await executeManualTrade(
      ops as unknown as MarketOps,
      store,
      new RoundStore(dir).get(r.roundId)!,
      PublicKey.default,
      "yes",
      1,
      "req-4",
      r.endTs + 60,
    );
    assert.equal(afterEndRecover.exitCode, 0);
    assert.equal(afterEndRecover.output.recovered, true);
    assert.equal(afterEndRecover.output.signature, "sig-trade-4");

    const afterEndNew = await executeManualTrade(
      ops as unknown as MarketOps,
      store,
      new RoundStore(dir).get(r.roundId)!,
      PublicKey.default,
      "no",
      1,
      "req-5",
      r.endTs + 60,
    );
    assert.equal(afterEndNew.exitCode, 2);
    assert.equal(afterEndNew.output.executed, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("production round IDs do not collide when round duration changes from 900s", () => {
  const { dir, store, pyth, ops, keeper } = fixture();
  try {
    const r900 = keeper.queueNext(1_800_000_000)!;
    assert.equal(r900.roundId, 2_000_000);

    const keeper901 = new Keeper(
      ops as unknown as MarketOps,
      pyth as unknown as PythDevnetSource,
      store,
      { tradeMusdc: 1, seedRaw: 10_000_000n, roundSecs: 901 },
    );
    const r901 = keeper901.queueNext(1_802_000_000)!;
    assert.ok(r901, "changed duration grid must not collide with historical 900s roundId");
    assert.notEqual(r901.roundId, r900.roundId);
    assert.equal(r901.roundId, 901 * 1_000_000_000 + 2_000_000);
    assert.equal(store.get(2_000_000)?.roundId, 2_000_000, "historical 900s ID preserved");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("void path keeps reconciling a submitted pending swap without delaying void or resubmitting", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "open";
    r.market = PublicKey.default.toBase58();
    r.open = ev("15000000000", r.T);
    r.seedSignature = "sig-seed";
    r.pendingTradeSide = "yes";
    r.pendingTradeSignature = "sig-swap-before-void";
    r.pendingTradeLastValidBlockHeight = 100;
    r.closeWindowSecs = 60;
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs);
    ops.height = 50; // swap still inside validity window

    // Pass 1: missed close window immediately records void, keeps swap reconciliation pending.
    await keeper.pass(r.endTs + 66, r.roundId);
    const after1 = store.get(r.roundId)!;
    assert.equal(after1.status, "void");
    assert.equal(after1.voidRecoveryPending, true);
    assert.equal(after1.pendingTradeSignature, "sig-swap-before-void");
    assert.equal(ops.trades.length, 0);
    assert.equal(ops.recoverVoidCalls.length, 0);

    // Pass 2: swap confirms at slot 600 -> added to tradeSignatures & audit history, void recovery completes.
    ops.statuses["sig-swap-before-void"] = {
      err: null,
      confirmationStatus: "confirmed",
      slot: 600,
    };
    ops.viewSlot = 600;
    const pass2 = await keeper.pass(r.endTs + 70, r.roundId);
    assert.equal(pass2.failures[roundKey(r.pair, r.roundId)], undefined);
    const after2 = store.get(r.roundId)!;
    assert.equal(after2.status, "void");
    assert.equal(after2.voidRecoveryPending, false);
    assert.equal(after2.pendingTradeSignature, undefined);
    assert.deepEqual(after2.tradeSignatures, ["sig-swap-before-void"]);
    assert.equal(ops.trades.length, 0, "void path must never resubmit a swap");
    assert.equal(ops.recoverVoidCalls[0].minWithdrawalSlot, 600);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolve rejects raw price evidence that disagrees with sealed open-price history", async () => {
  const { dir, store, pyth, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    pyth.open = ev("15000000000", queued.T + 1);
    await keeper.pass(queued.T + 1, queued.roundId);

    const r = store.get(queued.roundId)!;
    r.status = "closed";
    r.close = ev("15100000000", queued.endTs + 1);
    // Tamper open priceRaw + decimal without altering the sealed open-price history entry.
    r.open = ev("16000000000", queued.T + 1);
    attestEvidenceForTest(r, "open", ops.payer);
    attestEvidenceForTest(r, "close", ops.payer);
    store.save(r);

    const result = await keeper.pass(queued.endTs + 2, queued.roundId);
    assert.match(
      result.failures[roundKey(queued.pair, queued.roundId)] ?? "",
      /does not match sealed history entry/,
    );
    assert.equal(ops.resolved.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolve rejects non-integer publish timestamps restored from state", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "closed";
    r.market = PublicKey.default.toBase58();
    r.open = ev("15000000000", r.T);
    r.close = ev("15100000000", r.endTs + 1);
    (r.close as unknown as { publishTime: unknown }).publishTime = String(r.endTs + 1);
    attestEvidenceForTest(r, "open", ops.payer);
    attestEvidenceForTest(r, "close", ops.payer);
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs);

    const result = await keeper.pass(r.endTs + 2, r.roundId);
    assert.match(
      result.failures[roundKey(r.pair, r.roundId)] ?? "",
      /publish time is not a safe integer/,
    );
    assert.equal(ops.resolved.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("RPC error serialization preserves nested bigint instruction fields", () => {
  assert.equal(
    stringifyRpcValue({ InstructionError: [1n, { Custom: 6007n }] }),
    '{"InstructionError":[1,{"Custom":6007}]}',
  );
});

test("MarketOps recovers create and seed evidence only from exact program instructions", async () => {
  const payer = testKeypair();
  const market = testKeypair().publicKey;
  const lp = testKeypair().publicKey;
  const program = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
  const keys = [program, payer.publicKey, market, COLLATERAL_MINT, lp];
  const initData = Buffer.concat([
    Buffer.from([35, 35, 189, 193, 155, 48, 170, 203]),
    Buffer.from(new Uint8Array(8)),
    Buffer.from(new Uint8Array(8)),
  ]);
  initData.writeBigUInt64LE(123n, 8);
  initData.writeBigInt64LE(1_800_000_900n, 16);
  const depositData = Buffer.concat([
    Buffer.from([245, 99, 59, 25, 151, 71, 233, 249]),
    Buffer.from(new Uint8Array(8)),
  ]);
  depositData.writeBigUInt64LE(10_000_000n, 8);
  const tx = {
    slot: 777,
    meta: { err: null, loadedAddresses: { writable: [], readonly: [] } },
    transaction: {
      message: {
        staticAccountKeys: keys,
        compiledInstructions: [
          { programIdIndex: 0, accountKeyIndexes: [1, 2, 3], data: initData },
          { programIdIndex: 0, accountKeyIndexes: [1, 2, 3, 0, 0, 4], data: depositData },
        ],
      },
    },
  };
  const fakeConnection = {
    async getSignaturesForAddress() {
      return [{ signature: "sig-create", slot: 777, err: null }];
    },
    async getTransaction() {
      return tx;
    },
  };
  const ops = new MarketOps(payer, fakeConnection as unknown as Connection);
  const originalLp = ops.signing().lpPosition;
  ops.signing().lpPosition = () => toLegacyPublicKey(lp);
  try {
    const evidence = await ops.recoverCreateSeedEvidence(market, 123, 1_800_000_900);
    assert.deepEqual(evidence, { signature: "sig-create", slot: 777, seedRaw: "10000000" });
    assert.equal(await ops.recoverCreateSeedEvidence(market, 124, 1_800_000_900), undefined);
  } finally {
    ops.signing().lpPosition = originalLp;
  }
});

test("MarketOps uses an explicitly paired legacy connection at the SDK boundary", () => {
  const legacyRpc = { marker: "paired-legacy-connection" };
  const fakeConnection = { rpcEndpoint: "https://example.invalid" };
  const ops = new MarketOps(
    testKeypair(),
    fakeConnection as unknown as Connection,
    legacyRpc as unknown as LegacyConnection,
  );
  const hidden = ops as unknown as { legacyConnection(): unknown };
  assert.equal(hidden.legacyConnection(), legacyRpc);
});

test("MarketOps.signatureSlot ignores processed/error statuses and tokenBalanceAt rejects lagging slots", async () => {
  const fakeConnection = {
    async getSignatureStatus(sig: string) {
      if (sig === "processed") {
        return { value: { err: null, confirmationStatus: "processed", slot: 100 } };
      }
      if (sig === "failed") {
        return { value: { err: { Custom: 1 }, confirmationStatus: "confirmed", slot: 101 } };
      }
      if (sig === "ok") {
        return { value: { err: null, confirmationStatus: "confirmed", slot: 102 } };
      }
      return { value: null };
    },
    async getAccountInfoAndContext(_pubkey: PublicKey, config?: unknown) {
      lastConfig = config;
      return { context: { slot: currentSlot }, value: null };
    },
  };
  let lastConfig: unknown;
  let currentSlot = 101;
  const ops = new MarketOps(testKeypair(), fakeConnection as unknown as Connection);

  assert.equal(await ops.signatureSlot("processed"), undefined);
  assert.equal(await ops.signatureSlot("failed"), undefined);
  assert.equal(await ops.signatureSlot("ok"), 102);

  await assert.rejects(
    () => ops.tokenBalanceAt(COLLATERAL_MINT, 102),
    /RPC view slot 101 is behind required transaction slot 102/,
  );
  assert.deepEqual(lastConfig, { commitment: "confirmed", minContextSlot: 102 });

  currentSlot = 102;
  assert.equal(await ops.tokenBalanceAt(COLLATERAL_MINT, 102), 0n);
});

test("slot-floored market reads reject RPC views behind the accrual slot", async () => {
  let currentSlot = 499;
  let lastConfig: unknown;
  const fakeConnection = {
    async getAccountInfoAndContext(_pubkey: PublicKey, config?: unknown) {
      lastConfig = config;
      return { context: { slot: currentSlot }, value: null };
    },
    async getSignatureStatus() {
      return { value: null };
    },
  };
  const ops = new MarketOps(testKeypair(), fakeConnection as unknown as Connection);
  const client = { accounts: { market: { coder: { accounts: { decode: () => null } } } } };
  const hidden = ops as unknown as {
    signing(): unknown;
    fetchMarketAt(client: unknown, market: PublicKey, minSlot?: number): Promise<unknown>;
  };
  await assert.rejects(
    () => hidden.fetchMarketAt(client, PublicKey.default, 500),
    /RPC view slot 499 is behind required transaction slot 500/,
  );
  assert.deepEqual(lastConfig, { commitment: "confirmed", minContextSlot: 500 });
  currentSlot = 500;
  assert.equal(await hidden.fetchMarketAt(client, PublicKey.default, 500), null);
});

test("void recovery errors do not overwrite the terminal settlement reason", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "void";
    r.reason = "close window missed";
    r.market = PublicKey.default.toBase58();
    r.seedSignature = "sig-seed";
    r.voidRecoveryPending = true;
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs);
    ops.recoverVoidError = "rpc withdrawal explosion";

    const result = await keeper.pass(r.endTs + 1, r.roundId);
    const after = store.get(r.roundId)!;
    assert.equal(after.reason, "close window missed");
    assert.equal(after.voidRecoveryError, "rpc withdrawal explosion");
    assert.match(result.failures[roundKey(r.pair, r.roundId)] ?? "", /rpc withdrawal explosion/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("parseCommandArgs handles flags interleaved with positionals and rejects duplicates", () => {
  const parsed = parseCommandArgs(["123", "--request-id", "abc", "yes", "2", "--state", "/tmp/s"]);
  assert.deepEqual(parsed.positionals, ["123", "yes", "2"]);
  assert.equal(parsed.flags.get("--request-id"), "abc");
  assert.equal(parsed.flags.get("--state"), "/tmp/s");

  const equalsForm = parseCommandArgs(["--state=/tmp/s2", "--request-id=abc-eq", "123", "yes"]);
  assert.deepEqual(equalsForm.positionals, ["123", "yes"]);
  assert.equal(equalsForm.flags.get("--state"), "/tmp/s2");
  assert.equal(equalsForm.flags.get("--request-id"), "abc-eq");

  const flagsFirst = parseCommandArgs(["--request-id", "abc", "123", "no"]);
  assert.deepEqual(flagsFirst.positionals, ["123", "no"]);
  assert.equal(flagsFirst.flags.get("--request-id"), "abc");

  assert.throws(
    () => parseCommandArgs(["1", "--request-id", "a", "--request-id", "b"]),
    /duplicate/,
  );
  assert.throws(() => parseCommandArgs(["1", "--request-id"]), /requires an operand/);
  assert.throws(() => parseCommandArgs(["1", "--request-id="]), /requires an operand/);
  assert.throws(() => parseCommandArgs(["1", "--request-id", "--state"]), /requires an operand/);
  assert.throws(() => parseCommandArgs(["1", "--verify-onchain=true"]), /does not take an operand/);
});

test("a requestId bound to a failed swap rejects different parameters and retries the same ones", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "open";
    r.market = PublicKey.default.toBase58();
    r.manualTrades = [
      {
        requestId: "req-f",
        side: "yes",
        musdc: 1,
        signature: "sig-failed",
        lastValidBlockHeight: 100,
        status: "failed",
        createdAt: 1,
      },
    ];
    store.save(r);
    ops.height = 200;

    const mismatch = await executeManualTrade(
      ops as unknown as MarketOps,
      store,
      store.get(r.roundId)!,
      PublicKey.default,
      "no",
      3,
      "req-f",
      r.T + 10,
    );
    assert.equal(mismatch.exitCode, 2);
    assert.equal(mismatch.output.executed, false);
    assert.equal(ops.trades.length, 0);

    const retry = await executeManualTrade(
      ops as unknown as MarketOps,
      store,
      store.get(r.roundId)!,
      PublicKey.default,
      "yes",
      1,
      "req-f",
      r.T + 10,
    );
    assert.equal(retry.exitCode, 0);
    assert.equal(ops.trades.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("manual trade reconciliation retries on store conflicts and still records confirmations", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "open";
    r.market = PublicKey.default.toBase58();
    r.manualTrades = [
      {
        requestId: "req-c",
        side: "yes",
        musdc: 1,
        signature: "sig-conflict",
        lastValidBlockHeight: 100,
        status: "pending",
        createdAt: 1,
      },
    ];
    store.save(r);
    ops.statuses["sig-conflict"] = { err: null, confirmationStatus: "confirmed", slot: 500 };

    const competing = new RoundStore(dir);
    let conflictWritten = false;
    const conflictOps = {
      async signatureStatus(sig: string) {
        if (!conflictWritten) {
          conflictWritten = true;
          const concurrent = competing.get(r.roundId)!;
          concurrent.status = "closed"; // keeper-side write bumps the disk revision
          concurrent.open = ev("15000000000", concurrent.T);
          concurrent.close = ev("15100000000", concurrent.endTs + 1);
          competing.save(concurrent);
        }
        return ops.signatureStatus(sig);
      },
      async blockHeight() {
        return ops.blockHeight();
      },
    };

    const { recoveredConfirmed, pending } = await reconcileManualTrades(
      conflictOps as unknown as MarketOps,
      store,
      store.get(r.roundId)!,
    );
    assert.equal(recoveredConfirmed.length, 1);
    assert.equal(pending.length, 0);
    const after = new RoundStore(dir).get(r.roundId)!;
    assert.equal(after.manualTrades?.[0].status, "confirmed");
    assert.equal(after.manualTrades?.[0].slot, 500);
    assert.equal(after.lastManualTradeSlot, 500);
    assert.equal(after.status, "closed", "full-record retry must not resurrect stale open status");
    assert.equal(after.close?.publishTime, after.endTs + 1, "keeper close evidence must survive");
    const logs = after.history.filter(
      (h) => h.event === "manual-trade" && h.signature === "sig-conflict",
    );
    assert.equal(logs.length, 1, "conflict retry must not duplicate history entries");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("claim balance reads require a slot that includes a late-reconciled swap", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "resolved";

    r.seedSignature ??= "sig-seed";
    r.winner = "yes";
    r.market = PublicKey.default.toBase58();
    r.pendingTradeSide = "yes";
    r.pendingTradeSignature = "sig-late-swap";
    r.pendingTradeLastValidBlockHeight = 100;
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs, true, 1);
    ops.height = 200;
    ops.statuses["sig-late-swap"] = { err: null, confirmationStatus: "confirmed", slot: 600 };
    ops.residualReturnsNone = true;
    ops.claimReturnsZero = true;
    ops.viewSlot = 599;

    const pass1 = await keeper.pass(r.endTs + 1, r.roundId);
    assert.match(
      pass1.failures[roundKey(r.pair, r.roundId)] ?? "",
      /behind required transaction slot 600/,
    );
    assert.equal(store.get(r.roundId)!.status, "resolved");

    ops.viewSlot = 600;
    const pass2 = await keeper.pass(r.endTs + 2, r.roundId);
    assert.match(
      pass2.failures[roundKey(r.pair, r.roundId)] ?? "",
      /no token position after a confirmed swap at slot 600/,
    );
    assert.equal(
      store.get(r.roundId)!.status,
      "resolved",
      "empty post-swap read must not park as claimed",
    );

    ops.claimReturnsZero = false;
    const pass3 = await keeper.pass(r.endTs + 3, r.roundId);
    assert.equal(pass3.failures[roundKey(r.pair, r.roundId)], undefined);
    const after = store.get(r.roundId)!;
    assert.equal(after.status, "claimed");
    assert.deepEqual(after.tradeSignatures, ["sig-late-swap"]);
    assert.equal(after.lastTradeSlot, 600);
    assert.deepEqual(ops.claimCalls, [600, 600, 600]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a verified external claim is adopted only at or after the position floor", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "resolved";

    r.seedSignature ??= "sig-seed";
    r.winner = "yes";
    r.market = PublicKey.default.toBase58();
    r.lastTradeSlot = 600;
    r.tradeSignatures = ["sig-swap"];
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs, true, 1);
    ops.residualReturnsNone = true;
    ops.claimReturnsZero = true;
    ops.viewSlot = 1000;
    ops.externalClaim = { signature: "sig-external-claim", slot: 599 };

    const tooEarly = await keeper.pass(r.endTs + 1, r.roundId);
    assert.match(
      tooEarly.failures[roundKey(r.pair, r.roundId)] ?? "",
      /no verified external claim/,
    );
    assert.equal(store.get(r.roundId)!.status, "resolved");
    assert.equal(store.get(r.roundId)!.claimSignature, undefined);

    ops.externalClaim = { signature: "sig-external-claim", slot: 600 };
    const adopted = await keeper.pass(r.endTs + 2, r.roundId);
    assert.equal(adopted.failures[roundKey(r.pair, r.roundId)], undefined);
    const after = store.get(r.roundId)!;
    assert.equal(after.status, "claimed");
    assert.equal(after.claimSignature, "sig-external-claim");
    assert.match(after.claimNote ?? "", /verified external claim/);
    assert.equal(ops.claims, 0, "must not send a duplicate claim");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a verified external claim can settle residual-only positions", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "resolved";

    r.seedSignature ??= "sig-seed";
    r.winner = "yes";
    r.market = PublicKey.default.toBase58();
    r.residualSignature = "sig-residual-external";
    r.residualSlot = 600;
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs, true, 1);
    ops.residualReturnsNone = true;
    ops.claimReturnsZero = true;
    ops.viewSlot = 1000;
    ops.externalClaim = { signature: "sig-external-residual-claim", slot: 600 };

    const pass = await keeper.pass(r.endTs + 1, r.roundId);
    assert.equal(pass.failures[roundKey(r.pair, r.roundId)], undefined);
    const after = store.get(r.roundId)!;
    assert.equal(after.status, "claimed");
    assert.equal(after.claimSignature, "sig-external-residual-claim");
    assert.equal(ops.claims, 0, "verified external claim must not be duplicated");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a confirmed swap without a visible slot stays pending instead of being adopted", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "open";
    r.market = PublicKey.default.toBase58();
    r.open = ev("15000000000", r.T);
    r.seedSignature = "sig-seed";
    r.pendingTradeSide = "yes";
    r.pendingTradeSignature = "sig-no-slot";
    r.pendingTradeLastValidBlockHeight = 100;
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs);
    ops.statuses["sig-no-slot"] = { err: null, confirmationStatus: "confirmed" };

    const pass = await keeper.pass(r.T + 2, r.roundId);
    assert.match(
      pass.failures[roundKey(r.pair, r.roundId)] ?? "",
      /slot unavailable for confirmed swap/,
    );
    const after = store.get(r.roundId)!;
    assert.equal(after.pendingTradeSignature, "sig-no-slot");
    assert.equal(after.pendingTradeSide, "yes");
    assert.deepEqual(after.tradeSignatures, []);
    assert.equal(ops.trades.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("manual swap slots are included in claim balance floors", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "resolved";

    r.seedSignature ??= "sig-seed";
    r.winner = "yes";
    r.market = PublicKey.default.toBase58();
    r.manualTrades = [
      {
        requestId: "manual-floor",
        side: "yes",
        musdc: 1,
        signature: "sig-manual-floor",
        lastValidBlockHeight: 100,
        status: "confirmed",
        createdAt: 1,
      },
    ];
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs, true, 1);
    ops.residualReturnsNone = true;
    ops.viewSlot = 650;
    ops.slots["sig-manual-floor"] = undefined;

    const pass1 = await keeper.pass(r.endTs + 1, r.roundId);
    assert.match(
      pass1.failures[roundKey(r.pair, r.roundId)] ?? "",
      /slot unavailable for confirmed manual swap/,
    );
    assert.equal(store.get(r.roundId)!.status, "resolved");
    assert.equal(ops.claimCalls.length, 0);

    ops.slots["sig-manual-floor"] = 650;
    const pass2 = await keeper.pass(r.endTs + 2, r.roundId);
    assert.equal(pass2.failures[roundKey(r.pair, r.roundId)], undefined);
    const after = store.get(r.roundId)!;
    assert.equal(after.status, "claimed");
    assert.equal(after.manualTrades?.[0].slot, 650);
    assert.equal(after.lastManualTradeSlot, 650);
    assert.deepEqual(ops.claimCalls, [650]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("keeper reconciles pending manual swaps before using their slot as a claim floor", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "resolved";

    r.seedSignature ??= "sig-seed";
    r.winner = "yes";
    r.market = PublicKey.default.toBase58();
    r.manualTrades = [
      {
        requestId: "manual-pending-floor",
        side: "yes",
        musdc: 1,
        signature: "sig-manual-pending-floor",
        lastValidBlockHeight: 100,
        status: "pending",
        createdAt: 1,
      },
    ];
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs, true, 1);
    ops.height = 200;
    ops.statuses["sig-manual-pending-floor"] = {
      err: null,
      confirmationStatus: "confirmed",
      slot: 650,
    };
    ops.residualReturnsNone = true;
    ops.viewSlot = 650;

    const pass = await keeper.pass(r.endTs + 1, r.roundId);
    assert.equal(pass.failures[roundKey(r.pair, r.roundId)], undefined);
    const after = store.get(r.roundId)!;
    assert.equal(after.status, "claimed");
    assert.equal(after.manualTrades?.[0].status, "confirmed");
    assert.equal(after.manualTrades?.[0].slot, 650);
    assert.equal(after.lastManualTradeSlot, 650);
    assert.deepEqual(ops.claimCalls, [650]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("newly voided rounds are not retried for recovery twice in one pass", async () => {
  const { dir, store, pyth, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "open";
    r.market = PublicKey.default.toBase58();
    r.open = ev("15000000000", r.T);
    r.seedSignature = "sig-seed";
    r.closeWindowSecs = 60;
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs);
    ops.recoverVoidError = "first recovery attempt failed";
    pyth.close = undefined;

    const pass = await keeper.pass(r.endTs + 66, r.roundId);
    assert.match(pass.failures[roundKey(r.pair, r.roundId)] ?? "", /first recovery attempt failed/);
    assert.equal(store.get(r.roundId)!.status, "void");
    assert.equal(
      ops.recoverVoidCalls.length,
      1,
      "the recovery phase must only contain rounds already void before the pass",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("void recovery omits pair amounts when redemption skips balance reads", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "void";
    r.reason = "close window missed";
    r.market = PublicKey.default.toBase58();
    r.voidRecoveryPending = true;
    r.voidWithdrawSignature = "sig-withdraw-done";
    r.voidRedeemSignature = "sig-redeem-done";
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs);

    const pass = await keeper.pass(r.endTs + 1, r.roundId);
    assert.equal(pass.failures[roundKey(r.pair, r.roundId)], undefined);
    const after = store.get(r.roundId)!;
    const complete = after.history
      .filter((entry) => entry.event === "void-recovery-complete")
      .at(-1);
    assert.match(complete?.detail ?? "", /amounts not re-read/);
    assert.doesNotMatch(complete?.detail ?? "", /pair=/);
    assert.deepEqual(ops.recoverVoidCalls[0]?.options, { skipWithdraw: true, skipRedeem: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("lab alignment validation rejects slots that cannot fit the custom namespace", () => {
  assert.throws(() => assertCompatibleLabAlignment(1), /lab id namespace/);
  assert.throws(() => assertCompatibleLabAlignment(4), /lab id namespace/);
  assert.equal(assertCompatibleLabAlignment(5), undefined);
  assert.equal(assertCompatibleLabAlignment(300), undefined);
  assert.throws(() => assertCompatibleLabAlignment(10_000_000_000), /safe integer range/);
});

test("resolution is not signed when oracle write proof cannot be verified", async () => {
  const { dir, store, pyth, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "closed";
    r.market = PublicKey.default.toBase58();
    r.open = ev("15000000000", r.T);
    r.close = ev("15100000000", r.endTs + 1);
    attestEvidenceForTest(r, "open", ops.payer);
    attestEvidenceForTest(r, "close", ops.payer);
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs, false, 0);
    pyth.proofAvailable = false;

    const result = await keeper.pass(r.endTs + 2, r.roundId);
    assert.match(
      result.failures[roundKey(r.pair, r.roundId)] ?? "",
      /oracle write proof is missing or invalid/,
    );
    assert.equal(ops.resolved.length, 0);
    assert.equal(store.get(r.roundId)!.status, "closed");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("oracle proof failures backoff, deduplicate identical errors, and halt after TTL", async () => {
  const { dir, store, pyth, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "closed";
    r.market = PublicKey.default.toBase58();
    r.open = ev("15000000000", r.T);
    r.close = ev("15100000000", r.endTs + 1);
    attestEvidenceForTest(r, "open", ops.payer);
    attestEvidenceForTest(r, "close", ops.payer);
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs, false, 0);
    pyth.proofAvailable = false;

    const first = await keeper.pass(r.endTs + 2, r.roundId);
    assert.match(
      first.failures[roundKey(r.pair, r.roundId)] ?? "",
      /oracle write proof is missing or invalid/,
    );
    let current = store.get(r.roundId)!;
    assert.equal(current.oracleProofAttempts, 1);
    assert.equal(current.oracleProofRetryAfterTs, r.endTs + 2 + 60);

    const quiet = await keeper.pass(r.endTs + 10, r.roundId);
    assert.equal(quiet.failures[roundKey(r.pair, r.roundId)], undefined);
    current = store.get(r.roundId)!;
    assert.equal(current.oracleProofAttempts, 1);
    assert.equal(current.history.filter((h) => h.event === "error").length, 1);

    const second = await keeper.pass(r.endTs + 63, r.roundId);
    assert.match(
      second.failures[roundKey(r.pair, r.roundId)] ?? "",
      /oracle write proof is missing or invalid/,
    );
    current = store.get(r.roundId)!;
    assert.equal(current.oracleProofAttempts, 2);
    assert.equal(current.oracleProofRetryAfterTs, r.endTs + 63 + 120);
    const errors = current.history.filter((h) => h.event === "error");
    assert.equal(errors.length, 1, "identical consecutive errors must be compacted");
    assert.equal(errors[0].count, 2);
    assert.ok(errors[0].lastAt !== undefined);

    const haltNow = r.endTs + ORACLE_PROOF_TTL_SECS;
    const halted = await keeper.pass(haltNow, r.roundId);
    assert.match(
      halted.failures[roundKey(r.pair, r.roundId)] ?? "",
      /oracle write proof is missing or invalid/,
    );
    current = store.get(r.roundId)!;
    assert.equal(current.status, "unresolvable");
    assert.equal(current.oracleProofHaltedTs, haltNow);
    assert.equal(current.oracleProofRetryAfterTs, haltNow + ORACLE_PROOF_TTL_SECS);
    assert.match(current.oracleProofHaltReason ?? "", /manual advance may retry/);
    assert.ok(current.history.some((h) => h.event === "oracle-proof-halted"));
    const historyLength = current.history.length;

    const terminal = await keeper.pass(haltNow + 100, r.roundId);
    assert.equal(terminal.failures[roundKey(r.pair, r.roundId)], undefined);
    assert.equal(store.get(r.roundId)!.status, "unresolvable");
    assert.equal(store.get(r.roundId)!.history.length, historyLength);
    assert.equal(ops.resolved.length, 0);

    // Halt blocks only a new keeper-signed resolution. If the market is later
    // resolved on-chain, the keeper must still adopt that outcome for claims.
    ops.onchain!.resolved = true;
    ops.onchain!.winningSide = 1;
    await keeper.pass(haltNow + 200, r.roundId);
    current = store.get(r.roundId)!;
    assert.equal(current.status, "resolved");
    assert.equal(current.winner, "yes");
    assert.equal(ops.resolved.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("inconclusive oracle proof lookups back off without consuming the terminal halt budget", async () => {
  const { dir, store, pyth, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "closed";
    r.market = PublicKey.default.toBase58();
    r.open = ev("15000000000", r.T);
    r.close = ev("15100000000", r.endTs + 1);
    attestEvidenceForTest(r, "open", ops.payer);
    attestEvidenceForTest(r, "close", ops.payer);
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs, false, 0);
    pyth.proofAvailable = false;
    pyth.proofInconclusive = true;

    const now = r.endTs + ORACLE_PROOF_TTL_SECS + 100;
    const pass = await keeper.pass(now, r.roundId);
    assert.match(pass.failures[roundKey(r.pair, r.roundId)] ?? "", /temporarily inconclusive/);
    const current = store.get(r.roundId)!;
    assert.equal(current.status, "closed");
    assert.equal(current.oracleProofAttempts, undefined);
    assert.equal(current.oracleProofHaltedTs, undefined);
    assert.equal(current.oracleProofRetryAfterTs, now + 30 * 60);
    assert.equal(ops.resolved.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an unresolvable round resolves on a sparse rescue after oracle proof recovery", async () => {
  const { dir, store, pyth, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "closed";
    r.market = PublicKey.default.toBase58();
    r.open = ev("15000000000", r.T);
    r.close = ev("15100000000", r.endTs + 1);
    attestEvidenceForTest(r, "open", ops.payer);
    attestEvidenceForTest(r, "close", ops.payer);
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs, false, 0);
    pyth.proofAvailable = false;

    const haltNow = r.endTs + ORACLE_PROOF_TTL_SECS;
    await keeper.pass(haltNow, r.roundId);
    assert.equal(store.get(r.roundId)!.status, "unresolvable");

    pyth.proofAvailable = true;
    const early = await keeper.pass(haltNow + 100, r.roundId);
    assert.equal(ops.resolved.length, 0);
    assert.equal(early.failures[roundKey(r.pair, r.roundId)], undefined);

    await keeper.pass(haltNow + ORACLE_PROOF_TTL_SECS + 1, r.roundId);
    const current = store.get(r.roundId)!;
    assert.equal(current.status, "resolved");
    assert.equal(current.winner, "yes");
    assert.deepEqual(ops.resolved, ["yes"]);
    assert.equal(current.oracleProofHaltedTs, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed rescue broadcast restores the retryable closed status", async () => {
  const { dir, store, pyth, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "closed";
    r.market = PublicKey.default.toBase58();
    r.open = ev("15000000000", r.T);
    r.close = ev("15100000000", r.endTs + 1);
    attestEvidenceForTest(r, "open", ops.payer);
    attestEvidenceForTest(r, "close", ops.payer);
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs, false, 0);
    pyth.proofAvailable = false;

    const haltNow = r.endTs + ORACLE_PROOF_TTL_SECS;
    await keeper.pass(haltNow, r.roundId);
    assert.equal(store.get(r.roundId)!.status, "unresolvable");

    pyth.proofAvailable = true;
    ops.resolveError = "broadcast unavailable";
    const pass = await keeper.pass(haltNow + ORACLE_PROOF_TTL_SECS + 1, r.roundId);
    assert.match(pass.failures[roundKey(r.pair, r.roundId)] ?? "", /broadcast unavailable/);
    const current = store.get(r.roundId)!;
    assert.equal(current.status, "closed");
    assert.equal(current.pendingResolveSignature, "sig-resolve");
    assert.equal(current.oracleProofHaltedTs, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("keeper loop delay is idle for halted rounds and prompt for actionable rounds", () => {
  const now = 1_800_000_000;
  const base: RoundRecord = {
    roundId: 1,
    kind: "round",
    T: now,
    endTs: now + 900,
    marketId: 1,
    market: "11111111111111111111111111111111",
    name: "round",
    status: "closed",
    tradeSignatures: [],
    createdAt: 0,
    updatedAt: 0,
    history: [],
  };
  assert.equal(keeperLoopDelayMs([], now), 15_000);
  assert.equal(keeperLoopDelayMs([{ ...base, oracleProofHaltedTs: now }], now), 15_000);
  assert.equal(keeperLoopDelayMs([base], now), 3_000);
  assert.equal(
    keeperLoopDelayMs(
      [{ ...base, status: "open", tradeSignatures: ["sig"], endTs: now + 3_600 }],
      now,
    ),
    15_000,
  );
});

test("oracle evidence substitution after capture is rejected by the builder attestation", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "closed";
    r.market = PublicKey.default.toBase58();
    r.open = ev("15000000000", r.T);
    r.close = ev("15100000000", r.endTs + 1);
    attestEvidenceForTest(r, "open", ops.payer);
    attestEvidenceForTest(r, "close", ops.payer);
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs);

    // Even an authentic-looking in-window replacement cannot be selected without the builder key.
    r.close = ev("14900000000", r.endTs + 1);
    store.save(r);
    const result = await keeper.pass(r.endTs + 2, r.roundId);
    assert.match(
      result.failures[roundKey(r.pair, r.roundId)] ?? "",
      /close evidence attestation is missing or invalid/,
    );
    assert.equal(ops.resolved.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("settlement evidence must match legacy sealed history and duplicates are rejected", async () => {
  const { dir, store, ops, keeper } = fixture();
  try {
    const queued = keeper.queueLab(1_800_000_000)!;
    const r = store.get(queued.roundId) as RoundRecord;
    r.status = "closed";
    r.market = PublicKey.default.toBase58();
    r.open = ev("15000000000", r.T);
    r.close = ev("15100000000", r.endTs + 1);
    attestEvidenceForTest(r, "open", ops.payer);
    attestEvidenceForTest(r, "close", ops.payer);
    store.save(r);
    ops.setOnchain(r.marketId, r.endTs);

    // Legacy sealed entry whose decimal disagrees with the evidence.
    store.log(store.get(r.roundId)!, "open-price", `160.00000000 @ ${r.T}`);
    const legacy = await keeper.pass(r.endTs + 2, r.roundId);
    assert.match(
      legacy.failures[roundKey(r.pair, r.roundId)] ?? "",
      /does not match sealed history entry/,
    );
    assert.equal(ops.resolved.length, 0);

    // A second open-price entry is tamper evidence by itself.
    const fresh = store.get(r.roundId)!;
    fresh.status = "closed";
    store.log(
      fresh,
      "open-price",
      `150.00000000 @ ${r.T} raw=15000000000 expo=-8 sha256=${"0".repeat(64)}`,
    );
    const dup = await keeper.pass(r.endTs + 3, r.roundId);
    assert.match(
      dup.failures[roundKey(r.pair, r.roundId)] ?? "",
      /duplicate open-price history entries/,
    );
    assert.equal(ops.resolved.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("rotated Pyth defaults preserve settlement of open and closed rounds captured on prior BTC/XAU accounts", async () => {
  const { dir, store, ops } = fixture();
  try {
    const btcAsset = assetForPair("BTC/USD");
    const xauAsset = assetForPair("XAU/USD");
    const legacyBtcAcc = btcAsset.legacyPythAccounts![0].toBase58();
    const legacyXauAcc = xauAsset.legacyPythAccounts![0].toBase58();
    const verifiedAccounts: string[] = [];

    const makeProofSource = (
      account: string,
      feedId: string,
      closeRaw: string,
      closeTs: number,
    ) => ({
      forAccount(next: PublicKey) {
        return makeProofSource(next.toBase58(), feedId, closeRaw, closeTs);
      },
      async read() {
        return { publishTime: closeTs };
      },
      async captureClose(): Promise<PriceEvidence> {
        return {
          ...ev(closeRaw, closeTs),
          feedId,
          account,
        };
      },
      async verifyEvidenceWriteDetailed(evidence: PriceEvidence) {
        verifiedAccounts.push(`${evidence.account}==${account}`);
        if (evidence.account !== account) return { state: "missing" as const };
        return { state: "verified" as const, signature: "sig-write", slot: evidence.postedSlot! };
      },
    });

    const openBoundary = 1_800_000_000;
    const btcCloseSource = makeProofSource(
      btcAsset.pythAccount.toBase58(),
      btcAsset.feedId,
      "4750000000000",
      openBoundary + 902,
    );
    const xauCloseSource = makeProofSource(
      xauAsset.pythAccount.toBase58(),
      xauAsset.feedId,
      "379000000000",
      openBoundary + 902,
    );

    // 1. Open BTC/USD round captured on prior account (3YS63W2...) closing on new account (4cSM2e...).
    const btcKeeper = new Keeper(
      ops as unknown as MarketOps,
      new FakePyth() as unknown as PythDevnetSource,
      store,
      {
        pairs: [btcAsset],
        pythByPair: { "BTC/USD": btcCloseSource as unknown as PythDevnetSource },
      },
    );
    const btcQueued = btcKeeper.queueNext(openBoundary - 60, "BTC/USD")!;
    const btcOpen: PriceEvidence = {
      ...ev("4700000000000", btcQueued.T),
      feedId: btcAsset.feedId,
      account: legacyBtcAcc,
    };
    const btcOpenRecord: RoundRecord = {
      ...btcQueued,
      status: "open",
      market: PublicKey.default.toBase58(),
      open: btcOpen,
      seedSignature: "sig-seed",
    };
    attestEvidenceForTest(btcOpenRecord, "open", ops.payer);
    store.save(btcOpenRecord);

    ops.setOnchain(marketIdFor(btcAsset.pairSlot, btcQueued.roundId), btcQueued.endTs);
    const closePass = await btcKeeper.pass(btcQueued.endTs + 5, btcQueued.roundId);
    assert.equal(closePass.failures[roundKey("BTC/USD", btcQueued.roundId)], undefined);
    assert.equal(store.getByPair("BTC/USD", btcQueued.roundId)?.status, "closed");

    const resolvePass = await btcKeeper.pass(btcQueued.endTs + 10, btcQueued.roundId);
    assert.equal(resolvePass.failures[roundKey("BTC/USD", btcQueued.roundId)], undefined);
    assert.equal(store.getByPair("BTC/USD", btcQueued.roundId)?.status, "resolved");

    const claimPass = await btcKeeper.pass(btcQueued.endTs + 15, btcQueued.roundId);
    assert.equal(claimPass.failures[roundKey("BTC/USD", btcQueued.roundId)], undefined);
    assert.equal(store.getByPair("BTC/USD", btcQueued.roundId)?.status, "claimed");

    // 2. Closed XAU/USD round with both open and close snapshots on prior account (5eDvQZX...).
    const { dir: dir2, store: store2, ops: ops2 } = fixture();
    try {
      const xauKeeper = new Keeper(
        ops2 as unknown as MarketOps,
        new FakePyth() as unknown as PythDevnetSource,
        store2,
        {
          pairs: [xauAsset],
          pythByPair: { "XAU/USD": xauCloseSource as unknown as PythDevnetSource },
        },
      );
      const xauQueued = xauKeeper.queueNext(openBoundary - 60, "XAU/USD")!;
      const xauClosedRecord: RoundRecord = {
        ...xauQueued,
        status: "closed",
        market: PublicKey.default.toBase58(),
        open: {
          ...ev("378000000000", xauQueued.T),
          feedId: xauAsset.feedId,
          account: legacyXauAcc,
        },
        close: {
          ...ev("379000000000", xauQueued.endTs + 1),
          feedId: xauAsset.feedId,
          account: legacyXauAcc,
        },
        seedSignature: "sig-seed-xau",
      };
      attestEvidenceForTest(xauClosedRecord, "open", ops2.payer);
      attestEvidenceForTest(xauClosedRecord, "close", ops2.payer);
      store2.save(xauClosedRecord);

      ops2.setOnchain(marketIdFor(xauAsset.pairSlot, xauQueued.roundId), xauQueued.endTs);
      const xauResolvePass = await xauKeeper.pass(xauQueued.endTs + 5, xauQueued.roundId);
      assert.equal(xauResolvePass.failures[roundKey("XAU/USD", xauQueued.roundId)], undefined);
      assert.equal(store2.getByPair("XAU/USD", xauQueued.roundId)?.status, "resolved");

      const xauClaimPass = await xauKeeper.pass(xauQueued.endTs + 10, xauQueued.roundId);
      assert.equal(xauClaimPass.failures[roundKey("XAU/USD", xauQueued.roundId)], undefined);
      assert.equal(store2.getByPair("XAU/USD", xauQueued.roundId)?.status, "claimed");
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }

    assert.ok(verifiedAccounts.includes(`${legacyBtcAcc}==${legacyBtcAcc}`));
    assert.ok(
      verifiedAccounts.includes(
        `${btcAsset.pythAccount.toBase58()}==${btcAsset.pythAccount.toBase58()}`,
      ),
    );
    assert.ok(verifiedAccounts.includes(`${legacyXauAcc}==${legacyXauAcc}`));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("validateSettlementEvidence still rejects unapproved Pyth accounts after rotation", async () => {
  const { dir, store, ops } = fixture();
  try {
    const btcAsset = assetForPair("BTC/USD");
    const keeper = new Keeper(
      ops as unknown as MarketOps,
      new FakePyth() as unknown as PythDevnetSource,
      store,
      {
        pairs: [btcAsset],
        pythByPair: { "BTC/USD": new FakePyth() as unknown as PythDevnetSource },
      },
    );
    const queued = keeper.queueNext(1_800_000_000 - 60, "BTC/USD")!;
    const rogue: RoundRecord = {
      ...queued,
      status: "closed",
      market: PublicKey.default.toBase58(),
      open: {
        ...ev("4700000000000", queued.T),
        feedId: btcAsset.feedId,
        account: "11111111111111111111111111111111",
      },
      close: {
        ...ev("4750000000000", queued.endTs + 1),
        feedId: btcAsset.feedId,
        account: btcAsset.pythAccount.toBase58(),
      },
    };
    attestEvidenceForTest(rogue, "open", ops.payer);
    attestEvidenceForTest(rogue, "close", ops.payer);
    store.save(rogue);
    ops.setOnchain(rogue.marketId, rogue.endTs);
    const pass = await keeper.pass(rogue.endTs + 5, rogue.roundId);
    assert.match(
      pass.failures[roundKey("BTC/USD", rogue.roundId)] ?? "",
      /open evidence account mismatch/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
