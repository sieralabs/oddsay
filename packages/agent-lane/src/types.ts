export type AgentId = "A" | "B";
export type Side = "UP" | "DOWN";
export type Outcome = "UP" | "DOWN";

export interface Candle {
  /** Candle open time, unix seconds. */
  t: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface PricePoint {
  price: number;
  /** Unix seconds when the quote was taken. */
  ts: number;
  source: "coinbase" | "kraken" | "pyth-hermes";
  raw?: unknown;
}

export interface Forecast {
  agent: AgentId;
  agentName: "model-agent" | "rule-bot";
  pUp: number;
  /** Version string of the model or rule that produced pUp. */
  version: string;
  /** Hash of the exact input snapshot used (candles + pool state). */
  inputsHash: string;
  /** When the forecast text was produced, ISO-8601 UTC. */
  producedAt: string;
  features?: number[];
  notes?: string;
}

export interface CommitmentFile {
  schema: "oddsay.agent-lane.commitments/v1";
  round: {
    market: string;
    startTs: number;
    endTs: number;
    createdAt: string;
  };
  inputs: {
    hash: string;
    cutoffTs: number;
    lastCandleTs: number;
    candles: number;
    pool: { price: number; secondsLeft: number; reserveYesRaw: string; reserveNoRaw: string };
    spot: PricePoint;
    dataSha256: string;
  };
  forecasts: Forecast[];
  baselines: { poolUp: number; constant: number };
  pools: { basedOn: "pre-trade"; snapshotTs: number };
}
