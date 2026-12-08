/**
 * Pyth SOL/USD price intake for ODDSAY settlement.
 *
 * Source: the Pyth Solana Receiver price-update account on devnet
 * (default 7UVimf…pjLiE). It is written by Pyth's push oracle, which verifies
 * the signed Pyth message on-chain (ed25519-sig-verify + push program) before
 * storing it, so the account holds a Pyth-signed snapshot, refreshed roughly
 * every second. We read it at the round boundaries and keep the exact
 * publish_time of every snapshot we act on.
 *
 * Rules this module enforces (they are the settlement integrity of the
 * product — do not weaken):
 *  - the feed id must be the canonical SOL/USD feed;
 *  - the open is a publish_time inside [T - skew, T + tolerance];
 *  - the close is the first receiver-write snapshot observed with
 *    publish_time >= endTs, and only while publish_time <= endTs + CLOSE_WINDOW;
 *    anything later is refused. Devnet receiver writes are sparser than the
 *    underlying Pyth publisher stream, so this is explicitly a receiver-write
 *    rule, not a claim to reconstruct every off-chain publisher update;
 *  - every capture records the account bytes hash, slot and capture time. The
 *    latest write signature is optional audit evidence, attached only when the
 *    bounded before/after lookup can be associated with that same snapshot.
 */
import * as crypto from "node:crypto";
import { Connection, PublicKey } from "@solana/web3.js";
import { PriceEvidence, priceDecimal } from "./rounds";
import { verifyPythWriteTransaction, WriteProofTransaction } from "./pyth-write-proof";
import {
  CLOSE_WINDOW_SECS,
  OPEN_SKEW_SECS,
  OPEN_TOLERANCE_SECS,
  PYTH_RECEIVER_PROGRAM_ID,
  PYTH_SOL_USD_ACCOUNT,
  PYTH_SOL_USD_FEED_ID,
  sleep,
} from "./config";

/** Offsets of the PriceUpdateV2 layout (borsh, little-endian). */
const OFF = {
  discriminator: 0, // 8 bytes
  writeAuthority: 8, // 32 bytes
  verificationLevel: 40, // 1 byte
  feedId: 41, // 32 bytes
  price: 73, // i64
  conf: 81, // u64
  expo: 89, // i32
  publishTime: 93, // i64
  prevPublishTime: 101, // i64
  emaPrice: 109, // i64
  emaConf: 117, // u64
  postedSlot: 125, // u64
};
export const PRICE_UPDATE_MIN_LEN = 133;
/** Anchor discriminator for the receiver's PriceUpdateV2 account. */
export const PRICE_UPDATE_V2_DISCRIMINATOR = Buffer.from("22f123639d7ef4cd", "hex");

export interface RawPythSnapshot {
  verificationLevel: number;
  feedId: string;
  priceRaw: bigint;
  confRaw: bigint;
  expo: number;
  publishTime: number;
  prevPublishTime: number;
  emaPriceRaw: bigint;
  emaConfRaw: bigint;
  postedSlot: number;
  writeAuthority: string;
}

/** Decode the receiver price-update payload; throws on anything unexpected. */
/** Canonical comparison form for feed ids: lowercase hex without a 0x prefix. */
export function normalizeFeedId(id: string): string {
  return id.trim().toLowerCase().replace(/^0x/, "");
}

export function decodePriceUpdate(data: Uint8Array): RawPythSnapshot {
  const b = Buffer.from(data);
  if (b.length < PRICE_UPDATE_MIN_LEN) throw new Error(`price update too short: ${b.length}`);
  if (!b.subarray(0, 8).equals(PRICE_UPDATE_V2_DISCRIMINATOR)) {
    throw new Error(`price update discriminator mismatch: ${b.subarray(0, 8).toString("hex")}`);
  }
  // Reject non-Full data before decoding fields that only the Full layout
  // authenticates; a partial verification must never be read as a price.
  const verificationLevel = b.readUInt8(OFF.verificationLevel);
  if (verificationLevel !== 1) {
    throw new Error(`price update verification level is not full: ${verificationLevel}`);
  }
  return {
    verificationLevel,
    feedId: b.subarray(OFF.feedId, OFF.feedId + 32).toString("hex"),
    priceRaw: b.readBigInt64LE(OFF.price),
    confRaw: b.readBigUInt64LE(OFF.conf),
    expo: b.readInt32LE(OFF.expo),
    publishTime: Number(b.readBigInt64LE(OFF.publishTime)),
    prevPublishTime: Number(b.readBigInt64LE(OFF.prevPublishTime)),
    emaPriceRaw: b.readBigInt64LE(OFF.emaPrice),
    emaConfRaw: b.readBigUInt64LE(OFF.emaConf),
    postedSlot: Number(b.readBigUInt64LE(OFF.postedSlot)),
    writeAuthority: new PublicKey(
      b.subarray(OFF.writeAuthority, OFF.writeAuthority + 32),
    ).toBase58(),
  };
}

