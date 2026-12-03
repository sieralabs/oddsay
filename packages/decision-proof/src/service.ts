import { DecisionProofError } from "./errors";
import {
  MEMO_PROGRAM_ID,
  PM_AMM_PROGRAM_ID,
  RULE_VERSION,
  SETTLEMENT_CHANNEL_ID,
  USDC_MINT,
  decideWinner,
  feedIdForPair,
  isAssetPair,
  pairForFeedId,
  roundIdForPair,
  roundIdMatchesRule,
  type AssetPair,
} from "./rule";
import {
  computeEvidenceHash,
  computeProofHash,
  parseProofRecord,
  validateStatusChain,
} from "./schema";
import type { ProofStore } from "./store";
import type { FeedEvidence, ProofRecord, Provenance, ResolveTx, Winner } from "./types";

export interface AttachEvidenceInput {
  open: FeedEvidence;
  close: FeedEvidence;
}

export interface ResolveInput {
  keeperWinner: Winner;
  resolveTx: ResolveTx;
  resolvedAt?: string;
}

/** Creates and advances proof records; every write keeps the proof hash current. */
export class DecisionProofService {
  private readonly store: ProofStore;
  private readonly clock: () => Date;

  constructor(options: { store: ProofStore; now?: () => Date }) {
    this.store = options.store;
    this.clock = options.now ?? (() => new Date());
  }

  get(roundId: string): ProofRecord | null {
    return this.store.get(roundId);
  }

  list(): ProofRecord[] {
    return this.store.list();
  }

  createRound(input: { openAtUs: bigint; provenance: Provenance; pair?: AssetPair }): ProofRecord {
    const pair = input.pair ?? "SOL/USD";
    if (!isAssetPair(pair)) {
      throw new DecisionProofError("RULE_INVALID", `unsupported asset pair ${String(pair)}`);
    }
    const roundId = roundIdForPair(input.openAtUs, pair);
    if (this.store.get(roundId) !== null) {
      throw new DecisionProofError("ROUND_ALREADY_EXISTS", roundId);
    }
    const now = this.clock().toISOString();
    const record: ProofRecord = {
      schemaVersion: "oddsay.proof.v1",
      roundId,
      market: { venue: "solana-devnet", pmAmmProgram: PM_AMM_PROGRAM_ID, usdcMint: USDC_MINT },
      rule: {
        version: RULE_VERSION,
        feedId: feedIdForPair(pair),
        channelId: SETTLEMENT_CHANNEL_ID,
        openAtUs: input.openAtUs.toString(),
        closeAtUs: (input.openAtUs + 900_000_000n).toString(),
        tieBreak: "UP",
      },
      status: "closed",
      evidence: { open: null, close: null },
      resolution: { keeperWinner: null, resolveTx: null, claimTx: null, resolvedAt: null },
      provenance: input.provenance,
      createdAt: now,
      updatedAt: now,
      proofHash: null,
    };
    return this.save(record);
  }

  attachEvidence(roundId: string, evidence: AttachEvidenceInput): ProofRecord {
    const record = this.require(roundId);
    if (record.status !== "closed") {
      throw new DecisionProofError("STATUS_CHAIN_INVALID", `${record.status} cannot take evidence`);
    }
    for (const [side, feed] of [
      ["open", evidence.open],
      ["close", evidence.close],
    ] as const) {
      const expected = side === "open" ? record.rule.openAtUs : record.rule.closeAtUs;
      if (feed.channelTimestampUs !== expected) {
        throw new DecisionProofError(
          "RULE_INVALID",
          `${side} payload stamped ${feed.channelTimestampUs}, round expects ${expected}`,
        );
      }
      if (feed.feedId !== record.rule.feedId || feed.channelId !== record.rule.channelId) {
        throw new DecisionProofError(
          "RULE_INVALID",
          `${side} payload is feed ${feed.feedId} on channel ${feed.channelId}, rule is ${record.rule.feedId}/${record.rule.channelId}`,
        );
      }
    }
    const next: ProofRecord = {
      ...record,
      status: "evidence_verified",
      evidence: { open: evidence.open, close: evidence.close },
      updatedAt: this.clock().toISOString(),
    };
    return this.save(next);
  }

