import type { Candle } from "../types";

export interface RuleDecision {
  side: "UP" | "DOWN";
  confidence: number;
  triggered: boolean;
  rules: string[];
}

/**
 * Pure rule engine — the exact config is printed in every receipt.
 * No probabilities: a triggered rule states UP/DOWN and the receipt shows why.
 */
export interface RuleConfig {
  /** Momentum window in closed 15m candles (4 = one hour). */
  momentumBars: number;
  /** Mean-reversion lookback in candles (16 = four hours). */
  reversionBars: number;
  /** Minimum |log return| over the window to trade momentum. */
  momentumThreshold: number;
  /** Minimum |z-score| of price vs the lookback mean to trade reversion. */
  reversionZ: number;
  volFloor: number;
  volCap: number;
}

export const DEFAULT_RULES: RuleConfig = {
  momentumBars: 4,
  reversionBars: 16,
  momentumThreshold: 0.0025,
  reversionZ: 1.0,
  volFloor: 1e-4,
  volCap: 4e-3,
};

/**
 * Rules evaluated on the same closed-candle snapshot the model sees:
 * 1. momentum: last `momentumBars` log return beyond +threshold → UP, below −threshold → DOWN
 * 2. reversion: close z-score vs `reversionBars` mean beyond ±reversionZ → fade it
 * Momentum wins ties (evaluated first, both fire → no trade).
 */
export function ruleDecide(candles: Candle[], i: number, cfg = DEFAULT_RULES): RuleDecision {
  if (i < Math.max(cfg.reversionBars, 4))
    throw new Error(`need ${cfg.reversionBars} candles before index ${i}`);
  const c = candles[i];
  const past = candles[i - cfg.momentumBars].close;
  const mom = Math.log(c.close / past);

  const window = candles.slice(i - cfg.reversionBars + 1, i + 1);
  const mean = window.reduce((a, b) => a + b.close, 0) / window.length;
  const variance = window.reduce((a, b) => a + (b.close - mean) ** 2, 0) / window.length;
  const z = (c.close - mean) / Math.max(Math.sqrt(variance), 1e-12);

  const rets: number[] = [];
  for (let j = i - 95; j <= i; j++) rets.push(Math.log(candles[j].close / candles[j - 1].close));
  const rv = Math.sqrt(rets.reduce((a, b) => a + b * b, 0) / 96);

  const rules: string[] = [];
  rules.push(
    `momentum logret(${cfg.momentumBars}b)=${mom.toFixed(5)} vs ±${cfg.momentumThreshold}`,
  );
  rules.push(`reversion z(${cfg.reversionBars}b)=${z.toFixed(2)} vs ±${cfg.reversionZ}`);
  rules.push(`rv24h=${rv.toFixed(6)} in [${cfg.volFloor}, ${cfg.volCap}]`);

  let dir = 0;
  if (mom > cfg.momentumThreshold) dir = 1;
  else if (mom < -cfg.momentumThreshold) dir = -1;

  let fade = 0;
  if (z > cfg.reversionZ) fade = -1;
  else if (z < -cfg.reversionZ) fade = 1;

  if (dir !== 0 && fade !== 0 && fade !== dir) {
    return { side: dir > 0 ? "UP" : "DOWN", confidence: 0, triggered: false, rules };
  }
  const side = dir !== 0 ? dir : fade;
  if (side === 0) return { side: "UP", confidence: 0, triggered: false, rules };
  if (rv < cfg.volFloor || rv > cfg.volCap) {
    return { side: side > 0 ? "UP" : "DOWN", confidence: 0, triggered: false, rules };
  }
  return { side: side > 0 ? "UP" : "DOWN", confidence: 1, triggered: true, rules };
}
