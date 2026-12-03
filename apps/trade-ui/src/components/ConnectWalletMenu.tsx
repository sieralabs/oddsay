"use client";
/**
 * Topbar Connect Wallet pill + multi-wallet Solana picker popover.
 * Inspired by clean dApp wallet pickers (Adexto / PlayHunch): shows installed
 * Solana extensions (Solflare, Phantom, Backpack, OKX), preserves zero-friction
 * Instant Devnet Burner mode, and shows deterministic duotone avatars when
 * a browser wallet is connected.
 */
import { useEffect, useRef, useState } from "react";
import { shortAddress } from "@/lib/rounds";
import {
  walletAvatarGradient,
  type DiscoveredSolanaWallet,
  type SolanaWalletId,
} from "@/lib/kit/solana-wallets";
import type { WalletMode } from "@/lib/kit/useWalletSession";

export interface ConnectWalletMenuProps {
  mode: WalletMode;
  walletName: string;
  address: string | null;
  burnerAddress: string | null;
  burnerUsdc: number | null;
  sol: number | null;
  usdc: number | null;
  wallets: DiscoveredSolanaWallet[];
  connectingId: SolanaWalletId | null;
  error: string | null;
  open: boolean;
  disabled?: boolean;
  onOpenChange: (open: boolean) => void;
  onBeforeOpen?: () => void;
  onConnect: (id: SolanaWalletId) => Promise<boolean> | void;
  walletConnectAvailable?: boolean;
  onDisconnect: () => Promise<void> | void;
  onSwitchToBurner: () => void;
  onRefresh: () => Promise<boolean> | void;
  onDripFaucet: () => Promise<boolean> | void;
}

const INSTALL_WALLETS = [
  { name: "Solflare", url: "https://solflare.com/download", color: "#fc7227" },
  { name: "Phantom", url: "https://phantom.app/download", color: "#ab9ff2" },
  { name: "Backpack", url: "https://backpack.app/download", color: "#e33e3f" },
];

