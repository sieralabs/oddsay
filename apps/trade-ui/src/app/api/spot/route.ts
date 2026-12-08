/**
 * GET /api/spot?pair=SOL/USD — live on-chain Pyth price from the canonical
 * shard-0 Solana Receiver price-feed account for the requested pair. The
 * decoded feed id must match the pair exactly; stale traditional-market data
 * is labelled stale/off-hours instead of being presented as a live price.
 */
import { NextResponse } from "next/server";
import { PUBLIC_DEVNET_RPC, serverRpcTarget } from "@/lib/server-rpc";
import { ensureSeededFromRoundsFile, recordPythTick } from "@/lib/pyth-chart";
import {
  DEFAULT_PAIR,
  isSupportedPair,
  pairConfig,
  TRADE_PAIRS,
  type SupportedPair,
  type TradePairConfig,
} from "@/lib/pairs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const PRICE_UPDATE_V2_DISC = "22f123639d7ef4cd";
const CACHE_MS = 3_000;
const FRESH_CACHE_MS = 1_000;
const RPC_TIMEOUT_MS = 5_000;
const SPOT_FAILURE_COOLDOWN_MS = 3_000;
const BATCH_FAILURE_COOLDOWN_MS = 3_000;

export interface SpotResponse {
  pair: SupportedPair;
  price: number;
  priceStr: string;
  conf: number;
  publishTime: number;
  ageSecs: number;
  status: "live" | "stale";
  staleAfterSecs: number;
  feedId: string;
  account: string;
  /** Server observation time (ms epoch) used by clients to order overlapping polls. */
  generatedAt: number;
}

type SpotEntry =
  SpotResponse | { pair: string; status: "unavailable"; error: string; generatedAt: number };
type SpotMap = Partial<Record<SupportedPair, SpotEntry>>;
const cachedSpot = new Map<SupportedPair, { expiresAt: number; data: SpotResponse }>();
const inflightSpot = new Map<SupportedPair, Promise<SpotResponse>>();
const spotFailureAt = new Map<SupportedPair, number>();
const cachedAllSpot = new Map<string, { expiresAt: number; data: SpotMap }>();
const inflightAllSpot = new Map<string, Promise<SpotMap>>();
let batchFailureAt = 0;

function formatScaled(raw: bigint, expo: number): string {
  const neg = raw < 0n;
  const abs = neg ? -raw : raw;
  const decimals = Math.max(0, -expo);
  const s = abs.toString().padStart(decimals + 1, "0");
  const whole = decimals === 0 ? s : s.slice(0, -decimals);
  const frac = decimals === 0 ? "" : s.slice(-decimals).slice(0, 6);
  const trimmedFrac = frac.replace(/0+$/, "").padEnd(Math.min(4, decimals), "0");
  return `${neg ? "-" : ""}${whole}${trimmedFrac ? `.${trimmedFrac}` : ""}`;
}

function decodePythAccount(base64Data: string, cfg: TradePairConfig): SpotResponse {
  const bytes = Uint8Array.from(Buffer.from(base64Data, "base64"));
  if (bytes.length < 133) {
    throw new Error(`Pyth price update too short: ${bytes.length}`);
  }
  const disc = Buffer.from(bytes.subarray(0, 8)).toString("hex");
  if (disc !== PRICE_UPDATE_V2_DISC) {
    throw new Error(`Pyth discriminator mismatch: ${disc}`);
  }
  if (bytes[40] !== 1) {
    throw new Error(`Pyth verification level not Full: ${bytes[40]}`);
  }
  const feedId = Buffer.from(bytes.subarray(41, 73)).toString("hex");
  if (feedId !== cfg.feedId) {
    throw new Error(`Unexpected Pyth feedId for ${cfg.pair}: ${feedId}`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const priceRaw = dv.getBigInt64(73, true);
  const confRaw = dv.getBigUint64(81, true);
  const expo = dv.getInt32(89, true);
  const publishTime = Number(dv.getBigInt64(93, true));
  const scale = Math.pow(10, expo);
  const ageSecs = Math.max(0, Math.floor(Date.now() / 1000) - publishTime);
  return {
    pair: cfg.pair,
    price: Number(priceRaw) * scale,
    priceStr: formatScaled(priceRaw, expo),
    conf: Number(confRaw) * scale,
    publishTime,
    ageSecs,
    status: ageSecs <= cfg.staleAfterSecs ? "live" : "stale",
    staleAfterSecs: cfg.staleAfterSecs,
    feedId,
    account: cfg.pythAccount,
    generatedAt: Date.now(),
  };
}

async function rpcJson(payload: string): Promise<unknown> {
  const { url, headers, isPublicFallback } = serverRpcTarget();
  const request = (target: string, extraHeaders: Record<string, string>) =>
    fetch(target, {
      method: "POST",
      headers: { "content-type": "application/json", ...extraHeaders },
      body: payload,
      cache: "no-store",
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
  let res: Response;
  let usedPublicFallback = isPublicFallback;
  try {
    res = await request(url, headers);
  } catch (e) {
    if (isPublicFallback) throw e;
    usedPublicFallback = true;
    res = await request(PUBLIC_DEVNET_RPC, {});
  }
  if (!res.ok && !usedPublicFallback) {
    usedPublicFallback = true;
    res = await request(PUBLIC_DEVNET_RPC, {});
  }
  if (!res.ok) throw new Error(`RPC ${res.status}`);
  return res.json();
}

async function rpcAccountInfo(account: string): Promise<string> {
  const payload = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "getAccountInfo",
    params: [account, { encoding: "base64", commitment: "processed" }],
  });
  const body = (await rpcJson(payload)) as {
    result?: { value?: { data?: [string, string] } };
  };
  const encoded = body.result?.value?.data?.[0];
  if (!encoded) throw new Error("Pyth account empty");
  return encoded;
}

async function rpcMultipleAccountInfo(accounts: string[]): Promise<(string | null)[]> {
  const payload = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "getMultipleAccounts",
    params: [accounts, { encoding: "base64", commitment: "processed" }],
  });
  const body = (await rpcJson(payload)) as {
    result?: { value?: Array<{ data?: [string, string] } | null> };
  };
  if (!Array.isArray(body.result?.value)) throw new Error("Pyth batch account response empty");
  return body.result.value.map((account) => account?.data?.[0] ?? null);
}

