/**
 * Quote helpers on top of the kit's fee-aware `quoteSwap`.
 *
 * `amountInForTokens` inverts the pm-AMM curve: the exact-input amount (fee
 * included) that buys `tokens` UP/DOWN tickets. Used by the Perp Shield panel to
 * size a protection order, and by the trade panel to quote the real debit for
 * a ticket count. Pure bisection over the same quote function the swap uses,
 * so the guard (`minOutput`) and the fill agree.
 */
import type { MarketAccount, SwapDirection } from "@pm-amm/sdk";
import { quoteSwap, type SwapQuote } from "./kit/pm-amm-helpers";

const MAX_ITERS = 40;

/**
 * Smallest amountIn (raw 6-dp) whose quote returns at least `tokensMicro`
 * output, or null when even a 1:1 input cannot reach it (price too high).
 */
export function amountInForTokens(
  m: MarketAccount,
  direction: SwapDirection,
  tokensMicro: number,
  now = Math.floor(Date.now() / 1000),
): number | null {
  // A ticket costs at most 1 mUSDC (payout is 1), so tokens*1e6 gross always
  // suffices; 0.01 mUSDC/ticket is the curve's price floor.
  let lo = Math.ceil(tokensMicro / 100); // ~0.01 per ticket
  let hi = tokensMicro + 2_000_000; // > 1 per ticket incl. fee
  const q = (amount: number): number => {
    try {
      return quoteSwap(m, direction, amount, now).out;
    } catch {
      return -1;
    }
  };
  if (q(hi) < tokensMicro) return null;
  for (let i = 0; i < MAX_ITERS; i++) {
    const mid = Math.floor((lo + hi) / 2);
    if (mid <= lo || mid >= hi) break;
    if (q(mid) >= tokensMicro) hi = mid;
    else lo = mid;
  }
  return hi;
}

/** Quote both sides of a round for an amount of mUSDC in (raw 6-dp). */
export interface BothQuotes {
  up: SwapQuote;
  down: SwapQuote;
}

export function quoteBothSides(
  m: MarketAccount,
  amountInMicro: number,
  now = Math.floor(Date.now() / 1000),
): BothQuotes {
  return {
    up: quoteSwap(m, "usdcToYes", amountInMicro, now),
    down: quoteSwap(m, "usdcToNo", amountInMicro, now),
  };
}
