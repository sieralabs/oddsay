"use client";
/**
 * LIVE round panel: the current 15-minute round (strike = Pyth open, countdown
 * to T+900), the exact fee-aware quote for both sides, and one-tap Buy
 * UP / Buy DOWN with a minimum-output guard.
 */
import { useMemo } from "react";
import type { MarketAccount } from "@pm-amm/sdk";
import { minOutput } from "@/lib/kit/pm-amm-helpers";
import { quoteBothSides } from "@/lib/quote";
import { formatCountdown, formatMusdc, roundWindowLabel } from "@/lib/rounds";
import { DEFAULT_SLIPPAGE_BPS, MICROS } from "@/lib/config";
import type { RoundView } from "@/lib/views";

export interface LiveRoundProps {
  round: RoundView | null;
  /** Deterministic window of the current round, shown even before the market exists. */
  roundWindow: { T: number; endTs: number };
  nowSecs: number;
  /** Pyth open price (strike) for the round, from the operator records, if published. */
  strike: string | null;
  amountStr: string;
  onAmountChange: (v: string) => void;
  /** Exact token guard set by Perp Shield; null = default 1% slippage bound. */
  minTokensGuard: { side: "UP" | "DOWN"; minTokens: number } | null;
  busy: "UP" | "DOWN" | null;
  onBuy: (side: "UP" | "DOWN") => void;
  disabled: boolean;
  error: string | null;
  updatedAt: number | null;
}

export default function LiveRound({
  round,
  roundWindow,
  nowSecs,
  strike,
  amountStr,
  onAmountChange,
  minTokensGuard,
  busy,
  onBuy,
  disabled,
  error,
  updatedAt,
}: LiveRoundProps) {
  const amountMicro = Math.round((Number(amountStr) || 0) * Number(MICROS));
  const quotes = useMemo(() => {
    if (!round || !Number.isFinite(amountMicro) || amountMicro <= 0) return null;
    try {
      return quoteBothSides(round.account, amountMicro);
    } catch {
      return null;
    }
  }, [round, amountMicro]);

  const secondsLeft = (round ? round.endTs : roundWindow.endTs) - nowSecs;
  const expired = secondsLeft <= 0;

  return (
    <section className="card" aria-label="Live round">
      <div className="card-title">
        Current round <span className="badge live">LIVE</span>
      </div>
      <div className="grid trio">
        <div>
          <div className="label">Window</div>
          <div className="value">
            {round
              ? roundWindowLabel(round.startTs, round.endTs)
              : roundWindowLabel(roundWindow.T, roundWindow.endTs)}
          </div>
        </div>
        <div>
          <div className="label">Strike (Pyth open)</div>
          <div className="value">
            {strike ? `$${strike}` : <span className="pending">awaiting open evidence</span>}
          </div>
        </div>
        <div>
          <div className="label">Closes in</div>
          <div className="value big">{formatCountdown(secondsLeft)}</div>
        </div>
      </div>

      {!round ? (
        <div className="notice">
          {expired
            ? "This window has closed. The next round opens at the next 15-minute UTC boundary."
            : "The round market is not on chain yet — the keeper creates each round at the UTC boundary. The window and countdown are fixed by the clock, and quotes appear as soon as the market exists."}
        </div>
      ) : (
        <>
          <div className="grid duo">
            <div>
              <div className="label">Market probability of UP</div>
              <div className="value">{(round.state.price * 100).toFixed(2)}%</div>
            </div>
            <div>
              <div className="label">Rule</div>
              <div className="value small">
                {round.oddsayRound ? "UP if close ≥ open · tie → UP" : "unverified custom market"}
              </div>
            </div>
          </div>

          <div className="amount-row">
            <label htmlFor="amount" className="label">
              Amount (mUSDC, exact input)
            </label>
            <input
              id="amount"
              inputMode="decimal"
              value={amountStr}
              onChange={(e) => onAmountChange(e.target.value.replace(/[^0-9.]/g, ""))}
              placeholder="5"
            />
          </div>

          {quotes ? (
            <div className="quote-table" role="table" aria-label="Exact quotes, 2% fee included">
              <div className="quote-row" role="row">
                <span role="rowheader" />
                <span role="columnheader">UP</span>
                <span role="columnheader">DOWN</span>
              </div>
              <div className="quote-row" role="row">
                <span className="label" role="rowheader">
                  Expected tokens
                </span>
                <span role="cell">{formatMusdc(quotes.up.out)}</span>
                <span role="cell">{formatMusdc(quotes.down.out)}</span>
              </div>
              <div className="quote-row" role="row">
                <span className="label" role="rowheader">
                  Minimum accepted
                </span>
                <span role="cell">
                  {formatMusdc(
                    minTokensGuard?.side === "UP"
                      ? Math.floor(minTokensGuard.minTokens * Number(MICROS))
                      : minOutput(quotes.up, DEFAULT_SLIPPAGE_BPS),
                  )}
                  {minTokensGuard?.side === "UP" ? " (guard)" : " (1% slippage)"}
                </span>
                <span role="cell">
                  {formatMusdc(
                    minTokensGuard?.side === "DOWN"
                      ? Math.floor(minTokensGuard.minTokens * Number(MICROS))
                      : minOutput(quotes.down, DEFAULT_SLIPPAGE_BPS),
                  )}
                  {minTokensGuard?.side === "DOWN" ? " (guard)" : " (1% slippage)"}
                </span>
              </div>
              <div className="quote-row" role="row">
                <span className="label" role="rowheader">
                  2% fee (USDC leg)
                </span>
                <span role="cell">{formatMusdc(quotes.up.fee)}</span>
                <span role="cell">{formatMusdc(quotes.down.fee)}</span>
              </div>
              <div className="quote-row" role="row">
                <span className="label" role="rowheader">
                  Avg cost / token
                </span>
                <span role="cell">{(amountMicro / quotes.up.out).toFixed(4)}</span>
                <span role="cell">{(amountMicro / quotes.down.out).toFixed(4)}</span>
              </div>
            </div>
          ) : (
            <div className="notice">Enter an amount to see exact quotes (fee included).</div>
          )}

          <div className="buy-row">
            <button
              type="button"
              className="primary up"
              disabled={disabled || busy !== null || !quotes || expired}
              onClick={() => onBuy("UP")}
            >
              {busy === "UP" ? "Signing…" : "Buy UP"}
            </button>
            <button
              type="button"
              className="primary down"
              disabled={disabled || busy !== null || !quotes || expired}
              onClick={() => onBuy("DOWN")}
            >
              {busy === "DOWN" ? "Signing…" : "Buy DOWN"}
            </button>
          </div>
          {error && <div className="error-text">{error}</div>}
          <p className="fine">
            Exact-input swap with a minimum-output guard: the transaction fails rather than fill
            below the minimum. A winning token pays 1.000000 mUSDC on claim, no protocol fee.
          </p>
        </>
      )}
      {round && updatedAt && (
        <p className="fine">
          Devnet market {round.pda} · data refreshed every 15 s (last{" "}
          {new Date(updatedAt).toISOString().slice(11, 19)} UTC)
        </p>
      )}
    </section>
  );
}
