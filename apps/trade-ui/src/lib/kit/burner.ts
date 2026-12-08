/**
 * Burner wallets for pm-AMM devnet apps: your users trade in one tap, with no
 * wallet extension and no devnet setup.
 *
 * Copied from the PREDICT pm-AMM kit (https://predict-pm-amm.dev/burner/burner.ts)
 * with one change: the default localStorage key is "oddsay-burner" so ODDSAY
 * does not share a wallet with other apps on the same domain.
 *
 * On first load, a keypair is created in the browser (localStorage) and funded
 * by the pm-AMM faucet (1,000 mUSDC + a little devnet SOL for fees). The
 * returned client signs with it directly — no popups. Browser key material stays
 * on the legacy implementation because it only signs v1 SDK transactions and
 * web3.js v3 requires native Ed25519 WebCrypto in browsers.
 *
 * DEVNET ONLY: the secret key lives in localStorage. Never use this pattern
 * with real funds; for mainnet, use a real wallet or an embedded-wallet
 * provider.
 */
import { Connection, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { AnchorProvider } from "@anchor-lang/core";
import {
  legacyConnection,
  legacyKeypair,
  LegacyKeypair,
  type LegacyTransaction,
  LegacyVersionedTransaction,
} from "@oddsay/web3-legacy";
import { stringifyRpcValue, toLegacyPublicKey, toV3PublicKey } from "../web3-v3";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PmAmmClient } from "@pm-amm/sdk";
import bs58 from "bs58";

export const DEVNET = {
  rpc: "https://api.devnet.solana.com",
  programId: new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"),
  usdcMint: new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ"), // mUSDC, 6 dp
  faucetUrl: "https://pm-amm-devnet.vercel.app/api/faucet",
};

/** Change it per app so two apps on the same domain don't share a wallet. */
export const DEFAULT_BURNER_KEY = "oddsay-burner";
const DEFAULT_KEY = DEFAULT_BURNER_KEY;

export interface ArchivedBurner {
  address: string;
  secretKey: string;
  archivedAt: number;
}

export interface SignedTransactionInfo {
  signature: string;
  blockhash: string | null;
}

export function burnerArchiveKey(storageKey = DEFAULT_KEY): string {
  return `${storageKey}-archive`;
}

// ---- storage -------------------------------------------------------------

const burnerStorageLocks = new Map<string, Promise<unknown>>();

/** Serialize async burner storage mutations inside this tab. */
async function withBurnerStorageLock<T>(
  storageKey: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = burnerStorageLocks.get(storageKey) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(operation);
  burnerStorageLocks.set(storageKey, run);
  try {
    return await run;
  } finally {
    if (burnerStorageLocks.get(storageKey) === run) burnerStorageLocks.delete(storageKey);
  }
}

/** Archive whichever valid key is active immediately before replacing it. */
async function archiveActiveBurnerExcept(storageKey: string, keepAddress: string): Promise<void> {
  const active = localStorage.getItem(storageKey);
  if (!active) return;
  let kp: LegacyKeypair;
  try {
    kp = await LegacyKeypair.fromSecretKey(bs58.decode(active));
  } catch {
    // Corrupted active keys have no recoverable secret material to archive.
    return;
  }
  if (kp.publicKey.toBase58() !== keepAddress) await archiveBurnerSecret(active, storageKey);
}

export function listArchivedBurners(storageKey = DEFAULT_KEY): ArchivedBurner[] {
  try {
    const raw = localStorage.getItem(burnerArchiveKey(storageKey));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is ArchivedBurner =>
        Boolean(entry) &&
        typeof entry.address === "string" &&
        typeof entry.secretKey === "string" &&
        typeof entry.archivedAt === "number" &&
        Number.isFinite(entry.archivedAt),
    );
  } catch {
    return [];
  }
}

export async function archiveBurnerSecret(
  secretBase58: string,
  storageKey = DEFAULT_KEY,
): Promise<ArchivedBurner[]> {
  const trimmed = secretBase58.trim();
  const kp = await LegacyKeypair.fromSecretKey(bs58.decode(trimmed));
  const address = kp.publicKey.toBase58();
  const existing = listArchivedBurners(storageKey).filter((entry) => entry.address !== address);
  const next: ArchivedBurner[] = [
    { address, secretKey: trimmed, archivedAt: Date.now() },
    ...existing,
  ];
  localStorage.setItem(burnerArchiveKey(storageKey), JSON.stringify(next));
  if (!listArchivedBurners(storageKey).some((entry) => entry.address === address)) {
    throw new Error("could not verify archived burner key persistence");
  }
  return next;
}

