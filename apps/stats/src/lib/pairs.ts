/** Shared ODDSAY pair contract for the five supported 15-minute markets. */
export const ASSET_PAIRS = ["SOL/USD", "BTC/USD", "ETH/USD", "XAU/USD", "EUR/USD"] as const;
export type AssetPair = (typeof ASSET_PAIRS)[number];

export const PAIR_MARKET_ID_STRIDE = 100_000_000n;

const PAIR_BY_BASE: Record<string, AssetPair> = {
  SOL: "SOL/USD",
  BTC: "BTC/USD",
  ETH: "ETH/USD",
  XAU: "XAU/USD",
  EUR: "EUR/USD",
};

/**
 * Normalize common pair spellings without accepting arbitrary markets.
 * Accepts "BTC/USD", "btcusd", "Crypto.BTC/USD", "FX.EUR/USD" and
 * "Metal.XAU/USD"; returns undefined for anything outside the contract.
 */
export function normalizeAssetPair(value: unknown): AssetPair | undefined {
  if (typeof value !== "string") return undefined;
  const compact = value
    .trim()
    .toUpperCase()
    .replace(/^(?:CRYPTO|FX|METAL)\./u, "")
    .replace(/[\s_\-/]+/gu, "");
  if (!compact.endsWith("USD")) return undefined;
  return PAIR_BY_BASE[compact.slice(0, -3)];
}

/** True when an ODDSAY question explicitly names any BASE/QUOTE pair. */
export function hasExplicitPairQuestion(name: string): boolean {
  return /^ODDSAY\s+[A-Z0-9]+\/[A-Z0-9]+\b/iu.test(name.trim());
}

/** True when an ODDSAY question explicitly names a pair outside the supported contract. */
export function hasUnsupportedPairQuestion(name: string): boolean {
  const match = name.trim().match(/^ODDSAY\s+([A-Z0-9]+)\/([A-Z0-9]+)\b/iu);
  return match ? normalizeAssetPair(`${match[1]}/${match[2]}`) === undefined : false;
}

/** Pair from the canonical on-chain question prefix, e.g. "ODDSAY BTC/USD 15m ...". */
export function pairFromQuestion(name: string): AssetPair | undefined {
  const match = name.trim().match(/^ODDSAY\s+([A-Z0-9]+)\/USD\s+15m\b/iu);
  return match ? normalizeAssetPair(`${match[1]}/USD`) : undefined;
}

/** Pair from the shared market-id namespace: pairSlot * 100_000_000 + roundId. */
export function pairFromMarketId(marketId: string | number | bigint): AssetPair | undefined {
  const text = String(marketId);
  if (!/^\d+$/u.test(text)) return undefined;
  const slot = Number(BigInt(text) / PAIR_MARKET_ID_STRIDE);
  return slot >= 0 && slot < ASSET_PAIRS.length ? ASSET_PAIRS[slot] : undefined;
}

/**
 * True when both canonical pair signals exist but disagree. Lab ids outside the
 * production namespace do not count as conflicts because they have no valid slot.
 */
export function pairContractConflict(name: string, marketId: string | number | bigint): boolean {
  const questionPair = pairFromQuestion(name);
  const slotPair = pairFromMarketId(marketId);
  return questionPair !== undefined && slotPair !== undefined && questionPair !== slotPair;
}

/**
 * Canonical pair for a market. The question string wins because it is the
 * human-readable contract and also covers lab ids outside the production
 * namespace; legacy rows without either signal are SOL/USD by definition.
 */
export function pairForMarket(name: string, marketId: string | number | bigint): AssetPair {
  return pairFromQuestion(name) ?? pairFromMarketId(marketId) ?? "SOL/USD";
}

/** Split an optional pair-qualified proof round id such as "BTC/USD:2026-...Z". */
export function splitPairRoundId(roundId: unknown): { pair?: AssetPair; roundId: string } {
  if (typeof roundId !== "string") return { roundId: "" };
  for (const pair of ASSET_PAIRS) {
    const prefix = `${pair}:`;
    if (roundId.toUpperCase().startsWith(prefix.toUpperCase())) {
      return { pair, roundId: roundId.slice(prefix.length) };
    }
  }
  return { roundId };
}

/**
 * Numeric Pyth Pro feed ids currently used by the decision-proof contract.
 * Explicit pair fields take precedence; this mapping is only a compatibility
 * fallback for proof records that identify the asset solely by feed id.
 */
export function pairFromPythFeedId(feedId: unknown): AssetPair | undefined {
  const id = typeof feedId === "string" && /^\d+$/u.test(feedId) ? Number(feedId) : feedId;
  switch (id) {
    case 1:
      return "BTC/USD";
    case 2:
      return "ETH/USD";
    case 5: // legacy ODDSAY proof-contract SOL id
    case 6: // current Pyth Pro SOL/USD symbol id
      return "SOL/USD";
    case 327:
      return "EUR/USD";
    case 346:
      return "XAU/USD";
    default:
      return undefined;
  }
}

/** Stable key for pair-aware proof and aggregation indexes. */
export function pairKey(pair: AssetPair, roundKey: string | number): string {
  return `${pair}:${roundKey}`;
}
