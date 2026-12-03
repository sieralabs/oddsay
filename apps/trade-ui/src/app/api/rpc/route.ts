/**
 * POST /api/rpc — Same-origin Solana devnet JSON-RPC proxy for the browser UI.
 *
 * Keeps Helius / private RPC credentials strictly on the server (never shipped in
 * client bundles) while shielding visitors from public api.devnet.solana.com 429
 * rate limits during 15 s round polling, balance checks, and swaps.
 */
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const PUBLIC_DEVNET_RPC = "https://api.devnet.solana.com";
const HELIUS_DEVNET_RPC = "https://devnet.helius-rpc.com";
const MAX_BODY_BYTES = 262_144;
const MAX_BATCH_ITEMS = 16;
const UPSTREAM_TIMEOUT_MS = 10_000;

const ALLOWED_METHODS = new Set([
  "getAccountInfo",
  "getMultipleAccounts",
  "getBalance",
  "getTokenAccountBalance",
  "getParsedTokenAccountsByOwner",
  "getTokenAccountsByOwner",
  "getLatestBlockhash",
  "getBlockHeight",
  "getSignatureStatuses",
  "getSignaturesForAddress",
  "getTransaction",
  "getSlot",
  "getMinimumBalanceForRentExemption",
  "getFeeForMessage",
  "getEpochInfo",
  "isBlockhashValid",
  "getFirstAvailableBlock",
  "getBlockTime",
  "simulateTransaction",
  "sendTransaction",
]);

function upstreamRpcUrl(): { url: string; secret?: string } {
  const explicit = process.env.ODDSAY_DEVNET_RPC?.trim();
  if (explicit) return { url: explicit };
  const heliusKey = process.env.HELIUS_API_KEY?.trim();
  if (heliusKey) {
    const u = new URL(HELIUS_DEVNET_RPC);
    u.searchParams.set("api-key", heliusKey);
    return { url: u.toString(), secret: heliusKey };
  }
  return { url: PUBLIC_DEVNET_RPC };
}

function isAllowedRpcCall(item: unknown): boolean {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const rec = item as { jsonrpc?: unknown; method?: unknown };
  return rec.jsonrpc === "2.0" && typeof rec.method === "string" && ALLOWED_METHODS.has(rec.method);
}

async function readBodyWithinLimit(req: Request, maxBytes: number): Promise<string | null> {
  const contentLength = Number(req.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return null;
  }
  if (!req.body) {
    const raw = await req.text();
    return new TextEncoder().encode(raw).byteLength > maxBytes ? null : raw;
  }
  const reader = req.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let result = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      result += decoder.decode(value, { stream: true });
    }
    result += decoder.decode();
    return result;
  } finally {
    reader.releaseLock();
  }
}

export async function POST(req: Request) {
  const { url, secret } = upstreamRpcUrl();
  try {
    const raw = await readBodyWithinLimit(req, MAX_BODY_BYTES);
    if (raw === null) {
      return NextResponse.json({ error: "RPC request payload too large" }, { status: 413 });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return NextResponse.json({ error: "Invalid JSON-RPC payload" }, { status: 400 });
    }

    if (Array.isArray(parsed)) {
      if (
        parsed.length === 0 ||
        parsed.length > MAX_BATCH_ITEMS ||
        !parsed.every(isAllowedRpcCall)
      ) {
        return NextResponse.json(
          { error: "Unsupported or oversized JSON-RPC batch" },
          { status: 400 },
        );
      }
    } else if (!isAllowedRpcCall(parsed)) {
      return NextResponse.json({ error: "JSON-RPC method not allowed" }, { status: 400 });
    }

    let res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: raw,
      cache: "no-store",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });

    if ((res.status === 429 || res.status >= 500) && url !== PUBLIC_DEVNET_RPC) {
      res = await fetch(PUBLIC_DEVNET_RPC, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: raw,
        cache: "no-store",
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
    }

    const bodyText = await res.text();
    const safeText = secret ? bodyText.split(secret).join("[redacted]") : bodyText;
    return new NextResponse(safeText, {
      status: res.status,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
      },
    });
  } catch (e) {
    const rawMsg = e instanceof Error ? e.message : String(e);
    const safeMsg = secret ? rawMsg.split(secret).join("[redacted]") : rawMsg;
    return NextResponse.json(
      { jsonrpc: "2.0", error: { code: -32000, message: safeMsg }, id: null },
      { status: 502, headers: { "cache-control": "no-store" } },
    );
  }
}
