/**
 * Public surface of @oddsay/round-engine.
 *
 * `recompute()` performs a local comparison: it derives the settlement winner
 * from a stored round record's open/close evidence and reports disagreement
 * with the stored `winner` via `winnerMismatch`. It does not read on-chain state.
 */
export { Keeper } from "./keeper";
export type { KeeperOptions } from "./keeper";
export { MarketOps, decodeWinningSide } from "./market";
export { PythDevnetSource, decodePriceUpdate, decimalFromRaw, sha256 } from "./pyth";
export { RoundStore, cloneRound } from "./store";
export {
  DEFAULT_ROUND_SECS,
  LAB_ID_OFFSET,
  priceDecimal,
  productionRoundIdFor,
  recompute,
  roundIdFor,
  roundLabel,
  roundName,
  winnerFrom,
} from "./rounds";
export type {
  ManualTradeIntent,
  PriceEvidence,
  RoundRecord,
  RoundStatus,
  Settlement,
  Side,
} from "./rounds";
export * from "./config";
