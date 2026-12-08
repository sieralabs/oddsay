/**
 * Solana WalletConnect (Reown) — for users whose wallet cannot inject itself
 * into the page, above all mobile Chrome/Safari where no extension exists.
 * A QR (desktop) or deep link (mobile) carries the session through the relay
 * and signing happens inside the wallet app.
 *
 * LAZY-LOADED, and that is mandatory: @walletconnect/universal-provider is a
 * large dependency tree, so nothing here is imported at module level. The
 * `await import(...)` calls inside init() only run when a user actually picks
 * WalletConnect, and the light `oddsay_wc_session` localStorage marker tells
 * session restore whether loading the bundle is warranted at all.
 *
 * Empty project id is a valid state: without it the relay rejects every
 * connection, so the feature stays fully hidden instead of offering a flow
 * that is guaranteed to fail.
 */
import { PublicKey } from "@solana/web3.js";
import {
  LegacyTransaction as Transaction,
  LegacyVersionedTransaction as VersionedTransaction,
} from "@oddsay/web3-legacy";
import { toLegacyPublicKey } from "../web3-v3";
import bs58 from "bs58";
import type { InjectedSolanaProvider } from "./solana-wallets";

const PROJECT_ID = process.env.NEXT_PUBLIC_REOWN_PROJECT_ID || "";

/** Solana devnet genesis hash — the CAIP-2 chain id suffix for devnet. */
/**
 * Full genesis-hash form. NOT a valid CAIP-2 identifier (references cap at 32
 * chars) — never offered to wallets; retained only because devnet tooling and
 * documentation habitually display the full hash.
 */
export const SOLANA_DEVNET_CAIP2 = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
/**
 * Canonical CAIP-2 devnet id: chain references are limited to 32 characters,
 * so the only spec-valid form is the first 32 of the genesis hash. The full
 * 44-char hash is not a valid CAIP-2 reference; offering it could make a
 * strictly validating wallet reject the whole session proposal.
 */
export const SOLANA_DEVNET_CAIP2_SHORT = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const SOLANA_METHODS = [
  "solana_signTransaction",
  "solana_signAllTransactions",
  "solana_signMessage",
] as const;

const MARKER = "oddsay_wc_session";

export function walletConnectConfigured(): boolean {
  return Boolean(PROJECT_ID);
}

export function walletConnectWasUsed(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return localStorage.getItem(MARKER) === "1";
  } catch {
    return false;
  }
}

function clearMarker(): void {
  try {
    localStorage.removeItem(MARKER);
  } catch {
    // private mode may refuse; the session dies with the tab anyway
  }
}

const DEVNET_GENESIS_REF = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const DEVNET_GENESIS_REF_SHORT = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1";

/**
 * Parse a CAIP-10 account (`solana:<chainRef>:<base58Pubkey>`) into a PublicKey.
 * Only devnet chain references (either the full genesis hash or the canonical
 * 32-char prefix) are accepted: the app must never treat an identity as
 * authorized for devnet when the session granted it on another chain.
 */
export function parseCaip10Account(account: string): PublicKey | null {
  const parts = account.split(":");
  if (parts.length !== 3 || parts[0] !== "solana") return null;
  if (parts[1] !== DEVNET_GENESIS_REF_SHORT) return null;
  try {
    return new PublicKey(parts[2]);
  } catch {
    return null;
  }
}

/* eslint-disable @typescript-eslint/no-explicit-any */
let provider: any = null;
let modal: any = null;
let initPromise: Promise<any> | null = null;

/** Init once per tab — one provider instance, one relay session at a time. */
async function init(): Promise<any> {
  if (provider) return provider;
  if (!initPromise) {
    initPromise = (async () => {
      const [{ default: UniversalProvider }, { WalletConnectModal }] = await Promise.all([
        import("@walletconnect/universal-provider"),
        import("@walletconnect/modal"),
      ]);
      modal = new WalletConnectModal({ projectId: PROJECT_ID });
      provider = await (UniversalProvider as any).init({
        projectId: PROJECT_ID,
        metadata: {
          name: "ODDSAY",
          description: "Devnet prediction markets with verifiable decision proofs.",
          // Must be the real site domain: the Reown Verify API uses it to tell
          // users whether the requesting domain is verified. A wrong value makes
          // wallets show a domain-mismatch warning on every request.
          url: "https://oddsay.sieralabs.com",
          icons: ["https://oddsay.sieralabs.com/favicon.ico"],
        },
      });
      provider.on("display_uri", (uri: string) => {
        void modal?.openModal({ uri });
      });
      return provider;
    })();
    // A rejected init (failed dynamic import, relay unreachable) must not be
    // cached forever: clear it so the next attempt retries from scratch.
    initPromise.catch(() => {
      if (!provider) initPromise = null;
    });
  }
  return initPromise;
}

