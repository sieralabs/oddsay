/**
 * Ed25519 evidence attestation for round-local oracle captures.
 *
 * The attestation is not an oracle proof and does not make the receiver-write
 * boundary canonical. It proves that the builder key selected this exact
 * evidence for this exact round/label; a writer who can edit rounds.json but
 * cannot use the builder key cannot substitute another authentic price inside
 * the same window after capture.
 */
import * as crypto from "node:crypto";
import { Keypair, PublicKey } from "@solana/web3.js";
import { PriceEvidence, RoundRecord } from "./rounds";
import { PYTH_RECEIVER_PROGRAM_ID } from "./config";

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const SCHEME = "ed25519-evidence-v1" as const;

function privateKeyFromSolana(secretKey: Uint8Array): crypto.KeyObject {
  if (secretKey.length !== 64) throw new Error("solana secret key must be 64 bytes");
  return crypto.createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(secretKey.subarray(0, 32))]),
    format: "der",
    type: "pkcs8",
  });
}

function publicKeyFromSolana(publicKey: PublicKey): crypto.KeyObject {
  return crypto.createPublicKey({
    key: Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(publicKey.toBytes())]),
    format: "der",
    type: "spki",
  });
}

/** Canonical payload covered by the attestation. Verification metadata is deliberately excluded. */
export function canonicalEvidencePayload(
  rec: Pick<RoundRecord, "roundId" | "marketId" | "kind" | "T" | "endTs">,
  label: "open" | "close",
  evidence: PriceEvidence,
): string {
  return JSON.stringify([
    "oddsay:evidence:v1",
    rec.roundId,
    rec.marketId,
    rec.kind,
    rec.T,
    rec.endTs,
    label,
    PYTH_RECEIVER_PROGRAM_ID.toBase58(),
    evidence.source,
    evidence.priceRaw,
    evidence.confRaw,
    evidence.emaPriceRaw ?? null,
    evidence.emaConfRaw ?? null,
    evidence.expo,
    evidence.priceDecimal,
    evidence.publishTime,
    evidence.prevPublishTime,
    evidence.feedId,
    evidence.account,
    evidence.slot,
    evidence.postedSlot ?? null,
    evidence.writeAuthority ?? null,
    evidence.accountSha256,
    evidence.fetchedAt,
  ]);
}

export function signEvidence(
  rec: Pick<RoundRecord, "roundId" | "marketId" | "kind" | "T" | "endTs">,
  label: "open" | "close",
  evidence: PriceEvidence,
  signer: Keypair,
): NonNullable<PriceEvidence["evidenceAttestation"]> {
  const payload = Buffer.from(canonicalEvidencePayload(rec, label, evidence));
  const signature = crypto.sign(null, payload, privateKeyFromSolana(signer.secretKey));
  return {
    scheme: SCHEME,
    signer: signer.publicKey.toBase58(),
    signature: signature.toString("base64"),
  };
}

export function verifyEvidenceAttestation(
  rec: Pick<RoundRecord, "roundId" | "marketId" | "kind" | "T" | "endTs">,
  label: "open" | "close",
  evidence: PriceEvidence,
  expectedSigner: string,
): boolean {
  const attestation = evidence.evidenceAttestation;
  if (
    !attestation ||
    attestation.scheme !== SCHEME ||
    attestation.signer !== expectedSigner ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(attestation.signature)
  ) {
    return false;
  }
  try {
    return crypto.verify(
      null,
      Buffer.from(canonicalEvidencePayload(rec, label, evidence)),
      publicKeyFromSolana(new PublicKey(expectedSigner)),
      Buffer.from(attestation.signature, "base64"),
    );
  } catch {
    return false;
  }
}