export interface PythSnapshot extends RawPythSnapshot {
  slot: number;
  accountSha256: string;
  rawLen: number;
}

/** Exact evidence probe used to authenticate a receiver write transaction. */
export function writeProbeFromSnapshot(snap: PythSnapshot, account: string): PriceEvidence {
  return {
    postedSlot: snap.postedSlot,
    account,
    feedId: snap.feedId,
    priceRaw: snap.priceRaw.toString(),
    confRaw: snap.confRaw.toString(),
    writeAuthority: snap.writeAuthority,
    emaPriceRaw: snap.emaPriceRaw.toString(),
    emaConfRaw: snap.emaConfRaw.toString(),
    expo: snap.expo,
    publishTime: snap.publishTime,
    prevPublishTime: snap.prevPublishTime,
  } as PriceEvidence;
}

type ParsedInstructionLike = {
  programId?: unknown;
  accounts?: unknown[];
  data?: unknown;
};
type ParsedTxLike = {
  slot: number;
  meta?: {
    err?: unknown;
    innerInstructions?: Array<{ index: number; instructions: unknown[] }> | null;
  } | null;
  transaction: { message: { instructions: unknown[] } };
};

function normalizeProofInstruction(ix: unknown) {
  const shaped = ix as ParsedInstructionLike;
  return {
    programId:
      typeof shaped.programId === "string"
        ? shaped.programId
        : (shaped.programId as { toBase58?: () => string } | undefined)?.toBase58?.(),
    accounts: Array.isArray(shaped.accounts)
      ? shaped.accounts.map((account) =>
          typeof account === "string"
            ? account
            : ((account as { toBase58?: () => string } | undefined)?.toBase58?.() ?? ""),
        )
      : undefined,
    data: typeof shaped.data === "string" ? shaped.data : undefined,
  };
}

function normalizeWriteProofTransaction(tx: ParsedTxLike): WriteProofTransaction {
  return {
    slot: Number(tx.slot),
    meta: {
      err: tx.meta?.err,
      innerInstructions: (tx.meta?.innerInstructions ?? []).map((group) => ({
        index: group.index,
        instructions: group.instructions.map(normalizeProofInstruction),
      })),
    },
    transaction: {
      message: {
        instructions: tx.transaction.message.instructions.map(normalizeProofInstruction),
      },
    },
  };
}

/** Error marker for a transiently timed-out account read; captures may retry it. */
export class PythReadTimeoutError extends Error {}

/** Bound on one account read so a stalled RPC cannot eat an evidence window. */
const PYTH_READ_TIMEOUT_MS = 4_000;

export type EvidenceWriteCheck =
  | { state: "verified"; signature: string; slot: number }
  /** A complete exact-slot lookup succeeded and contains no matching write. */
  | { state: "missing" }
  /** Historical transaction or block data needed for the decision is unavailable. */
  | { state: "inconclusive" };

export class PythDevnetSource {
  constructor(
    private connection: Connection,
    private account: PublicKey = PYTH_SOL_USD_ACCOUNT,
    feedId: string = PYTH_SOL_USD_FEED_ID,
  ) {
    this.feedId = normalizeFeedId(feedId);
  }

  private feedId: string;

  /** Return a source bound to another receiver account with the same connection and feed id. */
  forAccount(account: PublicKey): PythDevnetSource {
    return account.equals(this.account)
      ? this
      : new PythDevnetSource(this.connection, account, this.feedId);
  }