function base64Encode(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64Decode(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

type SolanaSession = {
  namespaces?: { solana?: { accounts?: string[] } };
};

function sessionAccount(session: SolanaSession | undefined): PublicKey | null {
  const accounts = session?.namespaces?.solana?.accounts ?? [];
  for (const account of accounts) {
    const pk = parseCaip10Account(account);
    if (pk) return pk;
  }
  return null;
}

function messageBytes(tx: Transaction | VersionedTransaction): Uint8Array {
  return tx instanceof VersionedTransaction ? tx.message.serialize() : tx.serializeMessage();
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Apply a bare wallet signature to OUR original transaction. Transaction
 * intent is preserved by construction: the bytes being signed never leave
 * this function, the wallet only contributes the signature over them.
 */
function insertSignature<T extends Transaction | VersionedTransaction>(
  tx: T,
  signer: PublicKey,
  signature: Uint8Array,
): T {
  const legacySigner = toLegacyPublicKey(signer);
  if (tx instanceof VersionedTransaction) {
    const idx = tx.message.staticAccountKeys.findIndex((k) => k.equals(legacySigner));
    if (idx < 0 || idx >= tx.signatures.length) {
      throw new Error("signer is not a required signer of this transaction");
    }
    tx.signatures[idx] = signature;
    return tx;
  }
  tx.addSignature(legacySigner, Buffer.from(signature));
  return tx;
}

function serializeForWallet(tx: Transaction | VersionedTransaction): string {
  if (tx instanceof VersionedTransaction) {
    return base64Encode(tx.serialize());
  }
  return base64Encode(tx.serialize({ requireAllSignatures: false, verifySignatures: false }));
}

function rebuildSigned<T extends Transaction | VersionedTransaction>(
  original: T,
  signedB64: string,
): T {
  const bytes = base64Decode(signedB64);
  if (original instanceof VersionedTransaction) {
    return VersionedTransaction.deserialize(bytes) as T;
  }
  return Transaction.from(bytes) as T;
}

/**
 * Wrap the universal provider as an InjectedSolanaProvider-compatible adapter
 * so useWalletSession can treat WalletConnect like any injected wallet.
 */
function makeAdapter(p: any, pubkey: PublicKey, onDisconnect: () => void): InjectedSolanaProvider {
  const adapter: InjectedSolanaProvider = {
    publicKey: {
      toBase58: () => pubkey.toBase58(),
    },
    async connect() {
      return { publicKey: pubkey };
    },
    async disconnect() {
      clearMarker();
      try {
        await p.disconnect();
      } catch {
        // already gone relay-side; local cleanup happens regardless
      }
    },
    async signTransaction<T extends Transaction | VersionedTransaction>(tx: T): Promise<T> {
      const result = (await p.request(
        {
          method: "solana_signTransaction",
          params: { transaction: serializeForWallet(tx) },
        },
        SOLANA_DEVNET_CAIP2_SHORT,
      )) as { signature?: string; transaction?: string } | string;
      // Wallets diverge here: most return the signed transaction base64 in
      // `transaction`; some return only `{ signature }`; a few return a bare
      // base64 string.
      const signedB64 = typeof result === "string" ? result : result?.transaction;
      if (typeof signedB64 === "string" && signedB64) {
        const signed = rebuildSigned(tx, signedB64);
        // A relay must not be able to substitute a different transaction for
        // the one this app constructed: the signed message bytes have to
        // match the request exactly, only signatures may differ.
        if (!bytesEqual(messageBytes(tx), messageBytes(signed))) {
          throw new Error("wallet returned a different transaction than requested");
        }
        return signed;
      }
      if (
        typeof result === "object" &&
        result &&
        typeof result.signature === "string" &&
        result.signature
      ) {
        return insertSignature(tx, pubkey, bs58.decode(result.signature));
      }
      throw new Error("wallet returned neither a signed transaction nor a signature");
    },
    async signAllTransactions<T extends Transaction | VersionedTransaction>(
      txs: T[],
    ): Promise<T[]> {
      const out: T[] = [];
      for (const tx of txs) out.push(await adapter.signTransaction!(tx));
      return out;
    },
    on(event, handler) {
      if (event !== "disconnect") return;
      disconnectHandlers.add(handler);
    },
    off(event, handler) {
      if (event !== "disconnect") return;
      disconnectHandlers.delete(handler);
    },
  };
  const disconnectHandlers = new Set<(...args: unknown[]) => void>();
  const handleSessionDelete = () => {
    clearMarker();
    for (const handler of disconnectHandlers) handler();
    onDisconnect();
  };
  p.on("session_delete", handleSessionDelete);
  p.on("session_update", (args: unknown) => {
    const namespaces = (args as { params?: { namespaces?: SolanaSession["namespaces"] } })?.params
      ?.namespaces;
    const next = sessionAccount({ namespaces });
    // The app must never keep displaying or transacting for an identity the
    // session no longer authorizes: any account drift retires the session.
    if (!next || !next.equals(pubkey)) handleSessionDelete();
  });
  return adapter;
}

export type WalletConnectSession = {
  provider: InjectedSolanaProvider;
  publicKey: PublicKey;
};

/** Open the QR modal / deep link and resolve once the wallet approves. */
export async function connectWalletConnect(): Promise<WalletConnectSession> {
  if (!PROJECT_ID) throw new Error("WalletConnect is not configured on this site.");
  const p = await init();
  // Stale relay state would surface the old session instead of a fresh QR.
  if (p.session) {
    try {
      await p.disconnect();
    } catch {
      // best effort; connect() below re-establishes either way
    }
  }
  // p.connect() only settles on approval or wallet-side rejection — closing
  // the QR modal manually leaves it pending forever (and every connect button
  // disabled behind it). Racing it against the modal's own open->closed
  // transition turns that gesture into a clean cancellation.
  let unsubscribeModal: (() => void) | undefined;
  let wasOpen = false;
  const modalClosed = new Promise<never>((_, reject) => {
    unsubscribeModal = modal?.subscribeModal?.((state: { open?: boolean }) => {
      if (state.open) {
        wasOpen = true;
      } else if (wasOpen) {
        reject(new Error("Connection cancelled"));
      }
    });
  });
  try {
    const session = (await Promise.race([
      p.connect({
        optionalNamespaces: {
          solana: {
            chains: [SOLANA_DEVNET_CAIP2_SHORT],
            methods: [...SOLANA_METHODS],
            events: [],
          },
        },
      }),
      modalClosed,
    ])) as SolanaSession | undefined;
    unsubscribeModal?.();
    modal?.closeModal();
    const pk = sessionAccount(session ?? p.session);
    if (!pk) throw new Error("No Solana account was approved.");
    try {
      localStorage.setItem(MARKER, "1");
    } catch {
      // private mode may refuse; the session still lives for this tab
    }
    return { provider: makeAdapter(p, pk, () => {}), publicKey: pk };
  } catch (e) {
    unsubscribeModal?.();
    modal?.closeModal();
    const msg = e instanceof Error ? e.message : String(e);
    if (/user rejected|user declined|cancelled|canceled|rejected/i.test(msg)) {
      throw new Error("Connection cancelled");
    }
    throw e;
  }
}

/**
 * Restore an existing session without opening the modal. Only called when the
 * marker exists, so visitors who never used WalletConnect never download its
 * bundle. Null means the session is gone — a normal state, not an error.
 */
export async function restoreWalletConnect(): Promise<WalletConnectSession | null> {
  if (!PROJECT_ID || !walletConnectWasUsed()) return null;
  try {
    const p = await init();
    const pk = sessionAccount(p.session as SolanaSession | undefined);
    if (!p.session || !pk) {
      clearMarker();
      return null;
    }
    return { provider: makeAdapter(p, pk, () => {}), publicKey: pk };
  } catch {
    clearMarker();
    return null;
  }
}

export async function disconnectWalletConnect(): Promise<void> {
  clearMarker();
  if (!provider) return;
  try {
    await provider.disconnect();
  } catch {
    // already gone relay-side
  }
}
