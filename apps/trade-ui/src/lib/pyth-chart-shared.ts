import type { SupportedPair } from "./pairs";

export type ChartTimeframe = "1m" | "5m" | "15m" | "1h" | "4h";

export const CHART_TIMEFRAMES: readonly ChartTimeframe[] = ["1m", "5m", "15m", "1h", "4h"];
export const DEFAULT_CHART_TIMEFRAME: ChartTimeframe = "15m";
export const MAX_CANDLES_PER_SERIES = 240;

const TF_SECONDS: Record<ChartTimeframe, number> = {
  "1m": 60,
  "5m": 300,
  "15m": 900,
  "1h": 3600,
  "4h": 14400,
};

export interface PythCandle {
  /** Bucket start timestamp in unix seconds. */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  ticks: number;
}

export interface PythLastTick {
  price: number;
  publishTime: number;
}

export interface PythChartSeries {
  pair: SupportedPair;
  tf: ChartTimeframe;
  candles: PythCandle[];
  lastTick: PythLastTick | null;
  seeded: boolean;
}

export function isChartTimeframe(value: unknown): value is ChartTimeframe {
  return value === "1m" || value === "5m" || value === "15m" || value === "1h" || value === "4h";
}

export function normalizeTimeframeParam(raw: string | null | undefined): ChartTimeframe {
  const trimmed = raw?.trim().toLowerCase();
  return isChartTimeframe(trimmed) ? trimmed : DEFAULT_CHART_TIMEFRAME;
}

export function bucketStart(publishTimeSec: number, tf: ChartTimeframe): number {
  const step = TF_SECONDS[tf];
  return Math.floor(publishTimeSec / step) * step;
}
