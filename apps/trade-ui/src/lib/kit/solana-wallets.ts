import { AnchorProvider } from "@anchor-lang/core";
import { PmAmmClient } from "@pm-amm/sdk";
import { Connection, PublicKey } from "@solana/web3.js";
import { type LegacyTransaction, LegacyVersionedTransaction } from "@oddsay/web3-legacy";
import { toLegacyPublicKey } from "../web3-v3";
import bs58 from "bs58";
import { DEVNET, legacyBrowserConnection, type SignedTransactionInfo } from "./burner";

export type SolanaWalletId =
  "solflare" | "phantom" | "backpack" | "okx" | "solana" | "walletconnect";

export interface InjectedSolanaProvider {
  readonly isSolflare?: boolean;
  readonly isPhantom?: boolean;
  readonly isBackpack?: boolean;
  readonly isOkxWallet?: boolean;
  readonly isConnected?: boolean;
  publicKey?: { toBase58(): string } | string | null;
  connect(options?: { onlyIfTrusted?: boolean }): Promise<{ publicKey?: unknown } | void>;
  disconnect(): Promise<void>;
  signTransaction<T extends LegacyTransaction | LegacyVersionedTransaction>(tx: T): Promise<T>;
  signAllTransactions?<T extends LegacyTransaction | LegacyVersionedTransaction>(
    txs: T[],
  ): Promise<T[]>;
  on?(
    event: "connect" | "disconnect" | "accountChanged",
    handler: (...args: unknown[]) => void,
  ): void;
  off?(
    event: "connect" | "disconnect" | "accountChanged",
    handler: (...args: unknown[]) => void,
  ): void;
  removeListener?(
    event: "connect" | "disconnect" | "accountChanged",
    handler: (...args: unknown[]) => void,
  ): void;
}

export interface DiscoveredSolanaWallet {
  id: SolanaWalletId;
  name: string;
  tag: string;
  accent: string;
  provider: InjectedSolanaProvider;
}

const AVATAR_DUOTONES: ReadonlyArray<readonly [string, string]> = [
  ["#5eead4", "#0f766e"],
  ["#8b5cf6", "#5b21b6"],
  ["#2dd4bf", "#115e59"],
  ["#6366f1", "#3730a3"],
  ["#0ea5e9", "#0c4a6e"],
  ["#d6adf2", "#7e22ce"],
  ["#34d399", "#065f46"],
  ["#f472b6", "#9d174d"],
  ["#f59e0b", "#b45309"],
  ["#a78bfa", "#6d28d9"],
  ["#fb7185", "#9f1239"],
  ["#64748b", "#334155"],
];

/** Deterministic duotone avatar gradient derived from a Solana base58 address. */
export function walletAvatarGradient(address: string): string {
  if (!address)
    return `linear-gradient(135deg, ${AVATAR_DUOTONES[0][0]}, ${AVATAR_DUOTONES[0][1]})`;
  let hash = 0;
  for (let i = 0; i < address.length; i++) {
    hash = (hash * 31 + address.charCodeAt(i)) >>> 0;
  }
  const [from, to] = AVATAR_DUOTONES[hash % AVATAR_DUOTONES.length];
  const angle = 90 + (address.charCodeAt(address.length - 1) % 4) * 45;
  return `linear-gradient(${angle}deg, ${from}, ${to})`;
}

function isProviderLike(candidate: unknown): candidate is InjectedSolanaProvider {
  if (!candidate || typeof candidate !== "object") return false;
  const obj = candidate as Record<string, unknown>;
  return (
    typeof obj.connect === "function" &&
    typeof obj.disconnect === "function" &&
    typeof obj.signTransaction === "function"
  );
}

