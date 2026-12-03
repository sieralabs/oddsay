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
}

const cachedSpot = new Map<SupportedPair, { expiresAt: number; data: SpotResponse }>();
const inflightSpot = new Map<SupportedPair, Promise<SpotResponse>>();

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
  };
}

async function rpcAccountInfo(account: string): Promise<string> {
  const payload = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "getAccountInfo",
    params: [account, { encoding: "base64", commitment: "processed" }],
  });
  const { url, headers, isPublicFallback } = serverRpcTarget();
  let res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: payload,
    cache: "no-store",
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
  });
  if (!res.ok && !isPublicFallback) {
    res = await fetch(PUBLIC_DEVNET_RPC, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
      cache: "no-store",
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
  }
  if (!res.ok) throw new Error(`RPC ${res.status}`);
  const body = (await res.json()) as { result?: { value?: { data?: [string, string] } } };
  const encoded = body.result?.value?.data?.[0];
  if (!encoded) throw new Error("Pyth account empty");
  return encoded;
}

function runtimePairConfig(cfg: TradePairConfig): TradePairConfig {
  const override = process.env[cfg.pythAccountEnv]?.trim();
  return override ? { ...cfg, pythAccount: override } : cfg;
}

async function fetchSpot(cfg: TradePairConfig): Promise<SpotResponse> {
  if (!cfg.available) throw new Error(`${cfg.pair} oracle unavailable on devnet`);
  const hit = cachedSpot.get(cfg.pair);
  if (hit && hit.expiresAt > Date.now()) return hit.data;
  let promise = inflightSpot.get(cfg.pair);
  if (!promise) {
    promise = rpcAccountInfo(runtimePairConfig(cfg).pythAccount)
      .then((encoded) => {
        const data = decodePythAccount(encoded, runtimePairConfig(cfg));
        cachedSpot.set(cfg.pair, { expiresAt: Date.now() + CACHE_MS, data });
        return data;
      })
      .finally(() => {
        if (inflightSpot.get(cfg.pair) === promise) inflightSpot.delete(cfg.pair);
      });
    inflightSpot.set(cfg.pair, promise);
  }
  return promise;
}

function spotError(pair: string) {
  return {
    pair,
    status: "unavailable",
    error: "spot unavailable",
  };
}

export async function GET(req: Request) {
  const pairParam = new URL(req.url).searchParams.get("pair");
  if (pairParam === "all") {
    const entries = await Promise.all(
      TRADE_PAIRS.map(async (cfg) => {
        try {
          return [cfg.pair, await fetchSpot(cfg)] as const;
        } catch {
          return [cfg.pair, spotError(cfg.pair)] as const;
        }
      }),
    );
    return NextResponse.json(
      { spots: Object.fromEntries(entries) },
      { headers: { "cache-control": "no-store" } },
    );
  }
  const pair = pairParam ?? DEFAULT_PAIR;
  if (!isSupportedPair(pair)) {
    return NextResponse.json(
      { error: `unsupported pair: ${pair}` },
      { status: 400, headers: { "cache-control": "no-store" } },
    );
  }
  try {
    const spot = await fetchSpot(pairConfig(pair));
    // Legacy clients call /api/spot without a pair/version parameter and treat
    // any numeric price in a successful response as live. Preserve live SOL
    // compatibility for them, but never encode a stale snapshot as a successful
    // legacy price; pair-aware clients receive the full structured stale state.
    if (pairParam === null && spot.status !== "live") {
      return NextResponse.json(
        { error: "spot stale", status: "stale" },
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
      { error: "spot unavailable", pair, status: "unavailable" },
      { status: 200, headers: { "cache-control": "no-store" } },
    );
  }
}
