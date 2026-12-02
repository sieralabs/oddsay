/**
 * ODDSAY shared on-chain constants and deployment knobs.
 *
 * These mirror the shared build contracts: the pm-AMM devnet program, the
 * mUSDC mint, the public devnet RPC (poll at most every 15 s), and the ODDSAY
 * builder wallet that creates rounds (the round engine's authority).
 */
import { PublicKey } from "@solana/web3.js";

/** PREDICT pm-AMM program on Solana devnet. */
export const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");

/** Devnet mock USDC (mUSDC), 6 decimals. No real value. */
export const MUSDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");

/** Public devnet RPC. Rate-limited: batch reads, poll at most every 15 s. */
export const RPC_URL = process.env.NEXT_PUBLIC_ODDSAY_RPC ?? "https://api.devnet.solana.com";

/**
 * The ODDSAY builder wallet: the round engine's authority. Markets whose
 * authority is this wallet and whose window is aligned to the 900 s grid are
 * ODDSAY production rounds.
 */
export const BUILDER_WALLET = new PublicKey("4P27XqtyGqDNiXG4Ca9ag7iDrQ5VXQzsL9FJaqX55dEF");

/** Round length in seconds. Rounds open at UTC boundaries (multiples of 900). */
export const ROUND_SECS = 900;

/** mUSDC and UP/DOWN tickets both use 6 decimals on the pm-AMM. */
export const MICROS = 1_000_000n;

/** Default swap slippage tolerance when the user did not set a token guard. */
export const DEFAULT_SLIPPAGE_BPS = 100;

/**
 * How many recent rounds the UI tracks (current + this many past ones) in one
 * batched read. Covers claim scanning and the on-chain replay fallback.
 */
export const ROUND_LOOKBACK = 4;
