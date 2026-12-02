"use client";
/**
 * Claim panel: resolved rounds where this wallet holds winning tickets.
 * A winning token claims 1.000000 mUSDC; claims carry no protocol fee.
 */
import { roundWindowLabel } from "@/lib/rounds";
import { solscanTx } from "@/lib/receipt";
import type { ClaimablePosition, TxReceipt } from "@/lib/views";

export interface ClaimPanelProps {
  positions: ClaimablePosition[];
  /** idle = wallet/devnet read pending, scanning = read in flight, ok = done */
  scanState: "idle" | "scanning" | "ok";
  busyPda: string | null;
  disabled?: boolean;
  error: string | null;
  receipts: TxReceipt[];
  onClaim: (p: ClaimablePosition) => void;
}

export default function ClaimPanel({
  positions,
  scanState,
  busyPda,
  disabled = false,
  error,
  receipts,
  onClaim,
}: ClaimPanelProps) {
  const claimReceipts = receipts.filter((r) => r.kind === "claim");
  return (
    <section className="card" aria-label="Claim winnings">
      <div className="card-title">
        Claim winnings <span className="badge live">LIVE</span>
      </div>
      {positions.length === 0 ? (
        <div className="notice">
          {scanState !== "ok"
            ? "Checking devnet for your winning positions…"
            : "No winning tickets in the rounds this page tracks yet. Buy UP or DOWN in a live round; when it resolves your way, the claim appears here (1 mUSDC per winning token, no protocol fee)."}
        </div>
      ) : (
        <ul className="claim-list">
          {positions.map((p) => (
            <li key={p.pda} className="claim-row">
              <div>
                <div className="value">
                  {p.tickets.toFixed(6)} {p.side} won
                  {p.oddsayRound ? "" : " (direct-link market)"}
                </div>
                <div className="muted">
                  {roundWindowLabel(p.startTs, p.endTs)} · expected payout{" "}
                  {p.payoutMusdc.toFixed(2)} mUSDC
                </div>
              </div>
              <button
                type="button"
                className="primary"
                disabled={busyPda !== null || disabled}
                onClick={() => onClaim(p)}
              >
                {busyPda === p.pda ? "Claiming…" : "Claim"}
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && <div className="error-text">{error}</div>}
      {claimReceipts.map((r) => (
        <a
          key={r.signature}
          className="solscan"
          href={solscanTx(r.signature)}
          target="_blank"
          rel="noreferrer noopener"
        >
          Claim tx on Solscan (devnet) ↗
        </a>
      ))}
    </section>
  );
}