function withCurrentAge(spot: SpotResponse): SpotResponse {
  const ageSecs = Math.max(0, Math.floor(Date.now() / 1000) - spot.publishTime);
  return {
    ...spot,
    ageSecs,
    status: ageSecs <= spot.staleAfterSecs ? "live" : "stale",
  };
}

function runtimePairConfig(cfg: TradePairConfig): TradePairConfig {
  const override = process.env[cfg.pythAccountEnv]?.trim();
  return override ? { ...cfg, pythAccount: override } : cfg;
}

async function fetchSpot(
  cfg: TradePairConfig,
  options: { fresh?: boolean } = {},
): Promise<SpotResponse> {
  if (!cfg.available) throw new Error(`${cfg.pair} oracle unavailable on devnet`);
  void ensureSeededFromRoundsFile();
  const now = Date.now();
  const hit = cachedSpot.get(cfg.pair);
  if (!options.fresh && hit && hit.expiresAt > now) return hit.data;
  const failureAt = spotFailureAt.get(cfg.pair) ?? 0;
  if (
    options.fresh &&
    hit &&
    now - hit.data.generatedAt < FRESH_CACHE_MS &&
    hit.data.generatedAt > failureAt
  ) {
    return hit.data;
  }
  let promise = inflightSpot.get(cfg.pair);
  if (!promise) {
    if (now - failureAt < SPOT_FAILURE_COOLDOWN_MS) {
      throw new Error(`${cfg.pair} oracle read cooldown`);
    }
    promise = rpcAccountInfo(runtimePairConfig(cfg).pythAccount)
      .then((encoded) => {
        const data = decodePythAccount(encoded, runtimePairConfig(cfg));
        spotFailureAt.delete(cfg.pair);
        cachedSpot.set(cfg.pair, { expiresAt: Date.now() + CACHE_MS, data });
        if (data.status === "live") {
          recordPythTick(data.pair, data.price, data.publishTime);
        }
        return data;
      })
      .catch((e) => {
        spotFailureAt.set(cfg.pair, Date.now());
        throw e;
      })
      .finally(() => {
        if (inflightSpot.get(cfg.pair) === promise) inflightSpot.delete(cfg.pair);
      });
    inflightSpot.set(cfg.pair, promise);
  }
  return promise;
}

