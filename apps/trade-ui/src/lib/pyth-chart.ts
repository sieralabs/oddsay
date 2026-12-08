import { readFile, writeFile } from "node:fs/promises";
import { isSupportedPair, pairForMarketId, TRADE_PAIRS, type SupportedPair } from "./pairs";

import {
  CHART_TIMEFRAMES,
  MAX_CANDLES_PER_SERIES,
  bucketStart,
  isChartTimeframe,
  normalizeTimeframeParam,
  type ChartTimeframe,
  type PythCandle,
  type PythChartSeries,
  type PythLastTick,
} from "./pyth-chart-shared";

export {
  CHART_TIMEFRAMES,
  DEFAULT_CHART_TIMEFRAME,
  MAX_CANDLES_PER_SERIES,
  bucketStart,
  isChartTimeframe,
  normalizeTimeframeParam,
  type ChartTimeframe,
  type PythCandle,
  type PythChartSeries,
  type PythLastTick,
} from "./pyth-chart-shared";

const DISK_CACHE_PATH = "/tmp/oddsay-pyth-chart-v4.json";
const DISK_SAVE_THROTTLE_MS = 10_000;

interface ChartStore {
  candlesByKey: Map<string, PythCandle[]>;
  lastTickByPair: Map<SupportedPair, PythLastTick>;
  seededRounds: boolean;
  diskLoaded: boolean;
  seedInflight: Promise<void> | null;
  lastDiskWriteMs: number;
}

const STORE_KEY = "__ODDSAY_PYTH_CHART_STORE__";

function getStore(): ChartStore {
  const g = globalThis as Record<string, unknown>;
  const existing = g[STORE_KEY] as ChartStore | undefined;
  if (existing) return existing;
  const created: ChartStore = {
    candlesByKey: new Map(),
    lastTickByPair: new Map(),
    seededRounds: false,
    diskLoaded: false,
    seedInflight: null,
    lastDiskWriteMs: 0,
  };
  g[STORE_KEY] = created;
  return created;
}

function seriesKey(pair: SupportedPair, tf: ChartTimeframe): string {
  return `${pair}:${tf}`;
}

function upsertCandle(series: PythCandle[], time: number, price: number): void {
  const len = series.length;
  if (len === 0) {
    series.push({ time, open: price, high: price, low: price, close: price, ticks: 1 });
    return;
  }

  const last = series[len - 1];
  if (time === last.time) {
    if (price > last.high) last.high = price;
    if (price < last.low) last.low = price;
    last.close = price;
    last.ticks += 1;
    return;
  }

  if (time > last.time) {
    series.push({ time, open: price, high: price, low: price, close: price, ticks: 1 });
    if (series.length > MAX_CANDLES_PER_SERIES) {
      series.splice(0, series.length - MAX_CANDLES_PER_SERIES);
    }
    return;
  }

  // Out-of-order historical tick: find existing bucket or insert sorted.
  const idx = series.findIndex((c) => c.time === time);
  if (idx >= 0) {
    const c = series[idx];
    if (price > c.high) c.high = price;
    if (price < c.low) c.low = price;
    c.close = price;
    c.ticks += 1;
    return;
  }

  const insertAt = series.findIndex((c) => c.time > time);
  const candle: PythCandle = { time, open: price, high: price, low: price, close: price, ticks: 1 };
  if (insertAt < 0) {
    series.push(candle);
  } else {
    series.splice(insertAt, 0, candle);
  }
  if (series.length > MAX_CANDLES_PER_SERIES) {
    series.splice(0, series.length - MAX_CANDLES_PER_SERIES);
  }
}

function maybePersistToDisk(store: ChartStore): void {
  const now = Date.now();
  if (now - store.lastDiskWriteMs < DISK_SAVE_THROTTLE_MS) return;
  store.lastDiskWriteMs = now;

  const series: Record<string, PythCandle[]> = {};
  for (const [k, v] of store.candlesByKey.entries()) {
    if (v.length > 0) series[k] = v;
  }
  const lastTicks: Record<string, PythLastTick> = {};
  for (const [p, t] of store.lastTickByPair.entries()) {
    lastTicks[p] = t;
  }
  const payload = JSON.stringify({ version: 1, savedAt: now, series, lastTicks });
  void writeFile(DISK_CACHE_PATH, payload, "utf8").catch(() => {
    // Non-fatal: /tmp persistence is best-effort.
  });
}

export function recordPythTick(
  pair: SupportedPair,
  priceRaw: string | number,
  publishTime: number,
  options: { skipDisk?: boolean } = {},
): boolean {
  const price = typeof priceRaw === "number" ? priceRaw : Number(priceRaw);
  if (!Number.isFinite(price) || price <= 0) return false;
  if (!Number.isFinite(publishTime) || publishTime <= 0) return false;

  const store = getStore();
  const prev = store.lastTickByPair.get(pair);
  if (prev && prev.publishTime === publishTime && prev.price === price) {
    return false;
  }

  if (!prev || publishTime >= prev.publishTime) {
    store.lastTickByPair.set(pair, { price, publishTime });
  }

  for (const tf of CHART_TIMEFRAMES) {
    const key = seriesKey(pair, tf);
    let arr = store.candlesByKey.get(key);
    if (!arr) {
      arr = [];
      store.candlesByKey.set(key, arr);
    }
    upsertCandle(arr, bucketStart(publishTime, tf), price);
  }

  if (!options.skipDisk) {
    maybePersistToDisk(store);
  }
  return true;
}

