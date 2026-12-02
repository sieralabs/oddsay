import type { Candle } from "../types";

/** Feature spec — identical in training and live inference. */
export const LOOKBACKS = [1, 4, 16] as const;
export const VOL_WINDOW = 96; // 24h of 15m candles
export const FEATURE_SPEC = {
  name: "sol-15m-drift-v1",
  lookbacksMin: LOOKBACKS,
  volWindowBars: VOL_WINDOW,
  desc: "log returns over 15m/1h/4h plus 24h realized vol, from closed candles only",
};

/** Features at candle index i use candles[0..i] and nothing later. */
export function featuresAt(candles: Candle[], i: number): number[] {
  if (i < VOL_WINDOW) throw new Error(`need at least ${VOL_WINDOW + 1} candles, have ${i + 1}`);
  const c = candles[i];
  const f: number[] = [];
  for (const k of LOOKBACKS) f.push(Math.log(c.close / candles[i - k].close));
  const rets: number[] = [];
  for (let j = i - VOL_WINDOW + 1; j <= i; j++) {
    rets.push(Math.log(candles[j].close / candles[j - 1].close));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
  f.push(Math.sqrt(variance));
  return f;
}

export const MIN_CANDLES = VOL_WINDOW + 2;

export interface Samples {
  x: number[][];
  /** 1 when the next 15m close is >= this close (tie counts as UP). */
  y: number[];
  t: number[];
}

/** One sample per closed candle i (needs candle i+1 for the label). */
export function buildSamples(candles: Candle[]): Samples {
  const x: number[][] = [];
  const y: number[] = [];
  const t: number[] = [];
  for (let i = VOL_WINDOW; i < candles.length - 1; i++) {
    x.push(featuresAt(candles, i));
    y.push(candles[i + 1].close >= candles[i].close ? 1 : 0);
    t.push(candles[i].t);
  }
  return { x, y, t };
}

/** Index of the last candle fully closed by `cutoffTs`. */
export function lastClosedIndex(candles: Candle[], cutoffTs: number): number {
  let idx = -1;
  for (let i = 0; i < candles.length; i++) {
    if (candles[i].t + 900 <= cutoffTs) idx = i;
    else break;
  }
  if (idx < 0) throw new Error(`no closed candle at or before ${cutoffTs}`);
  return idx;
}