  /** Read the account once; throws if the feed id does not match. */
  async read(): Promise<PythSnapshot> {
    // A stalled RPC must never hang a capture beyond its evidence window: race
    // the account read and surface the timeout as a distinct transient error.
    const pending = this.connection.getAccountInfoAndContext(this.account);
    void pending.catch(() => undefined);
    const raced = await Promise.race([pending, sleep(PYTH_READ_TIMEOUT_MS).then(() => undefined)]);
    if (!raced) {
      throw new PythReadTimeoutError(`pyth account read timed out after ${PYTH_READ_TIMEOUT_MS}ms`);
    }
    const { context, value } = raced;
    if (!value) throw new Error(`pyth account not found: ${this.account.toBase58()}`);
    if (!value.owner.equals(PYTH_RECEIVER_PROGRAM_ID)) {
      throw new Error(`pyth account owner mismatch: ${value.owner.toBase58()}`);
    }
    const snap = decodePriceUpdate(value.data);
    if (snap.verificationLevel !== 1) {
      throw new Error(`pyth verification level is not full: ${snap.verificationLevel}`);
    }
    if (snap.feedId !== this.feedId) {
      throw new Error(`pyth feed mismatch: ${snap.feedId} != ${this.feedId}`);
    }
    return {
      ...snap,
      slot: Number(context.slot),
      accountSha256: sha256(value.data),
      rawLen: value.data.length,
    };
  }

  /** Most recent transaction referencing the account, including its failure state. */
  private async latestWrite(): Promise<{ signature: string; failed: boolean } | undefined> {
    try {
      const sigs = await this.connection.getSignaturesForAddress(this.account, { limit: 1 });
      const latest = sigs[0];
      return latest ? { signature: latest.signature, failed: latest.err !== null } : undefined;
    } catch {
      return undefined; // evidence, not settlement: never fail a round for this
    }
  }

