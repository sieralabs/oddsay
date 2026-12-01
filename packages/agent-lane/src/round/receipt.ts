import { canonicalJson, sha256Hex } from "../canonical";
import type { AgentPlan } from "../commit";
import type { Receipt as LedgerReceipt } from "../ledger";
import type { FillRecord, RoundState } from "./state";

/**
 * The round receipt: one canonical JSON document that answers
 * "what did each agent believe, what did it do, what did it cost,
 * and what was the score" for exactly one market.
 */
export function buildReceipt(
  state: RoundState,
  ledgerEntries: LedgerReceipt[] = [],
): Record<string, unknown> {
  const filled = [state.fillA, state.fillB].filter((f): f is FillRecord => Boolean(f));
  const filledText = filled.map((f) => `${f.agent}:${f.side}`).join(", ") || "none";
  const byAgent = (id: "A" | "B") => filled.find((f) => f.agent === id) ?? null;
  const ledgerDigest = sha256Hex(canonicalJson(ledgerEntries));

  return {
    schema: "oddsay.agent-lane.receipt/v1",
    round: {
      market: state.market,
      marketId: state.marketId,
      network: "solana-devnet",
      createdAt: state.createdAtISO,
      createdSignature: state.createdSignature,
      startTs: state.startTs,
      endTs: state.endTs,
    },
    actors: state.actors,
    commits: {
      commitments: state.commitments,
      decisions: state.decisions ?? null,
      note: "commitments are written before any trade and never edited; the hash is re-checked after A's fill",
    },
    inputs: state.inputs,
    forecasts: state.forecasts,
    baselines: state.baselines,
    execution: {
      A: {
        plan: state.plans.A,
        fill: byAgent("A"),
        status: byAgent("A") ? "filled" : "skipped",
      },
      B: {
        plan: state.plans.B,
        decision: state.decisionB,
        fill: byAgent("B"),
        status:
          state.decisionB?.action === "BUY"
            ? byAgent("B")
              ? "filled"
              : "buy-not-filled"
            : "no-fill",
      },
    },
    settlement: state.settlement,
    reserveImpact: state.reserveImpact ?? null,
    scores: state.scores ?? null,
    pnl: state.pnl ?? null,
    shield: state.shield ?? null,
    model: state.modelCard ?? null,
    evidence: {
      ledger: {
        file: `receipts/${state.market}/ledger.json`,
        entries: ledgerEntries.length,
        sha256: ledgerDigest,
      },
      explorer: {
        market: `https://solscan.io/account/${state.market}?cluster=devnet`,
        marketCreation: `https://solscan.io/tx/${state.createdSignature}?cluster=devnet`,
        agentA: `https://solscan.io/account/${state.actors.A.wallet}?cluster=devnet`,
        agentB: `https://solscan.io/account/${state.actors.B.wallet}?cluster=devnet`,
        ...(state.fillA
          ? { fillA: `https://solscan.io/tx/${state.fillA.signature}?cluster=devnet` }
          : {}),
        ...(state.fillB
          ? { fillB: `https://solscan.io/tx/${state.fillB.signature}?cluster=devnet` }
          : {}),
        ...(state.settlement?.resolveSignature
          ? { resolve: `https://solscan.io/tx/${state.settlement.resolveSignature}?cluster=devnet` }
          : {}),
      },
      fills: filledText,
    },
    warnings: state.warnings,
  };
}

export function planForReceipt(plan: AgentPlan): AgentPlan {
  return plan;
}