export async function isWalletStored(address: string, storageKey = DEFAULT_KEY): Promise<boolean> {
  try {
    const saved = localStorage.getItem(storageKey);
    if (!saved) return false;
    return (await LegacyKeypair.fromSecretKey(bs58.decode(saved))).publicKey.toBase58() === address;
  } catch {
    return false;
  }
}

/** The saved burner, or a new one (saved immediately). Browser only. */
export async function loadOrCreateBurner(storageKey = DEFAULT_KEY): Promise<LegacyKeypair> {
  return withBurnerStorageLock(storageKey, async () => {
    const saved = localStorage.getItem(storageKey);
    if (saved) {
      try {
        return await LegacyKeypair.fromSecretKey(bs58.decode(saved));
      } catch {
        // corrupted entry: fall through and replace it
      }
    }
    const kp = await LegacyKeypair.generate();
    const raced = localStorage.getItem(storageKey);
    if (raced) {
      try {
        return await LegacyKeypair.fromSecretKey(bs58.decode(raced));
      } catch {
        // corrupted concurrent entry: replace it below
      }
    }
    localStorage.setItem(storageKey, bs58.encode(kp.secretKey));
    return kp;
  });
}

/** Derive the public base58 address from a secret key string, or return null if invalid. */
export async function addressFromSecret(secretBase58: string): Promise<string | null> {
  try {
    return (
      await LegacyKeypair.fromSecretKey(bs58.decode(secretBase58.trim()))
    ).publicKey.toBase58();
  } catch {
    return null;
  }
}

/** Base58 secret key: importable in Phantom / Solflare, or on another device. */
export function exportBurner(storageKey = DEFAULT_KEY): string | null {
  try {
    return localStorage.getItem(storageKey);
  } catch {
    return null;
  }
}

/** Replace the burner with an exported one (archiving any previous valid key first). Throws on an invalid key. */
export async function importBurner(
  secretBase58: string,
  storageKey = DEFAULT_KEY,
): Promise<LegacyKeypair> {
  return withBurnerStorageLock(storageKey, async () => {
    const kp = await LegacyKeypair.fromSecretKey(bs58.decode(secretBase58.trim()));
    await archiveActiveBurnerExcept(storageKey, kp.publicKey.toBase58());
    localStorage.setItem(storageKey, bs58.encode(kp.secretKey));
    return kp;
  });
}

/** Archive the previous keypair durably, then replace the burner with a fresh key. */
export async function replaceBurner(storageKey = DEFAULT_KEY): Promise<LegacyKeypair> {
  return withBurnerStorageLock(storageKey, async () => {
    const kp = await LegacyKeypair.generate();
    await archiveActiveBurnerExcept(storageKey, kp.publicKey.toBase58());
    localStorage.setItem(storageKey, bs58.encode(kp.secretKey));
    return kp;
  });
}

/** Restore a previously archived burner key, archiving the active key first if valid and different. */
export async function restoreArchivedBurner(
  address: string,
  storageKey = DEFAULT_KEY,
): Promise<LegacyKeypair> {
  return withBurnerStorageLock(storageKey, async () => {
    const entry = listArchivedBurners(storageKey).find((item) => item.address === address);
    if (!entry) {
      throw new Error(`archived burner key for ${address} was not found`);
    }
    const target = await LegacyKeypair.fromSecretKey(bs58.decode(entry.secretKey));
    await archiveActiveBurnerExcept(storageKey, target.publicKey.toBase58());
    localStorage.setItem(storageKey, bs58.encode(target.secretKey));
    return target;
  });
}

/** Forget the burner (a fresh one is created on the next load). */
export function resetBurner(storageKey = DEFAULT_KEY): void {
  localStorage.removeItem(storageKey);
}

// ---- balances & funding ---------------------------------------------------

export interface Balances {
  sol: number;
  usdc: number;
}

