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
} from "@solana/web3.js";
import bs58 from "bs58";
import { readFile } from "node:fs/promises";
import { redactSecrets, serverRpcTarget } from "@/lib/server-rpc";
import { stringifyRpcValue } from "@/lib/web3-v3";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Solana devnet genesis hash — the only cluster this endpoint may sign on. */
const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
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

async function loadSponsorKeypair(): Promise<Keypair | null> {
  try {
    const inline = process.env.ODDSAY_STARTER_SOL_KEYPAIR?.trim();
    const path = process.env.ODDSAY_STARTER_SOL_KEYPAIR_PATH?.trim();
    // Empty or whitespace-only inline material counts as absent, so a
    // configured keypair file still loads.
    const material = inline || (path ? (await readFile(path, "utf8")).trim() : "");
    if (!material) return null;
    if (material.startsWith("[")) {
      return await Keypair.fromSecretKey(Uint8Array.from(JSON.parse(material) as number[]));
    }
    return await Keypair.fromSecretKey(bs58.decode(material));
  } catch (error) {
    // An unreadable keypair file or malformed material must never crash the
    // route; it simply means no sponsor is configured.
    // Never log the error message itself: Node quotes the malformed input in
    // parse errors, which would leak sponsor key bytes into the logs.
    console.error(
      "starter sol sponsor keypair load failed:",
      error instanceof Error ? ((error as NodeJS.ErrnoException).code ?? error.name) : typeof error,
    );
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

type QuotaDenial = { retryAfterMs: number; reason: string };

/** Pure read-only quota check — shared by the cheap pre-check and the reserve. */
function quotaDenial(wallet: string, ip: string, now: number): QuotaDenial | null {
  const lastWalletGrant = walletGrants.get(wallet);
  if (lastWalletGrant !== undefined && now - lastWalletGrant < WALLET_COOLDOWN_MS) {
    return {
      retryAfterMs: WALLET_COOLDOWN_MS - (now - lastWalletGrant),
      reason: "wallet already received starter SOL within the last 24 hours",
    };
  }
  const windowStart = now - IP_WINDOW_MS;
  const recent = (ipGrants.get(ip) ?? []).filter((ts) => ts > windowStart);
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

/**
 * Atomically check every quota and reserve the grant in the same synchronous
 * block. Because nothing yields between the checks and the recording,
 * overlapping requests cannot pass the same checks concurrently: the first
 * caller's reservation is already visible to the next. Once reserved, the
 * grant is never released — after this point the transfer outcome is at best
 * unresolved (a confirmation failure can still mean the transfer landed), so
 * the conservative accounting is to count it as spent.
 */
function tryReserveGrant(wallet: string, ip: string, now: number): QuotaDenial | null {
  const denial = quotaDenial(wallet, ip, now);
  if (denial) return denial;
  const windowStart = now - IP_WINDOW_MS;
  const recent = (ipGrants.get(ip) ?? []).filter((ts) => ts > windowStart);
  walletGrants.set(wallet, now);
  ipGrants.set(ip, [...recent, now]);
  const day = utcDay(now);
  dailySpent.set(day, (dailySpent.get(day) ?? 0) + STARTER_LAMPORTS);
  // Bound memory: entries older than their cooldown can never match again.
  for (const [key, ts] of walletGrants) {
    if (now - ts > WALLET_COOLDOWN_MS) walletGrants.delete(key);
  }
  for (const dayKey of dailySpent.keys()) {
    if (dayKey !== day) dailySpent.delete(dayKey);
  }
  return null;
}

/**
 * Verify once per server instance that the configured RPC really is devnet.
 * A misconfigured override pointing at another cluster would otherwise let a
 * funded sponsor sign real transfers through the public grant path. RPC errors
 * propagate (the balance checks would fail anyway); only a definitive answer
 * is cached.
 */
let devnetVerified: boolean | null = null;
async function isDevnetCluster(connection: Connection): Promise<boolean> {
  if (devnetVerified !== null) return devnetVerified;
  const hash = await connection.getGenesisHash();
  devnetVerified = hash === DEVNET_GENESIS_HASH;
  return devnetVerified;
}

export async function POST(req: Request) {
  const { url, headers, secrets } = serverRpcTarget();
  const sponsor = await loadSponsorKeypair();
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

    // Cheap quota pre-check before spending any operator RPC capacity: a
    // wallet or network that is already over quota is rejected here without
    // the balance reads below. The atomic re-check in tryReserveGrant still
    // decides; this only stops replay spam from draining the RPC.
    const preCheckNow = Date.now();
    const preDenied = quotaDenial(target.toBase58(), clientIp(req), preCheckNow);
    if (preDenied) {
      return NextResponse.json(
        { error: preDenied.reason },
        {
          status: 429,
          headers: { "Retry-After": String(Math.ceil(preDenied.retryAfterMs / 1000)) },
        },
      );
    }

    const connection = new Connection(url, { commitment: "confirmed", httpHeaders: headers });

    // Pre-send phase: a failure here proves no transfer was attempted, so it
    // surfaces as a fallback-safe 503 rather than the unresolved-outcome 502.
    let balance: number;
    try {
      if (!(await isDevnetCluster(connection))) {
        return NextResponse.json(
          { error: "starter sol rpc is not a devnet endpoint" },
          { status: 503 },
        );
      }

      // Every check that can fail before any transfer is sent runs before the
      // quota reservation, so a failed pre-check never consumes a grant.
      const sponsorBalance = Number(await connection.getBalance(sponsor.publicKey));
      if (sponsorBalance < STARTER_LAMPORTS + 10_000) {
        return NextResponse.json(
          { error: "starter sol sponsor is out of funds" },
          { status: 503, headers: { "Retry-After": "3600" } },
        );
      }

      balance = Number(await connection.getBalance(target));
    } catch (rpcError) {
      const detail = redactSecrets(
        rpcError instanceof Error ? rpcError.message : String(rpcError),
        [...secrets, secretKeyB58],
      );
      return NextResponse.json(
        { error: `starter sol rpc unavailable (${detail.slice(0, 120)})` },
        { status: 503, headers: { "Retry-After": "60" } },
      );
    }
    if (balance / LAMPORTS_PER_SOL >= SUFFICIENT_SOL) {
      return NextResponse.json({ funded: false, skipped: "sufficient_balance" });
    }

    const now = Date.now();
    const limited = tryReserveGrant(target.toBase58(), clientIp(req), now);
    if (limited) {
      return NextResponse.json(
        { error: limited.reason },
        {
          status: 429,
          headers: { "Retry-After": String(Math.ceil(limited.retryAfterMs / 1000)) },
        },
      );
    }

    // From here on the quota stays reserved even if the transfer outcome is
    // unresolved: a confirmation failure can still mean the transfer landed.
    const tx = new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: sponsor.publicKey,
        toPubkey: target,
        lamports: STARTER_LAMPORTS,
      }),
    );
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
    tx.recentBlockhash = blockhash;
    tx.feePayer = sponsor.publicKey;
    await tx.sign(sponsor);
    const signature = await connection.sendRawTransaction(await tx.serialize(), {
      preflightCommitment: "confirmed",
    });

    // Confirm via HTTP polling so authenticated RPCs (e.g. x-api-key header)
    // do not open an unauthenticated WebSocket upgrade that stalls with 401.
    const deadline = Date.now() + 18_000;
    let confirmed = false;
    while (Date.now() < deadline) {
      const statuses = await connection.getSignatureStatuses([signature]);
      const st = statuses.value[0];
      if (st?.err) {
        throw new Error(`transfer failed: ${stringifyRpcValue(st.err)}`);
      }
      if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") {
        confirmed = true;
        break;
      }
      const height = Number(await connection.getBlockHeight("confirmed").catch(() => 0));
      if (height > Number(lastValidBlockHeight)) break;
      await new Promise((r) => setTimeout(r, 700));
    }
    if (!confirmed) {
      throw new Error(`transfer confirmation timed out: ${signature}`);
    }
    return NextResponse.json({ funded: true, signature, amountSol: STARTER_SOL });
  } catch (e) {
    const msg = redactSecrets(e instanceof Error ? e.message : String(e), [
      ...secrets,
      secretKeyB58,
    ]);
    return NextResponse.json({ error: msg.slice(0, 200) }, { status: 502 });
  }
}
