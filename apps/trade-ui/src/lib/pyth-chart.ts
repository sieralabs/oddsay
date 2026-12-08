import { readFile, stat, writeFile } from "node:fs/promises";
import { isSupportedPair, pairForMarketId, TRADE_PAIRS, type SupportedPair } from "./pairs";
import {
  CHART_TIMEFRAMES,
  MAX_CANDLES_PER_SERIES,
  bucketStart,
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

const DISK_CACHE_PATH = "/tmp/oddsay-pyth-chart-v5.json";
const DISK_SAVE_THROTTLE_MS = 10_000;

interface CandleTimeMeta {
  openTime: number;
  closeTime: number;
}

interface ChartStore {
  candlesByKey: Map<string, PythCandle[]>;
  metaByCandleKey: Map<string, CandleTimeMeta>;
  lastTickByPair: Map<SupportedPair, PythLastTick>;
  lastTickBySeriesKey: Map<string, PythLastTick>;
  lastRoundsMtimeMs: number;
  seededRounds: boolean;
  diskLoaded: boolean;
  seedInflight: Promise<void> | null;
  lastDiskWriteMs: number;
}

const STORE_KEY = "__ODDSAY_PYTH_CHART_STORE__";

function getStore(): ChartStore {
  const g = globalThis as Record<string, unknown>;
  const existing = g[STORE_KEY] as ChartStore | undefined;
  if (existing) {
    if (!existing.metaByCandleKey) existing.metaByCandleKey = new Map();
    if (!existing.lastTickBySeriesKey) existing.lastTickBySeriesKey = new Map();
    if (typeof existing.lastRoundsMtimeMs !== "number") existing.lastRoundsMtimeMs = 0;
    return existing;
  }
  const created: ChartStore = {
    candlesByKey: new Map(),
    metaByCandleKey: new Map(),
    lastTickByPair: new Map(),
    lastTickBySeriesKey: new Map(),
    lastRoundsMtimeMs: 0,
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

function candleMetaKey(key: string, time: number): string {
  return `${key}:${time}`;
}

function applyObservationToCandle(
  store: ChartStore,
  key: string,
  candle: PythCandle,
  price: number,
  publishTime: number,
): void {
  const mKey = candleMetaKey(key, candle.time);
  const meta = store.metaByCandleKey.get(mKey) ?? {
    openTime: candle.time,
    closeTime: candle.time,
  };
  if (price > candle.high) candle.high = price;
  if (price < candle.low) candle.low = price;
  if (publishTime < meta.openTime) {
    candle.open = price;
    meta.openTime = publishTime;
  }
  if (publishTime >= meta.closeTime) {
    candle.close = price;
    meta.closeTime = publishTime;
  }
  candle.ticks += 1;
  store.metaByCandleKey.set(mKey, meta);
}

function upsertCandle(
  store: ChartStore,
  key: string,
  series: PythCandle[],
  time: number,
  price: number,
  publishTime: number,
): void {
  const len = series.length;
  if (len === 0) {
    series.push({ time, open: price, high: price, low: price, close: price, ticks: 1 });
    store.metaByCandleKey.set(candleMetaKey(key, time), {
      openTime: publishTime,
      closeTime: publishTime,
    });
    return;
  }

  const last = series[len - 1];
  if (time === last.time) {
    applyObservationToCandle(store, key, last, price, publishTime);
    return;
  }

  if (time > last.time) {
    series.push({
      time,
      open: price,
      high: price,
      low: price,
      close: price,
      ticks: 1,
    });
    store.metaByCandleKey.set(candleMetaKey(key, time), {
      openTime: publishTime,
      closeTime: publishTime,
    });
    if (series.length > MAX_CANDLES_PER_SERIES) {
      const removed = series.splice(0, series.length - MAX_CANDLES_PER_SERIES);
      for (const r of removed) store.metaByCandleKey.delete(candleMetaKey(key, r.time));
    }
    return;
  }

  const idx = series.findIndex((c) => c.time === time);
  if (idx >= 0) {
    applyObservationToCandle(store, key, series[idx], price, publishTime);
    return;
  }

  const insertAt = series.findIndex((c) => c.time > time);
  const candle: PythCandle = { time, open: price, high: price, low: price, close: price, ticks: 1 };
  store.metaByCandleKey.set(candleMetaKey(key, time), {
    openTime: publishTime,
    closeTime: publishTime,
  });
  if (insertAt < 0) {
    series.push(candle);
  } else {
    series.splice(insertAt, 0, candle);
  }
  if (series.length > MAX_CANDLES_PER_SERIES) {
    const removed = series.splice(0, series.length - MAX_CANDLES_PER_SERIES);
    for (const r of removed) store.metaByCandleKey.delete(candleMetaKey(key, r.time));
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
  const candleMeta: Record<string, { openTime: number; closeTime: number }> = {};
  for (const [k, v] of store.candlesByKey.entries()) {
    for (const c of v) {
      const mKey = candleMetaKey(k, c.time);
      const meta = store.metaByCandleKey.get(mKey);
      if (meta) candleMeta[mKey] = meta;
    }
  }
  const payload = JSON.stringify({ version: 2, savedAt: now, series, lastTicks, candleMeta });
  void writeFile(DISK_CACHE_PATH, payload, "utf8").catch(() => {
    // Non-fatal: /tmp persistence is best-effort.
  });
}

export function recordPythTick(
  pair: SupportedPair,
  priceRaw: string | number,
  publishTime: number,
  options: { skipDisk?: boolean; timeframes?: readonly ChartTimeframe[] } = {},
): boolean {
  const price = typeof priceRaw === "number" ? priceRaw : Number(priceRaw);
  if (!Number.isFinite(price) || price <= 0) return false;
  if (!Number.isFinite(publishTime) || publishTime <= 0) return false;

  const store = getStore();
  const prev = store.lastTickByPair.get(pair);
  const targetTfs = options.timeframes ?? CHART_TIMEFRAMES;
  const missingTfs = targetTfs.filter((tf) => {
    const tfPrev = store.lastTickBySeriesKey.get(seriesKey(pair, tf));
    return !(tfPrev && tfPrev.publishTime === publishTime && tfPrev.price === price);
  });
  if (missingTfs.length === 0) {
    return false;
  }

  if (!prev || publishTime >= prev.publishTime) {
    store.lastTickByPair.set(pair, { price, publishTime });
  }

  for (const tf of missingTfs) {
    const key = seriesKey(pair, tf);
    const tfPrev = store.lastTickBySeriesKey.get(key);
    if (!tfPrev || publishTime >= tfPrev.publishTime) {
      store.lastTickBySeriesKey.set(key, { price, publishTime });
    }
    let arr = store.candlesByKey.get(key);
    if (!arr) {
      arr = [];
      store.candlesByKey.set(key, arr);
    }
    upsertCandle(store, key, arr, bucketStart(publishTime, tf), price, publishTime);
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
    if (
      recordPythTick(t.pair, t.price, t.publishTime, {
        skipDisk: true,
        timeframes: ["15m", "1h", "4h"],
      })
    ) {
      recorded += 1;
    }
  }
  store.seededRounds = true;
  return recorded;
}

function mergeHydratedCandles(
  store: ChartStore,
  key: string,
  diskCandles: PythCandle[],
  diskMeta?: Record<string, { openTime: number; closeTime: number }>,
): void {
  const existing = store.candlesByKey.get(key);
  if (!existing || existing.length === 0) {
    for (const c of diskCandles) {
      const mKey = candleMetaKey(key, c.time);
      const meta = diskMeta?.[mKey];
      if (meta && Number.isFinite(meta.openTime) && Number.isFinite(meta.closeTime)) {
        store.metaByCandleKey.set(mKey, { openTime: meta.openTime, closeTime: meta.closeTime });
      }
    }
    store.candlesByKey.set(key, diskCandles);
    return;
  }
  const byTime = new Map<number, PythCandle>();
  for (const c of diskCandles) {
    byTime.set(c.time, { ...c });
  }
  for (const live of existing) {
    const prev = byTime.get(live.time);
    const mKey = candleMetaKey(key, live.time);
    const dMeta = diskMeta?.[mKey];
    const lMeta = store.metaByCandleKey.get(mKey);
    if (!prev) {
      byTime.set(live.time, { ...live });
    } else {
      const dOpen = dMeta?.openTime ?? live.time;
      const dClose = dMeta?.closeTime ?? live.time;
      const lOpen = lMeta?.openTime ?? live.time;
      const lClose = lMeta?.closeTime ?? live.time;
      const takeDiskOpen = dOpen <= lOpen;
      const takeLiveClose = lClose >= dClose;
      store.metaByCandleKey.set(mKey, {
        openTime: Math.min(dOpen, lOpen),
        closeTime: Math.max(dClose, lClose),
      });
      byTime.set(live.time, {
        time: live.time,
        open: takeDiskOpen ? prev.open : live.open,
        high: Math.max(prev.high, live.high),
        low: Math.min(prev.low, live.low),
        close: takeLiveClose ? live.close : prev.close,
        ticks: prev.ticks + live.ticks,
      });
    }
  }
  for (const c of diskCandles) {
    const mKey = candleMetaKey(key, c.time);
    if (!store.metaByCandleKey.has(mKey)) {
      const meta = diskMeta?.[mKey];
      if (meta && Number.isFinite(meta.openTime) && Number.isFinite(meta.closeTime)) {
        store.metaByCandleKey.set(mKey, { openTime: meta.openTime, closeTime: meta.closeTime });
      }
    }
  }
  const merged = Array.from(byTime.values())
    .sort((a, b) => a.time - b.time)
    .slice(-MAX_CANDLES_PER_SERIES);
  store.candlesByKey.set(key, merged);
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
      candleMeta?: Record<string, { openTime: number; closeTime: number }>;
    };
    if ((parsed.version !== 1 && parsed.version !== 2) || !parsed.series) return;
    for (const pairCfg of TRADE_PAIRS) {
      const tick = parsed.lastTicks?.[pairCfg.pair];
      if (
        tick &&
        Number.isFinite(tick.price) &&
        tick.price > 0 &&
        Number.isFinite(tick.publishTime) &&
        tick.publishTime > 0
      ) {
        const current = store.lastTickByPair.get(pairCfg.pair);
        if (!current || tick.publishTime > current.publishTime) {
          store.lastTickByPair.set(pairCfg.pair, tick);
        }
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
        if (valid.length > 0) {
          mergeHydratedCandles(store, key, valid, parsed.candleMeta);
        }
      }
    }
  } catch {
    // Missing or unreadable cache is normal on cold start.
  }
}

export async function ensureSeededFromRoundsFile(): Promise<void> {
  const store = getStore();
  if (store.seedInflight) return store.seedInflight;

  store.seedInflight = (async () => {
    await hydrateFromDiskOnce(store);
    const file = process.env.ODDSAY_ROUNDS_FILE?.trim();
    if (file) {
      try {
        const info = await stat(file);
        if (!store.seededRounds || info.mtimeMs > store.lastRoundsMtimeMs) {
          const text = await readFile(file, "utf8");
          seedFromRoundsData(JSON.parse(text));
          store.lastRoundsMtimeMs = info.mtimeMs;
        }
        return;
      } catch {
        // Fall through to ODDSAY_ROUNDS_URL if configured.
      }
    }
    const roundsUrl = process.env.ODDSAY_ROUNDS_URL?.trim();
    if (roundsUrl) {
      const now = Date.now();
      if (!store.seededRounds || now - store.lastRoundsMtimeMs > 30_000) {
        try {
          const res = await fetch(roundsUrl, {
            cache: "no-store",
            signal: AbortSignal.timeout(5_000),
          });
          if (res.ok) {
            const text = await res.text();
            if (new TextEncoder().encode(text).byteLength <= 1_000_000) {
              seedFromRoundsData(JSON.parse(text));
              store.lastRoundsMtimeMs = now;
            }
          }
        } catch {
          // Non-fatal: keep existing series.
        }
      }
    }
    store.seededRounds = true;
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
  store.metaByCandleKey.clear();
  store.lastTickByPair.clear();
  store.lastTickBySeriesKey.clear();
  store.lastRoundsMtimeMs = 0;
  store.seededRounds = false;
  store.diskLoaded = false;
  store.seedInflight = null;
  store.lastDiskWriteMs = 0;
}