export async function getBalances(connection: Connection, owner: PublicKey): Promise<Balances> {
  const ata = toV3PublicKey(
    getAssociatedTokenAddressSync(toLegacyPublicKey(DEVNET.usdcMint), toLegacyPublicKey(owner)),
  );
  const [lamports, usdc] = await Promise.all([
    connection.getBalance(owner),
    connection
      .getTokenAccountBalance(ata)
      .then((b) => Number(b.value.uiAmount ?? 0))
      .catch(() => 0), // no token account yet
  ]);
  return { sol: Number(lamports) / LAMPORTS_PER_SOL, usdc };
}

export type FundResult =
  | { funded: true; signature: string; usdc: number; sol: number }
  | { funded: false; reason: string; retryAfterSecs?: number };

/** Recreate the browser connection at the v1 dependency boundary. */
export function legacyBrowserConnection(connection: Connection) {
  return legacyConnection(connection.rpcEndpoint, {
    commitment: "confirmed",
    ...(connection.rpcEndpoint.includes("/api/rpc")
      ? { wsEndpoint: "wss://api.devnet.solana.com" }
      : {}),
  });
}

class TransactionExecutionError extends Error {}

async function withDeadline<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function confirmSignatureHttp(
  connection: Connection,
  signature: string,
  timeoutMs = 60_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`confirmation timed out: ${signature}`);
    const status = await withDeadline(
      connection.getSignatureStatuses([signature]).then((result) => result.value[0]),
      remaining,
      `confirmation timed out: ${signature}`,
    );
    if (
      status?.err &&
      (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")
    ) {
      throw new TransactionExecutionError(`transaction failed: ${stringifyRpcValue(status.err)}`);
    }
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 700));
  }
}

/**
 * Ask the faucet for mUSDC (+ devnet SOL for fees) as a "player" wallet.
 * Never throws: a refusal (e.g. 1 claim per wallet per hour) comes back as
 * `{ funded: false, reason }` so the UI can show it.
 */
async function requestStarterMusdc(owner: PublicKey): Promise<FundResult> {
  try {
    const res = await fetch("/api/starter-musdc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet: owner.toBase58() }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { funded: false, reason: body.error ?? `starter-musdc ${res.status}` };
    }
    if (body.funded && body.signature) {
      return { funded: true, signature: body.signature, usdc: body.amountMusdc ?? 50, sol: 0 };
    }
    if (body.skipped === "sufficient_balance") {
      return { funded: true, signature: "", usdc: 0, sol: 0 };
    }
    return { funded: false, reason: body.error ?? "starter-musdc skipped" };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { funded: false, reason: `starter-musdc unreachable (${msg})` };
  }
}

export async function fundBurner(connection: Connection, owner: PublicKey): Promise<FundResult> {
  let acceptedSignature: string | null = null;
  try {
    const res = await fetch(DEVNET.faucetUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet: owner.toBase58(), role: "player" }),
    });
    const body = await res.json();
    if (!res.ok) {
      const fallback = await requestStarterMusdc(owner);
      if (fallback.funded) return fallback;
      const retry = Number(res.headers.get("Retry-After")) || undefined;
      return { funded: false, reason: body.error ?? `faucet ${res.status}`, retryAfterSecs: retry };
    }
    if (typeof body.signature !== "string" || body.signature.length === 0) {
      return { funded: false, reason: body.error ?? "faucet did not return a signature" };
    }
    const signature = body.signature;
    acceptedSignature = signature;
    await confirmSignatureHttp(connection, signature);
    return { funded: true, signature, usdc: body.amount, sol: body.sol ?? 0 };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (e instanceof TransactionExecutionError) {
      const fallback = await requestStarterMusdc(owner);
      if (fallback.funded) return fallback;
      return {
        funded: false,
        reason: `faucet transfer failed on-chain (${msg}); starter mUSDC fallback failed: ${fallback.reason}`,
      };
    }
    if (acceptedSignature) {
      return {
        funded: false,
        reason: `faucet transfer confirmation is uncertain (${msg}) — the transfer may still confirm; wait a few seconds, then retry funding`,
      };
    }
    const fallback = await requestStarterMusdc(owner);
    if (fallback.funded) return fallback;
    return { funded: false, reason: `faucet unreachable (${msg})` };
  }
}