  private async parsedTransaction(signature: string): Promise<WriteProofTransaction | undefined> {
    const tx = await this.connection.getParsedTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 1,
    });
    return tx ? normalizeWriteProofTransaction(tx as unknown as ParsedTxLike) : undefined;
  }

  /**
   * Verify stored evidence against the exact receiver write transaction. A
   * complete exact-slot lookup with no matching write is `missing`; unavailable
   * historical transaction/block data is `inconclusive` rather than definitive.
   */
  async verifyEvidenceWriteDetailed(evidence: PriceEvidence): Promise<EvidenceWriteCheck> {
    if (
      evidence.account !== this.account.toBase58() ||
      evidence.postedSlot === undefined ||
      evidence.writeAuthority === undefined ||
      evidence.emaPriceRaw === undefined ||
      evidence.emaConfRaw === undefined
    ) {
      return { state: "missing" };
    }
    const verifyTx = async (
      signature: string,
    ): Promise<{ signature: string; slot: number } | "invalid" | "inconclusive"> => {
      const tx = await this.parsedTransaction(signature);
      if (!tx) return "inconclusive";
      if (verifyPythWriteTransaction(tx, evidence).ok) return { signature, slot: Number(tx.slot) };
      return "invalid";
    };
    try {
      // Direct candidates first: the signature recorded when verification
      // previously succeeded, AND the capture-time write signature. The
      // capture-time signature is the exact write transaction observed with
      // the snapshot — without it, verification of third-party-written feeds
      // depends entirely on scanning account history, which the write falls
      // out of as newer writes pile up (or when history is pruned). The full
      // payload is still verified field-by-field either way.
      for (const candidate of [evidence.writeTxSignature, evidence.signature]) {
        if (!candidate) continue;
        const direct = await verifyTx(candidate);
        if (typeof direct === "object") return { state: "verified", ...direct };
      }
      let before: string | undefined;
      for (let batch = 0; batch < 10; batch++) {
        const sigs = await this.connection.getSignaturesForAddress(this.account, {
          limit: 100,
          ...(before ? { before } : {}),
        });
        if (sigs.length === 0) break;
        for (const candidate of sigs.filter(
          (x) => Number(x.slot) === evidence.postedSlot && !x.err,
        )) {
          const verified = await verifyTx(candidate.signature);
          if (typeof verified === "object") return { state: "verified", ...verified };
        }
        const oldest = sigs.at(-1);
        if (!oldest || Number(oldest.slot) < evidence.postedSlot) break;
        before = oldest.signature;
      }
    } catch {
      // Account-history lookups are only an optimization; the exact-slot block
      // fallback below can still provide a complete verification result.
    }

    // Archival fallback: when newest-first account history has advanced past
    // the scan bound, inspect the exact recorded slot locally. A null block is
    // an availability gap, not proof that the write never existed.
    const transactions = await this.exactSlotBlockTransactions(evidence.postedSlot);
    if (!transactions) return { state: "inconclusive" };
    const block = { transactions };
    for (const entry of block.transactions) {
      const shaped = entry as unknown as ParsedTxLike & {
        transaction: ParsedTxLike["transaction"] & { signatures?: string[] };
      };
      const normalized = normalizeWriteProofTransaction({
        ...shaped,
        slot: evidence.postedSlot,
      });
      if (verifyPythWriteTransaction(normalized, evidence).ok) {
        const signature = shaped.transaction.signatures?.[0];
        if (signature) return { state: "verified", signature, slot: evidence.postedSlot };
      }
    }
    return { state: "missing" };
  }

  /**
   * Transactions of the exact slot, decoded as jsonParsed. Uses the raw
   * JSON-RPC method through the connection transport: the web3.js struct
   * validator for getBlock/getParsedBlock only accepts transaction versions
   * of legacy or 0 and throws on the version-1 transactions devnet now
   * produces, even though the verification only needs instruction and meta
   * shape. The raw call keeps the connection auth/fallback middleware and
   * imposes no version opinion. Returns undefined when the block is
   * unavailable (an availability gap, not a negative proof).
   */
  private async exactSlotBlockTransactions(slot: number): Promise<unknown[] | undefined> {
    const rpcRequest = (this.connection as { _rpcRequest?: unknown })._rpcRequest;
    if (typeof rpcRequest === "function") {
      const body = await (
        rpcRequest as (
          method: string,
          args: unknown[],
        ) => Promise<{ result?: { transactions?: unknown[] } | null; error?: unknown }>
      ).call(this.connection, "getBlock", [
        slot,
        {
          encoding: "jsonParsed",
          transactionDetails: "full",
          rewards: false,
          commitment: "confirmed",
          maxSupportedTransactionVersion: 1,
        },
      ]);
      if (body?.error) return undefined;
      const result = body?.result;
      if (!result || !Array.isArray(result.transactions)) return undefined;
      return result.transactions;
    }
    // Test seam / plain-object connections without a transport: the web3.js
    // validator path is acceptable where version-1 blocks never appear.
    const parsed = await this.connection.getParsedBlock(slot, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 1,
    });
    if (!parsed || !Array.isArray(parsed.transactions)) return undefined;
    return parsed.transactions as unknown[];
  }

  /** Compatibility wrapper for callers that only need the verified write. */
  async verifyEvidenceWrite(
    evidence: PriceEvidence,
  ): Promise<{ signature: string; slot: number } | undefined> {
    const result = await this.verifyEvidenceWriteDetailed(evidence);
    return result.state === "verified"
      ? { signature: result.signature, slot: result.slot }
      : undefined;
  }

  /** Find the exact receiver write transaction at the snapshot's postedSlot. */
  private async verifiedWrite(
    snap: PythSnapshot,
  ): Promise<{ signature: string; slot: number } | undefined> {
    const probe = writeProbeFromSnapshot(snap, this.account.toBase58());
    return this.verifyEvidenceWrite(probe);
  }

  /**
   * Read the account while bracketing the read with the latest write signature.
   * If the signature changes across the read, it cannot safely be attached to
   * this snapshot; retry briefly and otherwise omit it rather than misattributing
   * an unrelated transaction.
   */
  private async boundedWrite(
    pending?: Promise<{ signature: string; failed: boolean } | undefined>,
  ): Promise<{ signature: string; failed: boolean } | undefined> {
    const lookup = pending ?? this.latestWrite();
    return Promise.race([lookup, sleep(750).then(() => undefined)]);
  }

  /**
   * Read the price account first; signature attribution is optional audit
   * evidence and must never delay or replace the price observation. The write
   * lookup is started concurrently before the account read, so a matching
   * before/after signature can still be attached when both bounded lookups
   * complete promptly.
   */
  private async readWithConsistentWrite(
    eligible: (snap: PythSnapshot) => boolean,
  ): Promise<{ snap: PythSnapshot; signature?: string }> {
    const beforePending = this.latestWrite();
    let snap: PythSnapshot;
    try {
      snap = await this.read();
    } catch (err) {
      beforePending.catch(() => undefined);
      throw err;
    }
    if (!eligible(snap)) {
      beforePending.catch(() => undefined);
      return { snap };
    }
    const before = await this.boundedWrite(beforePending);
    const after = await this.boundedWrite();
    if (before && after && before.signature === after.signature && !after.failed) {
      return { snap, signature: after.signature };
    }
    return { snap };
  }

  toEvidence(snap: PythSnapshot, source: PriceEvidence["source"]): PriceEvidence {
    return {
      source,
      priceRaw: snap.priceRaw.toString(),
      confRaw: snap.confRaw.toString(),
      emaPriceRaw: snap.emaPriceRaw.toString(),
      emaConfRaw: snap.emaConfRaw.toString(),
      expo: snap.expo,
      priceDecimal: decimalFromRaw(snap.priceRaw, snap.expo),
      publishTime: snap.publishTime,
      prevPublishTime: snap.prevPublishTime,
      feedId: snap.feedId,
      account: this.account.toBase58(),
      slot: snap.slot,
      postedSlot: snap.postedSlot,
      writeAuthority: snap.writeAuthority,
      writeVerification: "unverified",
      accountSha256: snap.accountSha256,
      fetchedAt: Math.floor(Date.now() / 1000),
    };
  }

  /**
   * Capture the round-open price: first receiver-write snapshot observed inside
   * [T - skew, T + tol]. Returns undefined when the feed did not deliver in time.
   */
  async captureOpen(
    T: number,
    openToleranceSecs = OPEN_TOLERANCE_SECS,
    openSkewSecs = OPEN_SKEW_SECS,
  ): Promise<PriceEvidence | undefined> {
    const deadline = (T + openToleranceSecs + 10) * 1000;
    while (Date.now() < deadline) {
      let outcome: { snap: PythSnapshot; signature?: string };
      try {
        outcome = await this.readWithConsistentWrite(
          (candidate) =>
            candidate.publishTime >= T - openSkewSecs &&
            candidate.publishTime <= T + openToleranceSecs,
        );
      } catch (err) {
        if (err instanceof PythReadTimeoutError) {
          await sleep(1000);
          continue;
        }
        throw err;
      }
      const { snap, signature } = outcome;
      if (snap.publishTime >= T - openSkewSecs && snap.publishTime <= T + openToleranceSecs) {
        const evidence = this.toEvidence(snap, "pyth-devnet-receiver");
        return signature ? { ...evidence, signature } : evidence;
      }
      if (snap.publishTime > T + openToleranceSecs) return undefined; // missed it
      await sleep(1000);
    }
    return undefined;
  }

  /**
   * Capture the round-close price: first receiver-write snapshot observed at
   * or after endTs, accepted only within CLOSE_WINDOW. The sparse devnet
   * receiver cannot prove unseen intermediate publisher updates; deployments
   * that need that stronger rule must use a signed historical Pyth source.
   */
  async captureClose(
    endTs: number,
    closeWindowSecs = CLOSE_WINDOW_SECS,
  ): Promise<PriceEvidence | undefined> {
    let outcome: { snap: PythSnapshot; signature?: string };
    try {
      outcome = await this.readWithConsistentWrite(
        (candidate) =>
          candidate.publishTime >= endTs && candidate.publishTime <= endTs + closeWindowSecs,
      );
    } catch (err) {
      // A timed-out read proves nothing either way; the keeper retries inside
      // the close window instead of hanging the round in flight forever.
      if (err instanceof PythReadTimeoutError) return undefined;
      throw err;
    }
    const { snap, signature } = outcome;
    if (snap.publishTime < endTs) return undefined; // stale: keep retrying
    if (snap.publishTime > endTs + closeWindowSecs) return undefined; // too late: refuse
    const evidence = this.toEvidence(snap, "pyth-devnet-receiver");
    return signature ? { ...evidence, signature } : evidence;
  }
}

export function decimalFromRaw(raw: bigint, expo: number): string {
  return priceDecimal(raw, expo);
}

export function sha256(data: Uint8Array): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}
