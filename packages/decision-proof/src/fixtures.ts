import { sha256Hex, toHex } from "./canonical";
import { DecisionProofError } from "./errors";
import { encodeLazerPayload, SOLANA_FORMAT_MAGIC } from "./pyth/envelope";
import { ed25519PublicKeyHexFromSeed, signEd25519 } from "./pyth/verify";
import {
  SETTLEMENT_CHANNEL_ID,
  SOL_USD_FEED_ID,
  feedIdForPair,
  roundIdForPair,
  type AssetPair,
} from "./rule";
import { DecisionProofService } from "./service";
import { MemoryProofStore } from "./store";
import type { FeedEvidence, ProofRecord, ProvenanceKind } from "./types";

/**
 * TEST/DEMO ONLY. This seed signs the labelled replay fixtures. It is committed
 * on purpose so anyone can reproduce the fixture payloads, and it is never a
 * Pyth publisher key: live verification refuses it (FIXTURE_NOT_LIVE).
 */
export const FIXTURE_SIGNER_SEED_HEX =
  "6f646473617921666978747572652d7369676e65722d6b65792d303030303030";

export const FIXTURE_NOTE =
  "Labelled replay: fixture payloads signed with the committed ODDSAY test key; not Pyth Pro network output.";

function seed(): Uint8Array {
  const bytes = new Uint8Array(32);
  const hex = FIXTURE_SIGNER_SEED_HEX;
  for (let i = 0; i < 32; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/** Full Pyth Pro "solana" envelope: magic | signature | publisher key | length | message. */
export function buildSolanaEnvelope(signerSeed: Uint8Array, message: Uint8Array): Uint8Array {
  const signature = signEd25519(signerSeed, message);
  const publicKey = Buffer.from(ed25519PublicKeyHexFromSeed(signerSeed), "hex");
  const out = new Uint8Array(4 + 64 + 32 + 2 + message.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, SOLANA_FORMAT_MAGIC, true);
  out.set(signature, 4);
  out.set(publicKey, 68);
  new DataView(out.buffer).setUint16(100, message.length, true);
  out.set(message, 102);
  return out;
}

export interface BuildEvidenceInput {
  channelTimestampUs: bigint;
  priceMantissa: bigint;
  confidenceMantissa?: bigint;
  feedUpdateTimestampUs?: bigint;
  publisherCount?: number;
  exponent?: number;
  feedId?: number;
  channelId?: number;
}

/** Encode, sign and hash one feed snapshot into a FeedEvidence record entry. */
export function buildFeedEvidence(input: BuildEvidenceInput): FeedEvidence {
  const feedId = input.feedId ?? SOL_USD_FEED_ID;
  const channelId = input.channelId ?? SETTLEMENT_CHANNEL_ID;
  const feedUpdateTimestampUs = input.feedUpdateTimestampUs ?? input.channelTimestampUs - 300_000n;
  const confidenceMantissa = input.confidenceMantissa ?? 3_000_000n; // 0.03 at exponent -8
  const exponent = input.exponent ?? -8;
  const payload = encodeLazerPayload({
    timestampUs: input.channelTimestampUs,
    channelId,
    feeds: [
      {
        feedId,
        priceMantissa: input.priceMantissa,
        confidenceMantissa,
        exponent,
        publisherCount: input.publisherCount ?? 4,
        feedUpdateTimestampUs,
      },
    ],
  });
  const envelope = buildSolanaEnvelope(seed(), payload);
  return {
    feedId,
    channelId,
    channelTimestampUs: input.channelTimestampUs.toString(),
    feedUpdateTimestampUs: feedUpdateTimestampUs.toString(),
    price: { mantissa: input.priceMantissa.toString(), exponent },
    confidence: { mantissa: confidenceMantissa.toString(), exponent },
    exponent,
    publisherCount: input.publisherCount ?? 4,
    payloadHex: toHex(envelope),
    payloadHash: sha256Hex(envelope),
    parser: "oddsay/lazer-solana-v1",
  };
}

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Deterministic base58 signature-shaped string for fixture resolve transactions. */
export function fixtureSignatureFor(roundId: string): string {
  const digest = Buffer.from(
    sha256Hex(`oddsay-fixture-resolve-tx:${roundId}`) + sha256Hex(`twice:${roundId}`),
    "hex",
  );
  const bytes = digest.subarray(0, 64);
  let n = 0n;
  for (const byte of bytes) {
    n = (n << 8n) | BigInt(byte);
  }
  let encoded = "";
  while (n > 0n) {
    encoded = BASE58_ALPHABET[Number(n % 58n)] + encoded;
    n /= 58n;
  }
  return encoded.padStart(64, BASE58_ALPHABET[0]).slice(0, 88);
}

export interface ReplayRound {
  service: DecisionProofService;
  roundId: string;
  openAtUs: bigint;
  closeAtUs: bigint;
  fixtureSigner: string;
  record: ProofRecord;
  provenance: ProvenanceKind;
}

/**
 * Build a complete labelled replay round: two signed fixture payloads, an
 * operator resolution and a synthetic resolve tx. Every artifact carries the
 * fixture label; verifyProof in 'live' mode refuses it.
 */
export function createReplayRound(options?: {
  openAtUs?: bigint;
  openPriceMantissa?: bigint;
  closePriceMantissa?: bigint;
  note?: string;
  syntheticResolveTx?: boolean;
  pair?: AssetPair;
}): ReplayRound {
  const openAtUs = options?.openAtUs ?? 1_795_528_800_000_000n; // 2026-11-24T14:00:00Z
  if (openAtUs % 900_000_000n !== 0n) {
    throw new DecisionProofError("RULE_INVALID", "openAtUs must be on a 900s boundary");
  }
  const closeAtUs = openAtUs + 900_000_000n;
  const openPriceMantissa = options?.openPriceMantissa ?? 14_231_000_000n; // $142.31
  const closePriceMantissa = options?.closePriceMantissa ?? 14_502_600_000n; // $145.02 -> UP wins

  const pair = options?.pair ?? "SOL/USD";
  const feedId = feedIdForPair(pair);
  const signerHex = ed25519PublicKeyHexFromSeed(seed());
  const service = new DecisionProofService({ store: new MemoryProofStore() });
  const roundId = roundIdForPair(openAtUs, pair);
  const provenance = {
    kind: "labelled-replay" as const,
    note: options?.note ?? FIXTURE_NOTE,
    retrieval: null,
    fixtureSigner: signerHex,
  };
  service.createRound({ openAtUs, provenance, pair });
  service.attachEvidence(roundId, {
    open: buildFeedEvidence({
      channelTimestampUs: openAtUs,
      priceMantissa: openPriceMantissa,
      feedId,
    }),
    close: buildFeedEvidence({
      channelTimestampUs: closeAtUs,
      priceMantissa: closePriceMantissa,
      feedId,
    }),
  });
  const record = service.resolve(roundId, {
    keeperWinner: closePriceMantissa >= openPriceMantissa ? "UP" : "DOWN",
    resolveTx: {
      signature: fixtureSignatureFor(roundId),
      network: "solana-devnet",
      proofMemo: options?.syntheticResolveTx === false ? null : service.memoFor(roundId),
      synthetic: options?.syntheticResolveTx !== false,
    },
  });
  return {
    service,
    roundId,
    openAtUs,
    closeAtUs,
    fixtureSigner: signerHex,
    record,
    provenance: "labelled-replay",
  };
}
