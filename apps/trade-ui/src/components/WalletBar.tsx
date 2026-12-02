"use client";
/**
 * Wallet bar: the burner wallet's address and devnet balances, with status.
 * LIVE badge — this is the visitor's real devnet wallet, funded by the
 * pm-AMM faucet (1,000 mUSDC + 0.02 SOL per claim, once per wallet per hour).
 */
import { useEffect, useState } from "react";
import type { ArchivedBurner } from "@/lib/kit/burner";
import { shortAddress } from "@/lib/rounds";

export interface WalletBarProps {
  status: "loading" | "funding" | "ready" | "error";
  error: string | null;
  address: string | null;
  sol: number | null;
  usdc: number | null;
  onReset: () => void | Promise<void>;
  exportKey: () => string | null;
  resetDisabled: boolean;
  archivedKeys: ArchivedBurner[];
  onRestoreArchived: (address: string) => void | Promise<void>;
  resetError?: string | null;
}

function downloadBurnerBackup(address: string, secretKey: string): boolean {
  try {
    const payload = JSON.stringify(
      {
        address,
        secretKey,
        network: "solana-devnet",
        exportedAt: new Date().toISOString(),
      },
      null,
      2,
    );
    const blob = new Blob([payload], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `oddsay-burner-${address.slice(0, 8)}.json`;
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
    return true;
  } catch {
    return false;
  }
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
  archivedKeys,
  onRestoreArchived,
  resetError,
}: WalletBarProps) {
  const [confirmReset, setConfirmReset] = useState(false);
  const [downloadedKeyFor, setDownloadedKeyFor] = useState<string | null>(null);

  useEffect(() => {
    setConfirmReset(false);
    setDownloadedKeyFor(null);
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
                navigator.clipboard?.writeText(key).catch(() => {});
              }
            }}
            title="Copy the burner secret key"
          >
            Copy key
          </button>
          {address && (
            <button
              type="button"
              className="ghost"
              onClick={() => {
                const key = exportKey();
                if (key && downloadBurnerBackup(address, key)) {
                  setDownloadedKeyFor(address);
                } else {
                  setDownloadedKeyFor(null);
                }
              }}
              title="Download a JSON backup of the burner key file before replacing"
            >
              Download key
            </button>
          )}
          {confirmReset ? (
            <button
              type="button"
              className="danger ghost"
              disabled={resetDisabled || !address || downloadedKeyFor !== address}
              onClick={() => {
                setConfirmReset(false);
                void onReset();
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
        only. Download the key file before replacing the wallet if you need access to its positions.
        Anyone with the key spends it — never reuse a burner on mainnet.
      </p>
      {confirmReset && address && downloadedKeyFor !== address && (
        <p className="pending">
          Download the key file first to enable wallet replacement. The current key is also archived
          in this browser before switching.
        </p>
      )}
      {resetError && <p className="error-text">{resetError}</p>}
      {status === "error" && address && (
        <p className="pending">
          Keep this wallet address and download or copy its key before replacing it. If funding
          partially failed, send devnet SOL from faucet.solana.com to this address and reload to
          retry.
        </p>
      )}
      {status === "ready" && sol !== null && sol < 0.001 && (
        <p className="pending">
          The faucet sent no devnet SOL this time (its SOL reserve can run dry) — a trade needs
          devnet SOL for fees and token accounts. Reload later to retry, or get devnet SOL from
          faucet.solana.com for this address.
        </p>
      )}
      {archivedKeys.length > 0 && (
        <details className="fine" style={{ marginTop: 8 }}>
          <summary>Archived burner keys in this browser ({archivedKeys.length})</summary>
          <div style={{ display: "grid", gap: 6, marginTop: 8 }}>
            {archivedKeys.map((entry) => (
              <div
                key={entry.address}
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  gap: 8,
                  justifyContent: "space-between",
                }}
              >
                <span className="mono">
                  {shortAddress(entry.address)} · archived{" "}
                  {new Date(entry.archivedAt).toISOString().slice(0, 19).replace("T", " ")} UTC
                </span>
                <span style={{ display: "inline-flex", gap: 6 }}>
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => downloadBurnerBackup(entry.address, entry.secretKey)}
                  >
                    Download
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    disabled={resetDisabled}
                    onClick={() => void onRestoreArchived(entry.address)}
                  >
                    Restore
                  </button>
                </span>
              </div>
            ))}
          </div>
        </details>
      )}
    </section>
  );
}
