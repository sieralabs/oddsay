/**
 * POST /api/starter-musdc — fallback devnet mUSDC top-up for fresh burner wallets
 * when the external pm-AMM Vercel faucet hits its daily cap (429) or is unreachable.
 */
import { NextResponse } from "next/server";
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import bs58 from "bs58";
import {
  stringifyRpcValue,
  toLegacyPublicKey,
  toV3Instruction,
  toV3PublicKey,
} from "@/lib/web3-v3";
import { readFile } from "node:fs/promises";
import { redactSecrets, serverRpcTarget } from "@/lib/server-rpc";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const MUSDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const MUSDC_DECIMALS = 6;
const STARTER_MUSDC = 50;
const STARTER_UNITS = BigInt(STARTER_MUSDC) * BigInt(10 ** MUSDC_DECIMALS);
const SUFFICIENT_MUSDC = 10;

const WALLET_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const IP_WINDOW_MS = 60 * 60 * 1000;
const IP_MAX_WALLETS_PER_WINDOW = 5;
const DAILY_CAP_MUSDC = 1000;

const walletGrants = new Map<string, number>();
const ipGrants = new Map<string, number[]>();
const dailySpent = new Map<string, number>();

async function loadSponsorKeypair(): Promise<Keypair | null> {
  try {
    const inline = process.env.ODDSAY_STARTER_SOL_KEYPAIR?.trim();
    const path = process.env.ODDSAY_STARTER_SOL_KEYPAIR_PATH?.trim();
    const material = inline || (path ? (await readFile(path, "utf8")).trim() : "");
    if (!material) return null;
    if (material.startsWith("[")) {
      return await Keypair.fromSecretKey(Uint8Array.from(JSON.parse(material) as number[]));
    }
    return await Keypair.fromSecretKey(bs58.decode(material));
  } catch (error) {
    // Never log the error message itself: Node quotes the malformed input in
    // parse errors, which would leak sponsor key bytes into the logs.
    console.error(
      "starter mUSDC sponsor keypair load failed:",
      error instanceof Error ? ((error as NodeJS.ErrnoException).code ?? error.name) : typeof error,
    );
    return null;
  }
}

function clientIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return fwd || req.headers.get("x-real-ip")?.trim() || "unknown";
}

export async function POST(req: Request) {
  const sponsor = await loadSponsorKeypair();
  if (!sponsor) {
    return NextResponse.json({ error: "starter mUSDC sponsor not configured" }, { status: 503 });
  }
  const secretKeyB58 = bs58.encode(sponsor.secretKey);
  const { url, headers, secrets } = serverRpcTarget();

  try {
    const body = (await req.json().catch(() => null)) as { wallet?: string } | null;
    const walletStr = typeof body?.wallet === "string" ? body.wallet.trim() : "";
    let target: PublicKey;
    try {
      target = new PublicKey(walletStr);
    } catch {
      return NextResponse.json({ error: "invalid wallet address" }, { status: 400 });
    }
    if (!PublicKey.isOnCurve(target.toBytes())) {
      return NextResponse.json({ error: "wallet must be on ed25519 curve" }, { status: 400 });
    }

    const now = Date.now();
    const lastW = walletGrants.get(target.toBase58());
    if (lastW !== undefined && now - lastW < WALLET_COOLDOWN_MS) {
      return NextResponse.json(
        { error: "wallet already received starter mUSDC within 24h" },
        { status: 429 },
      );
    }
    const ip = clientIp(req);
    const recent = (ipGrants.get(ip) ?? []).filter((t) => now - t < IP_WINDOW_MS);
    if (recent.length >= IP_MAX_WALLETS_PER_WINDOW) {
      return NextResponse.json({ error: "rate limit reached for starter mUSDC" }, { status: 429 });
    }
    const day = new Date(now).toISOString().slice(0, 10);
    if ((dailySpent.get(day) ?? 0) + STARTER_MUSDC > DAILY_CAP_MUSDC) {
      return NextResponse.json({ error: "daily starter mUSDC cap reached" }, { status: 429 });
    }

    const connection = new Connection(url, {
      commitment: "confirmed",
      httpHeaders: headers,
      wsEndpoint: "ws://127.0.0.1:0",
    });
    const genesis = await connection.getGenesisHash();
    if (genesis !== DEVNET_GENESIS_HASH) {
      return NextResponse.json({ error: "starter mUSDC only runs on devnet" }, { status: 503 });
    }

    const dstAta = toV3PublicKey(
      getAssociatedTokenAddressSync(
        toLegacyPublicKey(MUSDC_MINT),
        toLegacyPublicKey(target),
        false,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID,
      ),
    );
    const existing = await connection.getTokenAccountBalance(dstAta).catch(() => null);
    if (existing && Number(existing.value.uiAmount ?? 0) >= SUFFICIENT_MUSDC) {
      return NextResponse.json({ funded: false, skipped: "sufficient_balance" });
    }

    walletGrants.set(target.toBase58(), now);
    recent.push(now);
    ipGrants.set(ip, recent);
    dailySpent.set(day, (dailySpent.get(day) ?? 0) + STARTER_MUSDC);

    const srcAta = toV3PublicKey(
      getAssociatedTokenAddressSync(
        toLegacyPublicKey(MUSDC_MINT),
        toLegacyPublicKey(sponsor.publicKey),
        false,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID,
      ),
    );
    const tx = new Transaction().add(
      toV3Instruction(
        createAssociatedTokenAccountIdempotentInstruction(
          toLegacyPublicKey(sponsor.publicKey),
          toLegacyPublicKey(dstAta),
          toLegacyPublicKey(target),
          toLegacyPublicKey(MUSDC_MINT),
          TOKEN_PROGRAM_ID,
          ASSOCIATED_TOKEN_PROGRAM_ID,
        ),
      ),
      toV3Instruction(
        createTransferInstruction(
          toLegacyPublicKey(srcAta),
          toLegacyPublicKey(dstAta),
          toLegacyPublicKey(sponsor.publicKey),
          STARTER_UNITS,
          [],
          TOKEN_PROGRAM_ID,
        ),
      ),
    );
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
    tx.recentBlockhash = blockhash;
    tx.feePayer = sponsor.publicKey;
    await tx.sign(sponsor);
    const signature = await connection.sendRawTransaction(await tx.serialize(), {
      preflightCommitment: "confirmed",
    });

    const deadline = Date.now() + 18_000;
    let confirmed = false;
    while (Date.now() < deadline) {
      const st = (await connection.getSignatureStatuses([signature])).value[0];
      if (st?.err) throw new Error("transfer failed: " + stringifyRpcValue(st.err));
      if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") {
        confirmed = true;
        break;
      }
      const h = Number(await connection.getBlockHeight("confirmed").catch(() => 0));
      if (h > Number(lastValidBlockHeight)) break;
      await new Promise((r) => setTimeout(r, 700));
    }
    if (!confirmed) throw new Error("transfer confirmation timed out: " + signature);
    return NextResponse.json({ funded: true, signature, amountMusdc: STARTER_MUSDC });
  } catch (e) {
    const msg = redactSecrets(e instanceof Error ? e.message : String(e), [
      ...secrets,
      secretKeyB58,
    ]);
    return NextResponse.json({ error: msg.slice(0, 200) }, { status: 502 });
  }
}
