"use client";
/**
 * React hook: a funded devnet burner wallet + a signing pm-AMM client.
 *
 *   const { client, publicKey, balances, status, error, refresh } = useBurnerWallet();
 *   await client?.send.swap(market, "usdcToYes", 5_000_000, minOut);
 *   refresh();
 *
 * Copied from the PREDICT pm-AMM kit
 * (https://predict-pm-amm.dev/burner/useBurnerWallet.ts); the only change is
 * the import path for the kit's burner module (see burner.ts for provenance).
 *
 * DEVNET ONLY: see burner.ts.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Connection } from "@solana/web3.js";
import type { LegacyKeypair } from "@oddsay/web3-legacy";
import { toV3PublicKey } from "../web3-v3";
import type { PmAmmClient } from "@pm-amm/sdk";
import {
  type ArchivedBurner,
  type Balances,
  type SignedTransactionInfo,
  DEFAULT_BURNER_KEY,
  DEVNET,
  burnerArchiveKey,
  burnerMatchesStorage,
  createBurnerClient,
  ensureFunded,
  exportBurner,
  getBalances,
  requestDevnetSol,
  importBurner,
  listArchivedBurners,
  loadOrCreateBurner,
  replaceBurner,
  restoreArchivedBurner,
} from "./burner";

export type BurnerStatus = "loading" | "funding" | "ready" | "error";

export function useBurnerWallet(
  opts: {
    storageKey?: string;
    rpc?: string;
    onSigned?: (info: SignedTransactionInfo) => void;
  } = {},
) {
  const { storageKey = DEFAULT_BURNER_KEY, rpc = DEVNET.rpc, onSigned } = opts;
  const connection = useMemo(
    () =>
      new Connection(rpc, {
        commitment: "confirmed",
        wsEndpoint: rpc.includes("/api/rpc") ? "wss://api.devnet.solana.com" : undefined,
      }),
    [rpc],
  );
  const [keypair, setKeypair] = useState<LegacyKeypair | null>(null);
  const [archivedKeys, setArchivedKeys] = useState<ArchivedBurner[]>([]);
  const [balances, setBalances] = useState<Balances | null>(null);
  const [status, setStatus] = useState<BurnerStatus>("loading");
  const [error, setError] = useState<string | null>(null);
  const keypairRef = useRef<LegacyKeypair | null>(null);
  const onSignedRef = useRef(onSigned);
  const refreshSeq = useRef(0);
  const statusRef = useRef<BurnerStatus>("loading");
  const setStatusSafe = useCallback((next: BurnerStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  useEffect(() => {
    onSignedRef.current = onSigned;
  }, [onSigned]);

  useEffect(() => {
    keypairRef.current = keypair;
    refreshSeq.current += 1;
  }, [keypair]);

  const syncFromStorage = useCallback(async () => {
    try {
      const next = await loadOrCreateBurner(storageKey);
      setKeypair(next);
      setArchivedKeys(listArchivedBurners(storageKey));
      setError((prev) => (prev?.startsWith("Browser storage unavailable") ? null : prev));
    } catch (e) {
      setKeypair(null);
      setBalances(null);
      setArchivedKeys([]);
      setError(
        `Browser storage unavailable — enable localStorage to use the devnet burner wallet (${e instanceof Error ? e.message : String(e)})`,
      );
      setStatusSafe("error");
    }
  }, [setStatusSafe, storageKey]);

  // localStorage only exists in the browser: create/load after mount (SSR-safe).
  useEffect(() => {
    void syncFromStorage();
  }, [syncFromStorage]);

  // Another tab replacing the burner or updating the archive must sync this tab too.
  useEffect(() => {
    const archiveKey = burnerArchiveKey(storageKey);
    const onStorage = (event: StorageEvent) => {
      if (event.key === storageKey || event.key === null) {
        void syncFromStorage();
      } else if (event.key === archiveKey) {
        setArchivedKeys(listArchivedBurners(storageKey));
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [storageKey, syncFromStorage]);

  const client: PmAmmClient | null = useMemo(
    () =>
      keypair
        ? createBurnerClient(
            connection,
            keypair,
            () => burnerMatchesStorage(keypair, storageKey),
            (info) => onSignedRef.current?.(info),
          )
        : null,
    [connection, keypair, storageKey],
  );

  // Fund on first load (and whenever the wallet changes), if it is low.
  useEffect(() => {
    if (!keypair) return;
    let cancelled = false;
    const wallet = keypair;
    const seq = ++refreshSeq.current;
    setStatusSafe("funding");
    setBalances(null);
    ensureFunded(connection, toV3PublicKey(wallet.publicKey))
      .then(({ balances, fund }) => {
        if (cancelled || seq !== refreshSeq.current || keypairRef.current !== wallet) return;
        setBalances(balances);
        const empty = balances.sol === 0 || balances.usdc === 0;
        if (fund && !fund.funded && empty) {
          setError(fund.reason);
          setStatusSafe("error");
        } else {
          setError(null);
          setStatusSafe("ready");
        }
      })
      .catch((e) => {
        if (cancelled || seq !== refreshSeq.current || keypairRef.current !== wallet) return;
        setError(e instanceof Error ? e.message : String(e));
        setStatusSafe("error");
      });
    return () => {
      cancelled = true;
    };
  }, [connection, keypair, setStatusSafe]);

  /** Re-read balances (call after a trade or manual SOL top-up). */
  const refresh = useCallback(async () => {
    if (!keypair) return false;
    const wallet = keypair;
    const seq = ++refreshSeq.current;
    try {
      const next = await getBalances(connection, toV3PublicKey(wallet.publicKey));
      if (seq !== refreshSeq.current || keypairRef.current !== wallet) return false;
      setBalances(next);
      if (next.sol > 0 && next.usdc > 0) {
        setError(null);
        setStatusSafe("ready");
      } else if (statusRef.current === "funding") {
        setError(
          next.sol === 0
            ? "Burner wallet has 0 SOL for devnet transaction fees."
            : "Burner wallet has 0 mUSDC.",
        );
        setStatusSafe("error");
      }
      return true;
    } catch (e) {
      if (seq !== refreshSeq.current || keypairRef.current !== wallet) return false;
      if (statusRef.current === "funding") {
        setError(e instanceof Error ? e.message : String(e));
        setStatusSafe("error");
      }
      return false;
    }
  }, [connection, keypair, setStatusSafe]);

  /** Re-check balances and re-attempt faucet drip on demand. */
  const retryFunding = useCallback(async () => {
    if (!keypair) return false;
    const wallet = keypair;
    const seq = ++refreshSeq.current;
    setStatusSafe("funding");
    try {
      const { balances: next, fund } = await ensureFunded(
        connection,
        toV3PublicKey(wallet.publicKey),
      );
      if (seq !== refreshSeq.current || keypairRef.current !== wallet) return false;
      setBalances(next);
      const empty = next.sol === 0 || next.usdc === 0;
      if (fund && !fund.funded && empty) {
        setError(fund.reason);
        setStatusSafe("error");
      } else if (empty) {
        setError(
          next.sol === 0
            ? "Burner wallet has 0 SOL for devnet transaction fees."
            : "Burner wallet has 0 mUSDC.",
        );
        setStatusSafe("error");
      } else {
        setError(null);
        setStatusSafe("ready");
      }
      return true;
    } catch (e) {
      if (seq !== refreshSeq.current || keypairRef.current !== wallet) return false;
      setError(e instanceof Error ? e.message : String(e));
      setStatusSafe("error");
      return false;
    }
  }, [connection, keypair, setStatusSafe]);

  // Keypair.publicKey is a getter that returns a NEW PublicKey on every access:
  // returning it raw would re-run every effect that depends on it on every
  // render (an endless RPC loop). Memoize it on the keypair.
  const airdropSol = useCallback(async () => {
    if (!keypair) return { ok: false, message: "Wallet not initialized." };
    const wallet = keypair;
    const seq = ++refreshSeq.current;
    setStatusSafe("funding");
    try {
      const res = await requestDevnetSol(connection, toV3PublicKey(wallet.publicKey));
      const next = await getBalances(connection, toV3PublicKey(wallet.publicKey));
      if (seq !== refreshSeq.current || keypairRef.current !== wallet) {
        return { ok: false, message: "Wallet changed before airdrop completed." };
      }
      setBalances(next);
      const ready = next.sol > 0 && next.usdc > 0;
      if (res.funded) {
        setError(null);
        setStatusSafe(ready ? "ready" : "error");
        return {
          ok: true,
          message: `+${res.sol.toFixed(2)} devSOL airdropped (${res.signature.slice(0, 8)}…)`,
        };
      }
      setError(res.reason);
      setStatusSafe(ready ? "ready" : "error");
      return { ok: false, message: res.reason };
    } catch (e) {
      if (seq !== refreshSeq.current || keypairRef.current !== wallet) {
        return { ok: false, message: "Wallet changed before airdrop completed." };
      }
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      setStatusSafe("error");
      return { ok: false, message: msg };
    }
  }, [connection, keypair, setStatusSafe]);

  const publicKey = useMemo(() => (keypair ? toV3PublicKey(keypair.publicKey) : null), [keypair]);

  return {
    publicKey,
    client,
    connection,
    balances,
    status,
    error,
    refresh,
    retryFunding,
    airdropSol,
    archivedKeys,
    /** Base58 secret, e.g. for a "copy my wallet" button. */
    exportKey: () => exportBurner(storageKey),
    /** Switch to an exported wallet (e.g. the same user on another device). */
    importKey: async (secret: string) => {
      const next = await importBurner(secret, storageKey);
      setKeypair(next);
      setArchivedKeys(listArchivedBurners(storageKey));
    },
    /** Archive the previous key and start over with a new, freshly funded one. */
    reset: async () => {
      const next = await replaceBurner(storageKey);
      setKeypair(next);
      setArchivedKeys(listArchivedBurners(storageKey));
    },
    /** Restore a previously archived burner key in this browser. */
    restoreArchived: async (address: string) => {
      const next = await restoreArchivedBurner(address, storageKey);
      setKeypair(next);
      setArchivedKeys(listArchivedBurners(storageKey));
    },
  };
}
