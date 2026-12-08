import { capitalPhi, i80f48ToNumber, phi, type MarketAccount, type PmAmmClient } from "@pm-amm/sdk";
import type { PublicKey } from "@solana/web3.js";
import type { LegacyPublicKey } from "@oddsay/web3-legacy";
import { toLegacyPublicKey } from "../web3-v3";

/**
 * Port of the pm-AMM curve math used by the program's swap instruction,
 * matching the organisers' helper (predict-pm-amm.dev/helpers/pm-amm-helpers.ts).
 *
 * Why: on-chain reserves are stored as of `lastAccrualTs`, and every swap first
 * accrues (liquidity decays as L_eff = L_0·√(T−t)). Quoting stored reserves
 * against today's L_eff over-promises output, so `marketState()` rescales the
 * reserves to `now` and `quoteSwap()` reproduces the program's swap math,
 * fee included. Used for agent sizing only; every fill is still a real
 * `client.send.swap` and the receipt is computed from on-chain deltas.
 */

const FEE_BPS = 200; // 2% on the USDC leg; YES<->NO is free
const Z_CLAMP = 5.9; // the program clamps the sell-side z to ±5.9

export type SwapDirection =
  "usdcToYes" | "usdcToNo" | "yesToUsdc" | "noToUsdc" | "yesToNo" | "noToYes";

export interface MarketState {
  /** YES / NO reserves rescaled to `now` (raw 6-dp units). */
  x: number;
  y: number;
  lEff: number;
  /** YES price in [0, 1] (the winning side once resolved). */
  price: number;
  secondsLeft: number;
  expired: boolean;
  resolved: boolean;
  /** Market.winningSide: 0 = unresolved, 1 = YES, 2 = NO. */
  winner: "yes" | "no" | null;
}

const nowSecs = () => Math.floor(Date.now() / 1000);

export interface RawPool {
  reserveYes: string;
  reserveNo: string;
  lZero: string;
  lastAccrualTs: number;
  endTs: number;
  resolved?: boolean;
  winningSide?: number;
}

/** Same accrual math as `marketState`, for a stored state snapshot at any timestamp. */
export function poolStateFromRaw(raw: RawPool, now: number): MarketState {
  const lZero = i80f48ToNumber(BigInt(raw.lZero));
  const secondsLeft = Math.max(raw.endTs - now, 0);
  const lEff = lZero * Math.sqrt(Math.max(raw.endTs - now, 1));
  const lLast = lZero * Math.sqrt(Math.max(raw.endTs - raw.lastAccrualTs, 1));
  const scale = lLast > 0 ? lEff / lLast : 0;
  const x = i80f48ToNumber(BigInt(raw.reserveYes)) * scale;
  const y = i80f48ToNumber(BigInt(raw.reserveNo)) * scale;
  const winner = raw.winningSide === 1 ? "yes" : raw.winningSide === 2 ? "no" : null;
  const price = winner ? (winner === "yes" ? 1 : 0) : lEff > 0 ? capitalPhi((y - x) / lEff) : 0.5;
  return {
    x,
    y,
    lEff,
    price,
    secondsLeft,
    expired: secondsLeft === 0,
    resolved: Boolean(raw.resolved),
    winner,
  };
}

export function rawFromMarket(m: MarketAccount): RawPool {
  return {
    reserveYes: m.reserveYes.toString(),
    reserveNo: m.reserveNo.toString(),
    lZero: m.lZero.toString(),
    lastAccrualTs: m.lastAccrualTs.toNumber(),
    endTs: m.endTs.toNumber(),
    resolved: m.resolved,
    winningSide: m.winningSide,
  };
}

