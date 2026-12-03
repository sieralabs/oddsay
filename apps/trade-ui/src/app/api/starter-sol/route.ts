/**
 * POST /api/starter-sol — micro gas top-up for fresh burner wallets.
 *
 * New burners receive 1,000 mUSDC from the external pm-AMM faucet but zero SOL
 * whenever its reserve is dry ("solSkipped": "reserve"), and the public devnet
 * RPC airdrop is often closed or rate-limited (410/429). This endpoint sends a
 * small, strictly rate-limited devnet SOL transfer from a server-held sponsor
 * so first-time users can actually transact. Devnet SOL has no value; the
 * limits below exist so a scripted caller cannot drain the sponsor.
 *
 * Never logs or returns the sponsor secret key.
 */
import { NextResponse } from "next/server";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import bs58 from "bs58";
import { readFileSync } from "node:fs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const PUBLIC_DEVNET_RPC = "https://api.devnet.solana.com";
const HELIUS_DEVNET_RPC = "https://devnet.helius-rpc.com";
const MAX_BODY_BYTES = 4 * 1024;

/** Micro gas: enough for a handful of devnet transactions, nothing more. */
const STARTER_SOL = 0.015;
const STARTER_LAMPORTS = Math.round(STARTER_SOL * LAMPORTS_PER_SOL);
/** A target wallet at or above this balance needs no starter SOL. */
const SUFFICIENT_SOL = 0.005;
/** Anti-drain guardrails (in-memory per server instance; see notes below). */
const WALLET_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 1 starter per wallet per day
const IP_WINDOW_MS = 60 * 60 * 1000;
const IP_MAX_WALLETS_PER_WINDOW = 3;
const DAILY_CAP_LAMPORTS = Math.round(0.5 * LAMPORTS_PER_SOL);

const walletGrants = new Map<string, number>();
const ipGrants = new Map<string, number[]>();
const dailySpent = new Map<string, number>();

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

function redact(text: string, secrets: (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join("[redacted]");
  }
  return out;
}

function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** Milliseconds until the next UTC midnight — the daily-cap retry horizon. */
function msUntilNextUtcDay(now: number): number {
  const next = Date.UTC(
    new Date(now).getUTCFullYear(),
    new Date(now).getUTCMonth(),
    new Date(now).getUTCDate() + 1,
  );
  return Math.max(1_000, next - now);
}

function loadSponsorKeypair(): Keypair | null {
  try {
    const inline = process.env.ODDSAY_STARTER_SOL_KEYPAIR?.trim();
    const path = process.env.ODDSAY_STARTER_SOL_KEYPAIR_PATH?.trim();
    const material = inline ?? (path ? readFileSync(path, "utf8").trim() : "");
    if (!material) return null;
    if (material.startsWith("[")) {
      return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(material) as number[]));
    }
    return Keypair.fromSecretKey(bs58.decode(material));
  } catch {
    // An unreadable keypair file or malformed material must never crash the
    // route; it simply means no sponsor is configured.
    return null;
  }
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

function clientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || req.headers.get("x-real-ip")?.trim() || "unknown";
}

function rateLimited(
  wallet: string,
  ip: string,
  now: number,
): { retryAfterMs: number; reason: string } | null {
  const lastWalletGrant = walletGrants.get(wallet);
  if (lastWalletGrant !== undefined && now - lastWalletGrant < WALLET_COOLDOWN_MS) {
    return {
      retryAfterMs: WALLET_COOLDOWN_MS - (now - lastWalletGrant),
      reason: "wallet already received starter SOL within the last 24 hours",
    };
  }
  const windowStart = now - IP_WINDOW_MS;
  const recent = (ipGrants.get(ip) ?? []).filter((ts) => ts > windowStart);
  ipGrants.set(ip, recent);
  if (recent.length >= IP_MAX_WALLETS_PER_WINDOW) {
    return {
      retryAfterMs: recent[0] + IP_WINDOW_MS - now,
      reason: "too many new wallets from this network; try again later",
    };
  }
  const day = utcDay(now);
  if ((dailySpent.get(day) ?? 0) + STARTER_LAMPORTS > DAILY_CAP_LAMPORTS) {
    return {
      retryAfterMs: msUntilNextUtcDay(now),
      reason: "starter SOL daily budget exhausted; try again tomorrow",
    };
  }
  return null;
}

function recordGrant(wallet: string, ip: string, now: number): void {
  walletGrants.set(wallet, now);
  ipGrants.set(ip, [...(ipGrants.get(ip) ?? []), now]);
  const day = utcDay(now);
  dailySpent.set(day, (dailySpent.get(day) ?? 0) + STARTER_LAMPORTS);
  // Bound memory: entries older than their cooldown can never match again.
  for (const [key, ts] of walletGrants) {
    if (now - ts > WALLET_COOLDOWN_MS) walletGrants.delete(key);
  }
  for (const dayKey of dailySpent.keys()) {
    if (dayKey !== day) dailySpent.delete(dayKey);
  }
}

export async function POST(req: Request) {
  const { url, secret } = upstreamRpcUrl();
  const sponsor = loadSponsorKeypair();
  if (!sponsor) {
    return NextResponse.json({ error: "starter sol sponsor not configured" }, { status: 503 });
  }
  const secretKeyB58 = bs58.encode(sponsor.secretKey);
  try {
    const raw = await readBodyWithinLimit(req, MAX_BODY_BYTES);
    if (raw === null) {
      return NextResponse.json({ error: "request payload too large" }, { status: 413 });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
    }
    const walletInput = (parsed as { wallet?: unknown })?.wallet;
    if (typeof walletInput !== "string") {
      return NextResponse.json({ error: "missing wallet address" }, { status: 400 });
    }
    let target: PublicKey;
    try {
      target = new PublicKey(walletInput);
    } catch {
      return NextResponse.json({ error: "invalid wallet address" }, { status: 400 });
    }
    if (target.equals(sponsor.publicKey)) {
      // Funding the sponsor itself is pointless; treat it as a bad request.
      return NextResponse.json({ error: "wallet must differ from the sponsor" }, { status: 400 });
    }

    const connection = new Connection(url, "confirmed");
    const now = Date.now();
    const balance = await connection.getBalance(target);
    if (balance / LAMPORTS_PER_SOL >= SUFFICIENT_SOL) {
      return NextResponse.json({ funded: false, skipped: "sufficient_balance" });
    }

    const limited = rateLimited(target.toBase58(), clientIp(req), now);
    if (limited) {
      return NextResponse.json(
        { error: limited.reason },
        {
          status: 429,
          headers: { "Retry-After": String(Math.ceil(limited.retryAfterMs / 1000)) },
        },
      );
    }

    const sponsorBalance = await connection.getBalance(sponsor.publicKey);
    if (sponsorBalance < STARTER_LAMPORTS + 10_000) {
      return NextResponse.json(
        { error: "starter sol sponsor is out of funds" },
        { status: 503, headers: { "Retry-After": "3600" } },
      );
    }

    const tx = new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: sponsor.publicKey,
        toPubkey: target,
        lamports: STARTER_LAMPORTS,
      }),
    );
    const signature = await sendAndConfirmTransaction(connection, tx, [sponsor], {
      commitment: "confirmed",
    });
    recordGrant(target.toBase58(), clientIp(req), Date.now());
    return NextResponse.json({ funded: true, signature, amountSol: STARTER_SOL });
  } catch (e) {
    const msg = redact(e instanceof Error ? e.message : String(e), [secret, secretKeyB58]);
    return NextResponse.json({ error: msg.slice(0, 200) }, { status: 502 });
  }
}
