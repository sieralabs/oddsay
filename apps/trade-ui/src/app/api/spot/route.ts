/**
 * GET /api/spot?pair=SOL/USD — live on-chain Pyth price from the canonical
 * shard-0 Solana Receiver price-feed account for the requested pair. The
 * decoded feed id must match the pair exactly; stale traditional-market data
 * is labelled stale/off-hours instead of being presented as a live price.
 */
import { NextResponse } from "next/server";
import { PUBLIC_DEVNET_RPC, serverRpcTarget } from "@/lib/server-rpc";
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
const RPC_TIMEOUT_MS = 5_000;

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
let cachedAllSpot: { expiresAt: number; data: Record<SupportedPair, SpotEntry> } | null = null;
let inflightAllSpot: Promise<Record<SupportedPair, SpotEntry>> | null = null;
const inflightSpotRecovery = new Map<SupportedPair, Promise<SpotResponse>>();
const recoverySpotCache = new Map<SupportedPair, { expiresAt: number; data: SpotResponse }>();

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

async function fetchSingleSpotRecovery(cfg: TradePairConfig): Promise<SpotResponse> {
  const pair = cfg.pair;
  const hit = recoverySpotCache.get(pair);
  if (hit && hit.expiresAt > Date.now()) return hit.data;
  let promise = inflightSpotRecovery.get(pair);
  if (!promise) {
    promise = rpcAccountInfo(runtimePairConfig(cfg).pythAccount)
      .then((encoded) => {
        const decoded = decodePythAccount(encoded, runtimePairConfig(cfg));
        recoverySpotCache.set(pair, { expiresAt: Date.now() + CACHE_MS, data: decoded });
        return decoded;
      })
      .finally(() => {
        if (inflightSpotRecovery.get(pair) === promise) inflightSpotRecovery.delete(pair);
      });
    inflightSpotRecovery.set(pair, promise);
  }
  return promise;
}

async function fetchSpot(cfg: TradePairConfig): Promise<SpotResponse> {
  if (!cfg.available) throw new Error(`${cfg.pair} oracle unavailable on devnet`);
  // Dedicated pair reads and the market-selector aggregate share one coalesced
  // getMultipleAccounts operation in the healthy path. If that operation (or
  // this pair's entry in it) cannot be decoded, confirm the negative through
  // one strictly verified single-account read before reporting unavailable.
  try {
    const all = await fetchAllSpots();
    const entry = all[cfg.pair];
    if (entry && "price" in entry) return entry;
  } catch (e) {
    if (!(e instanceof Error) || !/batch account transport failed/.test(e.message)) throw e;
  }
  return fetchSingleSpotRecovery(cfg);
}

async function fetchAllSpots(): Promise<Record<SupportedPair, SpotEntry>> {
  if (cachedAllSpot && cachedAllSpot.expiresAt > Date.now()) return cachedAllSpot.data;
  if (!inflightAllSpot) {
    inflightAllSpot = (async () => {
      const available = TRADE_PAIRS.filter((cfg) => cfg.available).map((cfg) => ({
        cfg: runtimePairConfig(cfg),
      }));
      let encodedByPair = new Map<SupportedPair, string | null>();
      try {
        const encoded = await rpcMultipleAccountInfo(available.map(({ cfg }) => cfg.pythAccount));
        encodedByPair = new Map(encoded.map((value, i) => [available[i].cfg.pair, value]));
      } catch {
        // Transport failure is not pair-specific oracle evidence. Let callers
        // fail conservatively instead of manufacturing per-pair negative rows.
        throw new Error("Pyth batch account transport failed");
      }
      const entries = TRADE_PAIRS.map((baseCfg) => {
        const cfg = runtimePairConfig(baseCfg);
        if (!cfg.available) return [cfg.pair, spotError(cfg.pair)] as const;
        try {
          const encoded = encodedByPair.get(cfg.pair);
          if (!encoded) throw new Error("Pyth account empty");
          return [cfg.pair, decodePythAccount(encoded, cfg)] as const;
        } catch {
          return [cfg.pair, spotError(cfg.pair)] as const;
        }
      });
      const data = Object.fromEntries(entries) as Record<SupportedPair, SpotEntry>;
      cachedAllSpot = { expiresAt: Date.now() + CACHE_MS, data };
      return data;
    })().finally(() => {
      inflightAllSpot = null;
    });
  }
  return inflightAllSpot;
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
    const spot = withCurrentAge(await fetchSpot(pairConfig(pair)));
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