/** State of a market as the program would see it at `now` (after accrual). */
export function marketState(m: MarketAccount, now = nowSecs()): MarketState {
  const endTs = m.endTs.toNumber();
  const lZero = i80f48ToNumber(m.lZero);
  const secondsLeft = Math.max(endTs - now, 0);
  const lEff = lZero * Math.sqrt(Math.max(endTs - now, 1));
  const lLast = lZero * Math.sqrt(Math.max(endTs - m.lastAccrualTs.toNumber(), 1));
  const scale = lLast > 0 ? lEff / lLast : 0;
  const x = i80f48ToNumber(m.reserveYes) * scale;
  const y = i80f48ToNumber(m.reserveNo) * scale;
  const winner = m.winningSide === 1 ? "yes" : m.winningSide === 2 ? "no" : null;
  const price = winner ? (winner === "yes" ? 1 : 0) : lEff > 0 ? capitalPhi((y - x) / lEff) : 0.5;
  return {
    x,
    y,
    lEff,
    price,
    secondsLeft,
    expired: secondsLeft === 0,
    resolved: m.resolved,
    winner,
  };
}

// ---- the pm-AMM curve: x = L(uΦ(u)+φ(u)−u), y = L(uΦ(u)+φ(u)), u = (y−x)/L ----

const base = (u: number) => u * capitalPhi(u) + phi(u);

/** Solve base(u) = t (base is increasing) by bisection. */
function solveU(f: (u: number) => number, target: number, increasing: boolean): number {
  let lo = -40;
  let hi = 40;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    const v = f(mid);
    if (increasing ? v < target : v > target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}
const xFromY = (y: number, L: number) => y - L * solveU(base, y / L, true);
const yFromX = (x: number, L: number) => {
  const u = solveU((v) => base(v) - v, x / L, false);
  return x + u * L;
};

/** Gross curve output for `dIn` (raw units, after the input fee). */
function curveOut(s: MarketState, dir: SwapDirection, dIn: number): number {
  const { x, y, lEff: L } = s;
  const clampZ = (z: number) => Math.max(-Z_CLAMP, Math.min(Z_CLAMP, z));
  switch (dir) {
    case "usdcToYes":
      return dIn + (x - xFromY(y + dIn, L));
    case "usdcToNo":
      return dIn + (y - yFromX(x + dIn, L));
    case "yesToUsdc":
      return y - L * base(clampZ((y - x - dIn) / L));
    case "noToUsdc": {
      const z = clampZ((y - x + dIn) / L);
      return x - L * (base(z) - z);
    }
    case "yesToNo":
      return y - yFromX(x + dIn, L);
    case "noToYes":
      return x - xFromY(y + dIn, L);
  }
}

export interface SwapQuote {
  /** What the user receives, raw 6-dp units (net of the 2% fee). */
  out: number;
  /** Fee charged on the USDC leg, raw units. */
  fee: number;
  /** out / amountIn. */
  avgPrice: number;
}

/** Exact quote for `client.send.swap(market, direction, amountIn, minOutput)`; `amountIn` in raw 6-dp units. */
export function quoteSwap(
  m: MarketAccount,
  direction: SwapDirection,
  amountIn: number,
  now = nowSecs(),
): SwapQuote {
  const s = marketState(m, now);
  if (s.resolved || s.expired) throw new Error("market is resolved or expired: no swaps");
  const usdcIn = direction === "usdcToYes" || direction === "usdcToNo";
  const usdcOut = direction === "yesToUsdc" || direction === "noToUsdc";
  const feeIn = usdcIn ? Math.floor((amountIn * FEE_BPS) / 10_000) : 0;
  const gross = Math.max(Math.floor(curveOut(s, direction, amountIn - feeIn)), 0);
  const feeOut = usdcOut ? Math.floor((gross * FEE_BPS) / 10_000) : 0;
  const out = gross - feeOut;
  return { out, fee: feeIn + feeOut, avgPrice: amountIn > 0 ? out / amountIn : 0 };
}

/** `minOutput` for a swap with `slippageBps` tolerance (default 1%). */
export function minOutput(q: SwapQuote, slippageBps = 100): number {
  return Math.floor((q.out * (10_000 - slippageBps)) / 10_000);
}

/** Read many markets in ONE RPC call (the public devnet RPC rate-limits hard). */
export async function fetchMarkets(
  client: PmAmmClient,
  pdas: PublicKey[],
): Promise<(MarketAccount | null)[]> {
  const ns = client.program.account as unknown as {
    market: { fetchMultiple(a: LegacyPublicKey[]): Promise<(MarketAccount | null)[]> };
  };
  return ns.market.fetchMultiple(pdas.map((pda) => toLegacyPublicKey(pda)));
}