  resolve(roundId: string, input: ResolveInput): ProofRecord {
    const record = this.require(roundId);
    if (record.status !== "evidence_verified") {
      throw new DecisionProofError("STATUS_CHAIN_INVALID", `${record.status} cannot be resolved`);
    }
    // The keeper's winner must match the signed payloads: a resolve that
    // records a different winner than the evidence proves is a claim the
    // verifier would reject, so fail here instead of persisting it.
    const openEvidence = record.evidence.open;
    const closeEvidence = record.evidence.close;
    if (openEvidence === null || closeEvidence === null) {
      throw new DecisionProofError("EVIDENCE_MISSING", "evidence_verified record has no evidence");
    }
    const recomputedWinner = decideWinner(openEvidence.price, closeEvidence.price);
    if (input.keeperWinner !== recomputedWinner) {
      throw new DecisionProofError(
        "CLAIM_MISMATCH",
        `keeper claimed ${input.keeperWinner}, signed payloads give ${recomputedWinner}`,
      );
    }
    // A resolve may not be persisted with a memo that does not anchor this
    // round's evidence: the memo is the on-chain link between the resolve
    // transaction and the signed payloads. Without it, a later verifier
    // cannot tell this resolve apart from any other transaction.
    const expectedMemo = `oddsay:evidence:${computeEvidenceHash(record)}`;
    if (input.resolveTx.proofMemo === null || !input.resolveTx.proofMemo.includes(expectedMemo)) {
      throw new DecisionProofError(
        "RESOLVE_TX_UNVERIFIED",
        "resolveTx.proofMemo does not anchor this round's evidence hash",
      );
    }
    const next: ProofRecord = {
      ...record,
      status: "authority_resolved",
      resolution: {
        keeperWinner: input.keeperWinner,
        resolveTx: { ...input.resolveTx, proofMemo: input.resolveTx.proofMemo },
        claimTx: null,
        resolvedAt: input.resolvedAt ?? this.clock().toISOString(),
      },
      updatedAt: this.clock().toISOString(),
    };
    return this.save(next);
  }

  claim(roundId: string, claimTx: string): ProofRecord {
    const record = this.require(roundId);
    if (record.status !== "authority_resolved") {
      throw new DecisionProofError("STATUS_CHAIN_INVALID", `${record.status} cannot be claimed`);
    }
    if (!/^[1-9A-HJ-NP-Za-km-z]{64,120}$/.test(claimTx)) {
      throw new DecisionProofError("SCHEMA_INVALID", "claimTx is not a base58 signature");
    }
    const next: ProofRecord = {
      ...record,
      status: "claimed",
      resolution: { ...record.resolution, claimTx },
      updatedAt: this.clock().toISOString(),
    };
    return this.save(next);
  }

  /** Full memo a resolve transaction should carry for this round. */
  memoFor(roundId: string): string {
    const record = this.require(roundId);
    return `oddsay:evidence:${computeEvidenceHash(record)}`;
  }

  private require(roundId: string): ProofRecord {
    const record = this.store.get(roundId);
    if (record === null) {
      throw new DecisionProofError("ROUND_NOT_FOUND", roundId);
    }
    return record;
  }

  private save(record: ProofRecord): ProofRecord {
    // Hash the parsed (declared-fields-only) record: extra keys on the input
    // would otherwise be hashed but never stored, breaking later verification.
    const base = parseProofRecord({ ...record, proofHash: null });
    const withHash: ProofRecord = { ...base, proofHash: computeProofHash(base) };
    const parsed = parseProofRecord(withHash);
    validateStatusChain(parsed);
    if (
      pairForFeedId(parsed.rule.feedId) === null ||
      parsed.rule.channelId !== SETTLEMENT_CHANNEL_ID
    ) {
      throw new DecisionProofError("RULE_INVALID", "unsupported feed/channel");
    }
    if (!roundIdMatchesRule(parsed.roundId, parsed.rule.feedId, BigInt(parsed.rule.openAtUs))) {
      throw new DecisionProofError(
        "RULE_INVALID",
        "roundId does not match the rule feed and open stamp",
      );
    }
    this.store.put(parsed);
    return parsed;
  }
}

export { MEMO_PROGRAM_ID };
