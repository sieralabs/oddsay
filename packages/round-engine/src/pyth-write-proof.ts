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

/** Verify the exact push/post_update write for one captured receiver snapshot. */
export function verifyPythWriteTransaction(
  tx: WriteProofTransaction,
  evidence: PriceEvidence,
): { ok: true } | { ok: false; reason: string } {
  if (!evidence.postedSlot || tx.slot !== evidence.postedSlot) {
    return { ok: false, reason: "transaction slot does not match evidence postedSlot" };
  }
  if (tx.meta?.err) return { ok: false, reason: "write transaction failed" };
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
  if (!outerCandidates.length)
    return { ok: false, reason: "outer update_price_feed write not found" };
  let sawInnerCandidate = false;
  let mismatchReason = "write payload mismatch";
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
      sawInnerCandidate = true;
      const candidateMsg = decodeMessage(inner.data ?? "")!;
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
      const bad = fields.find(([, ok]) => !ok)?.[0];
      if (!bad) return { ok: true };
      mismatchReason = `write payload ${bad} mismatch`;
    }
  }
  if (!sawInnerCandidate)
    return { ok: false, reason: "inner receiver post_update write not found" };
  return { ok: false, reason: mismatchReason };
}
