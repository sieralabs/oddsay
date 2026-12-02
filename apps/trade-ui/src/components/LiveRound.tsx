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
import { DEFAULT_SLIPPAGE_BPS, MICROS, ROUND_SECS } from "@/lib/config";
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
  const epochProgress = Math.min(
    100,
    Math.max(3, ((ROUND_SECS - Math.max(0, secondsLeft)) / ROUND_SECS) * 100),
  );
  const upPct = round ? Math.min(100, Math.max(0, round.state.price * 100)) : 50;
  const downPct = 100 - upPct;

  return (
    <section className="card card-featured" aria-label="Live round">
      <div className="card-title market-title-row">
        <span className="market-title-left">
          <span className="live-dot" aria-hidden="true" />
          SOL/USD · Will close &ge; open? <span className="badge live">LIVE</span>
        </span>
        <span className="market-rule-chip">
          {round ? (round.oddsayRound ? "UP ≥ Strike" : "Custom Market") : "900s Epoch"}
        </span>
      </div>
      <div className="grid trio">
        <div className="stat-tile">
          <div className="label">Window</div>
          <div className="value">
            {round
              ? roundWindowLabel(round.startTs, round.endTs)
              : roundWindowLabel(roundWindow.T, roundWindow.endTs)}
          </div>
        </div>
        <div className="stat-tile">
          <div className="label">Strike (Pyth open)</div>
          <div className="value">
            {strike ? `$${strike}` : <span className="pending">awaiting open evidence</span>}
          </div>
        </div>
        <div className="stat-tile">
          <div className="label">Closes in</div>
          <div className="value big">{formatCountdown(secondsLeft)}</div>
        </div>
      </div>

      {!round ? (
        <>
          <div className="epoch-track" aria-hidden="true">
            <div className="epoch-fill" style={{ width: `${epochProgress.toFixed(1)}%` }} />
          </div>
          <div className="notice">
            {expired
              ? "This window has closed. The next round opens at the next 15-minute UTC boundary."
              : "The round market is not on chain yet — the keeper creates each round at the UTC boundary. The window and countdown are fixed by the clock, and quotes appear as soon as the market exists."}
          </div>
        </>
      ) : (
        <>
          <div className="prob-wrap">
            <div className="prob-head">
              <span className="prob-up">UP {upPct.toFixed(2)}%</span>
              <span className="label">
                {round.oddsayRound ? "UP if close ≥ open · tie → UP" : "unverified custom market"}
              </span>
              <span className="prob-down">DOWN {downPct.toFixed(2)}%</span>
            </div>
            <div className="prob-track" aria-label="Market implied probability split">
              <div className="prob-fill" style={{ width: `${upPct}%` }} />
            </div>
          </div>

          <div className="amount-block">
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
            <div className="preset-row" aria-label="Quick stake presets">
              {["1", "5", "10", "25"].map((preset) => (
                <button
                  key={preset}
                  type="button"
                  className={`preset-chip ${amountStr === preset ? "active" : ""}`}
                  onClick={() => onAmountChange(preset)}
                >
                  {preset} mUSDC
                </button>
              ))}
            </div>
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
