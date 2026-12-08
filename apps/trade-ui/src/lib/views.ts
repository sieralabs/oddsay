/**
 * Client-side view types shared by the trade UI panels.
 */
import type { MarketAccount } from "@pm-amm/sdk";
import type { MarketState } from "./kit/pm-amm-helpers";
import type { SupportedPair } from "./pairs";

/** One pm-AMM market as the UI sees it, plus its ODDSAY classification. */
export interface RoundView {
  pda: string;
  marketId: number;
  startTs: number;
  endTs: number;
  account: MarketAccount;
  state: MarketState;
  /** True when the market is an ODDSAY production round (900 s grid, builder authority). */
  oddsayRound: boolean;
  /** True when the view comes from the ?market= direct link, not discovery. */
  directLink: boolean;
  /** Supported ODDSAY pair namespace inferred strictly from marketId; null for custom markets. */
  pair: SupportedPair | null;
}

/** A confirmed swap or claim, ready to render with a Solscan link. */
export interface TxReceipt {
  kind: "swap" | "claim";
  /** Market pair for the confirmed transaction. */
  pair?: SupportedPair | null;
  /** Market PDA for the confirmed transaction. */
  marketPda?: string;
  signature: string;
  /** Side traded (swap only). */
  side?: "UP" | "DOWN";
  /** Expected tokens from the pre-swap quote (raw 6-dp micros). */
  expectedTokensMicro?: number;
  /** Minimum tokens accepted by the swap guard (raw 6-dp micros). */
  minTokensMicro?: number;
  /** Fee charged on the USDC leg (raw 6-dp micros). */
  feeMicro?: number;
  /** Tokens actually received (swap) or tickets claimed (claim), 6-dp. */
  actualTokens: number;
  /** mUSDC actually debited (swap), raw micros. */
  debitMicro?: bigint;
  /** Expected claim payout in mUSDC (claim). */
  payoutMusdc?: number;
  /** mUSDC received on claim, raw micros. */
  receivedMicro?: bigint;
  /** True when the tokens received match the quote's expectation. */
  matchesExpectation?: boolean | null;
  at: number;
}

/** A resolved round where the wallet holds winning tickets. */
export interface ClaimablePosition {
  pda: string;
  marketId: number;
  startTs: number;
  endTs: number;
  winner: "yes" | "no";
  side: "UP" | "DOWN";
  tickets: number;
  payoutMusdc: number;
  oddsayRound: boolean;
  pair: SupportedPair | null;
}

/** Live on-chain Pyth spot snapshot. */
export interface PythSpot {
  pair?: SupportedPair;
  status?: "live" | "stale";
  ageSecs?: number;
  staleAfterSecs?: number;
  generatedAt?: number;
  feedId?: string;
  price: number;
  priceStr: string;
  conf: number;
  publishTime: number;
  account: string;
}

/** An active ticket holding in a live or awaiting-resolution round. */
export interface HeldPosition {
  pda: string;
  marketId: number;
  startTs: number;
  endTs: number;
  side: "UP" | "DOWN";
  tickets: number;
  maxPayoutMusdc: number;
  oddsayRound: boolean;
  pair: SupportedPair | null;
}
