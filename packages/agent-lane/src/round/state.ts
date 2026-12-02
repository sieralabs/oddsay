import type { AgentPlan, RoundInputs } from "../commit";
import type { RawPool } from "../pmamm/quote";
import type { Forecast, Outcome } from "../types";
import type { AgentScore } from "../score";

export type Side2 = "UP" | "DOWN";

export interface FillRecord {
  agent: "A" | "B";
  side: Side2;
  amountInMicro: number;
  quoteOutMicro: number;
  minOutMicro: number;
  receivedOutMicro: number;
  signature: string;
  confirmedAt: number;
  blockTime: number | null;
  usdcBefore: number;
  usdcAfter: number;
  solBefore: number;
  solAfter: number;
  tokensBefore: number;
  tokensAfter: number;
  priceBefore: number;
  rawAfter: RawPool;
}

export interface DecisionRecord {
  ts: number;
  declaredSizeUsdc: number;
  side: Side2;
  quoteOutMicro: number;
  allInPrice: number;
  poolPrice: number;
  secondsLeft: number;
  action: "BUY" | "SKIP";
  reasons: string[];
  rules: string[];
}

export interface ClaimRecord {
  agent: "A" | "B";
  signature: string | null;
  claimed: boolean;
  reason: string;
  usdcBefore: number;
  usdcAfter: number;
  solAfter: number;
}

export interface PendingSwapRecord {
  agent: "A" | "B";
  side: Side2;
  amountInMicro: number;
  quoteOutMicro: number;
  minOutMicro: number;
  feeMicro: number;
  mint: string;
  startedAt: number;
  usdcBefore: number;
  tokensBefore: number;
  solBefore: number;
  priceBefore: number;
}

export interface PendingClaimRecord {
  agent: "A" | "B";
  startedAt: number;
  usdcBefore: number;
}

export interface SettlementRecord {
  openPrice: number;
  openTs: number;
  closePrice: number;
  closeTs: number;
  closeSource: string;
  crossCheck: { source: string; price: number } | null;
  pyth: { status: "used" | "unavailable"; reason?: string; feedId: string };
  outcome: Outcome;
  resolved: boolean;
  resolveSignature: string | null;
  resolveBlockTime: number | null;
  claims: ClaimRecord[];
  settledAt: number;
  warnings: string[];
}

export interface ModelCard {
  version: string;
  datasetSha256: string;
  samples: number;
  trainSamples: number;
  holdout: { n: number; brier: number; accuracy: number; logLoss: number; baseRate: number };
  constantBrier: number;
  features: string[];
  hyper: { iterations: number; lr: number; l2: number };
}

export interface ScoresBlock {
  outcome: Outcome;
  agents: AgentScore[];
  pool: { pUp: number; brier: number };
  constant: { pUp: number; brier: number };
  meanBrier: { A: number | null; B: number | null; n: number };
}

export interface PnlBlock {
  A: {
    debitUsdc: number;
    creditUsdc: number;
    realizedUsdc: number;
    networkLamports: number;
    filled: boolean;
  };
  B: {
    debitUsdc: number;
    creditUsdc: number;
    realizedUsdc: number;
    networkLamports: number;
    filled: boolean;
  };
  notes: string[];
}

export interface ShieldBlock {
  launch: number;
  sizeSol: number;
  tickets: number;
  ticketCost: number;
  premium: number;
  breakEvenDown: number;
  table: {
    solClose: number;
    skipPnl: number;
    ticketPayout: number;
    protectPnl: number;
    protectMinusSkip: number;
  }[];
  caveat: string;
}

export interface RoundState {
  schema: "oddsay.agent-lane.state/v1";
  market: string;
  marketId: number;
  createdAtISO: string;
  createdTs: number;
  createdSignature: string;
  startTs: number;
  endTs: number;
  phase: "creating" | "created" | "committed" | "filledA" | "decidedB" | "settled" | "scored";
  actors: {
    creator: { wallet: string; role: string };
    operator: { wallet: string; role: string };
    A: { wallet: string; name: string };
    B: { wallet: string; name: string };
  };
  commitments: { file: string; sha256: string };
  decisions: { file: string; sha256: string } | null;
  inputs: RoundInputs;
  plans: { A: AgentPlan; B: AgentPlan };
  forecasts: Forecast[];
  baselines: { poolUp: number; constant: number };
  fillA: FillRecord | null;
  decisionB: DecisionRecord | null;
  fillB: FillRecord | null;
  pendingSwap: PendingSwapRecord | null;
  pendingClaim: PendingClaimRecord | null;
  settlement: SettlementRecord | null;
  reserveImpact: {
    preTradePrice: number;
    postFillSameClock: number;
    postFillAtEndMinus60: number;
    tradeImpact: number;
    decayImpact: number;
  } | null;
  scores: ScoresBlock | null;
  pnl: PnlBlock | null;
  shield: ShieldBlock | null;
  shieldTicketCost: number | null;
  modelCard: ModelCard | null;
  warnings: string[];
}