/**
 * Ask the server-side starter-sol sponsor for micro gas first; fall back to
 * the public devnet RPC airdrop only when the sponsor cannot serve (offline,
 * rate-limited, or unreachable). The sponsor endpoint exists because the
 * public airdrop is frequently closed/limited (410/429).
 *
 * The deadline covers both the fetch and the body read; the server confirms
 * the transfer at "confirmed" commitment, which typically takes a few
 * seconds. A 502 is deliberately NOT a fallback case: the transfer outcome is
 * unresolved at that point (it may have landed), so doubling up with the
 * public airdrop could fund the wallet twice. Retrying surfaces either
 * "sufficient balance" or the wallet cooldown, which does fall back safely.
 */
const STARTER_SOL_TIMEOUT_MS = 20_000;

async function requestStarterSol(owner: PublicKey): Promise<FundResult | "unavailable"> {
  try {
    const res = await fetch("/api/starter-sol", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet: owner.toBase58() }),
      signal: AbortSignal.timeout(STARTER_SOL_TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => ({}))) as {
      funded?: boolean;
      signature?: string;
      amountSol?: number;
      skipped?: string;
      error?: string;
    };
    if (res.ok && body.funded && typeof body.signature === "string") {
      return { funded: true, signature: body.signature, usdc: 0, sol: body.amountSol ?? 0 };
    }
    if (res.ok && body.skipped === "sufficient_balance") {
      // Not an error worth surfacing: the wallet simply does not need gas.
      return { funded: false, reason: "devnet SOL balance already sufficient" };
    }
    // Only outcomes where no transfer can have happened fall back to the
    // public airdrop: sponsor offline/out of funds (503) or quota refusals
    // (429), both of which the server decides before sending anything.
    if (res.status === 503 || res.status === 429) {
      return "unavailable";
    }
    const detail = typeof body.error === "string" ? body.error.slice(0, 120) : `HTTP ${res.status}`;
    return {
      funded: false,
      reason: `starter SOL top-up failed (${detail}) — retry funding or drip devSOL at faucet.solana.com`,
    };
  } catch (e) {
    // A timeout is NOT proof that no transfer happened: aborting the fetch
    // does not stop the server, and the transfer may still confirm. Falling
    // back to the public airdrop here could fund the wallet twice, so surface
    // a retry instead — the retry either sees the confirmed balance or a
    // quota refusal, both of which resolve safely.
    if (e instanceof DOMException && (e.name === "TimeoutError" || e.name === "AbortError")) {
      return {
        funded: false,
        reason:
          "starter SOL request timed out — the transfer may still confirm; wait a few seconds, then click Retry funding",
      };
    }
    // A connection failure means the server never saw the request, so the
    // public airdrop is the only remaining path.
    return "unavailable";
  }
}

function transportHttpStatusCode(error: unknown): number | null {
  if (typeof error !== "object" || error === null || !("context" in error)) return null;
  const context = (error as { context?: unknown }).context;
  if (typeof context !== "object" || context === null) return null;
  const statusCode = (context as { statusCode?: unknown }).statusCode;
  return typeof statusCode === "number" ? statusCode : null;
}

/** Ask Solana public devnet RPC directly for gas SOL when pm-AMM faucet reserve is dry. */
export async function requestDevnetSol(
  connection: Connection,
  owner: PublicKey,
  solAmount = 0.05,
): Promise<FundResult> {
  const starter = await requestStarterSol(owner);
  if (starter !== "unavailable") return starter;
  let airdropSignature: string | null = null;
  try {
    const airdropConn = new Connection(DEVNET.rpc, "confirmed");
    airdropSignature = await airdropConn.requestAirdrop(
      owner,
      Math.round(solAmount * LAMPORTS_PER_SOL),
    );
    await confirmSignatureHttp(connection, airdropSignature);
    return { funded: true, signature: airdropSignature, usdc: 0, sol: solAmount };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (airdropSignature) {
      // The transfer was accepted; a status-read failure here is not a refusal
      // and the airdrop may still confirm, so another faucet drip could double-fund.
      return {
        funded: false,
        reason: `devSOL airdrop confirmation is uncertain (${msg.slice(0, 80)}) — the transfer may still confirm; wait a few seconds, then click Retry funding`,
      };
    }
    const statusCode = transportHttpStatusCode(e);
    const unavailable =
      statusCode === 410 ||
      statusCode === 429 ||
      /429|410|closed|airdrop|limit|too many/i.test(msg);
    return {
      funded: false,
      reason: unavailable
        ? "Public devnet RPC airdrop is closed/rate-limited — drip devSOL at faucet.solana.com then click Retry funding."
        : `devSOL airdrop failed (${msg.slice(0, 120)})`,
    };
  }
}

