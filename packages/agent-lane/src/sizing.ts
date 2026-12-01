import type { AgentId, Side } from "./types";
import { round6 } from "./util";

/**
 * Sizing rules — fixed before the round, printed in every receipt.
 * Sizes are in mUSDC (the pool's 6-dp collateral).
 */
export const SIZE_LIMITS = { minUsdc: 4, maxUsdc: 60 } as const;

export interface SizeInput {
  pUp: number;
  /** Pool YES price right before the swap. */
  poolUp: number;
  edgeFloor: number;
  bankrollUsdc: number;
  kellyFraction: number;
}

export interface SizePlan {
  side: Side;
  edge: number;
  fraction: number;
  usdc: number;
}

/**
 * Kelly on the binary market, capped by SIZE_LIMITS and the bankroll:
 *   f = kellyFraction · edge / (1 - price), for a binary ticket bought at price.
 * Negative or sub-floor edge → no trade.
 */
export function kellySize(inp: SizeInput): SizePlan | null {
  const side: Side = inp.pUp >= 0.5 ? "UP" : "DOWN";
  const pWin = side === "UP" ? inp.pUp : 1 - inp.pUp;
  const price = side === "UP" ? inp.poolUp : 1 - inp.poolUp;
  if (price <= 0.001 || price >= 0.999) return null;
  const edge = pWin - price;
  if (edge < inp.edgeFloor) return null;
  const fraction = (inp.kellyFraction * edge) / (1 - price);
  let usdc = fraction * inp.bankrollUsdc;
  usdc = Math.min(usdc, SIZE_LIMITS.maxUsdc, inp.bankrollUsdc);
  if (usdc < SIZE_LIMITS.minUsdc) return null;
  return { side, edge: round6(edge), fraction: round6(fraction), usdc: round6(Math.floor(usdc)) };
}

export const AGENT_BANKROLL = 120; // mUSDC of the 1,000 drip; leaves fee headroom
export const KELLY_FRACTION = 0.25; // quarter-Kelly: solana devnet variance
export const EDGE_FLOOR = 0.02; // skip trades the model is lukewarm about

export function agentLimits(id: AgentId): { bankroll: number; kelly: number; edgeFloor: number } {
  return {
    bankroll: AGENT_BANKROLL,
    kelly: KELLY_FRACTION,
    edgeFloor: id === "A" ? EDGE_FLOOR : 0,
  };
}
