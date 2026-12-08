"use client";
/**
 * Wallet bar: shows either the connected Solana browser wallet (Solflare,
 * Phantom, Backpack, OKX) OR the instant zero-install devnet Burner wallet
 * with working Refresh, Airdrop devSOL, Faucet, Copy, Download, Import,
 * Archive/Restore, and 2-click New Wallet controls.
 */
import { useEffect, useRef, useState } from "react";
import { addressFromSecret, type ArchivedBurner } from "@/lib/kit/burner";
import type { WalletMode } from "@/lib/kit/useWalletSession";
import { shortAddress } from "@/lib/rounds";

export interface WalletBarProps {
  mode?: WalletMode;
  walletName?: string;
  status: "loading" | "funding" | "ready" | "error";
  error: string | null;
  address: string | null;
  sol: number | null;
  usdc: number | null;
  onRefresh?: () => void | Promise<unknown>;
  onAirdropSol?: () => Promise<{ ok: boolean; message: string }>;
  onOpenConnect?: () => void;
  onDripFaucet?: () => void | Promise<unknown>;
  onSwitchToBurner?: () => void;
  onDisconnect?: () => void | Promise<void>;
  onReset: () => void | boolean | Promise<void | boolean>;
  onImportKey?: (secret: string) => Promise<void | boolean> | void | boolean;
  exportKey: () => string | null;
  resetDisabled: boolean;
  restoreDisabled: boolean;
  modeSwitchDisabled?: boolean;
  archivedKeys: ArchivedBurner[];
  onRestoreArchived: (address: string) => void | boolean | Promise<void | boolean>;
  resetError?: string | null;
  unclassifiedTokenCount?: number;
}

