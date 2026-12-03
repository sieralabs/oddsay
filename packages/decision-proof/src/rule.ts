import type { DecimalPrice } from "./types";

/** Shared market rule (see briefs/job6-decision-proof.md "Shared contracts"). */
export const RULE_VERSION = "oddsay.settle.v1" as const;

/** 900-second rounds anchored to UTC boundaries (T is a multiple of 900). */
export const ROUND_US = 900_000_000n;

/** A feed is fresh if its feed-update time is within this window of the stamp. */
export const MAX_FEED_AGE_US = 2_000_000n; // 2 seconds

/** Settlement requires a confidence band of at most 0.5% of the price. */
export const MAX_CONFIDENCE_BPS = 50n;

/** Pyth Pro feed ids for the supported ODDSAY 15m pairs (shared contract). */
export const SOL_USD_FEED_ID = 6;
export const BTC_USD_FEED_ID = 1;
export const ETH_USD_FEED_ID = 2;
export const XAU_USD_FEED_ID = 346;
export const EUR_USD_FEED_ID = 327;

export const ASSET_PAIRS = ["SOL/USD", "BTC/USD", "ETH/USD", "XAU/USD", "EUR/USD"] as const;
export type AssetPair = (typeof ASSET_PAIRS)[number];

export const FEED_ID_BY_PAIR: Record<AssetPair, number> = {
  "SOL/USD": SOL_USD_FEED_ID,
  "BTC/USD": BTC_USD_FEED_ID,
  "ETH/USD": ETH_USD_FEED_ID,
  "XAU/USD": XAU_USD_FEED_ID,
  "EUR/USD": EUR_USD_FEED_ID,
};

/** Pyth Pro 200 ms channel used for settlement. */
export const SETTLEMENT_CHANNEL_ID = 3;

/** pm-AMM program on Solana devnet (shared contract). */
export const PM_AMM_PROGRAM_ID = "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y";

/** mUSDC mint on devnet, 6 decimals (shared contract). */
export const USDC_MINT = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ";

/** Pyth Pro verifier program on Solana (same address on devnet and mainnet). */
export const PYTH_PRO_VERIFIER_PROGRAM_ID = "pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt";

/** SPL memo program used to anchor evidence hashes on devnet. */
export const MEMO_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";

/** Largest open stamp (2^53-1 us) that still maps to an exact millisecond. */
export const MAX_OPEN_AT_US = 9_007_199_254_740_991n;

export function isRoundBoundary(openAtUs: bigint): boolean {
  return openAtUs >= 0n && openAtUs <= MAX_OPEN_AT_US && openAtUs % ROUND_US === 0n;
}

/** Round id derived from the open stamp, e.g. "2026-12-01T12:00:00Z". */
export function roundIdFor(openAtUs: bigint): string {
  if (!isRoundBoundary(openAtUs)) {
    throw new Error(`open ${openAtUs}us is not on a 900s UTC boundary`);
  }
  const ms = Number(openAtUs / 1000n);
  return new Date(ms).toISOString().replace(".000Z", "Z");
}

const TIMESTAMP_ROUND_ID = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const QUALIFIED_ROUND_ID =
  /^(BTC\/USD|ETH\/USD|XAU\/USD|EUR\/USD):(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)$/;

export interface ParsedAssetRoundId {
  pair: AssetPair;
  timestampRoundId: string;
  qualified: boolean;
}

export function isAssetPair(value: unknown): value is AssetPair {
  return typeof value === "string" && (ASSET_PAIRS as readonly string[]).includes(value);
}

export function feedIdForPair(pair: AssetPair): number {
  return FEED_ID_BY_PAIR[pair];
}

export function pairForFeedId(feedId: number): AssetPair | null {
  for (const pair of ASSET_PAIRS) {
    if (FEED_ID_BY_PAIR[pair] === feedId) {
      return pair;
    }
  }
  return null;
}

/**
 * Canonical round identity. SOL keeps the historical timestamp-only id;
 * non-SOL pairs are pair-qualified so simultaneous rounds cannot overwrite
 * each other in roundId-keyed proof stores.
 */
export function roundIdForPair(openAtUs: bigint, pair: AssetPair): string {
  const timestampRoundId = roundIdFor(openAtUs);
  return pair === "SOL/USD" ? timestampRoundId : `${pair}:${timestampRoundId}`;
}

