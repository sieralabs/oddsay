import { fromHex, sha256Hex } from "./canonical";
import { DecisionProofError } from "./errors";
import { decodeLazerPayload, findFeed } from "./pyth/envelope";
import { isTrustedSigner, verifyEnvelopeSignature } from "./pyth/verify";
import {
  confidenceBps,
  confidenceWithinLimit,
  decideWinner,
  isRoundBoundary,
  MAX_CONFIDENCE_BPS,
  MAX_FEED_AGE_US,
  ROUND_US,
  RULE_VERSION,
  SETTLEMENT_CHANNEL_ID,
  pairForFeedId,
  roundIdForPair,
  roundIdMatchesRule,
} from "./rule";
import { computeEvidenceHash, computeProofHash, parseProofRecord } from "./schema";
import type {
  DecimalPrice,
  EvidenceSummary,
  ProofRecord,
  VerifyFailure,
  VerifyFailureCode,
  VerifyOptions,
  VerifyResult,
} from "./types";

function failure(code: VerifyFailureCode, field: string, detail: string): VerifyFailure {
  return { code, field, detail };
}

const VERIFY_FAILURE_CODES = new Set<VerifyFailureCode>([
  "PAYLOAD_TOO_SHORT",
  "PAYLOAD_MAGIC_MISMATCH",
  "PAYLOAD_LENGTH_MISMATCH",
  "PAYLOAD_TRAILING_BYTES",
  "PAYLOAD_PROPERTY_UNKNOWN",
  "PAYLOAD_FEED_MISSING",
  "PAYLOAD_PROPERTY_MISSING",
  "PAYLOAD_VALUE_ZERO",
  "SIGNATURE_INVALID",
  "STATUS_CHAIN_INVALID",
]);

function failureFromError(error: unknown, field: string): VerifyFailure {
  if (
    error instanceof DecisionProofError &&
    VERIFY_FAILURE_CODES.has(error.code as VerifyFailureCode)
  ) {
    return failure(error.code as VerifyFailureCode, field, error.detail ?? error.message);
  }
  return failure("SCHEMA_INVALID", field, error instanceof Error ? error.message : String(error));
}

interface EvidenceCheck {
  summary: EvidenceSummary;
  price: DecimalPrice;
}

/**
 * Independently verify one round's evidence and the keeper's claim.
 * Never guesses: any failed check returns ok:false with every reason found.
 */
