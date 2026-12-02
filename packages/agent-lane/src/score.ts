/**
 * Scoring: Brier (forecast), token PnL (execution) and the Perp Shield table
 * — the same arithmetic as the research spec's worked example, restated so a
 * reader can check it line by line. Shield is a SIMULATED exposure: no perp
 * exists on devnet, so these numbers are never presented as realized money.
 */

import type { AgentId, Outcome, Side } from "./types";
import { round2 } from "./util";

export function outcomeFromWinner(winner: "yes" | "no" | null): Outcome {
  if (winner === "yes") return "UP";
  if (winner === "no") return "DOWN";
  throw new Error("market has no winner yet");
}

export interface Filled {
  agent: AgentId;
  side: Side;
  /** Collateral spent, mUSDC. */
  costUsdc: number;
  /** Outcome tokens bought. */
  tokens: number;
  signature: string;
}

export interface AgentScore {
  agent: AgentId;
  pUp: number | null;
  brier: number | null;
  pnl: number;
  filled: boolean;
  side: Side | null;
}

export function brier(pUp: number, outcome: Outcome): number {
  const y = outcome === "UP" ? 1 : 0;
  return (pUp - y) ** 2;
}

/** Winning tokens redeem at 1 mUSDC; losing tokens at 0. Cost was already paid. */
export function tokenPnl(f: Filled, outcome: Outcome): number {
  const won = f.side === outcome;
  return won ? -f.costUsdc + f.tokens : -f.costUsdc;
}

export function scoreAgents(
  fills: Filled[],
  probs: Record<AgentId, number | null>,
  outcome: Outcome,
): AgentScore[] {
  const byAgent = new Map(fills.map((f) => [f.agent, f]));
  return (["A", "B"] as AgentId[]).map((agent) => {
    const p = probs[agent];
    const f = byAgent.get(agent);
    return {
      agent,
      pUp: p ?? null,
      brier: p === null ? null : brier(p, outcome),
      pnl: f ? tokenPnl(f, outcome) : 0,
      filled: Boolean(f),
      side: f?.side ?? null,
    };
  });
}

// ---- Perp Shield (spec worked example) ----

export interface ShieldSetup {
  launch: number;
  sizeSol: number;
  tickets: number;
  /** All-in cost per DOWN ticket, mUSDC (fee included). */
  ticketCost: number;
  closes: number[];
}

export interface ShieldRow {
  solClose: number;
  skipPnl: number;
  ticketPayout: number;
  protectPnl: number;
  protectMinusSkip: number;
}

export function shieldPremium(s: Pick<ShieldSetup, "tickets" | "ticketCost">): number {
  return round2(s.tickets * s.ticketCost);
}

/**
 * skip  = (close − launch) · sizeSol
 * payout = tickets when close < launch (tie goes to UP), else 0
 * protect = skip + payout − premium
 */
export function shieldTable(s: ShieldSetup): ShieldRow[] {
  const premium = shieldPremium(s);
  return s.closes.map((close) => {
    const skip = (close - s.launch) * s.sizeSol;
    const payout = close < s.launch ? s.tickets : 0;
    return {
      solClose: close,
      skipPnl: round2(skip),
      ticketPayout: payout,
      protectPnl: round2(skip + payout - premium),
      protectMinusSkip: round2(payout - premium),
    };
  });
}

/** Research-spec example: 1 SOL from 100, 4 DOWN tickets at 0.40 all-in. */
export const SHIELD_EXAMPLE: ShieldSetup = {
  launch: 100,
  sizeSol: 1,
  tickets: 4,
  ticketCost: 0.4,
  closes: [95, 101, 100, 90],
};

export const SHIELD_EXPECTED = [-2.6, -0.6, -1.6, -7.6];

/** EV = tickets·P(DOWN) − premium = 0 → P(DOWN) = premium tickets. */
export function shieldBreakEvenDown(setup: Pick<ShieldSetup, "tickets" | "ticketCost">): number {
  return setup.tickets > 0 ? round2(setup.ticketCost) : Number.NaN;
}
