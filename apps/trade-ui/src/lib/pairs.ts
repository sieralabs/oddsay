/**
 * Supported ODDSAY trading pairs and their shared round/Oracle contract.
 *
 * Slot 0 is the legacy SOL/USD namespace (marketId = roundId). Slots 1-4 use
 * the multi-asset namespace contract shared with the round engine:
 * marketId = slot * 100_000_000 + roundId. The Pyth accounts below are the
 * shard-0 Solana Receiver price-feed accounts derived from each canonical
 * feed id. The pinned accounts and availability flags mirror the merged
 * round-engine registry exactly; several feeds are written by third parties on
 * devnet rather than being simple deterministic PDAs.
 */

export const MARKET_ID_SLOT_STRIDE = 100_000_000;

export type SupportedPair = "SOL/USD" | "BTC/USD" | "ETH/USD" | "XAU/USD" | "EUR/USD";

export interface TradePairConfig {
  pair: SupportedPair;
  base: string;
  quote: string;
  slot: number;
  feedId: string;
  pythAccount: string;
  /** After this age the UI must label the oracle paused/stale rather than live. */
  staleAfterSecs: number;
  assetClass: "crypto" | "metal" | "fx";
  /** Server-side env escape hatch matching the round-engine registry. */
  pythAccountEnv: string;
  /** False when no usable devnet Pyth Receiver account exists; never fabricate a price. */
  available: boolean;
}

export const TRADE_PAIRS: readonly TradePairConfig[] = [
  {
    pair: "SOL/USD",
    base: "SOL",
    quote: "USD",
    slot: 0,
    feedId: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
    pythAccount: "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE",
    pythAccountEnv: "ODDSAY_PYTH_SOL_USD_ACCOUNT",
    staleAfterSecs: 300,
    assetClass: "crypto",
    available: true,
  },
  {
    pair: "BTC/USD",
    base: "BTC",
    quote: "USD",
    slot: 1,
    feedId: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
    pythAccount: "4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo",
    pythAccountEnv: "ODDSAY_PYTH_BTC_USD_ACCOUNT",
    staleAfterSecs: 300,
    assetClass: "crypto",
    available: true,
  },
  {
    pair: "ETH/USD",
    base: "ETH",
    quote: "USD",
    slot: 2,
    feedId: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
    pythAccount: "42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC",
    pythAccountEnv: "ODDSAY_PYTH_ETH_USD_ACCOUNT",
    staleAfterSecs: 300,
    assetClass: "crypto",
    available: true,
  },
  {
    pair: "XAU/USD",
    base: "XAU",
    quote: "USD",
    slot: 3,
    feedId: "765d2ba906dbc32ca17cc11f5310a89e9ee1f6420508c63861f2f8ba4ee34bb2",
    pythAccount: "2uPQGpm8X4ZkxMHxrAW1QuhXcse1AHEgPih6Xp9NuEWW",
    pythAccountEnv: "ODDSAY_PYTH_XAU_USD_ACCOUNT",
    staleAfterSecs: 2_700,
    assetClass: "metal",
    available: true,
  },
  {
    pair: "EUR/USD",
    base: "EUR",
    quote: "USD",
    slot: 4,
    feedId: "a995d00bb36a63cef7fd2c287dc105fc8f3d93779f062c0951b0afd3cd9ed498",
    pythAccount: "11111111111111111111111111111111",
    pythAccountEnv: "ODDSAY_PYTH_EUR_USD_ACCOUNT",
    staleAfterSecs: 2_700,
    assetClass: "fx",
    // Scan-verified in the round engine: there is no EUR/USD devnet Receiver
    // account yet. The zero key is a loud sentinel, not a price source.
    available: false,
  },
] as const;

export const DEFAULT_PAIR: SupportedPair = "SOL/USD";

export function pairConfig(pair: string | null | undefined): TradePairConfig {
  return TRADE_PAIRS.find((p) => p.pair === pair) ?? TRADE_PAIRS[0];
}

export function isSupportedPair(pair: string | null | undefined): pair is SupportedPair {
  return TRADE_PAIRS.some((p) => p.pair === pair);
}

export function normalizePairParam(pair: string | null | undefined): SupportedPair {
  return isSupportedPair(pair) ? pair : DEFAULT_PAIR;
}

/** On-chain market id for a pair-specific 900 s round id. */
export function marketIdForRound(pair: SupportedPair, roundId: number): number {
  return pairConfig(pair).slot * MARKET_ID_SLOT_STRIDE + roundId;
}

/** Extract the canonical round id when a market id belongs to this pair namespace. */
export function roundIdForMarketId(pair: SupportedPair, marketId: number): number | null {
  const cfg = pairConfig(pair);
  if (cfg.slot === 0) {
    return marketId > 0 && marketId < MARKET_ID_SLOT_STRIDE ? marketId : null;
  }
  const base = cfg.slot * MARKET_ID_SLOT_STRIDE;
  const roundId = marketId - base;
  return roundId > 0 && roundId < MARKET_ID_SLOT_STRIDE ? roundId : null;
}

/** Infer the supported pair namespace from an on-chain market id. */
export function pairForMarketId(marketId: number): SupportedPair | null {
  if (!Number.isSafeInteger(marketId) || marketId <= 0) return null;
  if (marketId < MARKET_ID_SLOT_STRIDE) return "SOL/USD";
  const slot = Math.floor(marketId / MARKET_ID_SLOT_STRIDE);
  const cfg = TRADE_PAIRS.find((p) => p.slot === slot);
  if (!cfg) return null;
  return roundIdForMarketId(cfg.pair, marketId) !== null ? cfg.pair : null;
}

export function pairQuestion(pair: SupportedPair, isoMinute: string): string {
  return `ODDSAY ${pair} 15m ${isoMinute}`;
}