/** Extract a validated Solana PublicKey from an injected provider object or connect result. */
export function publicKeyFromProviderResult(raw: unknown): PublicKey | null {
  try {
    if (!raw) return null;
    if (raw instanceof PublicKey) return raw;
    if (typeof raw === "string") return new PublicKey(raw);
    if (typeof raw === "object") {
      const rec = raw as { publicKey?: unknown; toBase58?: () => string };
      if ("publicKey" in rec && rec.publicKey) return publicKeyFromProviderResult(rec.publicKey);
      if (typeof rec.toBase58 === "function") return new PublicKey(rec.toBase58());
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Discover installed browser Solana wallets cleanly without duplicate entries
 * when a multi-wallet extension mirrors itself onto `window.solana`.
 */
export function discoverSolanaWallets(win?: unknown): DiscoveredSolanaWallet[] {
  const target = (win ?? (typeof window !== "undefined" ? window : undefined)) as
    | {
        solflare?: unknown;
        phantom?: { solana?: unknown };
        backpack?: { solana?: unknown } | unknown;
        okxwallet?: { solana?: unknown };
        solana?: unknown;
      }
    | undefined;
  if (!target) return [];

  const out: DiscoveredSolanaWallet[] = [];
  const seenProviders = new Set<unknown>();
  const seenIds = new Set<SolanaWalletId>();

  const push = (
    id: SolanaWalletId,
    name: string,
    tag: string,
    accent: string,
    candidate: unknown,
  ) => {
    if (!isProviderLike(candidate)) return;
    if (seenProviders.has(candidate) || seenIds.has(id)) return;
    seenProviders.add(candidate);
    seenIds.add(id);
    out.push({ id, name, tag, accent, provider: candidate });
  };

  push("solflare", "Solflare", "Solana", "#fc7227", target.solflare);
  push("phantom", "Phantom", "Solana", "#ab9ff2", target.phantom?.solana);
  const bpCandidate =
    target.backpack && typeof target.backpack === "object" && "solana" in target.backpack
      ? (target.backpack as { solana?: unknown }).solana
      : target.backpack;
  push("backpack", "Backpack", "Solana", "#e33e3f", bpCandidate);
  push("okx", "OKX Wallet", "Solana", "#e5e7eb", target.okxwallet?.solana);

  if (isProviderLike(target.solana)) {
    if (target.solana.isSolflare) {
      push("solflare", "Solflare", "Solana", "#fc7227", target.solana);
    } else if (target.solana.isPhantom) {
      push("phantom", "Phantom", "Solana", "#ab9ff2", target.solana);
    } else if (target.solana.isBackpack) {
      push("backpack", "Backpack", "Solana", "#e33e3f", target.solana);
    } else if (target.solana.isOkxWallet) {
      push("okx", "OKX Wallet", "Solana", "#e5e7eb", target.solana);
    } else {
      push("solana", "Browser Wallet", "Solana", "#5eead4", target.solana);
    }
  }

  return out;
}

export async function connectInjectedSolanaWallet(
  wallet: DiscoveredSolanaWallet,
  opts?: { onlyIfTrusted?: boolean },
): Promise<PublicKey> {
  const res = await wallet.provider.connect(opts);
  const key =
    publicKeyFromProviderResult(res) ?? publicKeyFromProviderResult(wallet.provider.publicKey);
  if (!key) {
    throw new Error(`${wallet.name} connected without returning a valid Solana public key.`);
  }
  return key;
}

export async function disconnectInjectedSolanaWallet(
  wallet: DiscoveredSolanaWallet,
): Promise<void> {
  try {
    await wallet.provider.disconnect();
  } catch {
    // Some extensions throw if already disconnected; clearing local state is safe.
  }
}

function notifySigned(
  tx: LegacyTransaction | LegacyVersionedTransaction,
  onSigned?: (info: SignedTransactionInfo) => void,
) {
  if (!onSigned) return;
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

/** Build an Anchor-backed PmAmmClient that prompts the connected browser wallet to sign. */
export function createExternalWalletClient(
  connection: Connection,
  provider: InjectedSolanaProvider,
  publicKey: PublicKey,
  isCurrent?: () => boolean,
  onSigned?: (info: SignedTransactionInfo) => void,
): PmAmmClient {
  const walletAdapter = {
    publicKey: toLegacyPublicKey(publicKey),
    signTransaction: async <T extends LegacyTransaction | LegacyVersionedTransaction>(
      tx: T,
    ): Promise<T> => {
      if (isCurrent && !isCurrent()) {
        throw new Error("active wallet changed before signing; aborted");
      }
      const signed = await provider.signTransaction(tx);
      if (isCurrent && !isCurrent()) {
        throw new Error("active wallet changed before broadcast; aborted");
      }
      notifySigned(signed, onSigned);
      return signed;
    },
    signAllTransactions: async <T extends LegacyTransaction | LegacyVersionedTransaction>(
      txs: T[],
    ): Promise<T[]> => {
      if (isCurrent && !isCurrent()) {
        throw new Error("active wallet changed before signing; aborted");
      }
      const signedList = provider.signAllTransactions
        ? await provider.signAllTransactions(txs)
        : await Promise.all(txs.map((t) => provider.signTransaction(t)));
      if (isCurrent && !isCurrent()) {
        throw new Error("active wallet changed before broadcast; aborted");
      }
      for (const signed of signedList) notifySigned(signed, onSigned);
      return signedList;
    },
  };

  const legacyRpc = legacyBrowserConnection(connection);
  const anchorProvider = new AnchorProvider(legacyRpc, walletAdapter as never, {
    commitment: "confirmed",
  });
  return PmAmmClient.fromProvider(
    anchorProvider,
    toLegacyPublicKey(DEVNET.programId),
    toLegacyPublicKey(DEVNET.usdcMint),
  );
}