function formatArchivedAt(ts: number): string {
  if (!Number.isFinite(ts)) return "unknown date";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "unknown date";
  return `${d.toISOString().slice(0, 19).replace("T", " ")} UTC`;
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
  mode = "burner",
  walletName = "Burner",
  status,
  error,
  address,
  sol,
  usdc,
  onRefresh,
  onAirdropSol,
  onOpenConnect,
  onDripFaucet,
  onSwitchToBurner,
  onDisconnect,
  onReset,
  onImportKey,
  exportKey,
  resetDisabled,
  restoreDisabled,
  modeSwitchDisabled = false,
  archivedKeys,
  onRestoreArchived,
  resetError,
  unclassifiedTokenCount = 0,
}: WalletBarProps) {
  const [confirmReset, setConfirmReset] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importInput, setImportInput] = useState("");
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [airdropping, setAirdropping] = useState(false);
  const [dripping, setDripping] = useState(false);
  const [copiedLabel, setCopiedLabel] = useState<"addr" | "key" | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setConfirmReset(false);
    setImportOpen(false);
    setImportInput("");
    setActionErr(null);
    setCopiedLabel(null);
  }, [address]);

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const markCopied = (which: "addr" | "key") => {
    setCopiedLabel(which);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(
      () => setCopiedLabel((cur) => (cur === which ? null : cur)),
      1_500,
    );
  };

  const handleRefresh = () => {
    if (!onRefresh) return;
    setRefreshing(true);
    setActionErr(null);
    Promise.resolve(onRefresh())
      .then((ok) => {
        if (ok !== false) setActionNotice("Devnet balances synced.");
      })
      .catch(() => {})
      .finally(() => setRefreshing(false));
  };

  const handleAirdropSol = () => {
    if (!onAirdropSol) return;
    setAirdropping(true);
    setActionErr(null);
    setActionNotice(null);
    onAirdropSol()
      .then((res) => {
        if (res.ok) setActionNotice(res.message);
        else setActionErr(res.message);
      })
      .catch((e) => setActionErr(e instanceof Error ? e.message : String(e)))
      .finally(() => setAirdropping(false));
  };

  const needsSol = sol !== null && sol < 0.003;

  if (mode === "external") {
    return (
      <section className="card wallet" aria-label="Connected wallet">
        <div className="wallet-head">
          <div>
            <div className="card-title">
              <span
                className={`live-dot ${status === "error" ? "err" : status === "ready" ? "" : "warn"}`}
                aria-hidden="true"
              />
              {walletName} wallet <span className="badge live">CONNECTED</span>
              <span className="badge net">DEVNET</span>
            </div>
            <div className="wallet-status">
              {status === "funding" && "Requesting devnet mUSDC + SOL from pm-AMM faucet…"}
              {address && (
                <>
                  <a
                    className="mono wallet-addr-link"
                    href={`https://solscan.io/account/${address}?cluster=devnet`}
                    target="_blank"
                    rel="noreferrer noopener"
                    title={`View ${address} on Solscan (devnet)`}
                  >
                    {address}
                  </a>
                  <span className="muted">
                    {sol !== null ? `${sol.toFixed(4)} SOL` : "—"} ·{" "}
                    {usdc !== null ? `${usdc.toFixed(2)} mUSDC` : "—"}
                  </span>
                </>
              )}
              {error && <span className="error-text">{error}</span>}
            </div>
          </div>

          <div className="wallet-actions">
            {onRefresh && address && (
              <button
                type="button"
                className="ghost"
                disabled={refreshing || status === "funding"}
                onClick={handleRefresh}
              >
                {refreshing ? "Checking…" : "Refresh"}
              </button>
            )}
            {onAirdropSol && address && needsSol && (
              <button
                type="button"
                className="ghost"
                disabled={airdropping || status === "funding" || modeSwitchDisabled}
                onClick={handleAirdropSol}
                title="Request 0.05 devnet SOL for transaction fees"
              >
                {airdropping ? "Airdropping…" : "Airdrop devSOL"}
              </button>
            )}
            {onDripFaucet && address && (
              <button
                type="button"
                className="ghost"
                disabled={dripping || status === "funding" || modeSwitchDisabled}
                onClick={() => {
                  setDripping(true);
                  Promise.resolve(onDripFaucet())
                    .catch(() => {})
                    .finally(() => setDripping(false));
                }}
                title="Request devnet mUSDC from pm-AMM faucet"
              >
                {dripping || status === "funding" ? "Dripping…" : "Claim mUSDC"}
              </button>
            )}
            {address && (
              <button
                type="button"
                className="ghost"
                onClick={() =>
                  navigator.clipboard
                    ?.writeText(address)
                    .then(() => markCopied("addr"))
                    .catch(() => {})
                }
                title="Copy connected wallet address"
              >
                {copiedLabel === "addr" ? "Copied ✓" : `Copy ${shortAddress(address)}`}
              </button>
            )}
            {onOpenConnect && (
              <button
                type="button"
                className="ghost"
                disabled={modeSwitchDisabled}
                onClick={onOpenConnect}
              >
                Switch wallet
              </button>
            )}
            {onSwitchToBurner && (
              <button
                type="button"
                className="ghost"
                disabled={modeSwitchDisabled}
                onClick={onSwitchToBurner}
              >
                Use Burner
              </button>
            )}
            {onDisconnect && (
              <button
                type="button"
                className="danger ghost"
                disabled={modeSwitchDisabled}
                onClick={() => void onDisconnect()}
              >
                Disconnect
              </button>
            )}
          </div>
        </div>

        {(actionNotice || actionErr || needsSol || (usdc !== null && usdc < 1)) && (
          <div className="wallet-foot">
            {actionNotice && <p className="wallet-note-pill ok-pill">{actionNotice}</p>}
            {actionErr && actionErr !== error && <p className="error-text">{actionErr}</p>}
            {(needsSol || (usdc !== null && usdc < 1)) && (
              <p className="wallet-note-pill">
                Need devnet tokens for trades — click <strong>Airdrop devSOL</strong> /{" "}
                <strong>Claim mUSDC</strong> or use{" "}
                <a href="https://faucet.solana.com/" target="_blank" rel="noreferrer noopener">
                  faucet.solana.com ↗
                </a>{" "}
                then click Refresh.
              </p>
            )}
          </div>
        )}

        <div className="wallet-meta-row">
          <span className="fine">
            Connected via {walletName} · Switch {walletName} network to Devnet before signing
            transactions.
          </span>
        </div>
      </section>
    );
  }

  return (
    <section className="card wallet" aria-label="Burner wallet">
      <div className="wallet-head">
        <div>
          <div className="card-title">
            <span
              className={`live-dot ${status === "error" ? "err" : status === "ready" ? "" : "warn"}`}
              aria-hidden="true"
            />
            Burner wallet <span className="badge live">LIVE</span>
            <span className="badge net">DEVNET</span>
          </div>
          <div className="wallet-status">
            {status === "loading" && "Creating your devnet wallet…"}
            {status === "funding" && "Funding devnet SOL + mUSDC…"}
            {(status === "ready" || status === "error") && address && (
              <>
                <a
                  className="mono wallet-addr-link"
                  href={`https://solscan.io/account/${address}?cluster=devnet`}
                  target="_blank"
                  rel="noreferrer noopener"
                  title={`View ${address} on Solscan (devnet)`}
                >
                  {address}
                </a>
                <span className="muted">
                  {sol !== null ? `${sol.toFixed(4)} SOL` : "—"} ·{" "}
                  {usdc !== null ? `${usdc.toFixed(2)} mUSDC` : "—"}
                </span>
              </>
            )}
            {status === "error" && <span className="error-text">{error ?? "funding needed"}</span>}
          </div>
        </div>
        <div className="wallet-actions">
          {onOpenConnect && (
            <button
              type="button"
              className="ghost accent-pill"
              disabled={modeSwitchDisabled}
              onClick={onOpenConnect}
              title="Connect Solflare, Phantom, Backpack, or OKX Wallet"
            >
              Connect Wallet
            </button>
          )}
          {onRefresh && address && (
            <button
              type="button"
              className="ghost"
              disabled={refreshing || status === "loading" || status === "funding"}
              onClick={handleRefresh}
              title="Re-read devnet SOL & mUSDC balances or retry funding"
            >
              {refreshing ? "Checking…" : status === "error" ? "Retry funding" : "Refresh"}
            </button>
          )}
          {onAirdropSol && address && needsSol && (
            <button
              type="button"
              className="ghost"
              disabled={airdropping || status === "loading" || status === "funding"}
              onClick={handleAirdropSol}
              title="Request 0.05 devnet SOL gas directly from Solana devnet"
            >
              {airdropping ? "Airdropping…" : "Airdrop devSOL"}
            </button>
          )}
          {address && (
            <button
              type="button"
              className="ghost"
              onClick={() =>
                navigator.clipboard
                  ?.writeText(address)
                  .then(() => {
                    setActionErr(null);
                    setActionNotice(`Copied address ${shortAddress(address)} to clipboard.`);
                    markCopied("addr");
                  })
                  .catch(() => {})
              }
              title="Copy the wallet address"
            >
              {copiedLabel === "addr" ? "Copied ✓" : `Copy ${shortAddress(address)}`}
            </button>
          )}
          <button
            type="button"
            className="ghost"
            onClick={async () => {
              if (!address) return;
              const key = exportKey();
              if (!key || (await addressFromSecret(key)) !== address) {
                setActionErr(
                  "Stored wallet changed in another tab — wait for the displayed address to update, then retry.",
                );
                return;
              }
              setActionErr(null);
              navigator.clipboard
                ?.writeText(key)
                .then(() => {
                  setActionNotice("Secret key copied to clipboard (devnet play money only).");
                  markCopied("key");
                })
                .catch(() => {});
            }}
            title="Copy the burner base58 secret key"
          >
            {copiedLabel === "key" ? "Key copied ✓" : "Copy key"}
          </button>
          {address && (
            <button
              type="button"
              className="ghost"
              onClick={async () => {
                const key = exportKey();
                if (!key || (await addressFromSecret(key)) !== address) {
                  setActionErr(
                    "Stored wallet changed in another tab — wait for the displayed address to update, then retry.",
                  );
                  return;
                }
                if (downloadBurnerBackup(address, key)) {
                  setActionErr(null);
                  setActionNotice(`Saved backup file oddsay-burner-${address.slice(0, 8)}.json.`);
                } else {
                  setActionErr("Could not trigger key file download in this browser.");
                }
              }}
              title="Download a JSON backup of the burner key file"
            >
              Download key
            </button>
          )}
          {onImportKey && (
            <button
              type="button"
              className="ghost"
              disabled={restoreDisabled}
              onClick={() => {
                setActionErr(null);
                setConfirmReset(false);
                setImportOpen((v) => !v);
              }}
              title="Import an existing base58 secret key into this browser"
            >
              {importOpen ? "Close import" : "Import key"}
            </button>
          )}
          <button
            type="button"
            className="ghost"
            disabled={resetDisabled}
            onClick={() => {
              setActionErr(null);
              setImportOpen(false);
              setConfirmReset((v) => !v);
            }}
            title="Archive the current burner key automatically and create a new devnet burner"
          >
            {confirmReset ? "Cancel new" : "New wallet"}
          </button>
        </div>
      </div>

      {confirmReset && address && (
        <div className="wallet-confirm-bar">
          <span className="fine">
            Archive <strong>{shortAddress(address)}</strong> in this browser and generate a fresh
            devnet wallet?
          </span>
          <div className="wallet-confirm-actions">
            <button
              type="button"
              className="ghost accent-pill"
              disabled={resetDisabled}
              onClick={() => {
                setConfirmReset(false);
                setActionErr(null);
                void Promise.resolve(onReset()).then((ok) => {
                  if (ok === false) return;
                  setActionNotice(
                    "Previous key archived — fresh burner created & funding started.",
                  );
                });
              }}
            >
              Confirm &amp; create
            </button>
            <button
              type="button"
              className="ghost"
              onClick={() => {
                const key = exportKey();
                if (key && downloadBurnerBackup(address, key)) {
                  setActionNotice(`Saved backup oddsay-burner-${address.slice(0, 8)}.json.`);
                }
              }}
            >
              Download JSON
            </button>
            <button type="button" className="ghost" onClick={() => setConfirmReset(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {importOpen && onImportKey && (
        <form
          className="wallet-confirm-bar"
          onSubmit={async (e) => {
            e.preventDefault();
            const trimmed = importInput.trim();
            const derived = await addressFromSecret(trimmed);
            if (!derived) {
              setActionErr("Invalid base58 secret key — paste an exported Solana secret key.");
              return;
            }
            setActionErr(null);
            Promise.resolve(onImportKey(trimmed))
              .then((ok) => {
                if (ok === false) return;
                setImportOpen(false);
                setImportInput("");
                setActionNotice(`Imported wallet ${shortAddress(derived)}.`);
              })
              .catch((err) => setActionErr(err instanceof Error ? err.message : String(err)));
          }}
        >
          <input
            type="password"
            className="wallet-import-input"
            aria-label="Paste base58 burner secret key"
            placeholder="Paste exported base58 devnet secret key…"
            value={importInput}
            onChange={(e) => setImportInput(e.target.value)}
          />
          <div className="wallet-confirm-actions">
            <button type="submit" className="ghost accent-pill" disabled={restoreDisabled}>
              Import wallet
            </button>
            <button
              type="button"
              className="ghost"
              onClick={() => {
                setImportOpen(false);
                setImportInput("");
                setActionErr(null);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {(actionNotice ||
        actionErr ||
        resetError ||
        unclassifiedTokenCount > 0 ||
        (status === "error" && address) ||
        (status === "ready" && needsSol)) && (
        <div className="wallet-foot">
          {actionNotice && <p className="wallet-note-pill ok-pill">{actionNotice}</p>}
          {actionErr && actionErr !== error && <p className="error-text">{actionErr}</p>}
          {resetError && <p className="error-text">{resetError}</p>}
          {unclassifiedTokenCount > 0 && (
            <p className="wallet-note-pill">
              Wallet holds {unclassifiedTokenCount} unclassified SPL token account(s) — archived
              automatically if you replace the wallet.
            </p>
          )}
          {(status === "error" || needsSol) && address && (
            <p className="wallet-note-pill">
              Devnet trades need SOL gas — click <strong>Airdrop devSOL</strong> or drip at{" "}
              <a href="https://faucet.solana.com/" target="_blank" rel="noreferrer noopener">
                faucet.solana.com ↗
              </a>{" "}
              for <code>{shortAddress(address)}</code>, then click{" "}
              <strong>{status === "error" ? "Retry funding" : "Refresh"}</strong>.
            </p>
          )}
        </div>
      )}
      <div className="wallet-meta-row">
        <span className="fine">
          Instant devnet burner (localStorage) · Every old key auto-archives on replacement · Or
          click Connect Wallet to use Solflare / Phantom.
        </span>
      </div>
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
                  {shortAddress(entry.address)} · archived {formatArchivedAt(entry.archivedAt)}
                </span>
                <span style={{ display: "inline-flex", gap: 6 }}>
                  <button
                    type="button"
                    className="ghost"
                    disabled={restoreDisabled}
                    onClick={() => void onRestoreArchived(entry.address)}
                  >
                    Restore
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => {
                      if (downloadBurnerBackup(entry.address, entry.secretKey)) {
                        setActionNotice(
                          `Saved backup oddsay-burner-${entry.address.slice(0, 8)}.json.`,
                        );
                      }
                    }}
                  >
                    Download JSON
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
