"use client";
/**
 * Unified wallet session for ODDSAY:
 *   - Supports browser Solana wallets (Solflare, Phantom, Backpack, OKX) via
 *     Connect Wallet, AND
 *   - Keeps the zero-friction Devnet Burner active by default until the user
 *     connects an external wallet (so tests and users without extensions work).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PublicKey } from "@solana/web3.js";
import type { PmAmmClient } from "@pm-amm/sdk";
import {
  fundBurner,
  getBalances,
  isWalletStored,
  type Balances,
  type SignedTransactionInfo,
} from "./burner";
import { type BurnerStatus, useBurnerWallet } from "./useBurnerWallet";
import {
  connectInjectedSolanaWallet,
  createExternalWalletClient,
  disconnectInjectedSolanaWallet,
  discoverSolanaWallets,
  publicKeyFromProviderResult,
  type DiscoveredSolanaWallet,
  type SolanaWalletId,
} from "./solana-wallets";

const WALLET_CHOICE_KEY = "oddsay-wallet-choice";

export type WalletMode = "burner" | "external";

function readSavedChoice(): SolanaWalletId | null {
  try {
    const raw = localStorage.getItem(WALLET_CHOICE_KEY);
    if (
      raw === "solflare" ||
      raw === "phantom" ||
      raw === "backpack" ||
      raw === "okx" ||
      raw === "solana"
    ) {
      return raw;
    }
    return null;
  } catch {
    return null;
  }
}

function writeSavedChoice(id: SolanaWalletId | null) {
  try {
    if (id) localStorage.setItem(WALLET_CHOICE_KEY, id);
    else localStorage.removeItem(WALLET_CHOICE_KEY);
  } catch {
    // ignore storage failures
  }
}

export function useWalletSession(opts: {
  storageKey?: string;
  rpc?: string;
  onSigned?: (info: SignedTransactionInfo) => void;
}) {
  const { storageKey = "oddsay-burner", rpc, onSigned } = opts;
  const burner = useBurnerWallet({ storageKey, rpc, onSigned });
  const { connection } = burner;

  const [discovered, setDiscovered] = useState<DiscoveredSolanaWallet[]>([]);
  const [extWallet, setExtWallet] = useState<DiscoveredSolanaWallet | null>(null);
  const [extKey, setExtKey] = useState<PublicKey | null>(null);
  const [extBalances, setExtBalances] = useState<Balances | null>(null);
  const [extError, setExtError] = useState<string | null>(null);
  const [extStatus, setExtStatus] = useState<BurnerStatus>("ready");
  const [connectingId, setConnectingId] = useState<SolanaWalletId | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);

  const extKeyRef = useRef<PublicKey | null>(null);
  const onSignedRef = useRef(onSigned);
  const extSeq = useRef(0);

  useEffect(() => {
    onSignedRef.current = onSigned;
  }, [onSigned]);

  useEffect(() => {
    extKeyRef.current = extKey;
  }, [extKey]);

  const refreshDiscovered = useCallback(() => {
    const list = discoverSolanaWallets();
    setDiscovered(list);
    return list;
  }, []);

  // Poll discovery briefly right after mount because browser extensions inject asynchronously.
  useEffect(() => {
    const list = refreshDiscovered();
    const saved = readSavedChoice();
    if (saved) {
      const target = list.find((w) => w.id === saved);
      if (target) {
        void connectInjectedSolanaWallet(target, { onlyIfTrusted: true })
          .then((pk) => {
            setExtWallet(target);
            setExtKey(pk);
            setExtError(null);
          })
          .catch(() => {
            // Silent auto-connect refused or revoked; stay cleanly on burner.
          });
      }
    }
    const t1 = setTimeout(refreshDiscovered, 250);
    const t2 = setTimeout(refreshDiscovered, 1200);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [refreshDiscovered]);

  const refreshExternalBalances = useCallback(async () => {
    if (!extKey) return false;
    const owner = extKey;
    const seq = ++extSeq.current;
    try {
      const next = await getBalances(connection, owner);
      if (seq !== extSeq.current || extKeyRef.current?.equals(owner) !== true) return false;
      setExtBalances(next);
      return true;
    } catch {
      return false;
    }
  }, [connection, extKey]);

  // Read balances automatically whenever the connected external wallet changes.
  useEffect(() => {
    if (!extKey) {
      setExtBalances(null);
      return;
    }
    void refreshExternalBalances();
  }, [extKey, refreshExternalBalances]);

  // Follow accountChanged & disconnect events from the connected extension.
  useEffect(() => {
    if (!extWallet) return;
    const provider = extWallet.provider;
    if (typeof provider.on !== "function") return;
    const onDisconnect = () => {
      writeSavedChoice(null);
      setExtWallet(null);
      setExtKey(null);
      setExtBalances(null);
      setExtError(null);
      setExtStatus("ready");
    };
    const onAccountChanged = (nextRaw: unknown) => {
      const nextPk =
        publicKeyFromProviderResult(nextRaw) ?? publicKeyFromProviderResult(provider.publicKey);
      if (nextPk) {
        setExtKey(nextPk);
        setExtError(null);
      } else {
        onDisconnect();
      }
    };
    provider.on("disconnect", onDisconnect);
    provider.on("accountChanged", onAccountChanged);
    return () => {
      const detach = provider.off ?? provider.removeListener;
      if (typeof detach === "function") {
        detach.call(provider, "disconnect", onDisconnect);
        detach.call(provider, "accountChanged", onAccountChanged);
      }
    };
  }, [extWallet]);

  const mode: WalletMode = extWallet && extKey ? "external" : "burner";

  const extClient: PmAmmClient | null = useMemo(() => {
    if (!extWallet || !extKey) return null;
    const owner = extKey;
    return createExternalWalletClient(
      connection,
      extWallet.provider,
      owner,
      () => extKeyRef.current?.equals(owner) === true,
      (info) => onSignedRef.current?.(info),
    );
  }, [connection, extWallet, extKey]);

  const connectExternal = useCallback(
    async (walletId: SolanaWalletId) => {
      const list = refreshDiscovered();
      const target = list.find((w) => w.id === walletId);
      if (!target) {
        setExtError("Selected browser wallet is not available.");
        return false;
      }
      setConnectingId(walletId);
      setExtError(null);
      try {
        const pk = await connectInjectedSolanaWallet(target);
        setExtWallet(target);
        setExtKey(pk);
        setExtStatus("ready");
        writeSavedChoice(target.id);
        setPickerOpen(false);
        return true;
      } catch (e) {
        setExtError(e instanceof Error ? e.message : String(e));
        return false;
      } finally {
        setConnectingId(null);
      }
    },
    [refreshDiscovered],
  );

  const disconnectExternal = useCallback(async () => {
    const active = extWallet;
    writeSavedChoice(null);
    setExtWallet(null);
    setExtKey(null);
    setExtBalances(null);
    setExtError(null);
    setExtStatus("ready");
    setPickerOpen(false);
    if (active) await disconnectInjectedSolanaWallet(active);
  }, [extWallet]);

  const switchToBurner = useCallback(() => {
    writeSavedChoice(null);
    setExtWallet(null);
    setExtKey(null);
    setExtBalances(null);
    setExtError(null);
    setExtStatus("ready");
    setPickerOpen(false);
  }, []);

  const dripExternalFaucet = useCallback(async () => {
    if (!extKey) return false;
    const owner = extKey;
    setExtStatus("funding");
    setExtError(null);
    try {
      const res = await fundBurner(connection, owner);
      await refreshExternalBalances();
      if (!res.funded) {
        setExtError(res.reason);
        setExtStatus("error");
        return false;
      }
      setExtStatus("ready");
      return true;
    } catch (e) {
      setExtError(e instanceof Error ? e.message : String(e));
      setExtStatus("error");
      return false;
    }
  }, [connection, extKey, refreshExternalBalances]);

  const refresh = useCallback(async () => {
    if (mode === "external") return refreshExternalBalances();
    return burner.refresh();
  }, [mode, refreshExternalBalances, burner]);

  const isSubmissionValid = useCallback(
    (address: string) => {
      if (mode === "external") return extKeyRef.current?.toBase58() === address;
      return isWalletStored(address, storageKey);
    },
    [mode, storageKey],
  );

  return {
    mode,
    walletName: extWallet?.name ?? "Burner",
    walletTag: extWallet?.id ?? null,
    publicKey: mode === "external" ? extKey : burner.publicKey,
    client: mode === "external" ? extClient : burner.client,
    connection,
    balances: mode === "external" ? extBalances : burner.balances,
    status: mode === "external" ? extStatus : burner.status,
    error: mode === "external" ? extError : burner.error,
    refresh,
    retryOrDrip:
      mode === "external"
        ? dripExternalFaucet
        : () => (burner.status === "error" ? burner.retryFunding() : burner.refresh()),
    dripExternalFaucet,
    discoveredWallets: discovered,
    refreshDiscovered,
    connectExternal,
    disconnectExternal,
    switchToBurner,
    connectingId,
    pickerOpen,
    setPickerOpen,
    isSubmissionValid,
    burner,
  };
}
