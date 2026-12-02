import { canonicalJson, sha256Hex } from "./canonical";
import type { AgentId, CommitmentFile, Forecast, Side } from "./types";
import { iso } from "./util";

/**
 * Forecast + decision committed to disk BEFORE any trade, with a hash of the
 * exact inputs. Once `commitments.json` exists, agents only read it — they
 * cannot re-price their own decision after seeing the pool fill.
 */

export interface RoundInputs {
  cutoffTs: number;
  market: { address: string; startTs: number; endTs: number };
  spot: { price: number; ts: number; source: string; crossSource?: string; crossPrice?: number };
  pool: { price: number; secondsLeft: number; reserveYesRaw: string; reserveNoRaw: string };
  candles: { count: number; lastTs: number; source: string; windowSha256: string };
  dataSha256: string;
  pyth: { status: "used" | "unavailable"; reason?: string; feedId: string };
  warnings: string[];
}

export interface AgentPlan {
  agent: AgentId;
  side: Side | null;
  pUp?: number;
  sizeUsdc: number;
  rules: string[];
  rationale: string;
}

export interface RoundPlan {
  round: { market: string; startTs: number; endTs: number; createdAt: string };
  inputs: RoundInputs;
  agents: { A: AgentPlan; B: AgentPlan };
  baselines: { poolUp: number; constant: number };
}

export function inputsHash(inputs: RoundInputs): string {
  return sha256Hex(canonicalJson(inputs));
}

export function planToCommitments(plan: RoundPlan): CommitmentFile {
  const hash = inputsHash(plan.inputs);
  const forecasts: Forecast[] = [];
  const a = plan.agents.A;
  if (a.side && a.pUp !== undefined) {
    forecasts.push({
      agent: "A",
      agentName: "model-agent",
      pUp: a.pUp,
      version: "sol-15m-drift-v1",
      inputsHash: hash,
      producedAt: plan.round.createdAt,
      features: a.pUp !== undefined ? [a.pUp] : undefined,
      notes: a.rationale,
    });
  }
  const b = plan.agents.B;
  if (b.side) {
    forecasts.push({
      agent: "B",
      agentName: "rule-bot",
      pUp: b.side === "UP" ? 1 : 0,
      version: "rule-bot-v1",
      inputsHash: hash,
      producedAt: plan.round.createdAt,
      notes: b.rationale,
    });
  }
  return {
    schema: "oddsay.agent-lane.commitments/v1",
    round: plan.round,
    inputs: {
      hash,
      cutoffTs: plan.inputs.cutoffTs,
      lastCandleTs: plan.inputs.candles.lastTs,
      candles: plan.inputs.candles.count,
      pool: plan.inputs.pool,
      spot: {
        price: plan.inputs.spot.price,
        ts: plan.inputs.spot.ts,
        source: plan.inputs.spot.source as "coinbase" | "kraken" | "pyth-hermes",
      },
      dataSha256: plan.inputs.dataSha256,
    },
    forecasts,
    baselines: plan.baselines,
    pools: { basedOn: "pre-trade", snapshotTs: plan.inputs.pool.secondsLeft },
  };
}

export function sideFromProb(pUp: number): Side {
  return pUp >= 0.5 ? "UP" : "DOWN";
}

export function commitmentsEmpty(c: CommitmentFile): boolean {
  return c.forecasts.length === 0;
}

export const commitmentStamp = iso;
