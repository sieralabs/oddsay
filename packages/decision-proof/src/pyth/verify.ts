import {
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";
import { toHex } from "../canonical";
import { DecisionProofError } from "../errors";
import { decodeSolanaEnvelope, type SolanaEnvelope } from "./envelope";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function toSpki(publicKey: Uint8Array): Buffer {
  if (publicKey.length !== 32) {
    throw new DecisionProofError(
      "SIGNATURE_INVALID",
      `ed25519 public key is ${publicKey.length} bytes, expected 32`,
    );
  }
  return Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKey)]);
}

/** Sign with ed25519. Used by the labelled-replay fixture signer only. */
export function signEd25519(seed: Uint8Array, message: Uint8Array): Uint8Array {
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(seed)]),
    format: "der",
    type: "pkcs8",
  });
  return new Uint8Array(cryptoSign(null, Buffer.from(message), privateKey));
}

/** Derive the 32-byte ed25519 public key (hex) from a 32-byte seed. */
export function ed25519PublicKeyHexFromSeed(seed: Uint8Array): string {
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(seed)]),
    format: "der",
    type: "pkcs8",
  });
  const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" }) as Buffer;
  return toHex(new Uint8Array(spki.subarray(spki.length - 32)));
}

export function verifyEd25519(
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): boolean {
  try {
    if (signature.length !== 64) {
      return false;
    }
    return cryptoVerify(
      null,
      Buffer.from(message),
      { key: toSpki(publicKey), format: "der", type: "spki" },
      Buffer.from(signature),
    );
  } catch {
    return false;
  }
}

export interface VerifiedEnvelope {
  envelope: SolanaEnvelope;
  signerHex: string;
  signatureValid: boolean;
}

/** Decode an envelope and check its embedded ed25519 signature over the payload bytes. */
export function verifyEnvelopeSignature(bytes: Uint8Array): VerifiedEnvelope {
  const envelope = decodeSolanaEnvelope(bytes);
  const signatureValid = verifyEd25519(envelope.publicKey, envelope.message, envelope.signature);
  return { envelope, signerHex: toHex(envelope.publicKey), signatureValid };
}

export function normalizeKeyHex(key: string): string {
  return key.toLowerCase().replace(/^0x/, "");
}

export function isTrustedSigner(
  signerHex: string,
  trustedPublisherKeys: readonly string[] | undefined,
): boolean {
  if (trustedPublisherKeys === undefined || trustedPublisherKeys.length === 0) {
    return false;
  }
  const normalized = normalizeKeyHex(signerHex);
  return trustedPublisherKeys.some((key) => normalizeKeyHex(key) === normalized);
}
