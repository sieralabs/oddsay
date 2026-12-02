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
import { Connection, Keypair } from "@solana/web3.js";
import type { PmAmmClient } from "@pm-amm/sdk";
import {
  DEVNET,
  type Balances,
  burnerMatchesStorage,
  createBurnerClient,
  ensureFunded,
  exportBurner,
  getBalances,
  importBurner,
  loadOrCreateBurner,
  replaceBurner,
} from "./burner";

export type BurnerStatus = "loading" | "funding" | "ready" | "error";

export function useBurnerWallet(opts: { storageKey?: string; rpc?: string } = {}) {
  const { storageKey, rpc = DEVNET.rpc } = opts;
  const connection = useMemo(() => new Connection(rpc, "confirmed"), [rpc]);
  const [keypair, setKeypair] = useState<Keypair | null>(null);
  const [balances, setBalances] = useState<Balances | null>(null);
  const [status, setStatus] = useState<BurnerStatus>("loading");
  const [error, setError] = useState<string | null>(null);
  const keypairRef = useRef<Keypair | null>(null);
  const refreshSeq = useRef(0);

  useEffect(() => {
    keypairRef.current = keypair;
    refreshSeq.current += 1;
  }, [keypair]);

  // localStorage only exists in the browser: create/load after mount (SSR-safe).
  useEffect(() => setKeypair(loadOrCreateBurner(storageKey)), [storageKey]);

  // Another tab replacing the burner must replace this tab's signer too.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === storageKey) setKeypair(loadOrCreateBurner(storageKey));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [storageKey]);

  const client: PmAmmClient | null = useMemo(
    () =>
      keypair
        ? createBurnerClient(connection, keypair, () => burnerMatchesStorage(keypair, storageKey))
        : null,
    [connection, keypair, storageKey],
  );

  // Fund on first load (and whenever the wallet changes), if it is low.
  useEffect(() => {
    if (!keypair) return;
    let cancelled = false;
    setStatus("funding");
    setBalances(null);
    ensureFunded(connection, keypair.publicKey)
      .then(({ balances, fund }) => {
        if (cancelled) return;
        setBalances(balances);
        const empty = balances.sol === 0 || balances.usdc === 0;
        if (fund && !fund.funded && empty) {
          setError(fund.reason);
          setStatus("error");
        } else {
          setError(null);
          setStatus("ready");
        }
      })
      .catch((e) => {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : String(e));
        setStatus("error");
      });
    return () => {
      cancelled = true;
    };
  }, [connection, keypair]);

  /** Re-read balances (call after a trade). */
  const refresh = useCallback(async () => {
    if (!keypair) return false;
    const wallet = keypair;
    const seq = ++refreshSeq.current;
    const next = await getBalances(connection, wallet.publicKey);
    if (seq !== refreshSeq.current || keypairRef.current !== wallet) return false;
    setBalances(next);
    return true;
  }, [connection, keypair]);

  // Keypair.publicKey is a getter that returns a NEW PublicKey on every access:
  // returning it raw would re-run every effect that depends on it on every
  // render (an endless RPC loop). Memoize it on the keypair.
  const publicKey = useMemo(() => keypair?.publicKey ?? null, [keypair]);

  return {
    publicKey,
    client,
    connection,
    balances,
    status,
    error,
    refresh,
    /** Base58 secret, e.g. for a "copy my wallet" button. */
    exportKey: () => exportBurner(storageKey),
    /** Switch to an exported wallet (e.g. the same user on another device). */
    importKey: (secret: string) => setKeypair(importBurner(secret, storageKey)),
    /** Drop this wallet and start over with a new, freshly funded one. */
    reset: () => setKeypair(replaceBurner(storageKey)),
  };
}