/** Below these, `ensureFunded` asks the faucet for a top-up. */
export const LOW = { sol: 0.003, usdc: 10 };

/** Fund the wallet if it is low on mUSDC or devnet SOL (avoids spamming mUSDC faucet if mUSDC is already funded). */
export async function ensureFunded(connection: Connection, owner: PublicKey) {
  const before = await getBalances(connection, owner);
  if (before.sol >= LOW.sol && before.usdc >= LOW.usdc) return { balances: before, fund: null };

  let fund: FundResult | null = null;
  if (before.usdc < LOW.usdc) {
    fund = await fundBurner(connection, owner);
  }

  let current = fund?.funded ? await getBalances(connection, owner) : before;
  if (current.sol < LOW.sol) {
    const solRes = await requestDevnetSol(connection, owner);
    if (solRes.funded) {
      current = await getBalances(connection, owner);
      if (!fund) fund = solRes;
    } else if (!fund || fund.funded) {
      // Surface the SOL shortage reason clearly without claiming mUSDC failed.
      fund = solRes;
    }
  }

  return { balances: current, fund };
}

// ---- signing client -------------------------------------------------------

/** Anchor wallet interface backed by a local keypair (signs without popups). */
export function burnerMatchesStorage(kp: LegacyKeypair, storageKey = DEFAULT_KEY): boolean {
  try {
    return localStorage.getItem(storageKey) === bs58.encode(kp.secretKey);
  } catch {
    return false;
  }
}

export function keypairWallet(
  kp: LegacyKeypair,
  isCurrent?: () => boolean,
  onSigned?: (info: SignedTransactionInfo) => void,
) {
  const legacyKp = legacyKeypair(kp);
  const sign = <T extends LegacyTransaction | LegacyVersionedTransaction>(tx: T): T => {
    if (isCurrent && !isCurrent()) throw new Error("burner wallet was replaced");
    if (tx instanceof LegacyVersionedTransaction) tx.sign([legacyKp]);
    else tx.partialSign(legacyKp);
    if (onSigned) {
      const sigBytes = tx instanceof LegacyVersionedTransaction ? tx.signatures[0] : tx.signature;
      if (!sigBytes || !sigBytes.some((b) => b !== 0)) {
        throw new Error("signed transaction is missing a signature");
      }
      const blockhash =
        tx instanceof LegacyVersionedTransaction
          ? tx.message.recentBlockhash
          : (tx.recentBlockhash ?? null);
      onSigned({ signature: bs58.encode(sigBytes), blockhash });
    }
    return tx;
  };
  return {
    publicKey: legacyKp.publicKey,
    payer: legacyKp,
    signTransaction: async <T extends LegacyTransaction | LegacyVersionedTransaction>(tx: T) =>
      sign(tx),
    signAllTransactions: async <T extends LegacyTransaction | LegacyVersionedTransaction>(
      txs: T[],
    ) => txs.map(sign),
  };
}

/** A pm-AMM client that signs with the burner. */
export function createBurnerClient(
  connection: Connection,
  kp: LegacyKeypair,
  isCurrent?: () => boolean,
  onSigned?: (info: SignedTransactionInfo) => void,
): PmAmmClient {
  const legacyRpc = legacyBrowserConnection(connection);
  const provider = new AnchorProvider(legacyRpc, keypairWallet(kp, isCurrent, onSigned), {
    commitment: "confirmed",
  });
  return PmAmmClient.fromProvider(
    provider,
    toLegacyPublicKey(DEVNET.programId),
    toLegacyPublicKey(DEVNET.usdcMint),
  );
}