export default function ConnectWalletMenu({
  mode,
  walletName,
  address,
  burnerAddress,
  burnerUsdc,
  sol,
  usdc,
  wallets,
  connectingId,
  error,
  open,
  disabled = false,
  onOpenChange,
  onBeforeOpen,
  onConnect,
  walletConnectAvailable = false,
  onDisconnect,
  onSwitchToBurner,
  onRefresh,
  onDripFaucet,
}: ConnectWalletMenuProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);
  const [faucetBusy, setFaucetBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) onOpenChange(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onOpenChange(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, onOpenChange]);

  const copyAddr = () => {
    if (!address) return;
    navigator.clipboard
      ?.writeText(address)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => {});
  };

  return (
    <div className="cw-wrap" ref={wrapRef}>
      {mode === "external" && address ? (
        <button
          type="button"
          className="cw-trigger connected"
          aria-expanded={open}
          onClick={() => {
            if (!open) onBeforeOpen?.();
            onOpenChange(!open);
          }}
        >
          <span
            className="cw-avatar"
            style={{ background: walletAvatarGradient(address) }}
            aria-hidden="true"
          />
          <span className="cw-label">{walletName}</span>
          <span className="mono cw-addr">{shortAddress(address)}</span>
          <span className="cw-caret" aria-hidden="true">
            ▾
          </span>
        </button>
      ) : (
        <button
          type="button"
          className="cw-trigger"
          aria-expanded={open}
          onClick={() => {
            if (!open) onBeforeOpen?.();
            onOpenChange(!open);
          }}
        >
          <span className="live-dot" aria-hidden="true" />
          <span>Connect Wallet</span>
        </button>
      )}

      {open && (
        <div className="cw-popover" role="dialog" aria-label="Solana wallet selector">
          <div className="cw-pop-head">
            <span>{mode === "external" ? `${walletName} connected` : "Connect Solana wallet"}</span>
            <span className="badge net">DEVNET</span>
          </div>

          {mode === "external" && address && (
            <div className="cw-active-box">
              <div className="cw-active-top">
                <span
                  className="cw-avatar lg"
                  style={{ background: walletAvatarGradient(address) }}
                  aria-hidden="true"
                />
                <div className="cw-active-info">
                  <span className="mono cw-active-addr">{shortAddress(address)}</span>
                  <span className="cw-active-bal">
                    {sol !== null ? `${sol.toFixed(4)} SOL` : "—"} ·{" "}
                    {usdc !== null ? `${usdc.toFixed(2)} mUSDC` : "—"}
                  </span>
                </div>
              </div>
              <div className="cw-active-actions">
                <button type="button" className="ghost" onClick={copyAddr}>
                  {copied ? "Copied" : "Copy"}
                </button>
                <button type="button" className="ghost" onClick={() => void onRefresh()}>
                  Refresh
                </button>
                <button
                  type="button"
                  className="ghost"
                  disabled={faucetBusy || disabled}
                  onClick={() => {
                    setFaucetBusy(true);
                    Promise.resolve(onDripFaucet()).finally(() => setFaucetBusy(false));
                  }}
                >
                  {faucetBusy ? "Dripping…" : "Claim mUSDC"}
                </button>
                <button
                  type="button"
                  className="danger ghost"
                  disabled={disabled}
                  onClick={() => void onDisconnect()}
                >
                  Disconnect
                </button>
              </div>
            </div>
          )}

          <div className="cw-section-label">
            {wallets.length > 0 ? "Detected browser wallets" : "No browser wallet detected"}
          </div>

          {walletConnectAvailable ? (
            <button
              type="button"
              className="cw-wallet-item"
              disabled={disabled || connectingId !== null}
              onClick={() => void onConnect("walletconnect")}
              aria-label="Connect with WalletConnect QR or mobile wallet"
            >
              <span className="cw-wallet-left">
                <span
                  className="cw-wallet-dot"
                  style={{ backgroundColor: "#3b99fc" }}
                  aria-hidden="true"
                />
                <span>WalletConnect · QR / Mobile</span>
              </span>
              <span className="cw-wallet-tag">
                {connectingId === "walletconnect" ? "Connecting…" : "Connect"}
              </span>
            </button>
          ) : null}

          {wallets.length > 0 ? (
            <div className="cw-wallet-list">
              {wallets.map((w) => {
                const isActive = mode === "external" && walletName === w.name;
                return (
                  <button
                    key={w.id}
                    type="button"
                    className={`cw-wallet-item ${isActive ? "active" : ""}`}
                    disabled={disabled || connectingId !== null}
                    onClick={() => void onConnect(w.id)}
                  >
                    <span className="cw-wallet-left">
                      <span
                        className="cw-wallet-dot"
                        style={{ backgroundColor: w.accent }}
                        aria-hidden="true"
                      />
                      <span>{w.name}</span>
                    </span>
                    <span className="cw-wallet-tag">
                      {connectingId === w.id ? "Connecting…" : isActive ? "Active" : "Connect"}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="cw-install-box">
              <p className="cw-install-note">
                Install Solflare, Phantom, or Backpack to sign with your own wallet on devnet — or
                trade right now with the Instant Burner below.
              </p>
              <div className="cw-install-links">
                {INSTALL_WALLETS.map((w) => (
                  <a key={w.name} href={w.url} target="_blank" rel="noreferrer noopener">
                    {w.name} ↗
                  </a>
                ))}
              </div>
            </div>
          )}

          <div className="cw-divider" />

          <button
            type="button"
            className={`cw-wallet-item ${mode === "burner" ? "active" : ""}`}
            disabled={disabled || mode === "burner"}
            onClick={onSwitchToBurner}
          >
            <span className="cw-wallet-left">
              <span className="cw-wallet-dot burner" aria-hidden="true" />
              <span>
                Instant Devnet Burner
                {burnerAddress && (
                  <span className="cw-sub">
                    {shortAddress(burnerAddress)}
                    {burnerUsdc !== null ? ` · ${burnerUsdc.toFixed(0)} mUSDC` : ""}
                  </span>
                )}
              </span>
            </span>
            <span className="cw-wallet-tag">{mode === "burner" ? "Active" : "Use Burner"}</span>
          </button>

          {error && <div className="error-text cw-err">{error}</div>}
        </div>
      )}
    </div>
  );
}