export function verifyProofRecord(value: unknown, options: VerifyOptions = {}): VerifyResult {
  const mode = options.mode ?? "live";
  let record: ProofRecord;
  try {
    record = parseProofRecord(value);
  } catch (error) {
    return {
      ok: false,
      status: "unverifiable",
      reasons: [failureFromError(error, "$")],
      recomputedWinner: null,
      proofHash: null,
    };
  }

  const reasons: VerifyFailure[] = [];
  const rule = record.rule;

  if (rule.version !== RULE_VERSION) {
    reasons.push(failure("RULE_INVALID", "rule.version", `unsupported rule ${rule.version}`));
  }
  const openAtUs = BigInt(rule.openAtUs);
  const closeAtUs = BigInt(rule.closeAtUs);
  if (!isRoundBoundary(openAtUs)) {
    reasons.push(
      failure("RULE_INVALID", "rule.openAtUs", `${rule.openAtUs} is not on a 900s UTC boundary`),
    );
  }
  if (closeAtUs !== openAtUs + ROUND_US) {
    reasons.push(
      failure("RULE_INVALID", "rule.closeAtUs", `close ${rule.closeAtUs} != open + 900s`),
    );
  }
  const rulePair = pairForFeedId(rule.feedId);
  if (rulePair === null || rule.channelId !== SETTLEMENT_CHANNEL_ID) {
    reasons.push(
      failure(
        "RULE_INVALID",
        "rule.feedId",
        `unsupported feed ${rule.feedId} on channel ${rule.channelId}; expected a supported ODDSAY pair feed on channel ${SETTLEMENT_CHANNEL_ID}`,
      ),
    );
  }
  if (!roundIdMatchesRule(record.roundId, rule.feedId, openAtUs)) {
    const expectedRoundId =
      rulePair !== null && isRoundBoundary(openAtUs) ? roundIdForPair(openAtUs, rulePair) : null;
    reasons.push(
      failure(
        "RULE_INVALID",
        "roundId",
        expectedRoundId === null
          ? "roundId does not match the rule feed and open stamp"
          : `expected ${expectedRoundId} for feed ${rule.feedId} and open ${rule.openAtUs}`,
      ),
    );
  }
  const computedProofHash = computeProofHash(record);
  if (record.proofHash !== null && record.proofHash !== computedProofHash) {
    reasons.push(
      failure(
        "EVIDENCE_TAMPERED",
        "$.proofHash",
        `record hash ${record.proofHash} does not match its content`,
      ),
    );
  }
  if (record.provenance.kind === "live" && mode === "live") {
    if (record.provenance.retrieval === null || !record.provenance.retrieval.authenticated) {
      reasons.push(
        failure(
          "FIXTURE_NOT_LIVE",
          "provenance",
          "live records require an authenticated retrieval",
        ),
      );
    }
  }
  if (record.provenance.kind === "labelled-replay" && mode === "live") {
    reasons.push(
      failure(
        "FIXTURE_NOT_LIVE",
        "provenance",
        `labelled replay cannot settle live: ${record.provenance.note}`,
      ),
    );
  }
  if (record.status !== "authority_resolved" && record.status !== "claimed") {
    reasons.push(
      failure(
        "STATUS_CHAIN_INVALID",
        "status",
        `status ${record.status} has no resolution to verify`,
      ),
    );
  }

  const openCheck = checkEvidence(record, "open", openAtUs, mode, options, reasons);
  const closeCheck = checkEvidence(record, "close", closeAtUs, mode, options, reasons);

  let recomputedWinner: "UP" | "DOWN" | null = null;
  if (openCheck !== null && closeCheck !== null) {
    recomputedWinner = decideWinner(openCheck.price, closeCheck.price);
  }

  if (record.resolution.keeperWinner === null) {
    reasons.push(failure("CLAIM_MISMATCH", "resolution.keeperWinner", "no keeper winner recorded"));
  } else if (recomputedWinner !== null && recomputedWinner !== record.resolution.keeperWinner) {
    reasons.push(
      failure(
        "CLAIM_MISMATCH",
        "resolution.keeperWinner",
        `keeper claimed ${record.resolution.keeperWinner}, signed payloads give ${recomputedWinner}`,
      ),
    );
  }

  const resolveTx = record.resolution.resolveTx;
  const evidenceHash = computeEvidenceHash(record);
  if (resolveTx === null) {
    reasons.push(
      failure("RESOLVE_TX_UNVERIFIED", "resolution.resolveTx", "no resolve transaction recorded"),
    );
  } else {
    if (mode === "live") {
      if (resolveTx.synthetic) {
        reasons.push(
          failure("RESOLVE_TX_UNVERIFIED", "resolution.resolveTx", "synthetic fixture transaction"),
        );
      } else if (options.resolveTxMemo?.memoMatched !== true) {
        reasons.push(
          failure(
            "RESOLVE_TX_UNVERIFIED",
            "resolution.resolveTx",
            "resolve tx memo was not confirmed on devnet",
          ),
        );
      } else if (options.resolveTxMemo.signature !== resolveTx.signature) {
        reasons.push(
          failure(
            "RESOLVE_TX_UNVERIFIED",
            "resolution.resolveTx",
            "memo check was for a different transaction",
          ),
        );
      } else if (
        options.resolveTxMemo.memo === undefined ||
        !options.resolveTxMemo.memo.includes(`oddsay:evidence:${evidenceHash}`)
      ) {
        reasons.push(
          failure(
            "RESOLVE_TX_UNVERIFIED",
            "resolution.resolveTx",
            "memo check was for a different round",
          ),
        );
      }
      if (resolveTx.proofMemo === null) {
        reasons.push(
          failure(
            "RESOLVE_TX_UNVERIFIED",
            "resolution.resolveTx.proofMemo",
            "live resolve tx has no evidence memo",
          ),
        );
      } else if (!resolveTx.proofMemo.includes(`oddsay:evidence:${evidenceHash}`)) {
        reasons.push(
          failure(
            "RESOLVE_TX_UNVERIFIED",
            "resolution.resolveTx.proofMemo",
            "memo does not anchor this evidence hash",
          ),
        );
      }
    }
    if (
      options.expectedProofMemo !== undefined &&
      resolveTx.proofMemo !== options.expectedProofMemo
    ) {
      reasons.push(
        failure(
          "RESOLVE_TX_UNVERIFIED",
          "resolution.resolveTx.proofMemo",
          `memo ${resolveTx.proofMemo ?? "missing"} != expected ${options.expectedProofMemo}`,
        ),
      );
    }
  }

  const proofHash = computedProofHash;
  if (reasons.length > 0) {
    // A computed winner is only reported when the keeper claim is the sole
    // failure: anything else can make the signed bytes themselves doubtful.
    const onlyClaimMismatch = reasons.every((reason) => reason.code === "CLAIM_MISMATCH");
    return {
      ok: false,
      status: "unverifiable",
      reasons,
      recomputedWinner: onlyClaimMismatch ? recomputedWinner : null,
      proofHash,
    };
  }

  if (
    openCheck === null ||
    closeCheck === null ||
    record.resolution.keeperWinner === null ||
    recomputedWinner === null
  ) {
    return {
      ok: false,
      status: "unverifiable",
      reasons: [failure("CLAIM_MISMATCH", "resolution.keeperWinner", "cannot recompute a winner")],
      recomputedWinner,
      proofHash,
    };
  }

  return {
    ok: true,
    status: mode === "live" ? "verified-live" : "labelled-replay",
    winner: recomputedWinner,
    keeperWinner: record.resolution.keeperWinner,
    matchesKeeper: true,
    evidenceTrust: mode === "live" ? "publisher-set" : "fixture",
    open: openCheck.summary,
    close: closeCheck.summary,
    evidenceHash,
    proofHash,
    resolveTx: {
      signature: resolveTx?.signature ?? "",
      memoConfirmed: mode === "live" && options.resolveTxMemo?.memoMatched === true,
    },
  };
}