/** Parse either the legacy SOL timestamp id or a canonical pair-qualified id. */
export function parseAssetRoundId(roundId: string): ParsedAssetRoundId | null {
  if (TIMESTAMP_ROUND_ID.test(roundId)) {
    return { pair: "SOL/USD", timestampRoundId: roundId, qualified: false };
  }
  const match = QUALIFIED_ROUND_ID.exec(roundId);
  if (match === null) {
    return null;
  }
  return { pair: match[1] as AssetPair, timestampRoundId: match[2], qualified: true };
}

export function isValidAssetRoundId(roundId: string): boolean {
  return parseAssetRoundId(roundId) !== null;
}

/** True when the round id is canonical for this rule's pair, feed and open stamp. */
export function roundIdMatchesRule(roundId: string, feedId: number, openAtUs: bigint): boolean {
  const parsed = parseAssetRoundId(roundId);
  const pair = pairForFeedId(feedId);
  if (parsed === null || pair === null || parsed.pair !== pair || !isRoundBoundary(openAtUs)) {
    return false;
  }
  return roundId === roundIdForPair(openAtUs, pair);
}

export function decimalToBigint(price: DecimalPrice): bigint {
  const mantissa = BigInt(price.mantissa);
  const scale = BigInt(price.exponent);
  if (scale >= 0n) {
    return mantissa * 10n ** scale;
  }
  throw new Error(
    `negative exponent ${price.exponent} needs a scaled comparison, use comparePrices`,
  );
}

/** Exact comparison of two decimals without floating point. Returns -1 | 0 | 1. */
export function comparePrices(a: DecimalPrice, b: DecimalPrice): -1 | 0 | 1 {
  const target = Math.min(a.exponent, b.exponent);
  const ai = BigInt(a.mantissa) * 10n ** BigInt(a.exponent - target);
  const bi = BigInt(b.mantissa) * 10n ** BigInt(b.exponent - target);
  return ai === bi ? 0 : ai < bi ? -1 : 1;
}

/**
 * Settlement rule: UP if close >= open; tie -> UP.
 * `open` and `close` must come from verified signed payloads.
 */
export function decideWinner(open: DecimalPrice, close: DecimalPrice): "UP" | "DOWN" {
  return comparePrices(close, open) >= 0 ? "UP" : "DOWN";
}

/** Confidence band of a price in basis points (confidence / price * 10_000). */
export function confidenceBps(price: DecimalPrice, confidence: DecimalPrice): bigint {
  const scale = Math.min(price.exponent, confidence.exponent);
  const p = BigInt(price.mantissa) * 10n ** BigInt(price.exponent - scale);
  const c = BigInt(confidence.mantissa) * 10n ** BigInt(confidence.exponent - scale);
  if (p <= 0n) {
    throw new Error(`price must be positive, got mantissa ${price.mantissa}`);
  }
  return (c * 10_000n) / p;
}

/** Exact check that confidence/price stays within MAX_CONFIDENCE_BPS (no flooring). */
export function confidenceWithinLimit(price: DecimalPrice, confidence: DecimalPrice): boolean {
  const scale = Math.min(price.exponent, confidence.exponent);
  const p = BigInt(price.mantissa) * 10n ** BigInt(price.exponent - scale);
  const c = BigInt(confidence.mantissa) * 10n ** BigInt(confidence.exponent - scale);
  if (p <= 0n) {
    throw new Error(`price must be positive, got mantissa ${price.mantissa}`);
  }
  // c / p <= MAX_CONFIDENCE_BPS / 10_000, cross-multiplied to stay exact.
  return c * 10_000n <= p * MAX_CONFIDENCE_BPS;
}

/** Exact decimal rendering of a Pyth-style mantissa + exponent. */
export function formatPrice(price: DecimalPrice): string {
  const negative = price.mantissa.startsWith("-");
  const digits = negative ? price.mantissa.slice(1) : price.mantissa;
  const exp = price.exponent;
  let out: string;
  if (exp >= 0) {
    out = digits + "0".repeat(exp);
  } else {
    const places = -exp;
    const padded = digits.padStart(places + 1, "0");
    out = `${padded.slice(0, padded.length - places)}.${padded.slice(padded.length - places)}`;
  }
  return negative ? `-${out}` : out;
}
