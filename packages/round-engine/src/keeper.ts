/**
 * ODDSAY keeper — the round engine's state machine.
 *
 * One pass does, in order:
 *   1. OPEN    — in the 15s window after a round boundary, create the market
 *                (marketId = roundId) and seed it, if the Pyth open print
 *                arrived inside the tolerance window;
 *   2. TRADE   — once per round, swap a small mUSDC amount (builder-as-trader
 *                proof-of-life; production uses the YES leg, lab rounds both legs);
 *   3. CLOSE   — at endTs, capture the first Pyth publish at/after endTs;
 *   4. RESOLVE — with open+close on file, resolve to the deterministic winner;
 *   5. CLAIM   — mint LP residuals, burn the wallet's token position, then park.
 *
 * Every step is idempotent: state is persisted after each observed change,
 * and on restart open/resolve/claim re-read on-chain state before sending a
 * transaction, so a crash between send and save cannot double-resolve or
 * double-claim.
 */
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  PriceEvidence,
  RoundRecord,
  labRoundIdFor,
  priceDecimal,
  productionRoundIdFor,
  roundName,
  Side,
  winnerFrom,
  pairOf,
  roundKey,
} from "./rounds";
import { signEvidence, verifyEvidenceAttestation } from "./evidence-attestation";
import {
  ORACLE_PROOF_MAX_ATTEMPTS,
  ORACLE_PROOF_TTL_SECS,
  oracleProofRetryDelaySecs,
} from "./oracle-retry";
import { RoundStore } from "./store";
import { PythDevnetSource, normalizeFeedId } from "./pyth";
import { MarketOps, classifyTrackedTransactionStatus, decodeWinningSide } from "./market";
import {
  CLOSE_WINDOW_SECS,
  AssetFeed,
  COLLATERAL_MINT,
  LAB_ALIGN_SECS,
  LAB_ROUND_SECS,
  OPEN_SKEW_SECS,
  OPEN_TOLERANCE_SECS,
  PM_AMM_MIN_DURATION_SECS,
  ROUND_SECS,
  SEED_RAW,
  TRADE_MUSDC,
  assetForPair,
  enabledPairs,
  isApprovedPythAccount,
  feedStaleSecs,
  marketIdFor,
  nextBoundary,
  sleep,
} from "./config";
import { stringifyRpcValue } from "./web3-v3";

function sameKey(a: { toBase58(): string } | undefined, b: { toBase58(): string }): boolean {
  return a?.toBase58() === b.toBase58();
}

class PendingManualTradeError extends Error {}

class OracleWriteProofError extends Error {
  constructor(
    message: string,
    readonly transient = false,
  ) {
    super(message);
  }
}

function oracleProofBackoffActive(rec: RoundRecord, now: number): boolean {
  if (rec.oracleProofRetryAfterTs !== undefined && now < rec.oracleProofRetryAfterTs) return true;
  // A halted round is not hot-looped, but may receive one very sparse rescue
  // probe when its long retryAfterTs has elapsed. This lets shared RPC outages
  // recover without reintroducing per-second verification work.
  return rec.oracleProofHaltedTs !== undefined && rec.oracleProofRetryAfterTs === undefined;
}

function roundNeedsPromptWork(rec: RoundRecord, now: number, tradeMusdc: number): boolean {
  if (rec.status === "claimed") return false;
  if (
    (rec.status === "closed" || rec.status === "unresolvable") &&
    oracleProofBackoffActive(rec, now)
  ) {
    return false;
  }
  if (rec.status === "void") return Boolean(rec.voidRecoveryPending || rec.pendingTradeSide);
  if (rec.status === "pending") return now >= rec.T - 120;
  if (rec.status === "open") {
    if (now >= rec.endTs - 120) return true;
    const legs = rec.kind === "lab" ? 2 : 1;
    return tradeMusdc > 0 && rec.tradeSignatures.length < legs;
  }
  return rec.status === "closed" || rec.status === "unresolvable" || rec.status === "resolved";
}

/** Healthy keeper cadence: 3s while actionable work exists, 15s when idle. */
export function keeperLoopDelayMs(
  records: RoundRecord[],
  now: number,
  tradeMusdc = TRADE_MUSDC,
): number {
  return records.some((rec) => roundNeedsPromptWork(rec, now, tradeMusdc)) ? 3_000 : 15_000;
}

export interface KeeperOptions {
  /** Also maintain lab rounds on the 5-minute grid (marketId = labId + offset). */
  lab?: boolean;
  /** Trade leg size in mUSDC (0 disables the trade step). */
  tradeMusdc?: number;
  /** Seed liquidity override used by tests/fixtures. */
  seedRaw?: bigint;
  /** Production round duration override (seconds), defaults to ROUND_SECS. */
  roundSecs?: number;
  /** Open evidence tolerance override (seconds), defaults to OPEN_TOLERANCE_SECS. */
  openToleranceSecs?: number;
  /** Open evidence skew override (seconds), defaults to OPEN_SKEW_SECS. */
  openSkewSecs?: number;
  /** Hard cap on passes (tests). */
  maxPasses?: number;
  /** Enabled oracle pairs (default: validated ODDSAY_ENABLED_PAIRS). */
  pairs?: AssetFeed[];
  /** Per-pair pyth sources; SOL/USD falls back to the constructor source. */
  pythByPair?: Record<string, PythDevnetSource>;
}

export interface PassResult {
  touched: string[];
  failures: Record<string, string>;
  /** Rounds whose local object was stale; they are reloaded on the next pass. */
  conflicts: string[];
}

function maxSlot(...values: (number | undefined)[]): number | undefined {
  const present = values.filter((value): value is number => value !== undefined);
  return present.length ? Math.max(...present) : undefined;
}

/** Highest confirmed manual swap slot visible to settlement/recovery balance reads. */
function confirmedManualTradeSlot(rec: RoundRecord): number | undefined {
  return maxSlot(
    rec.lastManualTradeSlot,
    ...(rec.manualTrades ?? [])
      .filter((intent) => intent.status === "confirmed")
      .map((intent) => intent.slot),
  );
}

export class Keeper {
  private pyth: PythDevnetSource;
  private ops: MarketOps;
  private store: RoundStore;
  private opts: KeeperOptions;
  /** Per-instance guard against overlapping work on the same round. */
  private inFlightRounds = new Set<string>();
  /** Close capture has its own narrow lane so a slow swap cannot hide the boundary print. */
  private inFlightCloseRounds = new Set<string>();
  /** Validated enabled pairs for this keeper instance. */
  private assets: AssetFeed[];
  running = false;

  constructor(ops: MarketOps, pyth: PythDevnetSource, store: RoundStore, opts: KeeperOptions = {}) {
    this.ops = ops;
    this.pyth = pyth;
    this.store = store;
    this.opts = opts;
    this.assets = opts.pairs ?? enabledPairs((msg) => console.warn(`[keeper] ${msg}`));
    this.store.assertSigningWallet(this.ops.payerPubkey.toBase58());
  }

  /** Oracle source for a record's pair; SOL/USD uses the constructor default. */
  private pythFor(rec: RoundRecord): PythDevnetSource {
    const pair = pairOf(rec);
    if (pair === "SOL/USD") return this.pyth;
    const src = this.opts.pythByPair?.[pair];
    if (!src) throw new Error(`no pyth source configured for pair ${pair}`);
    return src;
  }

  /** Composite identity for in-flight guards and logs. */
  private keyOf(rec: RoundRecord): string {
    return roundKey(rec.pair, rec.roundId);
  }

