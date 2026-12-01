import type { Candle, PricePoint } from "./types";
import { retry } from "./util";

const COINBASE = "https://api.exchange.coinbase.com";
const KRAKEN = "https://api.kraken.com";
const SOL_USD_PYTH_FEED = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";

/** Coinbase returns newest-first rows: [time, low, high, open, close, volume]. */
type CoinbaseRow = [number, number, number, number, number, number];

async function getJson(url: string, label: string): Promise<unknown> {
  return retry(label, async () => {
    const res = await fetch(url, { headers: { "user-agent": "oddsay-agent-lane/1.0" } });
    if (!res.ok) throw new Error(`${label} HTTP ${res.status} ${await res.text()}`);
    return res.json();
  });
}

/**
 * Complete candles only: a candle is returned once its window has closed.
 * Paginates because Coinbase caps each response at 300 rows.
 */
export async function fetchCoinbaseCandles(
  granularitySec: number,
  startSec: number,
  endSec: number,
): Promise<Candle[]> {
  const seen = new Map<number, Candle>();
  const maxSpan = granularitySec * 299; // Coinbase caps 300 aggregations per call
  let end = endSec;
  for (let page = 0; page < 60 && end > startSec; page++) {
    const from = Math.max(startSec, end - maxSpan);
    const url =
      `${COINBASE}/products/SOL-USD/candles?granularity=${granularitySec}` +
      `&start=${new Date(from * 1000).toISOString()}&end=${new Date(end * 1000).toISOString()}`;
    const rows = (await getJson(url, "coinbase candles")) as CoinbaseRow[];
    if (!Array.isArray(rows) || rows.length === 0) break;
    for (const [t, low, high, open, close, volume] of rows) {
      if (t < startSec || t + granularitySec > endSec) continue;
      if (!seen.has(t)) seen.set(t, { t, open, high, low, close, volume });
    }
    if (from <= startSec) break;
    end = from;
  }
  return [...seen.values()].sort((a, b) => a.t - b.t);
}

export async function fetchCoinbaseSpot(): Promise<PricePoint> {
  // The Exchange ticker shares the host that serves the candles; the retail
  // api.coinbase.com/v2 endpoint intermittently answers 401 from datacentres.
  const body = (await getJson(`${COINBASE}/products/SOL-USD/ticker`, "coinbase spot")) as {
    price?: string;
    time?: string;
  };
  const price = Number(body.price);
  if (!Number.isFinite(price) || price <= 0) throw new Error("coinbase spot: bad payload");
  return { price, ts: Math.floor(Date.now() / 1000), source: "coinbase", raw: body };
}

export async function fetchKrakenSpot(): Promise<PricePoint> {
  const body = (await getJson(`${KRAKEN}/0/public/Ticker?pair=SOLUSD`, "kraken spot")) as {
    result?: Record<string, { c?: string[] }>;
  };
  const first = Object.values(body.result ?? {})[0];
  const price = Number(first?.c?.[0]);
  if (!Number.isFinite(price) || price <= 0) throw new Error("kraken spot: bad payload");
  return { price, ts: Math.floor(Date.now() / 1000), source: "kraken", raw: body };
}

/**
 * Pyth Pro / Hermes price, used when HERMES_API_KEY is present.
 * Without a key the lane records the gap and falls back to exchange evidence —
 * it never invents a Pyth price.
 */
export async function fetchPyth(): Promise<PricePoint | null> {
  const key = process.env.HERMES_API_KEY;
  if (!key) return null;
  const url = `https://hermes.pyth.network/v2/updates/price/latest?ids%5B%5D=${SOL_USD_PYTH_FEED}`;
  const body = (await retry("pyth hermes", async () => {
    const res = await fetch(url, { headers: { authorization: `Bearer ${key}` } });
    if (!res.ok) throw new Error(`pyth hermes HTTP ${res.status}`);
    return res.json();
  })) as {
    parsed?: { price?: { price?: string; expo?: number; publish_time?: number } }[];
  };
  const p = body.parsed?.[0]?.price;
  if (!p?.price || p.expo === undefined) return null;
  return {
    price: Number(p.price) * 10 ** p.expo,
    ts: Number(p.publish_time),
    source: "pyth-hermes",
    raw: body,
  };
}

export interface SpotEvidence {
  point: PricePoint;
  crossCheck: { source: string; price: number; ts: number } | null;
  pyth: { status: "used" | "unavailable"; reason?: string; feedId: string };
  warnings: string[];
}

export interface EvidenceWindow {
  /** Unix timestamp the evidence must represent, normally the round expiry. */
  expectedTs?: number;
  /** Accepted distance from expectedTs; defaults to 120 seconds for settlement evidence. */
  toleranceSec?: number;
}

function assertEvidenceInWindow(point: PricePoint, window: EvidenceWindow) {
  if (window.expectedTs === undefined) return;
  const tolerance = window.toleranceSec ?? 120;
  const drift = Math.abs(point.ts - window.expectedTs);
  if (!Number.isFinite(point.ts) || drift > tolerance) {
    throw new Error(
      `${point.source} evidence timestamp ${point.ts} is outside ${window.expectedTs}±${tolerance}s`,
    );
  }
}

/** Spot with an independent cross-check; settlement callers pass an expiry-aligned window. */
export async function spotEvidence(window: EvidenceWindow = {}): Promise<SpotEvidence> {
  const strict = window.expectedTs !== undefined;
  const pyth = await fetchPyth().catch(() => null);
  if (pyth) {
    assertEvidenceInWindow(pyth, window);
    return {
      point: pyth,
      crossCheck: null,
      pyth: { status: "used", feedId: SOL_USD_PYTH_FEED },
      warnings: [],
    };
  }
  const point = await fetchCoinbaseSpot();
  assertEvidenceInWindow(point, window);
  const warnings: string[] = [];
  let crossCheck: SpotEvidence["crossCheck"] = null;
  try {
    const kraken = await fetchKrakenSpot();
    assertEvidenceInWindow(kraken, window);
    crossCheck = { source: kraken.source, price: kraken.price, ts: kraken.ts };
    const diff = Math.abs(kraken.price - point.price) / point.price;
    if (diff > 0.005) {
      const message = `exchange cross-check differs by ${(diff * 100).toFixed(2)}%`;
      if (strict) throw new Error(message);
      warnings.push(message);
    }
  } catch (err) {
    const message = `kraken cross-check unavailable: ${err instanceof Error ? err.message : err}`;
    if (strict) throw new Error(`settlement evidence rejected: ${message}`);
    warnings.push(message);
  }
  return {
    point,
    crossCheck,
    pyth: {
      status: "unavailable",
      reason: process.env.HERMES_API_KEY
        ? "hermes request failed"
        : "HERMES_API_KEY not set (Pyth Pro requires an API key); exchange price used",
      feedId: SOL_USD_PYTH_FEED,
    },
    warnings,
  };
}
