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
  requestDevnetSol,
  type Balances,
  type SignedTransactionInfo,
} from "./burner";
import { type BurnerStatus, useBurnerWallet } from "./useBurnerWallet";
import { walletConnectConfigured, walletConnectWasUsed } from "./solana-walletconnect";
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
      raw === "solana" ||
      raw === "walletconnect"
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
  const {
    connection,
    status: burnerStatus,
    refresh: refreshBurner,
    retryFunding: retryBurnerFunding,
    airdropSol: airdropBurnerSol,
    importKey: importBurnerKey,
    reset: resetBurnerWallet,
    restoreArchived: restoreBurnerArchived,
  } = burner;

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
  const extBalSeq = useRef(0);
  const connectGen = useRef(0);
  const fundingGen = useRef(0);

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
    if (saved === "walletconnect") {
      // Only visitors who actually used WalletConnect pay for its bundle:
      // the marker check happens before any dynamic import is attempted.
      if (walletConnectConfigured() && walletConnectWasUsed()) {
        const gen = ++connectGen.current;
        void import("./solana-walletconnect")
          .then((m) => m.restoreWalletConnect())
          .then((sess) => {
            if (!sess || gen !== connectGen.current) return;
            setExtWallet({
              id: "walletconnect",
              name: "WalletConnect",
              tag: "QR / Mobile",
              accent: "#3b99fc",
              provider: sess.provider,
            });
            setExtKey(sess.publicKey);
            setExtBalances(null);
            setExtError(null);
            setExtStatus("ready");
          })
          .catch(() => {
            // Session expired or relay unreachable; stay cleanly on burner.
          });
      }
    } else if (saved) {
      const target = list.find((w) => w.id === saved);
      if (target) {
        const gen = ++connectGen.current;
        void connectInjectedSolanaWallet(target, { onlyIfTrusted: true })
          .then((pk) => {
            if (gen !== connectGen.current) return;
            setExtWallet(target);
            setExtKey(pk);
            setExtBalances(null);
            setExtError(null);
            setExtStatus("ready");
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

  const readExternalBalances = useCallback(async (): Promise<Balances | null> => {
    if (!extKey) return null;
    const owner = extKey;
    const seq = ++extBalSeq.current;
    try {
      const next = await getBalances(connection, owner);
      if (seq !== extBalSeq.current || extKeyRef.current?.equals(owner) !== true) return null;
      setExtBalances(next);
      return next;
    } catch {
      return null;
    }
  }, [connection, extKey]);

  const refreshExternalBalances = useCallback(
    async () => (await readExternalBalances()) !== null,
    [readExternalBalances],
  );

  // Clear previous owner's balances immediately and read new balances whenever extKey changes.
  useEffect(() => {
    extBalSeq.current += 1;
    setExtBalances(null);
    if (!extKey) return;
    void readExternalBalances();
  }, [extKey, readExternalBalances]);

  // Follow accountChanged & disconnect events from the connected extension.
  useEffect(() => {
    if (!extWallet) return;
    const provider = extWallet.provider;
    if (typeof provider.on !== "function") return;
    const clearExternal = () => {
      connectGen.current += 1;
      fundingGen.current += 1;
      extBalSeq.current += 1;
      setConnectingId(null);
      writeSavedChoice(null);
      setExtWallet(null);
      setExtKey(null);
      setExtBalances(null);
      setExtError(null);
      setExtStatus("ready");
    };
    const onDisconnect = () => clearExternal();
    const onAccountChanged = (nextRaw: unknown) => {
      const nextPk =
        publicKeyFromProviderResult(nextRaw) ?? publicKeyFromProviderResult(provider.publicKey);
      if (nextPk) {
        connectGen.current += 1;
        fundingGen.current += 1;
        extBalSeq.current += 1;
        setConnectingId(null);
        setExtBalances(null);
        setExtKey(nextPk);
        setExtError(null);
        setExtStatus("ready");
      } else {
        clearExternal();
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
      // Replacing WalletConnect with another wallet must retire its relay
      // session — but only AFTER the replacement actually connects, so a
      // failed attempt never strands the user without any session.
      const previousWc =
        extWallet?.id === "walletconnect" && walletId !== "walletconnect" ? extWallet : null;
      if (walletId === "walletconnect") {
        if (!walletConnectConfigured()) {
          setExtError("WalletConnect is not configured on this site.");
          return false;
        }
        const gen = ++connectGen.current;
        setConnectingId(walletId);
        setExtError(null);
        try {
          const m = await import("./solana-walletconnect");
          const sess = await m.connectWalletConnect();
          if (gen !== connectGen.current) return false;
          extBalSeq.current += 1;
          setExtBalances(null);
          setExtWallet({
            id: "walletconnect",
            name: "WalletConnect",
            tag: "QR / Mobile",
            accent: "#3b99fc",
            provider: sess.provider,
          });
          setExtKey(sess.publicKey);
          setExtStatus("ready");
          writeSavedChoice("walletconnect");
          setPickerOpen(false);
          return true;
        } catch (e) {
          if (gen === connectGen.current) {
            setExtError(e instanceof Error ? e.message : String(e));
          }
          return false;
        } finally {
          if (gen === connectGen.current) setConnectingId(null);
        }
      }
      const list = refreshDiscovered();
      const target = list.find((w) => w.id === walletId);
      if (!target) {
        setExtError("Selected browser wallet is not available.");
        return false;
      }
      const gen = ++connectGen.current;
      setConnectingId(walletId);
      setExtError(null);
      try {
        const pk = await connectInjectedSolanaWallet(target);
        if (gen !== connectGen.current) return false;
        extBalSeq.current += 1;
        setExtBalances(null);
        setExtWallet(target);
        setExtKey(pk);
        setExtStatus("ready");
        writeSavedChoice(target.id);
        setPickerOpen(false);
        if (previousWc) void previousWc.provider.disconnect().catch(() => {});
        return true;
      } catch (e) {
        if (gen === connectGen.current) {
          setExtError(e instanceof Error ? e.message : String(e));
        }
        return false;
      } finally {
        if (gen === connectGen.current) setConnectingId(null);
      }
    },
    [refreshDiscovered, extWallet],
  );

  const disconnectExternal = useCallback(async () => {
    const active = extWallet;
    connectGen.current += 1;
    fundingGen.current += 1;
    extBalSeq.current += 1;
    setConnectingId(null);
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
    // Extensions stay connected for a later pick, but a WalletConnect relay
    // session costs the relay and the wallet's approval list — retire it.
    if (extWallet?.id === "walletconnect") {
      void extWallet.provider.disconnect().catch(() => {});
    }
    connectGen.current += 1;
    fundingGen.current += 1;
    extBalSeq.current += 1;
    setConnectingId(null);
    writeSavedChoice(null);
    setExtWallet(null);
    setExtKey(null);
    setExtBalances(null);
    setExtError(null);
    setExtStatus("ready");
    setPickerOpen(false);
  }, [extWallet]);

  const dripExternalFaucet = useCallback(async () => {
    if (!extKey) return false;
    const owner = extKey;
    const gen = fundingGen.current;
    const stillSameSession = () =>
      gen === fundingGen.current && extKeyRef.current?.equals(owner) === true;

    setExtStatus("funding");
    setExtError(null);
    try {
      const res = await fundBurner(connection, owner);
      if (!stillSameSession()) return false;
      const latest = await readExternalBalances();
      if (!stillSameSession()) return false;

      const hasFunds = latest !== null && latest.sol > 0 && latest.usdc > 0;
      if (!res.funded) {
        setExtError(res.reason);
        setExtStatus(hasFunds ? "ready" : "error");
        return false;
      }
      setExtError(null);
      setExtStatus("ready");
      return true;
    } catch (e) {
      if (!stillSameSession()) return false;
      const latest = await readExternalBalances();
      if (!stillSameSession()) return false;
      setExtError(e instanceof Error ? e.message : String(e));
      setExtStatus(latest !== null && latest.sol > 0 && latest.usdc > 0 ? "ready" : "error");
      return false;
    }
  }, [connection, extKey, readExternalBalances]);

  const refresh = useCallback(async () => {
    if (mode === "external") return refreshExternalBalances();
    return refreshBurner();
  }, [mode, refreshExternalBalances, refreshBurner]);

  const retryOrDrip = useCallback(() => {
    if (mode === "external") return dripExternalFaucet();
    return burnerStatus === "error" ? retryBurnerFunding() : refreshBurner();
  }, [mode, dripExternalFaucet, burnerStatus, retryBurnerFunding, refreshBurner]);

  const airdropSol = useCallback(async () => {
    if (mode !== "external") return airdropBurnerSol();
    if (!extKey) return { ok: false, message: "No connected wallet." };
    const owner = extKey;
    const gen = connectGen.current;
    const same = () => gen === connectGen.current && extKeyRef.current?.equals(owner) === true;
    const res = await requestDevnetSol(connection, owner);
    if (!same()) return { ok: false, message: "Wallet changed before airdrop completed." };
    const latest = await readExternalBalances();
    if (!same()) return { ok: false, message: "Wallet changed before airdrop completed." };
    if (res.funded) {
      setExtError(null);
      setExtStatus("ready");
      return {
        ok: true,
        message: `+${res.sol.toFixed(2)} devSOL airdropped (${res.signature.slice(0, 8)}…)`,
      };
    }
    setExtError(res.reason);
    setExtStatus(latest && latest.sol > 0 && latest.usdc > 0 ? "ready" : "error");
    return { ok: false, message: res.reason };
  }, [mode, airdropBurnerSol, extKey, connection, readExternalBalances]);

  const isSubmissionValid = useCallback(
    async (address: string) => {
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
    connectError: extError,
    refresh,
    retryOrDrip,
    airdropSol,
    dripExternalFaucet,
    discoveredWallets: discovered,
    refreshDiscovered,
    connectExternal,
    walletConnectAvailable: walletConnectConfigured(),
    disconnectExternal,
    switchToBurner,
    connectingId,
    pickerOpen,
    setPickerOpen,
    isSubmissionValid,
    importBurnerKey,
    resetBurnerWallet,
    restoreBurnerArchived,
    burner,
  };
}
