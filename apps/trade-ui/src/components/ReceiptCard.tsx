"use client";
/**
 * Receipt card: what a confirmed swap or claim actually did, computed from
 * wallet and token deltas (not from the quote's promise), with a Solscan
 * devnet link for every transaction.
 */
import { formatMusdc } from "@/lib/rounds";
import { solscanTx } from "@/lib/receipt";
import type { TxReceipt } from "@/lib/views";

export default function ReceiptCard({ receipt }: { receipt: TxReceipt }) {
  const isSwap = receipt.kind === "swap";
  return (
    <section className="card receipt" aria-label="Transaction receipt">
      <div className="card-title-row">
        <div className="card-title">
          {isSwap ? "Buy receipt" : "Claim receipt"} <span className="badge live">LIVE</span>
          {receipt.pair && <span className="badge net">{receipt.pair}</span>}
          <span className="badge ok">CONFIRMED</span>
        </div>
        <a
          className="solscan"
          href={solscanTx(receipt.signature)}
          target="_blank"
          rel="noreferrer noopener"
        >
          View transaction on Solscan (devnet) ↗
        </a>
      </div>
      <div className={isSwap ? "grid receipt-grid-5" : "grid trio"}>
        {isSwap ? (
          <>
            <div className="stat-tile">
              <div className="label">Expected tokens ({receipt.side})</div>
              <div className="value">{formatMusdc(receipt.expectedTokensMicro ?? 0)}</div>
            </div>
            <div className="stat-tile">
              <div className="label">Minimum accepted</div>
              <div className="value">{formatMusdc(receipt.minTokensMicro ?? 0)}</div>
            </div>
            <div className="stat-tile">
              <div className="label">Tokens received</div>
              <div className="value">
                {receipt.actualTokens.toFixed(6)}
                {receipt.matchesExpectation === false && (
                  <span className="pending receipt-diff">differs from expectation</span>
                )}
              </div>
            </div>
            <div className="stat-tile">
              <div className="label">Total debit</div>
              <div className="value">{formatMusdc(receipt.debitMicro ?? 0n)} mUSDC</div>
            </div>
            <div className="stat-tile">
              <div className="label">Fee (2% USDC leg)</div>
              <div className="value">{formatMusdc(receipt.feeMicro ?? 0)}</div>
            </div>
          </>
        ) : (
          <>
            <div className="stat-tile">
              <div className="label">Tickets claimed</div>
              <div className="value">{receipt.actualTokens.toFixed(6)}</div>
            </div>
            <div className="stat-tile">
              <div className="label">Expected payout</div>
              <div className="value">{(receipt.payoutMusdc ?? 0).toFixed(2)} mUSDC</div>
            </div>
            <div className="stat-tile">
              <div className="label">mUSDC received</div>
              <div className="value">{formatMusdc(receipt.receivedMicro ?? 0n)}</div>
            </div>
          </>
        )}
      </div>
      <p className="fine">
        Receipt computed from your wallet's before/after balances and the confirmed transaction
        {receipt.at ? ` (${new Date(receipt.at).toISOString().slice(11, 19)} UTC)` : ""}.
      </p>
    </section>
  );
}
