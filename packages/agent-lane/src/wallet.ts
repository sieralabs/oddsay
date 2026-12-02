/**
 * Wallets, balances and the live agent lane.
 *
 * The pm-AMM devnet faucet currently drips 1,000 mUSDC and no SOL
 * (`solSkipped: "reserve"`), so the lane records funding exactly as received
 * and never pretends to have more. Tx fees are paid from the same wallet;
 * the run exits nonzero if a wallet has no SOL at all.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { AnchorProvider, Wallet } from "@anchor-lang/core";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PmAmmClient } from "@pm-amm/sdk";

export const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";
export const PROGRAM_ID = new PublicKey(
  process.env.PM_AMM_PROGRAM_ID ?? "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y",
);
export const USDC_MINT = new PublicKey(
  process.env.PM_AMM_USDC_MINT ?? "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ",
);

export interface AgentWallets {
  A: string;
  B: string;
}

export function loadWallet(dir: string, name: string): Keypair {
  mkdirSync(dir, { recursive: true });
  const file = `${dir}/${name}.json`;
  if (existsSync(file)) {
    return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(file, "utf8"))));
  }
  const kp = Keypair.generate();
  writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  return kp;
}

export interface Balances {
  sol: number;
  usdc: number | null;
}

export async function balances(conn: Connection, pk: PublicKey): Promise<Balances> {
  const sol = (await conn.getBalance(pk)) / LAMPORTS_PER_SOL;
  const ata = getAssociatedTokenAddressSync(USDC_MINT, pk);
  try {
    const raw = await conn.getTokenAccountBalance(ata);
    return { sol, usdc: raw.value.uiAmount ?? 0 };
  } catch {
    return { sol, usdc: 0 };
  }
}

export function makeClient(conn: Connection, payer: Keypair): PmAmmClient {
  const provider = new AnchorProvider(conn, new Wallet(payer), { commitment: "confirmed" });
  return PmAmmClient.fromProvider(provider, PROGRAM_ID, USDC_MINT);
}

export interface FaucetResult {
  ok: boolean;
  signature?: string;
  mUSDC?: number;
  sol?: number;
  solSkipped?: string;
  error?: string;
}

export async function faucetFund(conn: Connection, pk: PublicKey): Promise<FaucetResult> {
  const base = process.env.PM_AMM_FAUCET_URL ?? "https://pm-amm-devnet.vercel.app";
  const res = await fetch(`${base}/api/faucet`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet: pk.toBase58() }),
  });
  const body = (await res.json()) as {
    ok?: boolean;
    signature?: string;
    amount?: number;
    sol?: number;
    solSkipped?: string;
    error?: string;
  };
  if (!res.ok) return { ok: false, error: body.error ?? `HTTP ${res.status}` };
  if (body.signature) await conn.confirmTransaction(body.signature, "confirmed");
  return {
    ok: true,
    signature: body.signature,
    mUSDC: body.amount,
    sol: body.sol,
    solSkipped: body.solSkipped,
  };
}

/** LIVE TRADING HELPER: `client.send.swap(market, direction, amountIn, minOutput)` — the raw-units pair. */
export const SWAP_SENDS = {
  usdcToYes: (c: PmAmmClient, market: PublicKey, amountInMicro: number, minOutMicro: number) =>
    c.send.swap(market, "usdcToYes", amountInMicro, minOutMicro),
  usdcToNo: (c: PmAmmClient, market: PublicKey, amountInMicro: number, minOutMicro: number) =>
    c.send.swap(market, "usdcToNo", amountInMicro, minOutMicro),
} as const;
