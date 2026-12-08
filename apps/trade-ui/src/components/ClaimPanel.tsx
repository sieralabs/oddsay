"use client";
/**
 * Claim & active positions panel: shows claimable winning tickets from resolved
 * rounds (1.000000 mUSDC, 0% fee) AND active open tickets held in live rounds.
 */
import { roundWindowLabel } from "@/lib/rounds";
import { solscanTx } from "@/lib/receipt";
import type { ClaimablePosition, HeldPosition, TxReceipt } from "@/lib/views";
import type { SupportedPair } from "@/lib/pairs";

export interface ClaimPanelProps {
  positions: ClaimablePosition[];
  heldPositions?: HeldPosition[];
  selectedPair: SupportedPair;
  spotPrice?: number | null;
  /** False for stale/off-hours snapshots; suppresses directional ITM labels. */
  spotIsLive?: boolean;
  strikeByMarket?: Record<string, number>;
  /** idle = wallet/devnet read pending, scanning = read in flight, ok = done */
  scanState: "idle" | "scanning" | "ok";
  busyPda: string | null;
  disabled?: boolean;
  error: string | null;
  notice?: string | null;
  receipts: TxReceipt[];
  onClaim: (p: ClaimablePosition) => void;
}

function pairPositionLabel(pair: SupportedPair | null): string {
  return pair ?? "custom market";
}

export default function ClaimPanel({
  positions,
  heldPositions = [],
  selectedPair,
  spotPrice = null,
  spotIsLive = true,
  strikeByMarket = {},
  scanState,
  busyPda,
  disabled = false,
  error,
  notice,
  receipts,
  onClaim,
}: ClaimPanelProps) {
  const claimReceipts = receipts.filter((r) => r.kind === "claim");
  const hasAnything = positions.length > 0 || heldPositions.length > 0;
  return (
    <section className="card" aria-label="Claim winnings">
      <div className="card-title">
        Positions &amp; Claim winnings{" "}
        <span className={`badge ${spotIsLive ? "live" : "net"}`}>
          {spotIsLive ? "LIVE" : "STANDBY"}
        </span>{" "}
        <span className="badge net">{selectedPair}</span>
      </div>
      {!hasAnything ? (
        <div className="claim-standby">
          <div className="claim-empty">
            {scanState !== "ok"
              ? "Checking devnet for your positions…"
              : `No open or claimable ${selectedPair} tickets yet — buy UP or DOWN in the live round above.`}
          </div>
          <div className="grid trio claim-rules">
            <div className="stat-tile">
              <div className="label">Win payout</div>
              <div className="value">1.00 mUSDC</div>
            </div>
            <div className="stat-tile">
              <div className="label">Claim fee</div>
              <div className="value">0.00%</div>
            </div>
            <div className="stat-tile">
              <div className="label">Tie rule</div>
              <div className="value">&ge; Open &rarr; UP</div>
            </div>
          </div>
        </div>
      ) : (
        <div className="positions-stack">
          {positions.length > 0 && (
            <ul className="claim-list">
              {positions.map((p) => (
                <li key={p.pda} className="claim-row">
                  <div>
                    <div className="value">
                      {p.tickets.toFixed(6)} {p.side} {pairPositionLabel(p.pair)} won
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

          {heldPositions.length > 0 && (
            <ul className="held-list" aria-label="Active open tickets">
              {heldPositions.map((h) => {
                const roundStrike = strikeByMarket[h.pda];
                const itm =
                  spotIsLive &&
                  spotPrice !== null &&
                  roundStrike !== undefined &&
                  Number.isFinite(roundStrike)
                    ? h.side === "UP"
                      ? spotPrice >= roundStrike
                      : spotPrice < roundStrike
                    : null;
                return (
                  <li key={`${h.pda}-${h.side}`} className="claim-row held-row">
                    <div>
                      <div className="value">
                        {h.tickets.toFixed(6)} {h.side} {pairPositionLabel(h.pair)} held (live)
                        {itm !== null && (
                          <span className={`itm-badge ${itm ? "itm" : "otm"}`}>
                            {itm ? "IN THE MONEY" : "OUT OF THE MONEY"}
                          </span>
                        )}
                        {itm === null &&
                          spotPrice !== null &&
                          !spotIsLive &&
                          roundStrike !== undefined && (
                            <span className="badge sim" role="status" aria-live="polite">
                              ORACLE STALE
                            </span>
                          )}
                      </div>
                      <div className="muted">
                        {roundWindowLabel(h.startTs, h.endTs)} · max payout{" "}
                        {h.maxPayoutMusdc.toFixed(2)} mUSDC if {h.side} wins · awaiting round close
                      </div>
                    </div>
                    <span className="badge sim">AWAITING CLOSE</span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
      {notice && <div className="notice-inline ok">{notice}</div>}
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
