export type Winner = "UP" | "DOWN";
import type { ResolveMemoCheck } from "./resolve-tx";
export type Network = "solana-devnet";
export type ProofStatus = "closed" | "evidence_verified" | "authority_resolved" | "claimed";
export type ProvenanceKind = "live" | "labelled-replay";

export interface DecimalPrice {
  /** Signed integer mantissa as a decimal string (never a float). */
  mantissa: string;
  /** Power-of-ten exponent, Pyth style (e.g. -8 for SOL/USD). */
  exponent: number;
}

export interface MarketRef {
  venue: Network;
  pmAmmProgram: string;
  usdcMint: string;
}

export interface RuleRef {
  version: string;
  feedId: number;
  channelId: number;
  /** Round open stamp in microseconds since epoch, decimal string. */
  openAtUs: string;
  /** Round close stamp (openAtUs + 900s), decimal string. */
  closeAtUs: string;
  tieBreak: "UP";
}

export interface FeedEvidence {
  feedId: number;
  channelId: number;
  /** Signed payload channel timestamp, microseconds. */
  channelTimestampUs: string;
  /** Pyth feed-update timestamp inside the signed payload, microseconds. */
  feedUpdateTimestampUs: string;
  price: DecimalPrice;
  confidence: DecimalPrice;
  exponent: number;
  publisherCount: number | null;
  /** Full signed Pyth Pro "solana" envelope, hex. */
  payloadHex: string;
  /** sha256 of the envelope bytes, hex. */
  payloadHash: string;
  parser: "oddsay/lazer-solana-v1";
}

export interface Retrieval {
  endpoint: string;
  authenticated: boolean;
  httpStatus: number;
  fetchedAt: string;
}

export interface Provenance {
  kind: ProvenanceKind;
  note: string;
  retrieval: Retrieval | null;
  /** Public key (hex) that signed the evidence when kind is 'labelled-replay'. */
  fixtureSigner: string | null;
}

export interface ResolveTx {
  signature: string;
  network: Network;
  /** Memo the resolve transaction carries, e.g. "oddsay:evidence:<hex>". */
  proofMemo: string | null;
  /** True for fixtures: signature is not a real devnet transaction. */
  synthetic: boolean;
}

export interface Resolution {
  keeperWinner: Winner | null;
  resolveTx: ResolveTx | null;
  claimTx: string | null;
  resolvedAt: string | null;
}

export interface ProofRecord {
  schemaVersion: "oddsay.proof.v1";
  roundId: string;
  market: MarketRef;
  rule: RuleRef;
  status: ProofStatus;
  evidence: { open: FeedEvidence | null; close: FeedEvidence | null };
  resolution: Resolution;
  provenance: Provenance;
  createdAt: string;
  updatedAt: string;
  /** sha256 of the canonical record without this field. */
  proofHash: string | null;
}

export type VerifyFailureCode =
  | "SCHEMA_INVALID"
  | "RULE_INVALID"
  | "STATUS_CHAIN_INVALID"
  | "EVIDENCE_MISSING"
  | "PAYLOAD_TOO_SHORT"
  | "PAYLOAD_MAGIC_MISMATCH"
  | "PAYLOAD_LENGTH_MISMATCH"
  | "PAYLOAD_TRAILING_BYTES"
  | "PAYLOAD_PROPERTY_UNKNOWN"
  | "PAYLOAD_FEED_MISSING"
  | "PAYLOAD_PROPERTY_MISSING"
  | "PAYLOAD_VALUE_ZERO"
  | "SIGNATURE_INVALID"
  | "SIGNER_UNTRUSTED"
  | "EVIDENCE_TAMPERED"
  | "STALE_EVIDENCE"
  | "CONFIDENCE_TOO_WIDE"
  | "FIXTURE_NOT_LIVE"
  | "RESOLVE_TX_UNVERIFIED"
  | "CLAIM_MISMATCH";

export interface VerifyFailure {
  code: VerifyFailureCode;
  field: string;
  detail: string;
}

export interface EvidenceSummary {
  signerHex: string;
  payloadHash: string;
  channelTimestampUs: string;
  feedUpdateTimestampUs: string;
  price: DecimalPrice;
  confidence: DecimalPrice;
  confidenceBps: string;
}

export interface VerifyOk {
  ok: true;
  status: "verified-live" | "labelled-replay";
  winner: Winner;
  keeperWinner: Winner;
  matchesKeeper: true;
  evidenceTrust: "publisher-set" | "fixture";
  open: EvidenceSummary;
  close: EvidenceSummary;
  evidenceHash: string;
  proofHash: string;
  resolveTx: { signature: string; memoConfirmed: boolean };
}

export interface VerifyFail {
  ok: false;
  status: "unverifiable";
  reasons: VerifyFailure[];
  recomputedWinner: Winner | null;
  proofHash: string | null;
}

export type VerifyResult = VerifyOk | VerifyFail;

export type VerifyMode = "live" | "replay";

export interface VerifyOptions {
  /** 'live' refuses fixtures and requires an anchored signer; 'replay' labels the result. */
  mode?: VerifyMode;
  /** Pyth Pro publisher public keys (hex) trusted for live settlement. */
  trustedPublisherKeys?: readonly string[];
  /**
   * Memo evidence for the resolve transaction, produced by checkResolveMemo
   * (finalized, successful tx whose SPL Memo carries the expected memo).
   * Live mode requires memoMatched. This is memo evidence only: it does NOT
   * prove the transaction invoked a settlement program or settled the round
   * and winner, because no settlement instruction layout is defined here.
   */
  resolveTxMemo?: ResolveMemoCheck;
  /** Expected memo on the resolve transaction; checked when set. */
  expectedProofMemo?: string;
}
