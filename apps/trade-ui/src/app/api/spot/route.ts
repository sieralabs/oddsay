/**
 * GET /api/spot — Live on-chain SOL/USD price from the canonical Pyth Solana
 * Receiver PriceUpdateV2 account on devnet (7UVimf...pjLiE) — the exact same
 * oracle account used at round open & settlement.
 */
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const PUBLIC_DEVNET_RPC = "https://api.devnet.solana.com";
const HELIUS_DEVNET_RPC = "https://devnet.helius-rpc.com";
const PYTH_SOL_USD_ACCOUNT =
  process.env.ODDSAY_PYTH_SOL_USD_ACCOUNT?.trim() || "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE";
const PYTH_SOL_USD_FEED_ID = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
const PRICE_UPDATE_V2_DISC = "22f123639d7ef4cd";
const CACHE_MS = 3_000;
const RPC_TIMEOUT_MS = 5_000;

export interface SpotResponse {
  price: number;
  priceStr: string;
  conf: number;
  publishTime: number;
  account: string;
}

let cachedSpot: { expiresAt: number; data: SpotResponse } | null = null;
let inflightSpot: Promise<SpotResponse> | null = null;

function rpcEndpoint(): string {
  const explicit = process.env.ODDSAY_DEVNET_RPC?.trim();
  if (explicit) return explicit;
  const helius = process.env.HELIUS_API_KEY?.trim();
  if (helius) {
    const u = new URL(HELIUS_DEVNET_RPC);
    u.searchParams.set("api-key", helius);
    return u.toString();
  }
  return PUBLIC_DEVNET_RPC;
}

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

function decodePythAccount(base64Data: string): SpotResponse {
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
  if (feedId !== PYTH_SOL_USD_FEED_ID) {
    throw new Error(`Unexpected Pyth feedId: ${feedId}`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const priceRaw = dv.getBigInt64(73, true);
  const confRaw = dv.getBigUint64(81, true);
  const expo = dv.getInt32(89, true);
  const publishTime = Number(dv.getBigInt64(93, true));
  const scale = Math.pow(10, expo);
  return {
    price: Number(priceRaw) * scale,
    priceStr: formatScaled(priceRaw, expo),
    conf: Number(confRaw) * scale,
    publishTime,
    account: PYTH_SOL_USD_ACCOUNT,
  };
}

async function fetchSpot(): Promise<SpotResponse> {
  if (cachedSpot && cachedSpot.expiresAt > Date.now()) {
    return cachedSpot.data;
  }
  inflightSpot ??= (async () => {
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getAccountInfo",
      params: [PYTH_SOL_USD_ACCOUNT, { encoding: "base64", commitment: "processed" }],
    });
    const url = rpcEndpoint();
    let res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
      cache: "no-store",
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
    if (!res.ok && url !== PUBLIC_DEVNET_RPC) {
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
    const data = decodePythAccount(encoded);
    cachedSpot = { expiresAt: Date.now() + CACHE_MS, data };
    return data;
  })().finally(() => {
    inflightSpot = null;
  });
  return inflightSpot;
}

export async function GET() {
  try {
    const spot = await fetchSpot();
    return NextResponse.json(spot, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    console.error("GET /api/spot failed:", e);
    return NextResponse.json(
      { error: "spot unavailable" },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
}
