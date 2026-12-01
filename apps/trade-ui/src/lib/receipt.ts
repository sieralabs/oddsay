/**
 * Swap receipts computed from wallet and token deltas — not from the quote's
 * promise. After a confirmed swap the UI snapshots the burner's mUSDC and
 * ticket token balances before and after, and renders the delta with
 * @oddsay/perp-shield's receiptFromDeltas.
 */
import type { Connection, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { receiptFromDeltas, type ShieldReceipt } from "@oddsay/perp-shield";
import { MUSDC_MINT } from "./config";

/** Balance snapshot in raw 6-dp micros; 0 when the token account is absent. */
export interface WalletSnapshot {
  mUsdc: bigint;
  /** Ticket token balance (UP or DOWN tokens of the traded market). */
  tickets: bigint;
}

/** Read a token balance; zero only when the token account itself is absent. */
export async function tokenBalanceMicros(connection: Connection, ata: PublicKey): Promise<bigint> {
  const account = await connection.getAccountInfo(ata);
  if (account === null) return 0n;
  const balance = await connection.getTokenAccountBalance(ata);
  return BigInt(balance.value.amount);
}

export async function snapshotWallet(
  connection: Connection,
  owner: PublicKey,
  ticketMint: PublicKey,
): Promise<WalletSnapshot> {
  const usdcAta = getAssociatedTokenAddressSync(MUSDC_MINT, owner);
  const ticketAta = getAssociatedTokenAddressSync(ticketMint, owner);
  const [usdc, tickets] = await Promise.all([
    tokenBalanceMicros(connection, usdcAta),
    tokenBalanceMicros(connection, ticketAta),
  ]);
  return { mUsdc: usdc, tickets };
}

export interface ReceiptResult {
  shield: ShieldReceipt;
  /** Tokens actually received: after - before, in whole tokens (6 dp). */
  tokensReceived: number;
  /** mUSDC actually debited: before - after. */
  debit: bigint;
}

/**
 * Build the receipt from before/after wallet deltas. `expectedTokens` comes from
 * the pre-swap quote (kit quoteSwap) and is used only for the
 * matches-expectation check.
 */
export function receiptFromWalletDeltas(
  before: WalletSnapshot,
  after: WalletSnapshot,
  expectedTokens?: number,
): ReceiptResult {
  const debit = before.mUsdc - after.mUsdc;
  const shield = receiptFromDeltas({
    mUsdcBefore: before.mUsdc,
    mUsdcAfter: after.mUsdc,
    tokensBefore: before.tickets,
    tokensAfter: after.tickets,
    expectedTokens,
  });
  return { shield, tokensReceived: Number(after.tickets - before.tickets) / 1e6, debit };
}

/** Devnet Solscan link for a transaction signature. */
export function solscanTx(signature: string): string {
  return `https://solscan.io/tx/${signature}?cluster=devnet`;
}