  /** One maintenance pass over all rounds. */
  async pass(now?: number, roundId?: number): Promise<PassResult> {
    const result: PassResult = { touched: [], failures: {}, conflicts: [] };
    const records = this.store.load();
    const frozenNow = now !== undefined;
    const passStartNow = now ?? Math.floor(Date.now() / 1000);

    const candidates = records.filter(
      (rec) => (roundId === undefined || rec.roundId === roundId) && rec.status !== "claimed",
    );
    const processOne = async (rec: RoundRecord): Promise<void> => {
      const decisionNow = frozenNow ? passStartNow : Math.floor(Date.now() / 1000);
      const readNow = frozenNow ? () => decisionNow : () => Math.floor(Date.now() / 1000);
      // The production loop can dispatch overlapping passes so one slow round
      // does not delay another round's close evidence window. Never let those
      // overlaps run two general mutation paths for the same round. The close
      // lane is the one narrow exception: it is read-mostly, persists through
      // an atomic latest-record update, and must not wait behind that round's
      // own slow swap or confirmation.
      if (this.inFlightRounds.has(this.keyOf(rec))) {
        if (rec.status === "open" && !rec.close && decisionNow >= rec.endTs) {
          try {
            if (await this.runCloseLane(rec, decisionNow)) result.touched.push(rec.name);
          } catch (err) {
            this.recordPassFailure(
              rec,
              err,
              result,
              frozenNow ? decisionNow : Math.floor(Date.now() / 1000),
            );
          }
        }
        return;
      }
      this.inFlightRounds.add(this.keyOf(rec));
      try {
        let acted = false;
        if (rec.status === "void") {
          // Void is terminal for settlement, not necessarily for collateral recovery
          // or reconciling a swap submitted before expiry.
          if (rec.voidRecoveryPending || rec.pendingTradeSide) {
            acted = await this.retryVoidRecovery(rec);
          }
        } else {
          acted = await this.advance(rec, decisionNow, readNow);
        }
        if (acted) {
          if (
            (rec.status as RoundRecord["status"]) !== "void" &&
            rec.reason &&
            !rec.reason.includes("differs from evidence winner") &&
            !rec.reason.includes("not treated as verified settlement")
          ) {
            rec.reason = undefined;
            this.store.save(rec);
          }
          result.touched.push(rec.name);
        }
      } catch (err) {
        this.recordPassFailure(
          rec,
          err,
          result,
          frozenNow ? decisionNow : Math.floor(Date.now() / 1000),
        );
      } finally {
        this.inFlightRounds.delete(this.keyOf(rec));
      }
    };

    // Settlement records are independent markets. Run them concurrently so a
    // slow claim/trade/open for one round can never starve another round's
    // time-critical close capture. Store writes remain serialized by RoundStore.
    // Partition before processing: a round newly voided by processOne must not be
    // selected for a second recovery attempt later in this same pass.
    // Identity is the pair-composite key, not the bare roundId: ETH/USD voids
    // exist at nearly every roundId, and keying by roundId alone serialised
    // every healthy pair at that boundary behind the void lane.
    const alreadyVoid = new Set(
      candidates.filter((rec) => rec.status === "void").map((rec) => this.keyOf(rec)),
    );
    const settlementPending = candidates.filter((rec) => !alreadyVoid.has(this.keyOf(rec)));
    await Promise.all(settlementPending.map((rec) => processOne(rec)));
    for (const rec of candidates.filter((rec) => alreadyVoid.has(this.keyOf(rec)))) {
      await processOne(rec);
    }
    return result;
  }

