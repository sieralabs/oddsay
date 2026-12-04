/** Parser for Pyth push-oracle -> receiver post_update write proofs. */
import { PriceEvidence } from "./rounds";
import { PYTH_RECEIVER_PROGRAM_ID } from "./config";

export const PYTH_PUSH_ORACLE_PROGRAM_ID = "pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT";
const OUTER_UPDATE_PRICE_FEED = Buffer.from("1c095d965699bc73", "hex");
const INNER_POST_UPDATE = Buffer.from("855fcfaf0b4f762c", "hex");
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE = BigInt(58);

export function decodeBase58(text: string): Buffer {
  let value = 0n;
  for (const ch of text) {
    const digit = BigInt(ALPHABET.indexOf(ch));
    if (digit < 0n) throw new Error("invalid base58 character");
    value = value * BASE + digit;
  }
  let hex = value.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  let out = value === 0n ? Buffer.alloc(0) : Buffer.from(hex, "hex");
  let zeros = 0;
  while (zeros < text.length && text[zeros] === "1") zeros++;
  if (zeros) out = Buffer.concat([Buffer.alloc(zeros), out]);
  return out;
}

export function encodeBase58(data: Uint8Array): string {
  let zeros = 0;
  while (zeros < data.length && data[zeros] === 0) zeros++;
  let value = 0n;
  for (const byte of data) value = value * 256n + BigInt(byte);
  let encoded = "";
  while (value > 0n) {
    encoded = ALPHABET[Number(value % BASE)] + encoded;
    value /= BASE;
  }
  return "1".repeat(zeros) + encoded;
}

export interface WriteProofInstruction {
  programId?: string;
  accounts?: string[];
  data?: string;
}
export interface WriteProofTransaction {
  slot: number;
  meta?: {
    err?: unknown;
    innerInstructions?: Array<{ index: number; instructions: WriteProofInstruction[] }> | null;
  } | null;
  transaction: { message: { instructions: WriteProofInstruction[] } };
}

function decodeMessage(data: string): Buffer | undefined {
  let raw: Buffer;
  try {
    raw = decodeBase58(data);
  } catch {
    return undefined;
  }
  if (raw.length < 12 + 85 || !raw.subarray(0, 8).equals(INNER_POST_UPDATE)) return undefined;
  const len = raw.readUInt32LE(8);
  if (len !== 85 || raw.length < 12 + len) return undefined;
  const msg = raw.subarray(12, 12 + len);
  return msg[0] === 0 ? msg : undefined;
}

/** Field-by-field verification of one decoded 85-byte post_update payload. */
function payloadMismatch(candidateMsg: Buffer, evidence: PriceEvidence): string | undefined {
  const feed = candidateMsg.subarray(1, 33).toString("hex");
  const fields = [
    ["feed", feed === evidence.feedId],
    ["price", candidateMsg.readBigInt64BE(33).toString() === evidence.priceRaw],
    ["conf", candidateMsg.readBigUInt64BE(41).toString() === evidence.confRaw],
    ["expo", candidateMsg.readInt32BE(49) === evidence.expo],
    ["publish", Number(candidateMsg.readBigInt64BE(53)) === evidence.publishTime],
    ["prevPublish", Number(candidateMsg.readBigInt64BE(61)) === evidence.prevPublishTime],
    [
      "emaPrice",
      evidence.emaPriceRaw !== undefined &&
        candidateMsg.readBigInt64BE(69).toString() === evidence.emaPriceRaw,
    ],
    [
      "emaConf",
      evidence.emaConfRaw !== undefined &&
        candidateMsg.readBigUInt64BE(77).toString() === evidence.emaConfRaw,
    ],
  ] as const;
  return fields.find(([, ok]) => !ok)?.[0];
}

/**
 * Verify the exact post_update write for one captured receiver snapshot.
 * Two on-chain write shapes are legitimate on devnet:
 *  - push-oracle envelope: outer update_price_feed to the push oracle program
 *    wrapping an inner CPI post_update into the receiver (SOL/USD writes), or
 *  - direct envelope: an outer post_update instruction straight to the
 *    receiver program, no push-oracle wrapper — how the third-party writers
 *    publish BTC/USD and XAU/USD on devnet. Rejecting it stranded every
 *    multi-asset resolution at the write-proof gate.
 * Both shapes are verified field-by-field against the same 85-byte payload.
 */
export function verifyPythWriteTransaction(
  tx: WriteProofTransaction,
  evidence: PriceEvidence,
): { ok: true } | { ok: false; reason: string } {
  if (!evidence.postedSlot || tx.slot !== evidence.postedSlot) {
    return { ok: false, reason: "transaction slot does not match evidence postedSlot" };
  }
  if (tx.meta?.err) return { ok: false, reason: "write transaction failed" };

  let mismatchReason = "write payload mismatch";
  let sawCandidate = false;

  // Shape 1: direct outer post_update to the receiver program.
  for (const ix of tx.transaction.message.instructions) {
    if (
      ix.programId !== PYTH_RECEIVER_PROGRAM_ID.toBase58() ||
      ix.accounts?.[4] !== evidence.account ||
      ix.accounts?.[6] !== evidence.writeAuthority
    ) {
      continue;
    }
    const msg = decodeMessage(ix.data ?? "");
    if (!msg) continue;
    sawCandidate = true;
    const bad = payloadMismatch(msg, evidence);
    if (!bad) return { ok: true };
    mismatchReason = `write payload ${bad} mismatch`;
  }

  // Shape 2: push-oracle outer wrapping an inner CPI post_update.
  const outerCandidates = tx.transaction.message.instructions
    .map((ix, index) => ({ ix, index }))
    .filter(({ ix }) => {
      if (ix.programId !== PYTH_PUSH_ORACLE_PROGRAM_ID || ix.accounts?.[5] !== evidence.account) {
        return false;
      }
      try {
        return decodeBase58(ix.data ?? "")
          .subarray(0, 8)
          .equals(OUTER_UPDATE_PRICE_FEED);
      } catch {
        return false;
      }
    });
  for (const { index } of outerCandidates) {
    const innerCandidates =
      tx.meta?.innerInstructions
        ?.find((group) => group.index === index)
        ?.instructions.filter((ix) => {
          if (
            ix.programId !== PYTH_RECEIVER_PROGRAM_ID.toBase58() ||
            ix.accounts?.[4] !== evidence.account ||
            ix.accounts?.[6] !== evidence.writeAuthority
          ) {
            return false;
          }
          return decodeMessage(ix.data ?? "") !== undefined;
        }) ?? [];
    for (const inner of innerCandidates) {
      sawCandidate = true;
      const bad = payloadMismatch(decodeMessage(inner.data ?? "")!, evidence);
      if (!bad) return { ok: true };
      mismatchReason = `write payload ${bad} mismatch`;
    }
  }
  if (!sawCandidate) {
    return { ok: false, reason: "receiver post_update write not found in either write shape" };
  }
  return { ok: false, reason: mismatchReason };
}