function checkEvidence(
  record: ProofRecord,
  side: "open" | "close",
  expectedTimestampUs: bigint,
  mode: VerifyOptions["mode"],
  options: VerifyOptions,
  reasons: VerifyFailure[],
): EvidenceCheck | null {
  const field = `evidence.${side}`;
  const evidence = record.evidence[side];
  if (evidence === null) {
    reasons.push(failure("EVIDENCE_MISSING", field, `${side} payload missing`));
    return null;
  }

  let bytes: Uint8Array;
  try {
    bytes = fromHex(evidence.payloadHex, field);
  } catch (error) {
    reasons.push(
      failure(
        "EVIDENCE_TAMPERED",
        `${field}.payloadHex`,
        error instanceof Error ? error.message : "bad hex",
      ),
    );
    return null;
  }

  const payloadHash = sha256Hex(bytes);
  if (payloadHash !== evidence.payloadHash) {
    reasons.push(
      failure(
        "EVIDENCE_TAMPERED",
        `${field}.payloadHash`,
        `expected ${payloadHash}, record says ${evidence.payloadHash}`,
      ),
    );
  }

  let envelope;
  try {
    envelope = verifyEnvelopeSignature(bytes);
  } catch (error) {
    reasons.push(failureFromError(error, field));
    return null;
  }
  if (!envelope.signatureValid) {
    reasons.push(
      failure(
        "SIGNATURE_INVALID",
        field,
        "ed25519 signature does not verify over the payload bytes",
      ),
    );
  }

  try {
    const payload = decodeLazerPayload(envelope.envelope.message);
    const feed = findFeed(payload, record.rule.feedId);

    if (payload.timestampUs !== expectedTimestampUs) {
      reasons.push(
        failure(
          "EVIDENCE_TAMPERED",
          `${field}.channelTimestampUs`,
          `signed payload is stamped ${payload.timestampUs}, round ${side} expects ${expectedTimestampUs}`,
        ),
      );
    } else if (evidence.channelTimestampUs !== expectedTimestampUs.toString()) {
      reasons.push(
        failure(
          "EVIDENCE_TAMPERED",
          `${field}.channelTimestampUs`,
          "record does not match the signed payload",
        ),
      );
    }
    if (payload.channelId !== SETTLEMENT_CHANNEL_ID) {
      reasons.push(
        failure(
          "RULE_INVALID",
          `${field}.channelId`,
          `payload is from channel ${payload.channelId}, expected ${SETTLEMENT_CHANNEL_ID}`,
        ),
      );
    }
    if (payload.channelId !== evidence.channelId) {
      reasons.push(
        failure(
          "EVIDENCE_TAMPERED",
          `${field}.channelId`,
          "record does not match the signed payload",
        ),
      );
    }
    if (feed.feedUpdateTimestampUs === null) {
      reasons.push(
        failure(
          "PAYLOAD_PROPERTY_MISSING",
          `${field}.feedUpdateTimestampUs`,
          "feed update timestamp absent",
        ),
      );
    } else {
      if (evidence.feedUpdateTimestampUs !== feed.feedUpdateTimestampUs.toString()) {
        reasons.push(
          failure(
            "EVIDENCE_TAMPERED",
            `${field}.feedUpdateTimestampUs`,
            "record does not match the signed payload",
          ),
        );
      }
      const age =
        payload.timestampUs > feed.feedUpdateTimestampUs
          ? payload.timestampUs - feed.feedUpdateTimestampUs
          : feed.feedUpdateTimestampUs - payload.timestampUs;
      if (age > MAX_FEED_AGE_US) {
        reasons.push(
          failure(
            "STALE_EVIDENCE",
            `${field}.feedUpdateTimestampUs`,
            `feed updated ${age}us away from the channel stamp, limit ${MAX_FEED_AGE_US}`,
          ),
        );
      }
    }
    if (feed.price === null || feed.exponent === null || feed.confidence === null) {
      reasons.push(
        failure(
          "PAYLOAD_PROPERTY_MISSING",
          `${field}.price`,
          "price, confidence or exponent absent from the signed payload",
        ),
      );
      return null;
    }
    const signedPrice: DecimalPrice = { mantissa: feed.price.toString(), exponent: feed.exponent };
    const signedConfidence: DecimalPrice = {
      mantissa: feed.confidence.toString(),
      exponent: feed.exponent,
    };
    if (
      evidence.feedId !== feed.feedId ||
      evidence.price.mantissa !== signedPrice.mantissa ||
      evidence.price.exponent !== signedPrice.exponent ||
      evidence.confidence.mantissa !== signedConfidence.mantissa ||
      evidence.confidence.exponent !== signedConfidence.exponent ||
      evidence.exponent !== feed.exponent
    ) {
      reasons.push(
        failure(
          "EVIDENCE_TAMPERED",
          `${field}.price`,
          "record values differ from the signed payload",
        ),
      );
    }
    let bps = 0n;
    let withinLimit = true;
    try {
      // Exact comparison: confidenceBps floors, so 50.9 bps must not pass.
      withinLimit = confidenceWithinLimit(signedPrice, signedConfidence);
      bps = confidenceBps(signedPrice, signedConfidence);
    } catch (error) {
      reasons.push(failureFromError(error, `${field}.confidence`));
      withinLimit = false;
    }
    if (!withinLimit) {
      reasons.push(
        failure(
          "CONFIDENCE_TOO_WIDE",
          `${field}.confidence`,
          `${bps} bps exceeds the ${MAX_CONFIDENCE_BPS} bps limit`,
        ),
      );
    }
    if (evidence.publisherCount !== feed.publisherCount) {
      reasons.push(
        failure(
          "EVIDENCE_TAMPERED",
          `${field}.publisherCount`,
          "record does not match the signed payload",
        ),
      );
    }

    const trusted =
      mode === "live"
        ? isTrustedSigner(envelope.signerHex, options.trustedPublisherKeys)
        : record.provenance.fixtureSigner === null
          ? isTrustedSigner(envelope.signerHex, options.trustedPublisherKeys)
          : record.provenance.fixtureSigner === envelope.signerHex;
    if (!trusted) {
      reasons.push(
        failure(
          "SIGNER_UNTRUSTED",
          field,
          mode === "live"
            ? `signer ${envelope.signerHex} is not in the configured publisher set`
            : `signer ${envelope.signerHex} is not the declared fixture signer`,
        ),
      );
    }

    return {
      price: signedPrice,
      summary: {
        signerHex: envelope.signerHex,
        payloadHash,
        channelTimestampUs: payload.timestampUs.toString(),
        feedUpdateTimestampUs:
          feed.feedUpdateTimestampUs?.toString() ?? evidence.feedUpdateTimestampUs,
        price: signedPrice,
        confidence: signedConfidence,
        confidenceBps: bps.toString(),
      },
    };
  } catch (error) {
    reasons.push(failureFromError(error, field));
    return null;
  }
}

export { verifyProofRecord as verifyProof };