  private recordPassFailure(
    rec: RoundRecord,
    err: unknown,
    result: PassResult,
    now = Math.floor(Date.now() / 1000),
  ): void {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[keeper] error on ${this.keyOf(rec)}: ${msg}`);
    if (msg.includes("round store conflict")) {
      // Drop the stale object. The next pass reloads the newer round instead of
      // compounding the conflict by writing an error through the old revision.
      result.conflicts.push(this.keyOf(rec));
      return;
    }
    result.failures[this.keyOf(rec)] = msg;
    try {
      if (err instanceof OracleWriteProofError) {
        this.noteOracleProofFailure(rec, msg, now, err.transient);
      } else {
        if ((rec.status as RoundRecord["status"]) === "void") rec.voidRecoveryError = msg;
        else rec.reason = msg;
        this.store.log(rec, "error", msg);
      }
    } catch (saveErr) {
      const saveMsg = saveErr instanceof Error ? saveErr.message : String(saveErr);
      if (saveMsg.includes("round store conflict")) result.conflicts.push(this.keyOf(rec));
      else throw saveErr;
    }
  }

  private noteOracleProofFailure(
    rec: RoundRecord,
    msg: string,
    now: number,
    transient = false,
  ): void {
    if (transient) {
      rec.oracleProofRetryAfterTs =
        now + (rec.oracleProofHaltedTs !== undefined ? ORACLE_PROOF_TTL_SECS : 30 * 60);
      rec.reason = msg;
      this.store.log(rec, "error", msg);
      return;
    }
    const attempts = (rec.oracleProofAttempts ?? 0) + 1;
    rec.oracleProofAttempts = attempts;
    const exhausted =
      attempts >= ORACLE_PROOF_MAX_ATTEMPTS || now - rec.endTs >= ORACLE_PROOF_TTL_SECS;
    if (exhausted) {
      rec.oracleProofRetryAfterTs = now + ORACLE_PROOF_TTL_SECS;
      rec.oracleProofHaltedTs = now;
      rec.status = "unresolvable";
      rec.oracleProofHaltReason =
        `automatic oracle proof retries halted after ${attempts} attempts or expiry ` +
        `of the ${ORACLE_PROOF_TTL_SECS}s retry TTL; manual advance may retry`;
      rec.reason = rec.oracleProofHaltReason;
      this.store.log(rec, "oracle-proof-halted", `${msg}; ${rec.oracleProofHaltReason}`);
      return;
    }
    const delaySecs = oracleProofRetryDelaySecs(attempts);
    rec.oracleProofRetryAfterTs = now + delaySecs;
    rec.reason = msg;
    this.store.log(rec, "error", msg);
  }

  /**
   * Reconcile exact manual swap identities before balance reads depend on them.
   * This never submits a replacement; pending signatures that may still be live
   * fail closed and are retried on a later pass.
   */
  private async prepareManualTradesForSettlement(rec: RoundRecord): Promise<void> {
    for (const intent of rec.manualTrades ?? []) {
      if (intent.status !== "pending") continue;
      const tx = await this.classifyTrackedTransaction(
        intent.signature,
        intent.lastValidBlockHeight,
      );
      if (tx.state === "pending") {
        throw new PendingManualTradeError(
          `manual swap ${intent.signature} is still inside its validity/confirmation window; retrying before balance-dependent settlement`,
        );
      }
      if (tx.state === "confirmed") {
        if (tx.slot === undefined) {
          throw new Error(
            `slot unavailable for confirmed manual swap ${intent.signature}; retrying before balance-dependent settlement`,
          );
        }
        intent.status = "confirmed";
        intent.slot = tx.slot;
        rec.lastManualTradeSlot = Math.max(rec.lastManualTradeSlot ?? 0, tx.slot);
        this.store.log(
          rec,
          "manual-trade",
          `${intent.side} recovered before settlement`,
          intent.signature,
        );
      } else if (tx.state === "failed") {
        intent.status = "failed";
        this.store.log(rec, "manual-trade-failed", stringifyRpcValue(tx.err), intent.signature);
      } else {
        intent.status = "expired";
        this.store.log(
          rec,
          "manual-trade-expired",
          "signature was still unconfirmed after expiry",
          intent.signature,
        );
      }
    }

    let changed = false;
    for (const intent of rec.manualTrades ?? []) {
      if (intent.status !== "confirmed") continue;
      if (intent.slot === undefined) {
        const slot = await this.ops.signatureSlot(intent.signature);
        if (slot === undefined) {
          throw new Error(
            `slot unavailable for confirmed manual swap ${intent.signature}; retrying before balance-dependent settlement`,
          );
        }
        intent.slot = slot;
        changed = true;
      }
      const floor = Math.max(rec.lastManualTradeSlot ?? 0, intent.slot);
      if (rec.lastManualTradeSlot !== floor) {
        rec.lastManualTradeSlot = floor;
        changed = true;
      }
    }
    if (changed) this.store.save(rec);
  }

  /** Advance a single round one step; true when it acted. */
  private async advance(
    rec: RoundRecord,
    now: number,
    readNow: () => number = () => now,
  ): Promise<boolean> {
    switch (rec.status) {
      case "pending":
        return this.stepOpen(rec, now, readNow);
      case "open":
        if (now >= rec.endTs) return this.runCloseLane(rec, now);
        if (
          rec.tradeSignatures.length < (rec.kind === "lab" ? 2 : 1) &&
          (this.opts.tradeMusdc ?? TRADE_MUSDC) > 0
        ) {
          return this.stepTrade(rec, now);
        }
        return false;
      case "closed":
      case "unresolvable":
        return this.stepResolve(rec, now);
      case "resolved":
        return this.stepClaim(rec);
      default:
        return false;
    }
  }

  private openSkewFor(rec: RoundRecord): number {
    return rec.openSkewSecs ?? this.opts.openSkewSecs ?? OPEN_SKEW_SECS;
  }

  private openToleranceFor(rec: RoundRecord): number {
    return rec.openToleranceSecs ?? this.opts.openToleranceSecs ?? OPEN_TOLERANCE_SECS;
  }

  private evidenceSigner(): Keypair {
    const payer = (this.ops as unknown as { payer?: Keypair }).payer;
    if (!payer) throw new Error("signing keypair unavailable for evidence attestation");
    return payer;
  }

  private attestEvidence(rec: RoundRecord, label: "open" | "close", evidence: PriceEvidence): void {
    evidence.evidenceAttestation = signEvidence(rec, label, evidence, this.evidenceSigner());
  }

  /** Create + seed the market for a round whose boundary just passed. */
  private async stepOpen(
    rec: RoundRecord,
    now: number,
    readNow: () => number = () => now,
  ): Promise<boolean> {
    const boundary = rec.T;
    if (now < boundary) return false; // not open yet
    // Recover a market whose create transaction landed before a crash, even if
    // the restart happens after the creation window. Only an uncreated round
    // may be voided for a missed open.
    // Do not convert an RPC failure into "missing": that could void a funded
    // market. A genuinely absent account returns null/undefined; errors retry.
    if (rec.pendingSeedSignature) {
      const signature = rec.pendingSeedSignature;
      const pendingSeedRaw = rec.pendingSeedRaw;
      const tx = await this.classifyTrackedTransaction(
        signature,
        rec.pendingSeedLastValidBlockHeight ?? 0,
      );
      if (tx.state === "pending") return false;
      rec.pendingSeedSignature = undefined;
      rec.pendingSeedLastValidBlockHeight = undefined;
      rec.pendingSeedRaw = undefined;
      if (tx.state === "confirmed") {
        rec.seedSignature = signature;
        if (tx.slot !== undefined) rec.seedSlot = tx.slot;
        if (pendingSeedRaw !== undefined) rec.seedRaw = pendingSeedRaw;
        this.store.log(rec, "create-confirmed", "recovered confirmed market creation", signature);
      } else {
        this.store.log(rec, "create-not-landed", `market creation ${tx.state}`, signature);
      }
    }
    const existingMarket = await this.ops.fetchMarket(this.ops.marketPda(rec.marketId));
    if (!existingMarket && rec.seedSignature) {
      // A consensus-confirmed create cannot be safely retried or voided merely
      // because this RPC view has not exposed the account yet.
      return false;
    }
    const openToleranceSecs = this.openToleranceFor(rec);
    const openSkewSecs = this.openSkewFor(rec);
    let decisionNow = readNow();
    if (!existingMarket && decisionNow > boundary + 120) {
      return this.publishVoid(rec, `open window missed (now ${decisionNow} > boundary+120)`);
    }
    if (!rec.open) {
      rec.open =
        (await this.captureOpenForPair(rec, boundary, openToleranceSecs, openSkewSecs)) ??
        undefined;
      if (rec.status === "void") return true; // staleness gate voided before market creation
      decisionNow = readNow();
      if (!rec.open) {
        // Boundary just passed and the print has not landed yet — retry the
        // SAME boundary on the next pass. Never substitute a later price.
        if (rec.endTs - decisionNow < PM_AMM_MIN_DURATION_SECS + 5) {
          rec.status = "void";
          rec.reason = `too late to create a market (${rec.endTs - decisionNow}s left)`;
          this.store.log(rec, "void", rec.reason);
          return true;
        }
        if (decisionNow > boundary + openToleranceSecs + 15) {
          rec.status = "void";
          rec.reason = "no pyth publish within open tolerance";
          this.store.log(rec, "void", rec.reason);
          return true;
        }
        return false;
      }
      this.attestEvidence(rec, "open", rec.open);
      this.store.log(
        rec,
        "open-price",
        `${rec.open.priceDecimal} @ ${rec.open.publishTime} raw=${rec.open.priceRaw} expo=${rec.open.expo} sha256=${rec.open.accountSha256}`,
      );
    }
    const market = this.ops.marketPda(rec.marketId);
    if (existingMarket) {
      this.validateOnchainMarket(rec, existingMarket);
      let seedEvidenceNote = "seed evidence already present";
      if (!rec.seedSignature) {
        const recovered = await this.ops.recoverCreateSeedEvidence(market, rec.marketId, rec.endTs);
        if (!recovered) {
          throw new Error(
            "verified create+seed evidence unavailable for existing market; retrying adoption",
          );
        }
        rec.seedSignature = recovered.signature;
        rec.seedSlot = recovered.slot;
        rec.seedRaw = recovered.seedRaw;
        seedEvidenceNote = `recovered create+seed evidence slot=${recovered.slot}`;
      } else if (!Number.isSafeInteger(rec.seedSlot)) {
        const slot = await this.ops.signatureSlot(rec.seedSignature);
        if (slot !== undefined) {
          rec.seedSlot = slot;
          seedEvidenceNote = `recovered seed slot=${slot}`;
        }
      }
      rec.market = market.toBase58();
      rec.status = "open";
      this.store.log(rec, "market-exists", `recovered after crash; ${seedEvidenceNote}`);
      return true;
    }
    // Capture can itself consume most of the remaining lifetime. Re-check at the
    // last point before signing; existing-market recovery above is exempt.
    decisionNow = readNow();
    if (decisionNow > boundary + 120) {
      return this.publishVoid(rec, `open window missed (now ${decisionNow} > boundary+120)`);
    }
    if (rec.endTs - decisionNow < PM_AMM_MIN_DURATION_SECS + 5) {
      rec.status = "void";
      rec.reason = `too late to create a market (${rec.endTs - decisionNow}s left)`;
      this.store.log(rec, "void", rec.reason);
      return true;
    }
    const seedRaw = this.opts.seedRaw ?? SEED_RAW;
    // Publish the derived address before submission so an overlapping void/recovery
    // pass can find the market if this process dies while creation is uncertain.
    rec.market = market.toBase58();
    this.store.save(rec);
    const { signature } = await this.ops.createRound(
      {
        marketId: rec.marketId,
        endTs: rec.endTs,
        name: rec.name,
        seedRaw,
      },
      (signed, lastValidBlockHeight) => {
        const submitNow = readNow();
        if (submitNow > boundary + 120) {
          throw new Error(`open window passed before create submission (now ${submitNow})`);
        }
        if (rec.endTs - submitNow < PM_AMM_MIN_DURATION_SECS + 5) {
          throw new Error(`too late to submit market creation (${rec.endTs - submitNow}s left)`);
        }
        rec.pendingSeedSignature = signed;
        rec.pendingSeedLastValidBlockHeight = lastValidBlockHeight;
        rec.pendingSeedRaw = seedRaw.toString();
        this.store.save(rec);
      },
    );
    rec.market = market.toBase58();
    rec.pendingSeedSignature = undefined;
    rec.pendingSeedLastValidBlockHeight = undefined;
    rec.pendingSeedRaw = undefined;
    rec.seedSignature = signature;
    rec.seedRaw = seedRaw.toString();
    rec.status = "open";
    this.store.log(rec, "created+seeded", undefined, signature);
    return true;
  }

  /** Validate that a stored market address is the PDA this keeper/program expects. */
  private checkedMarketAddress(rec: RoundRecord): PublicKey {
    const expected = this.ops.marketPda(rec.marketId);
    if (!rec.market || rec.market !== expected.toBase58()) {
      throw new Error(
        `stored market mismatch for round ${rec.roundId}: ${rec.market || "missing"} != ${expected.toBase58()}`,
      );
    }
    return expected;
  }

  /** Validate the mutable/on-chain market parameters before any keeper signature relies on them. */
  private validateOnchainMarket(
    rec: RoundRecord,
    m: {
      authority?: { toBase58(): string };
      collateralMint?: { toBase58(): string };
      marketId?: { toString(): string };
      endTs?: { toString(): string } | number;
    },
  ): void {
    if (!sameKey(m.authority, this.ops.payerPubkey)) {
      throw new Error(`on-chain market authority mismatch for round ${rec.roundId}`);
    }
    if (!sameKey(m.collateralMint, COLLATERAL_MINT)) {
      throw new Error(`on-chain collateral mint mismatch for round ${rec.roundId}`);
    }
    if (m.marketId?.toString() !== rec.marketId.toString()) {
      throw new Error(`on-chain marketId mismatch for round ${rec.roundId}`);
    }
    if (m.endTs === undefined || Number(m.endTs.toString()) !== rec.endTs) {
      throw new Error(`on-chain endTs mismatch for round ${rec.roundId}`);
    }
  }

  /** Fetch a market after binding the state record to the active program, wallet, mint, and round. */
  private async fetchCheckedMarket(rec: RoundRecord) {
    const market = this.checkedMarketAddress(rec);
    const m = await this.ops.fetchMarket(market);
    if (!m) throw new Error(`market missing on-chain for round ${rec.roundId}`);
    this.validateOnchainMarket(rec, m);
    return { market, m };
  }

  /**
   * Open capture with an honest off-hours gate: if the feed's latest publish is
   * already older than the pair's staleness budget when the boundary arrives,
   * the round is voided before any market exists — never opened on a fabricated
   * or substituted price. TradFi/FX feeds pause outside market hours by design.
   * Returns null when the gate already voided the round.
   */
  private async captureOpenForPair(
    rec: RoundRecord,
    boundary: number,
    openToleranceSecs: number,
    openSkewSecs: number,
  ) {
    const asset = assetForPair(pairOf(rec));
    const source = this.pythFor(rec);
    try {
      const latest = await source.read();
      // Staleness is measured against the round boundary, not the wall clock:
      // the question is whether the feed published within its budget before the
      // round opens. This keeps the gate consistent with the keeper's
      // round-time semantics (and testable with synthetic clocks).
      const age = boundary - latest.publishTime;
      if (age > feedStaleSecs(asset)) {
        rec.status = "void";
        rec.reason =
          `${asset.pair} feed stale/off-hours at open (last publish ${age}s ago, ` +
          `budget ${feedStaleSecs(asset)}s); refusing to open on a substituted price`;
        this.store.log(rec, "void", rec.reason);
        return null;
      }
    } catch (err) {
      // A missing/unavailable account fails loudly as a void, never a fabricated open.
      rec.status = "void";
      rec.reason = `${asset.pair} feed unreadable at open: ${err instanceof Error ? err.message : err}`;
      this.store.log(rec, "void", rec.reason);
      return null;
    }
    return source.captureOpen(boundary, openToleranceSecs, openSkewSecs);
  }

  /** Reject forged or mismatched local evidence before using it to sign a resolve. */
  private validateSettlementEvidence(rec: RoundRecord): void {
    for (const [label, evidence, lower, upper] of [
      ["open", rec.open, rec.T - this.openSkewFor(rec), rec.T + this.openToleranceFor(rec)],
      ["close", rec.close, rec.endTs, rec.endTs + (rec.closeWindowSecs ?? CLOSE_WINDOW_SECS)],
    ] as const) {
      if (!evidence) throw new Error(`${label} evidence missing for round ${rec.roundId}`);
      if (evidence.source !== "pyth-devnet-receiver") {
        throw new Error(`${label} evidence source is not the devnet receiver`);
      }
      const asset = assetForPair(pairOf(rec));
      if (normalizeFeedId(evidence.feedId) !== normalizeFeedId(asset.feedId)) {
        throw new Error(`${label} evidence feed mismatch for round ${rec.roundId}`);
      }
      if (!isApprovedPythAccount(asset, evidence.account)) {
        throw new Error(`${label} evidence account mismatch for round ${rec.roundId}`);
      }
      if (!Number.isSafeInteger(evidence.publishTime)) {
        throw new Error(`${label} evidence publish time is not a safe integer`);
      }
      if (evidence.publishTime < lower || evidence.publishTime > upper) {
        throw new Error(`${label} evidence publish time outside its settlement window`);
      }
      if (!/^-?\d+$/.test(evidence.priceRaw)) {
        throw new Error(`${label} evidence raw price is not a canonical integer string`);
      }
      if (!Number.isSafeInteger(evidence.expo)) {
        throw new Error(`${label} evidence exponent is invalid for round ${rec.roundId}`);
      }
      if (priceDecimal(BigInt(evidence.priceRaw), evidence.expo) !== evidence.priceDecimal) {
        throw new Error(`${label} evidence raw price disagrees with decimal label`);
      }
      const signer = this.evidenceSigner().publicKey.toBase58();
      if (!verifyEvidenceAttestation(rec, label, evidence, signer)) {
        throw new Error(`${label} evidence attestation is missing or invalid`);
      }
      const eventName = label === "open" ? "open-price" : "close-price";
      const sealedEntries = rec.history.filter((entry) => entry.event === eventName);
      if (sealedEntries.length > 1) {
        throw new Error(`${label} evidence has duplicate ${eventName} history entries`);
      }
      const sealed = sealedEntries[0];
      if (sealed?.detail) {
        // Legacy entries seal only the decimal label and publish time; newer
        // entries additionally seal the raw integer, exponent and account hash.
        const prefix = sealed.detail.match(/^(-?\d+(?:\.\d+)?) @ (-?\d+)(?:\s|$)/);
        if (
          prefix &&
          (prefix[1] !== evidence.priceDecimal || Number(prefix[2]) !== evidence.publishTime)
        ) {
          throw new Error(`${label} evidence does not match sealed history entry`);
        }
        const fields = sealed.detail.match(
          / raw=(-?\d+) expo=(-?\d+) sha256=([0-9a-f]{64})(?:\s|$)/,
        );
        if (
          fields &&
          (fields[1] !== evidence.priceRaw ||
            Number(fields[2]) !== evidence.expo ||
            fields[3] !== evidence.accountSha256)
        ) {
          throw new Error(`${label} evidence does not match sealed history entry`);
        }
      }
    }
  }

  /** Classify a tracked transaction without discarding a just-expired or processed fork race. */
  private async classifyTrackedTransaction(
    signature: string,
    lastValidBlockHeight: number,
  ): Promise<{
    state: "confirmed" | "failed" | "pending" | "expired";
    slot?: number;
    err?: unknown;
    afterExpiry?: boolean;
  }> {
    return classifyTrackedTransactionStatus(this.ops, signature, lastValidBlockHeight);
  }

  /** Reconcile a pending swap without ever submitting another one. */
  private async reconcilePendingTrade(rec: RoundRecord, context: string): Promise<boolean> {
    if (!rec.pendingTradeSide) return false;
    const side = rec.pendingTradeSide;

    if (rec.pendingTradeSignature) {
      const signature = rec.pendingTradeSignature;
      const tx = await this.classifyTrackedTransaction(
        signature,
        rec.pendingTradeLastValidBlockHeight ?? 0,
      );
      if (tx.state === "pending") return false;
      if (tx.state === "confirmed") {
        if (tx.slot === undefined) {
          throw new Error(
            `slot unavailable for confirmed swap ${signature}; retrying reconciliation`,
          );
        }
        rec.pendingTradeSignature = undefined;
        rec.pendingTradeLastValidBlockHeight = undefined;
        rec.pendingTradeSide = undefined;
        if (!rec.tradeSignatures.includes(signature)) rec.tradeSignatures.push(signature);
        rec.lastTradeSlot = Math.max(rec.lastTradeSlot ?? 0, tx.slot);
        this.store.log(rec, "traded", `${side} recovered ${context}`, signature);
        return true;
      }
      rec.pendingTradeSignature = undefined;
      rec.pendingTradeLastValidBlockHeight = undefined;
      rec.pendingTradeSide = undefined;
      this.store.log(rec, "trade-not-landed", `tracked swap ${tx.state} ${context}`, signature);
      return true;
    }

    // No exact signature means the process stopped before a swap transaction
    // was signed/submitted (the pre-submit callback is the first durable point).
    // Token-account heuristics are deliberately not used: unrelated wallet
    // activity must never be adopted as the keeper's trade.
    rec.pendingTradeSide = undefined;
    this.store.log(rec, "trade-not-landed", `no pre-submit swap signature ${context}`);
    return true;
  }

  /** Builder-as-trader: small swaps so the book is proven live. Lab rounds
   *  take both legs (one is always the winning claim); production rounds take
   *  one. */
  private async stepTrade(rec: RoundRecord, now: number): Promise<boolean> {
    if (!rec.open) return false;
    const legs: Side[] = rec.kind === "lab" ? ["yes", "no"] : ["yes"];
    if (rec.tradeSignatures.length >= legs.length) return false;
    const { market, m } = await this.fetchCheckedMarket(rec);
    if (rec.pendingTradeSide) {
      return this.reconcilePendingTrade(rec, "after restart");
    }

    if (now >= rec.endTs) return false;
    try {
      await this.prepareManualTradesForSettlement(rec);
    } catch (err) {
      if (err instanceof PendingManualTradeError) return false;
      throw err;
    }
    const side = legs[rec.tradeSignatures.length];
    rec.pendingTradeSide = side;
    this.store.save(rec);
    try {
      const { signature, minOutputRaw, expected } = await this.ops.trade(
        {
          market,
          side,
          musdc: this.opts.tradeMusdc ?? TRADE_MUSDC,
        },
        (signed, lastValidBlockHeight) => {
          rec.pendingTradeSignature = signed;
          rec.pendingTradeLastValidBlockHeight = lastValidBlockHeight;
          this.store.save(rec);
        },
      );
      const tradeSlot = await this.ops.signatureSlot(signature);
      if (tradeSlot === undefined) {
        throw new Error(
          `slot unavailable for confirmed swap ${signature}; keeping pending identity`,
        );
      }
      rec.pendingTradeSide = undefined;
      rec.pendingTradeSignature = undefined;
      rec.pendingTradeLastValidBlockHeight = undefined;
      rec.tradeSignatures.push(signature);
      rec.lastTradeSlot = Math.max(rec.lastTradeSlot ?? 0, tradeSlot);
      this.store.log(
        rec,
        "traded",
        `${side} expected=${expected.toFixed(0)}min=${minOutputRaw}`,
        signature,
      );
      return true;
    } catch (err) {
      // Keep the pending marker. A submission can fail locally after the transaction
      // landed; the next pass reconciles the exact pre-submit signature before
      // deciding whether it is safe to retry.
      this.store.save(rec);
      throw err;
    }
  }

  private async runCloseLane(rec: RoundRecord, now: number): Promise<boolean> {
    if (this.inFlightCloseRounds.has(this.keyOf(rec))) return false;
    this.inFlightCloseRounds.add(this.keyOf(rec));
    try {
      return await this.stepClose(rec, now);
    } finally {
      this.inFlightCloseRounds.delete(this.keyOf(rec));
    }
  }

  /** Capture close evidence once endTs has passed. */
  private async stepClose(rec: RoundRecord, now: number): Promise<boolean> {
    const expired = now > rec.endTs + (rec.closeWindowSecs ?? CLOSE_WINDOW_SECS) + 5;
    let close;
    try {
      close = await this.pythFor(rec).captureClose(
        rec.endTs,
        rec.closeWindowSecs ?? CLOSE_WINDOW_SECS,
      );
    } catch (err) {
      // Oracle/RPC failures are retryable inside the evidence window, but after
      // the deadline the close is unverifiable and the round must become void.
      if (!expired) throw err;
      close = undefined;
    }
    if (!close) {
      if (expired) {
        return this.publishVoid(
          rec,
          `close window missed or oracle unavailable (now ${now} > endTs+${rec.closeWindowSecs ?? CLOSE_WINDOW_SECS})`,
        );
      }
      return false; // keep retrying inside CLOSE_WINDOW
    }

    const update = this.store.updateRound(rec, (fresh) => {
      if (fresh.status !== "open" || fresh.close) return false;
      fresh.close = close;
      this.attestEvidence(fresh, "close", close);
      fresh.status = "closed";
      this.store.appendHistory(
        fresh,
        "close-price",
        `${close.priceDecimal} @ ${close.publishTime} raw=${close.priceRaw} expo=${close.expo} sha256=${close.accountSha256}`,
      );
      return true;
    });
    for (const key of Object.keys(rec)) {
      if (!(key in update.round)) delete (rec as unknown as Record<string, unknown>)[key];
    }
    Object.assign(rec, update.round);
    if (!update.changed) return false;

    // Reconcile a swap whose confirmation raced the expiry after the close has
    // been captured and persisted. This never submits another swap after expiry.
    if (rec.pendingTradeSide) {
      try {
        await this.reconcilePendingTrade(rec, "at close");
      } catch {
        // Closed evidence is durable. Resolved/claim passes retry this lookup before burning tokens.
      }
    }
    return true;
  }

  /** Publish the terminal void decision first, then retry swap reconciliation and recovery independently. */
  private async publishVoid(rec: RoundRecord, reason: string): Promise<boolean> {
    rec.status = "void";
    rec.reason = reason;
    rec.voidRecoveryPending = !!rec.market;
    rec.voidRecoveryError = undefined;
    this.store.log(rec, "void", reason);
    if (rec.voidRecoveryPending || rec.pendingTradeSide) await this.retryVoidRecovery(rec);
    return true;
  }

  /** Adopt or clear a void withdrawal whose identity was persisted before submission. */
  private async reconcilePendingVoidWithdraw(rec: RoundRecord): Promise<boolean> {
    const signature = rec.pendingVoidWithdrawSignature;
    if (!signature) return false;
    const tx = await this.classifyTrackedTransaction(
      signature,
      rec.pendingVoidWithdrawLastValidBlockHeight ?? 0,
    );
    if (tx.state === "pending") {
      throw new Error(
        `void withdrawal transaction ${signature} is still inside its validity/confirmation window`,
      );
    }
    rec.pendingVoidWithdrawSignature = undefined;
    rec.pendingVoidWithdrawLastValidBlockHeight = undefined;
    if (tx.state === "confirmed") {
      rec.voidWithdrawSignature = signature;
      if (tx.slot !== undefined) rec.voidWithdrawSlot = tx.slot;
      this.store.log(rec, "void-lp-withdrawn", "recovered confirmed withdrawal", signature);
    } else {
      rec.voidWithdrawSharesRaw = undefined;
      this.store.log(rec, "void-withdrawal-not-landed", `withdrawal ${tx.state}`, signature);
    }
    return true;
  }

  /** Adopt or clear a void redemption whose identity was persisted before submission. */
  private async reconcilePendingVoidRedeem(rec: RoundRecord): Promise<boolean> {
    const signature = rec.pendingVoidRedeemSignature;
    if (!signature) return false;
    const tx = await this.classifyTrackedTransaction(
      signature,
      rec.pendingVoidRedeemLastValidBlockHeight ?? 0,
    );
    if (tx.state === "pending") {
      throw new Error(
        `void redemption transaction ${signature} is still inside its validity/confirmation window`,
      );
    }
    rec.pendingVoidRedeemSignature = undefined;
    rec.pendingVoidRedeemLastValidBlockHeight = undefined;
    if (tx.state === "confirmed") {
      rec.voidRedeemSignature = signature;
      this.store.log(
        rec,
        "void-pair-redeemed",
        tx.afterExpiry
          ? "recovered confirmed redemption after expiry"
          : "recovered confirmed redemption",
        signature,
      );
    } else if (tx.state === "failed") {
      this.store.log(rec, "void-redemption-failed", stringifyRpcValue(tx.err), signature);
    } else {
      this.store.log(
        rec,
        "void-redemption-expired",
        "signature was still unconfirmed after expiry",
        signature,
      );
    }
    return true;
  }

  /** Retry unfinished void swap reconciliation and collateral recovery without reopening settlement. */
  private async retryVoidRecovery(rec: RoundRecord): Promise<boolean> {
    try {
      if (rec.pendingTradeSide) {
        const reconciled = await this.reconcilePendingTrade(rec, "during void recovery");
        if (!reconciled && rec.pendingTradeSide) {
          throw new Error(
            `pending ${rec.pendingTradeSide} trade is still inside its confirmation window; retrying reconciliation before completing void recovery`,
          );
        }
      }
      if (!rec.voidRecoveryPending) {
        rec.voidRecoveryError = undefined;
        this.store.save(rec);
        return true;
      }
      await this.reconcilePendingVoidWithdraw(rec);
      await this.reconcilePendingVoidRedeem(rec);
      const recoveryNote = await this.recoverVoid(rec);
      rec.voidRecoveryPending = false;
      rec.voidRecoveryError = undefined;
      // A market that became resolved on-chain is adopted as the real collateral
      // outcome instead of being treated as completed unresolved-market recovery.
      if (rec.status === "void") this.store.log(rec, "void-recovery-complete", recoveryNote);
      return true;
    } catch (err) {
      rec.voidRecoveryError = err instanceof Error ? err.message : String(err);
      this.store.save(rec);
      throw err;
    }
  }

  /** Recover as much builder collateral as possible after a void decision. */
  private async recoverVoid(rec: RoundRecord): Promise<string> {
    if (!rec.market) return "no market was created";
    await this.prepareManualTradesForSettlement(rec);
    const market = this.checkedMarketAddress(rec);
    const onchain = await this.ops.fetchMarket(market);
    if (!onchain) {
      const voidTs =
        [...rec.history].reverse().find((e) => e.event === "void")?.ts ?? rec.updatedAt;
      // A Solana transaction cannot land after its blockhash expiry. Once the
      // void decision is well past that window, absence means the pre-publish
      // create never landed and there is no collateral to recover.
      if (Date.now() - voidTs > 600_000)
        return "no market landed after conservative transaction-expiry window";
      throw new Error(`market missing on-chain for round ${rec.roundId}`);
    }
    this.validateOnchainMarket(rec, onchain);
    if (onchain.resolved) {
      const winner = decodeWinningSide(onchain.winningSide);
      if (!winner) throw new Error("void recovery: on-chain market is resolved without a winner");
      rec.winner = winner;
      rec.status = "resolved";
      rec.reason =
        `local void superseded by on-chain winner ${winner}; oracle evidence for the void ` +
        "is not treated as verified settlement";
      rec.voidRecoveryPending = false;
      rec.voidRecoveryError = undefined;
      this.store.log(rec, "resolved-onchain", rec.reason);
      return `adopted on-chain resolved winner=${winner}`;
    }
    if (
      rec.voidWithdrawSignature &&
      !rec.voidRedeemSignature &&
      rec.voidWithdrawSlot === undefined
    ) {
      const withdrawSlot = await this.ops.signatureSlot(rec.voidWithdrawSignature);
      if (withdrawSlot === undefined) {
        throw new Error(
          `slot unavailable for confirmed void withdrawal ${rec.voidWithdrawSignature}`,
        );
      }
      rec.voidWithdrawSlot = withdrawSlot;
      this.store.save(rec);
    }
    const skipRedeemBalanceRead = Boolean(rec.voidRedeemSignature);
    const seedSlot = rec.voidWithdrawSignature ? undefined : await this.requiredSeedSlot(rec);
    const recovery = await this.ops.recoverVoid(
      market,
      (withdrawal) => {
        rec.pendingVoidWithdrawSignature = withdrawal.signature;
        rec.pendingVoidWithdrawLastValidBlockHeight = withdrawal.lastValidBlockHeight;
        rec.voidWithdrawSharesRaw = withdrawal.sharesRaw.toString();
        // Persist before submission; a store failure aborts the withdrawal send.
        this.store.save(rec);
      },
      (redemption) => {
        rec.pendingVoidRedeemSignature = redemption.signature;
        rec.pendingVoidRedeemLastValidBlockHeight = redemption.lastValidBlockHeight;
        // Persist before submission; a store failure aborts the redemption send.
        this.store.save(rec);
      },
      maxSlot(rec.voidWithdrawSlot, rec.lastTradeSlot, confirmedManualTradeSlot(rec)),
      {
        skipWithdraw: Boolean(rec.voidWithdrawSignature),
        skipRedeem: Boolean(rec.voidRedeemSignature),
        ...(seedSlot === undefined ? {} : { minLpSlot: seedSlot }),
      },
    );
    if (recovery.withdrawSlot !== undefined) rec.voidWithdrawSlot = recovery.withdrawSlot;
    if (recovery.withdrawSignature && rec.voidWithdrawSignature !== recovery.withdrawSignature) {
      rec.pendingVoidWithdrawSignature = undefined;
      rec.pendingVoidWithdrawLastValidBlockHeight = undefined;
      rec.voidWithdrawSignature = recovery.withdrawSignature;
      rec.voidWithdrawSharesRaw = recovery.sharesRaw.toString();
      this.store.log(
        rec,
        "void-lp-withdrawn",
        `shares=${recovery.sharesRaw}`,
        recovery.withdrawSignature,
      );
    }
    if (recovery.redeemSignature) {
      rec.pendingVoidRedeemSignature = undefined;
      rec.pendingVoidRedeemLastValidBlockHeight = undefined;
      rec.voidRedeemSignature = recovery.redeemSignature;
      this.store.log(
        rec,
        "void-pair-redeemed",
        `pair=${recovery.pairRaw}`,
        recovery.redeemSignature,
      );
    }
    if (skipRedeemBalanceRead) {
      return "void recovery signatures confirmed; pair/leftover amounts not re-read";
    }
    const leftover = recovery.yesRaw + recovery.noRaw - recovery.pairRaw * 2n;
    return `void recovery pair=${recovery.pairRaw} leftover=${leftover}`;
  }

  /** Re-verify oracle write transactions immediately before signing a new resolution. */
  private async assertOracleWriteProofs(rec: RoundRecord): Promise<void> {
    for (const [label, evidence] of [
      ["open", rec.open],
      ["close", rec.close],
    ] as const) {
      if (!evidence) throw new Error(`${label} evidence missing for round ${rec.roundId}`);
      let verified: { signature: string; slot: number } | undefined;
      try {
        const baseSource = this.pythFor(rec);
        const asset = assetForPair(pairOf(rec));
        const verifier =
          isApprovedPythAccount(asset, evidence.account) &&
          typeof baseSource.forAccount === "function"
            ? baseSource.forAccount(new PublicKey(evidence.account))
            : baseSource;
        const check = await verifier.verifyEvidenceWriteDetailed(evidence);
        if (check.state === "inconclusive") {
          throw new OracleWriteProofError(
            `${label} oracle write proof is temporarily inconclusive; historical transaction or block data is unavailable`,
            true,
          );
        }
        if (check.state === "missing") {
          throw new OracleWriteProofError(
            `${label} oracle write proof is missing or invalid; refusing to sign resolution`,
          );
        }
        verified = { signature: check.signature, slot: check.slot };
      } catch (err) {
        if (err instanceof OracleWriteProofError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        throw new OracleWriteProofError(
          `${label} oracle write proof verification failed: ${msg}; refusing to sign resolution`,
          true,
        );
      }
      evidence.writeTxSignature = verified.signature;
      evidence.writeTxSlot = verified.slot;
      evidence.writeVerification = "push-post-update-v1";
    }
    rec.oracleProofAttempts = undefined;
    rec.oracleProofRetryAfterTs = undefined;
    rec.oracleProofHaltedTs = undefined;
    rec.oracleProofHaltReason = undefined;
  }

  /** Deterministic settlement: winner = UP iff close >= open. */
  private async stepResolve(rec: RoundRecord, now: number): Promise<boolean> {
    const { market, m: onchain } = await this.fetchCheckedMarket(rec);
    let resolveConfirmedAwaitingVisibility = false;
    if (rec.pendingResolveSignature) {
      const pending = rec.pendingResolveSignature;
      const tx = await this.classifyTrackedTransaction(
        pending,
        rec.pendingResolveLastValidBlockHeight ?? 0,
      );
      if (tx.state === "pending") return false;
      rec.pendingResolveSignature = undefined;
      rec.pendingResolveLastValidBlockHeight = undefined;
      if (tx.state === "confirmed") {
        rec.resolveSignature = pending;
        resolveConfirmedAwaitingVisibility = true;
        this.store.log(rec, "resolve-confirmed", "recovered confirmed resolution", pending);
      } else {
        this.store.log(rec, "resolve-not-landed", `resolution ${tx.state}`, pending);
      }
    }
    // A crash after the resolve tx landed but before the store write must not
    // produce a second resolve: adopt the on-chain outcome instead.
    if (onchain.resolved) {
      const onchainWinner = decodeWinningSide(onchain.winningSide);
      if (!onchainWinner)
        throw new Error("on-chain market is resolved without a valid winning side");
      let evidenceWinner: Side | undefined;
      let evidenceProblem: string | undefined;
      try {
        this.validateSettlementEvidence(rec);
        evidenceWinner = winnerFrom(rec.open!, rec.close!);
      } catch (err) {
        evidenceProblem = err instanceof Error ? err.message : String(err);
      }
      rec.winner = onchainWinner;
      rec.status = "resolved";
      if (evidenceProblem !== undefined) {
        rec.reason =
          `adopted on-chain winner ${onchainWinner}; stored settlement evidence is missing or invalid ` +
          `(${evidenceProblem}) and is not treated as verified settlement`;
        this.store.log(rec, "resolved-onchain", rec.reason);
      } else if (onchainWinner !== evidenceWinner) {
        rec.reason = `on-chain winner ${onchainWinner} differs from evidence winner ${evidenceWinner}; claiming actual on-chain outcome without re-resolving`;
        this.store.log(rec, "winner-mismatch", rec.reason);
      } else {
        this.store.log(rec, "resolved", `recovered on-chain winner=${rec.winner}`);
      }
      return true;
    }
    if (resolveConfirmedAwaitingVisibility || rec.resolveSignature) return false;
    if (!rec.open || !rec.close) return false;
    // Adoption/reconciliation above still runs while backoff is active; only a
    // keeper-signed new resolution is deferred or halted.
    if (oracleProofBackoffActive(rec, now)) return false;
    this.validateSettlementEvidence(rec);
    await this.assertOracleWriteProofs(rec);
    // Once proof verification succeeds, the halt is over even if broadcasting
    // the resolution fails. Restore the ordinary retryable settlement status
    // before the pre-broadcast callback can persist pendingResolveSignature.
    if (rec.status === "unresolvable") rec.status = "closed";
    const winner = winnerFrom(rec.open, rec.close);
    const signature = await this.ops.resolve(market, winner, (signed, lastValidBlockHeight) => {
      rec.pendingResolveSignature = signed;
      rec.pendingResolveLastValidBlockHeight = lastValidBlockHeight;
      this.store.save(rec);
    });
    rec.winner = winner;
    rec.status = "resolved";
    rec.pendingResolveSignature = undefined;
    rec.pendingResolveLastValidBlockHeight = undefined;
    rec.resolveSignature = signature;
    this.store.log(rec, "resolved", `winner=${winner}`, signature);
    return true;
  }

  /** Adopt or clear a residual transaction whose identity was persisted before submission. */
  private async reconcilePendingResidual(rec: RoundRecord): Promise<boolean> {
    const signature = rec.pendingResidualSignature;
    if (!signature) return false;
    const tx = await this.classifyTrackedTransaction(
      signature,
      rec.pendingResidualLastValidBlockHeight ?? 0,
    );
    if (tx.state === "pending") {
      throw new Error(
        `residual claim transaction ${signature} is still inside its validity/confirmation window`,
      );
    }
    rec.pendingResidualSignature = undefined;
    rec.pendingResidualLastValidBlockHeight = undefined;
    if (tx.state === "confirmed") {
      rec.residualSignature = signature;
      if (tx.slot !== undefined) rec.residualSlot = tx.slot;
      this.store.log(
        rec,
        "lp-residuals-claimed",
        tx.afterExpiry
          ? "recovered confirmed residual claim after expiry"
          : "recovered confirmed residual claim",
        signature,
      );
    } else if (tx.state === "failed") {
      this.store.log(rec, "residual-claim-failed", stringifyRpcValue(tx.err), signature);
    } else {
      this.store.log(
        rec,
        "residual-claim-expired",
        "signature was still unconfirmed after expiry",
        signature,
      );
    }
    return true;
  }

  /** Adopt or clear a claim transaction whose identity was persisted before submission. */
  private async reconcilePendingClaim(rec: RoundRecord): Promise<boolean> {
    const signature = rec.pendingClaimSignature;
    if (!signature) return false;
    const tx = await this.classifyTrackedTransaction(
      signature,
      rec.pendingClaimLastValidBlockHeight ?? 0,
    );
    if (tx.state === "pending") {
      throw new Error(
        `claim transaction ${signature} is still inside its validity/confirmation window`,
      );
    }
    rec.pendingClaimSignature = undefined;
    rec.pendingClaimLastValidBlockHeight = undefined;
    if (tx.state === "confirmed") {
      rec.claimSignature = signature;
      rec.claimNote = tx.afterExpiry
        ? "recovered confirmed claim after expiry"
        : "recovered confirmed claim after restart";
      this.store.log(rec, "winnings-claimed", rec.claimNote, signature);
    } else if (tx.state === "failed") {
      this.store.log(rec, "claim-failed", stringifyRpcValue(tx.err), signature);
    } else {
      this.store.log(
        rec,
        "claim-expired",
        "signature was still unconfirmed after expiry",
        signature,
      );
    }
    return true;
  }

  /** Slot floor proving that the create+seed transaction is visible to LP reads. */
  private async requiredSeedSlot(rec: RoundRecord): Promise<number> {
    if (Number.isSafeInteger(rec.seedSlot)) return rec.seedSlot!;
    if (!rec.seedSignature) {
      throw new Error(
        `seed transaction evidence missing for round ${rec.roundId}; refusing to treat a null LP read as no residual position`,
      );
    }
    const slot = await this.ops.signatureSlot(rec.seedSignature);
    if (slot === undefined) {
      throw new Error(
        `slot unavailable for confirmed seed transaction ${rec.seedSignature}; refusing to treat a null LP read as no residual position`,
      );
    }
    rec.seedSlot = slot;
    this.store.save(rec);
    return slot;
  }

  /**
   * Settle the round after resolution. The pm-AMM post-resolution LP path is
   * claim_lp_residuals first (mints the LP's accrued YES/NO), then
   * claim_winnings (burns the wallet's tokens and pays the winning side).
   * Both legs are crash-safe: a retry sees zero pending residuals/balances.
   */
  private async stepClaim(rec: RoundRecord): Promise<boolean> {
    if (rec.pendingTradeSide) {
      const reconciled = await this.reconcilePendingTrade(rec, "before claim");
      if (!reconciled && rec.pendingTradeSide) {
        throw new Error(
          `pending ${rec.pendingTradeSide} trade is still inside its confirmation window; retrying reconciliation before claim`,
        );
      }
    }
    await this.reconcilePendingResidual(rec);
    await this.reconcilePendingClaim(rec);
    const { market } = await this.fetchCheckedMarket(rec);

    let residual: { signature: string; yesRaw: bigint; noRaw: bigint } | undefined;
    const lpObservation: { slot?: number } = {};
    const fullyWithdrawnVoid =
      rec.voidWithdrawSignature !== undefined &&
      rec.voidWithdrawSharesRaw !== undefined &&
      BigInt(rec.voidWithdrawSharesRaw) > 0n;
    if (!rec.residualSignature && !fullyWithdrawnVoid) {
      const seedSlot = await this.requiredSeedSlot(rec);
      residual = await this.ops.claimLpResiduals(
        market,
        (signature, lastValidBlockHeight) => {
          rec.pendingResidualSignature = signature;
          rec.pendingResidualLastValidBlockHeight = lastValidBlockHeight;
          // Persist before submission; a store failure aborts the send in sendTracked.
          this.store.save(rec);
        },
        seedSlot,
        lpObservation,
      );
    }
    if (residual) {
      const residualSlot = await this.ops.signatureSlot(residual.signature);
      if (residualSlot === undefined) {
        throw new Error(`slot unavailable for confirmed residual claim ${residual.signature}`);
      }
      rec.residualSlot = residualSlot;
      rec.pendingResidualSignature = undefined;
      rec.pendingResidualLastValidBlockHeight = undefined;
      rec.residualSignature = residual.signature;
      this.store.log(
        rec,
        "lp-residuals-claimed",
        `yes=${residual.yesRaw} no=${residual.noRaw}`,
        residual.signature,
      );
    }

    if (!rec.claimSignature && rec.residualSignature && rec.residualSlot === undefined) {
      const residualSlot = await this.ops.signatureSlot(rec.residualSignature);
      if (residualSlot === undefined) {
        throw new Error(`slot unavailable for confirmed residual claim ${rec.residualSignature}`);
      }
      rec.residualSlot = residualSlot;
      this.store.save(rec);
    }
    await this.prepareManualTradesForSettlement(rec);
    const positionSlotFloor = maxSlot(rec.lastTradeSlot, confirmedManualTradeSlot(rec));
    // Only a confirmed state transition (residual mint, trade, or void
    // withdrawal) can contradict a zero balance read. Merely observing the LP
    // account is not such evidence: for a round that never held tokens, zero
    // balances at or after the observation slot are the correct terminal state.
    const advancementFloor = maxSlot(
      rec.residualSlot,
      positionSlotFloor,
      fullyWithdrawnVoid ? rec.voidWithdrawSlot : undefined,
    );
    const minBalanceSlot = maxSlot(advancementFloor, lpObservation.slot);
    const claim = rec.claimSignature
      ? undefined
      : await this.ops.claim(
          market,
          (signature, lastValidBlockHeight) => {
            rec.pendingClaimSignature = signature;
            rec.pendingClaimLastValidBlockHeight = lastValidBlockHeight;
            // Persist the signed identity before the transaction is submitted. If this
            // write fails, the callback throws and sendTracked aborts before sending.
            this.store.save(rec);
          },
          minBalanceSlot,
        );
    if (claim?.signature) {
      rec.pendingClaimSignature = undefined;
      rec.pendingClaimLastValidBlockHeight = undefined;
      rec.claimSignature = claim.signature;
      rec.claimNote = `pre-claim balances winning=${claim.winningRaw} losing=${claim.losingRaw}`;
      this.store.log(rec, "winnings-claimed", rec.claimNote, claim.signature);
    } else if (!rec.claimSignature) {
      if (advancementFloor !== undefined) {
        // advancementFloor is defined inside this branch, so the scan floor is
        // never undefined; minBalanceSlot (which also covers the LP observation)
        // is the tighter bound when present.
        const scanFloor = minBalanceSlot ?? advancementFloor;
        const external = await this.ops.findClaimWinningsSignature(market, scanFloor);
        if (external && external.slot >= scanFloor) {
          rec.claimSignature = external.signature;
          rec.claimNote = `adopted verified external claim at slot ${external.slot}`;
          this.store.log(rec, "winnings-claimed", rec.claimNote, external.signature);
        } else {
          const evidence =
            positionSlotFloor !== undefined
              ? `a confirmed swap at slot ${positionSlotFloor}`
              : `a confirmed residual claim at slot ${rec.residualSlot}`;
          throw new Error(
            `claim balance reads returned no token position after ${evidence} and no verified external claim was found; retrying instead of parking as claimed`,
          );
        }
      } else {
        rec.claimNote = "no token position held";
      }
    }

    rec.status = "claimed";
    this.store.log(
      rec,
      "claimed",
      `${residual || rec.residualSignature ? "residuals+positions settled" : "positions settled"}; ${rec.claimNote}`,
      rec.claimSignature,
    );
    return true;
  }

  /** Queue the next production round (called when a boundary is near). */
  queueNext(now = Math.floor(Date.now() / 1000), pair = "SOL/USD"): RoundRecord | undefined {
    const roundSecs = this.opts.roundSecs ?? ROUND_SECS;
    const T = nextBoundary(now, roundSecs);
    const roundId = productionRoundIdFor(T, roundSecs);
    const asset = assetForPair(pair);
    const marketId = marketIdFor(asset.pairSlot, roundId);
    for (let attempt = 0; attempt < 2; attempt++) {
      this.store.load();
      if (this.store.getByPair(pair, roundId)) return undefined;
      const rec: RoundRecord = {
        roundId,
        pair,
        kind: "round",
        T,
        endTs: T + roundSecs,
        marketId,
        market: "",
        name: roundName(T, roundSecs, "round", pair),
        status: "pending",
        tradeSignatures: [],
        openSkewSecs: this.opts.openSkewSecs ?? OPEN_SKEW_SECS,
        openToleranceSecs: this.opts.openToleranceSecs ?? OPEN_TOLERANCE_SECS,
        closeWindowSecs: CLOSE_WINDOW_SECS,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        history: [],
      };
      try {
        this.store.log(rec, "queued", `T=${T} endTs=${rec.endTs}`);
        return rec;
      } catch (err) {
        if (attempt === 1 || !(err instanceof Error) || !err.message.includes("conflict"))
          throw err;
      }
    }
    return undefined;
  }

  /** Queue a lab round on the 5-minute grid in the offset market-id namespace. */
  queueLab(now = Math.floor(Date.now() / 1000)): RoundRecord | undefined {
    const T = nextBoundary(now, LAB_ALIGN_SECS);
    const marketId = labRoundIdFor(T, LAB_ALIGN_SECS);
    for (let attempt = 0; attempt < 2; attempt++) {
      this.store.load();
      if (this.store.get(marketId)) return undefined;
      const rec: RoundRecord = {
        roundId: marketId,
        pair: "SOL/USD",
        kind: "lab",
        T,
        endTs: T + LAB_ROUND_SECS,
        marketId,
        market: "",
        name: roundName(T, LAB_ROUND_SECS, "lab"),
        status: "pending",
        tradeSignatures: [],
        openSkewSecs: this.opts.openSkewSecs ?? OPEN_SKEW_SECS,
        openToleranceSecs: this.opts.openToleranceSecs ?? OPEN_TOLERANCE_SECS,
        closeWindowSecs: CLOSE_WINDOW_SECS,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        history: [],
      };
      try {
        this.store.log(rec, "queued-lab", `T=${T} endTs=${rec.endTs}`);
        return rec;
      } catch (err) {
        if (attempt === 1 || !(err instanceof Error) || !err.message.includes("conflict"))
          throw err;
      }
    }
    return undefined;
  }

  /**
   * Start one maintenance pass without serializing the long-running loop behind
   * slow round work. Per-round in-flight guards inside pass() prevent overlapping
   * mutation of the same round while allowing other rounds to reach close capture.
   */
  dispatchPass(now?: number, roundId?: number): Promise<PassResult> {
    const pending = this.pass(now, roundId);
    pending.catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[keeper] maintenance pass failed before per-round dispatch: ${msg}`);
    });
    return pending;
  }

  /** Run until everything in the store is parked (claimed/void). */
  async runForever(): Promise<never> {
    this.running = true;
    let lastRoundBoundary: number | undefined;
    let lastLabBoundary: number | undefined;
    while (this.running) {
      const now = Math.floor(Date.now() / 1000);
      // Queue each grid against its own boundary. Lab rounds must not wait for
      // the less-frequent production boundary. Dedupe by boundary rather than
      // elapsed wall time so short custom grids cannot suppress the next round.
      const roundSecs = this.opts.roundSecs ?? ROUND_SECS;
      const roundBoundary = nextBoundary(now, roundSecs);
      if (roundBoundary - now <= 120 && roundBoundary !== lastRoundBoundary) {
        // Per-pair isolation: a broken/stale feed must never block queueing of
        // the other pairs, and each pair's failure is reported, not fatal.
        for (const asset of this.assets) {
          try {
            this.queueNext(now, asset.pair);
          } catch (err) {
            console.error(
              `[keeper] ${asset.pair} queue failed (isolated): ${err instanceof Error ? err.message : err}`,
            );
          }
        }
        lastRoundBoundary = roundBoundary;
      }
      const labBoundary = nextBoundary(now, LAB_ALIGN_SECS);
      if (this.opts.lab && labBoundary - now <= 120 && labBoundary !== lastLabBoundary) {
        this.queueLab(now);
        lastLabBoundary = labBoundary;
      }
      this.dispatchPass();
      await sleep(keeperLoopDelayMs(this.store.all(), now, this.opts.tradeMusdc ?? TRADE_MUSDC));
    }
    throw new Error("keeper stopped");
  }
}

export type { PriceEvidence };