async function fetchAllSpots(): Promise<SpotMap> {
  const key = "all";
  const hit = cachedAllSpot.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.data;
  let promise = inflightAllSpot.get(key);
  if (!promise) {
    if (Date.now() - batchFailureAt < BATCH_FAILURE_COOLDOWN_MS) {
      throw new Error("Pyth batch account transport cooldown");
    }
    promise = (async () => {
      const entries = new Map<SupportedPair, SpotEntry>();
      const needsRead: TradePairConfig[] = [];
      const pendingSingles: Array<{ cfg: TradePairConfig; promise: Promise<SpotResponse> }> = [];
      for (const baseCfg of TRADE_PAIRS) {
        const cfg = runtimePairConfig(baseCfg);
        if (!cfg.available) {
          entries.set(cfg.pair, spotError(cfg.pair));
          continue;
        }
        // Selector status can reuse a recent dedicated positive read. Admission
        // still uses the dedicated endpoint; this only avoids duplicate upstream
        // work for the lower-frequency all-pair display read.
        const singleHit = cachedSpot.get(cfg.pair);
        if (
          singleHit &&
          Date.now() - singleHit.data.generatedAt < 10_000 &&
          (spotFailureAt.get(cfg.pair) ?? 0) <= singleHit.data.generatedAt
        ) {
          entries.set(cfg.pair, singleHit.data);
        } else {
          const pending = inflightSpot.get(cfg.pair);
          if (pending) pendingSingles.push({ cfg, promise: pending });
          else needsRead.push(cfg);
        }
      }

      if (needsRead.length > 0) {
        let encodedByPair = new Map<SupportedPair, string | null>();
        try {
          const encoded = await rpcMultipleAccountInfo(needsRead.map((cfg) => cfg.pythAccount));
          batchFailureAt = 0;
          encodedByPair = new Map(encoded.map((value, i) => [needsRead[i].pair, value]));
        } catch {
          // Transport failure is not pair-specific oracle evidence. Let the
          // aggregate request fail instead of manufacturing negative rows, and
          // bound repeated upstream retries during an outage.
          batchFailureAt = Date.now();
          throw new Error("Pyth batch account transport failed");
        }
        for (const cfg of needsRead) {
          try {
            const encoded = encodedByPair.get(cfg.pair);
            if (!encoded) throw new Error("Pyth account empty");
            const decoded = decodePythAccount(encoded, cfg);
            entries.set(cfg.pair, decoded);
            if (decoded.status === "live") {
              recordPythTick(decoded.pair, decoded.price, decoded.publishTime);
            }
          } catch {
            entries.set(cfg.pair, spotError(cfg.pair));
          }
        }
      }

      for (const { cfg, promise: pending } of pendingSingles) {
        try {
          entries.set(cfg.pair, await pending);
        } catch {
          entries.set(cfg.pair, spotError(cfg.pair));
        }
      }

      const data = Object.fromEntries(entries) as SpotMap;
      cachedAllSpot.set(key, { expiresAt: Date.now() + CACHE_MS, data });
      return data;
    })().finally(() => {
      if (inflightAllSpot.get(key) === promise) inflightAllSpot.delete(key);
    });
    inflightAllSpot.set(key, promise);
  }
  return promise;
}

function spotError(pair: string): {
  pair: string;
  status: "unavailable";
  error: string;
  generatedAt: number;
} {
  return {
    pair,
    status: "unavailable",
    error: "spot unavailable",
    generatedAt: Date.now(),
  };
}

export async function GET(req: Request) {
  const pairParam = new URL(req.url).searchParams.get("pair");
  if (pairParam === "all") {
    const excludeParam = new URL(req.url).searchParams.get("exclude");
    const exclude = isSupportedPair(excludeParam) ? excludeParam : undefined;
    const cached = await fetchAllSpots();
    const spots = Object.fromEntries(
      Object.entries(cached)
        .filter(([pair]) => pair !== exclude)
        .map(([pair, entry]) => [pair, "price" in entry ? withCurrentAge(entry) : entry]),
    ) as SpotMap;
    return NextResponse.json({ spots }, { headers: { "cache-control": "no-store" } });
  }
  const pair = pairParam ?? DEFAULT_PAIR;
  if (!isSupportedPair(pair)) {
    return NextResponse.json(
      { error: `unsupported pair: ${pair}` },
      { status: 400, headers: { "cache-control": "no-store" } },
    );
  }
  try {
    const fresh = new URL(req.url).searchParams.get("fresh") === "1";
    const spot = withCurrentAge(await fetchSpot(pairConfig(pair), { fresh }));
    // Legacy clients call /api/spot without a pair/version parameter and treat
    // any numeric price in a successful response as live. Preserve live SOL
    // compatibility for them, but never encode a stale snapshot as a successful
    // legacy price; pair-aware clients receive the full structured stale state.
    if (pairParam === null && (spot.status !== "live" || spot.ageSecs > 120)) {
      return NextResponse.json(
        { error: "spot stale", status: "stale", generatedAt: Date.now() },
        { status: 503, headers: { "cache-control": "no-store" } },
      );
    }
    return NextResponse.json(spot, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    console.error(`GET /api/spot failed for ${pair}:`, e);
    // A missing/stale oracle is a truthful state of the requested pair, not a
    // client failure. Return a structured 200 so the terminal can render the
    // paused state without browser network-error noise.
    return NextResponse.json(
      { ...spotError(pair) },
      { status: pairParam === null ? 503 : 200, headers: { "cache-control": "no-store" } },
    );
  }
}
