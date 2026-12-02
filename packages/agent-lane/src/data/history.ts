import { readFileSync, writeFileSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { sha256Hex } from "../canonical";
import { fetchCoinbaseCandles } from "../prices";
import type { Candle } from "../types";

export interface HistoryDataset {
  source: string;
  product: string;
  granularitySec: number;
  fetchedAt: string;
  firstCandleTs: number;
  lastCandleTs: number;
  rows: [number, number, number, number, number, number][];
}

export function loadDataset(file: string): {
  dataset: HistoryDataset;
  candles: Candle[];
  sha256: string;
} {
  const buf = readFileSync(file);
  const dataset = JSON.parse(buf.toString("utf8")) as HistoryDataset;
  if (dataset.product !== "SOL-USD" || dataset.granularitySec !== 900) {
    throw new Error(`unexpected dataset ${dataset.product}/${dataset.granularitySec}`);
  }
  const candles: Candle[] = dataset.rows.map(([t, open, high, low, close, volume]) => ({
    t,
    open,
    high,
    low,
    close,
    volume,
  }));
  for (let i = 1; i < candles.length; i++) {
    if (candles[i].t !== candles[i - 1].t + 900) {
      throw new Error(`gap in dataset at candle ${i} (t=${candles[i].t})`);
    }
  }
  return { dataset, candles, sha256: sha256Hex(buf) };
}

export function datasetToJson(
  candles: Candle[],
  source: string,
  product: string,
  granularitySec: number,
): HistoryDataset {
  return {
    source,
    product,
    granularitySec,
    fetchedAt: new Date().toISOString(),
    firstCandleTs: candles[0]?.t ?? 0,
    lastCandleTs: candles[candles.length - 1]?.t ?? 0,
    rows: candles.map(
      (c) =>
        [c.t, c.open, c.high, c.low, c.close, c.volume] as [
          number,
          number,
          number,
          number,
          number,
          number,
        ],
    ),
  };
}

export async function fetchAndSave(
  file: string,
  days = 30,
): Promise<{ candles: number; sha256: string }> {
  const endSec = Math.floor(Date.now() / 1000);
  const startSec = endSec - days * 24 * 3600;
  const candles = await fetchCoinbaseCandles(900, startSec, endSec);
  const dataset = datasetToJson(candles, "https://api.exchange.coinbase.com", "SOL-USD", 900);
  mkdirSync(file.slice(0, file.lastIndexOf("/")) || ".", { recursive: true });
  writeFileSync(file, JSON.stringify(dataset, null, 0), "utf8");
  return { candles: candles.length, sha256: sha256Hex(readFileSync(file)) };
}
