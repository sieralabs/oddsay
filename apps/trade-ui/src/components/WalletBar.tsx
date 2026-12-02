"use client";
/**
 * Wallet bar: the burner wallet's address and devnet balances, with status.
 * LIVE badge — this is the visitor's real devnet wallet, funded by the
 * pm-AMM faucet (1,000 mUSDC + 0.02 SOL per claim, once per wallet per hour).
 */
import { useEffect, useState } from "react";
import { shortAddress } from "@/lib/rounds";

export interface WalletBarProps {
  status: "loading" | "funding" | "ready" | "error";
  error: string | null;
  address: string | null;
  sol: number | null;
  usdc: number | null;
  onReset: () => void;
  exportKey: () => string | null;
  resetDisabled: boolean;
}

export default function WalletBar({
  status,
  error,
  address,
  sol,
  usdc,
  onReset,
  exportKey,
  resetDisabled,
}: WalletBarProps) {
  const [confirmReset, setConfirmReset] = useState(false);
  const [copiedKeyFor, setCopiedKeyFor] = useState<string | null>(null);

  useEffect(() => {
    setConfirmReset(false);
    setCopiedKeyFor(null);
  }, [address]);
  return (
    <section className="card wallet" aria-label="Burner wallet">
      <div className="wallet-head">
        <div>
          <div className="card-title">
            Burner wallet <span className="badge live">LIVE</span>
            <span className="badge net">DEVNET</span>
          </div>
          <div className="wallet-status">
            {status === "loading" && "Creating your devnet wallet…"}
            {status === "funding" && "Funding from the pm-AMM faucet (1,000 mUSDC + 0.02 SOL)…"}
            {(status === "ready" || status === "error") && address && (
              <>
                <span className="mono">{address}</span>
                <span className="muted">
                  {sol !== null ? `${sol.toFixed(4)} SOL` : "—"} ·{" "}
                  {usdc !== null ? `${usdc.toFixed(2)} mUSDC` : "—"}
                </span>
              </>
            )}
            {status === "error" && <span className="error-text">{error ?? "funding failed"}</span>}
          </div>
        </div>
        <div className="wallet-actions">
          {(status === "ready" || status === "error") && address && (
            <button
              type="button"
              className="ghost"
              onClick={() => navigator.clipboard?.writeText(address).catch(() => {})}
              title="Copy the wallet address"
            >
              Copy {shortAddress(address)}
            </button>
          )}
          <button
            type="button"
            className="ghost"
            onClick={() => {
              const key = exportKey();
              if (key) {
                navigator.clipboard
                  ?.writeText(key)
                  .then(() => setCopiedKeyFor(address))
                  .catch(() => setCopiedKeyFor(null));
              }
            }}
            title="Copy the burner secret key for recovery"
          >
            Copy key
          </button>
          {confirmReset ? (
            <button
              type="button"
              className="danger ghost"
              disabled={resetDisabled || copiedKeyFor !== address}
              onClick={() => {
                setConfirmReset(false);
                onReset();
              }}
            >
              Confirm new wallet
            </button>
          ) : (
            <button
              type="button"
              className="ghost"
              disabled={resetDisabled}
              onClick={() => setConfirmReset(true)}
            >
              New wallet
            </button>
          )}
        </div>
      </div>
      <p className="fine">
        No wallet install needed: the key lives in this browser (localStorage), devnet play money
        only. Copy the key before replacing the wallet if you need access to its positions. Anyone
        with the key spends it — never reuse a burner on mainnet.
      </p>
      {status === "error" && address && (
        <p className="pending">
          Keep this wallet address and use Copy before replacing it. If funding partially failed,
          send devnet SOL from faucet.solana.com to this address and reload to retry.
        </p>
      )}
      {status === "ready" && sol !== null && sol < 0.001 && (
        <p className="pending">
          The faucet sent no devnet SOL this time (its SOL reserve can run dry) — a trade needs
          devnet SOL for fees and token accounts. Reload later to retry, or get devnet SOL from
          faucet.solana.com for this address.
        </p>
      )}
    </section>
  );
}
