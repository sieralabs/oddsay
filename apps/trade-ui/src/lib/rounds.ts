/**
 * ODDSAY round identity + on-chain discovery, shared with the round engine's
 * contract: one round per pair per 900 s UTC boundary,
 *
 *   roundId = T / 900  (T = round open, unix seconds, a multiple of 900)
 *   endTs   = T + 900
 *   SOL/USD uses marketId == roundId; slots 1-4 use slot * 100_000_000 + roundId.
 *
 * A production ODDSAY round is a pm-AMM market that (a) is created by the
 * ODDSAY builder wallet, (b) has a 900 s window, and (c) ends on the 900 s
 * grid. Everything else on the shared pm-AMM program (other builders' test
 * markets, quickstarts, labs) is not shown in the live round view.
 */
import type { MarketAccount } from "@pm-amm/sdk";
import { ROUND_SECS } from "./config";
import { marketIdForRound, type SupportedPair } from "./pairs";

export { ROUND_SECS };
export { marketIdForRound, pairForMarketId, roundIdForMarketId } from "./pairs";

/** Round ID of a unix timestamp: floor(T / 900). */
export function roundIdAt(tsSecs: number): number {
  return Math.floor(tsSecs / ROUND_SECS);
}

/** The current round's window: opens at the last 900 s boundary. */
export function currentRoundWindow(nowSecs: number = Math.floor(Date.now() / 1000)) {
  const T = Math.floor(nowSecs / ROUND_SECS) * ROUND_SECS;
  return { roundId: T / ROUND_SECS, T, endTs: T + ROUND_SECS };
}

/** On-chain initializeMarket sets startTs to block clock time (up to ~45 s after :00). */
const OPEN_CLOCK_SKEW_SECS = 45;

/** True when a market is an ODDSAY production round (see header comment). */
export function isOddsayRound(
  m: MarketAccount,
  builderAuthority: string,
  nowSecs: number = Math.floor(Date.now() / 1000),
  pair: SupportedPair = "SOL/USD",
): boolean {
  const start = Number(m.startTs);
  const end = Number(m.endTs);
  const expectedStart = end - ROUND_SECS;
  const roundId = expectedStart / ROUND_SECS;
  return (
    m.authority.toBase58() === builderAuthority &&
    end % ROUND_SECS === 0 &&
    Number(m.marketId) === marketIdForRound(pair, roundId) &&
    Math.abs(start - expectedStart) <= OPEN_CLOCK_SKEW_SECS &&
    expectedStart <= nowSecs + ROUND_SECS // allow the next round's early creation
  );
}

/** Round label, e.g. "13:45–14:00 UTC". */
export function roundWindowLabel(startTs: number, endTs: number): string {
  const f = (ts: number) => new Date(ts * 1000).toISOString().slice(11, 16);
  return `${f(startTs)}–${f(endTs)} UTC`;
}

/** "12m 34s" style countdown for a remaining number of seconds. */
export function formatCountdown(secondsLeft: number): string {
  const s = Math.max(0, Math.floor(secondsLeft));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}m ${String(r).padStart(2, "0")}s`;
}

/** Short form of a base58 address for display: 4P27…5dEF. */
export function shortAddress(addr: string): string {
  return addr.length > 12 ? `${addr.slice(0, 4)}…${addr.slice(-4)}` : addr;
}

/** Format raw 6-dp micros as a human mUSDC string. */
export function formatMusdc(micros: number | bigint): string {
  const n = Number(micros) / 1_000_000;
  return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 });
}

/** UP is YES, DOWN is NO on the pm-AMM. */
export type UiSide = "UP" | "DOWN";

export function directionFor(side: UiSide): "usdcToYes" | "usdcToNo" {
  return side === "UP" ? "usdcToYes" : "usdcToNo";
}

export function sideOfWinner(winner: "yes" | "no"): UiSide {
  return winner === "yes" ? "UP" : "DOWN";
}
