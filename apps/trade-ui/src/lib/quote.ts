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
  const q = (amount: number): number => {
    try {
      return quoteSwap(m, direction, amount, now).out;
    } catch {
      return -1;
    }
  };

  // Establish a true lower bound: q(lo) < target. If the initial low probe
  // already buys enough, halve it until it does not; amount 1 is the minimum
  // positive integer input, so it is a valid answer when it already suffices.
  let lo = Math.max(1, Math.ceil(tokensMicro / 100)); // ~0.01 per ticket
  while (q(lo) >= tokensMicro) {
    if (lo === 1) return 1;
    lo = Math.max(1, Math.floor(lo / 2));
  }

  // Establish a true upper bound. 1 mUSDC/ticket plus the 2% fee is only a
  // heuristic: integer fee rounding and thin curves can require more, so widen
  // geometrically until the probe reaches the requested output.
  let hi = Math.max(lo + 1, tokensMicro + 2_000_000);
  for (let i = 0; i < MAX_ITERS && q(hi) < tokensMicro; i++) {
    lo = hi;
    if (hi > Math.floor(Number.MAX_SAFE_INTEGER / 2)) return null;
    hi *= 2;
  }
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
