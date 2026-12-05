/**
 * POST /api/rpc — Same-origin Solana devnet JSON-RPC proxy for the browser UI.
 *
 * Keeps Helius / private RPC credentials strictly on the server (never shipped in
 * client bundles) while shielding visitors from public api.devnet.solana.com 429
 * rate limits during 15 s round polling, balance checks, and swaps.
 */
import { NextResponse } from "next/server";
import { redactSecrets, serverRpcChain, serverRpcTarget } from "@/lib/server-rpc";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 262_144;
const MAX_BATCH_ITEMS = 16;
const UPSTREAM_TIMEOUT_MS = 10_000;
const HISTORY_METHODS = new Set([
  "getSignaturesForAddress",
  "getTransaction",
  "getFirstAvailableBlock",
  "getBlockTime",
]);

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

    const items = Array.isArray(parsed) ? parsed : [parsed];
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

    const needsHistory = items.some((it) =>
      HISTORY_METHODS.has(String((it as { method?: unknown }).method ?? "")),
    );
    const chain = serverRpcChain({ needsHistory });
    const secrets = [...new Set(chain.flatMap((target) => target.secrets))];

    // Try each upstream in order: transport exceptions (timeouts, resets) and
    // retryable upstream responses (429/5xx/-32011 unsupported) both advance
    // to the next target instead of failing the request outright. Only the
    // last chain entry surfaces its failure to the browser.
    let res: Response | null = null;
    let bodyText = "";
    let lastError: unknown = null;
    for (let i = 0; i < chain.length; i++) {
      const target = chain[i];
      const isLast = i === chain.length - 1;
      try {
        const attempt = await fetch(target.url, {
          method: "POST",
          headers: { "content-type": "application/json", ...target.headers },
          body: raw,
          cache: "no-store",
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        });
        const text = await attempt.text();
        const retryable =
          !isLast && (attempt.status === 429 || attempt.status >= 500 || text.includes("-32011"));
        if (retryable) continue;
        res = attempt;
        bodyText = text;
        break;
      } catch (err) {
        lastError = err;
        if (isLast) throw err;
      }
    }
    if (!res) throw lastError ?? new Error("all upstream RPC endpoints failed");

    const safeText = redactSecrets(bodyText, secrets);
    return new NextResponse(safeText, {
      status: res.status,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
      },
    });
  } catch (e) {
    const rawMsg = e instanceof Error ? e.message : String(e);
    const safeMsg = redactSecrets(rawMsg, serverRpcTarget().secrets);
    return NextResponse.json(
      { jsonrpc: "2.0", error: { code: -32000, message: safeMsg }, id: null },
      { status: 502, headers: { "cache-control": "no-store" } },
    );
  }
}