function resolveRecordPair(record: Record<string, unknown>): SupportedPair | null {
  if (typeof record.pair === "string" && isSupportedPair(record.pair)) return record.pair;
  if (typeof record.marketId === "number" && Number.isFinite(record.marketId)) {
    return pairForMarketId(record.marketId);
  }
  if (typeof record.market === "string" && isSupportedPair(record.market)) {
    return record.market;
  }
  return "SOL/USD";
}

interface ExtractedTick {
  pair: SupportedPair;
  price: number;
  publishTime: number;
}

export function seedFromRoundsData(raw: unknown): number {
  const store = getStore();
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { rounds?: unknown[] }).rounds)
      ? (raw as { rounds: unknown[] }).rounds
      : [];

  const ticks: ExtractedTick[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (rec.kind === "lab") continue;
    const pair = resolveRecordPair(rec);
    if (!pair) continue;
    const roundStart = typeof rec.T === "number" && Number.isFinite(rec.T) ? rec.T : null;
    const roundEnd = typeof rec.endTs === "number" && Number.isFinite(rec.endTs) ? rec.endTs : null;

    for (const field of ["open", "close"] as const) {
      const ev = rec[field];
      if (!ev || typeof ev !== "object") continue;
      const evObj = ev as Record<string, unknown>;
      const price = Number(evObj.priceDecimal ?? evObj.price);
      let publishTime = Number(evObj.publishTime);
      if (roundStart !== null && Number.isFinite(publishTime) && publishTime > 0) {
        if (field === "open" && publishTime < roundStart && roundStart - publishTime <= 30) {
          publishTime = roundStart;
        } else if (
          field === "close" &&
          roundEnd !== null &&
          publishTime >= roundEnd &&
          publishTime - roundEnd <= 120
        ) {
          publishTime = roundEnd - 1;
        }
      }
      if (Number.isFinite(price) && price > 0 && Number.isFinite(publishTime) && publishTime > 0) {
        ticks.push({ pair, price, publishTime });
      }
    }
  }

  ticks.sort((a, b) => a.publishTime - b.publishTime);
  let recorded = 0;
  for (const t of ticks) {
    if (recordPythTick(t.pair, t.price, t.publishTime, { skipDisk: true })) {
      recorded += 1;
    }
  }
  store.seededRounds = true;
  return recorded;
}

async function hydrateFromDiskOnce(store: ChartStore): Promise<void> {
  if (store.diskLoaded) return;
  store.diskLoaded = true;
  try {
    const raw = await readFile(DISK_CACHE_PATH, "utf8");
    const parsed = JSON.parse(raw) as {
      version?: number;
      series?: Record<string, PythCandle[]>;
      lastTicks?: Record<string, PythLastTick>;
    };
    if (parsed.version !== 1 || !parsed.series) return;
    for (const pairCfg of TRADE_PAIRS) {
      const tick = parsed.lastTicks?.[pairCfg.pair];
      if (
        tick &&
        Number.isFinite(tick.price) &&
        tick.price > 0 &&
        Number.isFinite(tick.publishTime) &&
        tick.publishTime > 0
      ) {
        store.lastTickByPair.set(pairCfg.pair, tick);
      }
      for (const tf of CHART_TIMEFRAMES) {
        const key = seriesKey(pairCfg.pair, tf);
        const arr = parsed.series[key];
        if (!Array.isArray(arr) || arr.length === 0) continue;
        const valid = arr
          .filter(
            (c) =>
              c &&
              Number.isFinite(c.time) &&
              Number.isFinite(c.open) &&
              Number.isFinite(c.high) &&
              Number.isFinite(c.low) &&
              Number.isFinite(c.close) &&
              c.open > 0,
          )
          .slice(-MAX_CANDLES_PER_SERIES);
        if (valid.length > 0 && !store.candlesByKey.has(key)) {
          store.candlesByKey.set(key, valid);
        }
      }
    }
  } catch {
    // Missing or unreadable cache is normal on cold start.
  }
}

export async function ensureSeededFromRoundsFile(): Promise<void> {
  const store = getStore();
  if (store.diskLoaded && store.seededRounds) return;
  if (store.seedInflight) return store.seedInflight;

  store.seedInflight = (async () => {
    await hydrateFromDiskOnce(store);
    if (!store.seededRounds) {
      const file = process.env.ODDSAY_ROUNDS_FILE?.trim();
      if (file) {
        try {
          const text = await readFile(file, "utf8");
          seedFromRoundsData(JSON.parse(text));
        } catch {
          store.seededRounds = true;
        }
      } else {
        store.seededRounds = true;
      }
    }
  })().finally(() => {
    store.seedInflight = null;
  });

  return store.seedInflight;
}

export function getChartSeries(pair: SupportedPair, tf: ChartTimeframe): PythChartSeries {
  const store = getStore();
  const arr = store.candlesByKey.get(seriesKey(pair, tf)) ?? [];
  const lastTick = store.lastTickByPair.get(pair) ?? null;
  return {
    pair,
    tf,
    candles: arr.map((c) => ({ ...c })),
    lastTick: lastTick ? { ...lastTick } : null,
    seeded: store.seededRounds,
  };
}

export function resetChartStoreForTest(): void {
  const store = getStore();
  store.candlesByKey.clear();
  store.lastTickByPair.clear();
  store.seededRounds = false;
  store.diskLoaded = false;
  store.seedInflight = null;
  store.lastDiskWriteMs = 0;
}
