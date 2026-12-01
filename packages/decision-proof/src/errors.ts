export type ProofErrorCode =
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
  | "SCHEMA_INVALID"
  | "RULE_INVALID"
  | "STATUS_CHAIN_INVALID"
  | "ROUND_NOT_FOUND"
  | "ROUND_ALREADY_EXISTS"
  | "EVIDENCE_TAMPERED"
  | "EVIDENCE_MISSING"
  | "STALE_EVIDENCE"
  | "CONFIDENCE_TOO_WIDE"
  | "CLAIM_MISMATCH"
  | "FIXTURE_NOT_LIVE"
  | "RESOLVE_TX_UNVERIFIED";

export class DecisionProofError extends Error {
  readonly code: ProofErrorCode;
  readonly detail?: string;

  constructor(code: ProofErrorCode, detail?: string) {
    super(detail === undefined ? code : `${code}: ${detail}`);
    this.name = "DecisionProofError";
    this.code = code;
    this.detail = detail;
  }
}
