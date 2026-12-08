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
import type { PythSpot, RoundView } from "@/lib/views";
import type { SupportedPair } from "@/lib/pairs";

export interface LiveRoundProps {
  round: RoundView | null;
  /** Deterministic window of the current round, shown even before the market exists. */
  roundWindow: { T: number; endTs: number };
  pair: SupportedPair;
  /** Operator lifecycle status (void/open/...) when the caller has it. */
  roundStatus?: string | null;
  nowSecs: number;
  /** Pyth open price (strike) for the round, from the operator records, if published. */
  strike: string | null;
  /** Latest on-chain Pyth spot price from /api/spot for this pair. */
  spot?: PythSpot | null;
  /** True when the canonical pair oracle is unavailable rather than merely syncing. */
  spotUnavailable?: boolean;
  /** False while the canonical oracle is syncing, stale, or unavailable; quotes and buys pause. */
  oracleLive: boolean;
  amountStr: string;
  onAmountChange: (v: string) => void;
  /** Exact token guard set by Perp Shield; null = default 1% slippage bound. */
  minTokensGuard: { side: "UP" | "DOWN"; minTokens: number } | null;
  busy: "UP" | "DOWN" | null;
  onBuy: (side: "UP" | "DOWN") => void;
  disabled: boolean;
  error: string | null;
  fundingNotice?: string | null;
  updatedAt: number | null;
}

export default function LiveRound({
  round,
  roundStatus = null,
  roundWindow,
  pair,
  nowSecs,
  strike,
  spot = null,
  spotUnavailable = false,
  oracleLive,
  amountStr,
  onAmountChange,
  minTokensGuard,
  busy,
  onBuy,
  disabled,
  error,
  fundingNotice,
  updatedAt,
}: LiveRoundProps) {
  const customMarket = round !== null && !round.oddsayRound;
  const quotesEnabled = customMarket || oracleLive;
  const amountMicro = Math.round((Number(amountStr) || 0) * Number(MICROS));
  const quotes = useMemo(() => {
    if (!round || !quotesEnabled || !Number.isFinite(amountMicro) || amountMicro <= 0) return null;
    try {
      return quoteBothSides(round.account, amountMicro);
    } catch {
      return null;
    }
  }, [round, amountMicro, quotesEnabled]);

  const secondsLeft = (round ? round.endTs : roundWindow.endTs) - nowSecs;
  const expired = secondsLeft <= 0;
  const epochProgress = Math.min(
    100,
    Math.max(3, ((ROUND_SECS - Math.max(0, secondsLeft)) / ROUND_SECS) * 100),
  );
  const upPct = round ? Math.min(100, Math.max(0, round.state.price * 100)) : 50;
  const downPct = 100 - upPct;
  const strikeNum = strike ? Number(strike) : null;
  const formatPrice = (v: number) =>
    `$${v.toLocaleString("en-US", { minimumFractionDigits: v >= 1000 ? 2 : 4, maximumFractionDigits: v >= 1000 ? 2 : 4 })}`;
  const spotDelta =
    spot && spot.status !== "stale" && strikeNum !== null && Number.isFinite(strikeNum)
      ? spot.price - strikeNum
      : null;
  const stakeMusdc = Number.isFinite(amountMicro) && amountMicro > 0 ? amountMicro / 1e6 : 0;
  const upPayout = quotes ? quotes.up.out / 1e6 : 0;
  const downPayout = quotes ? quotes.down.out / 1e6 : 0;
  const upMult = stakeMusdc > 0 && upPayout > 0 ? upPayout / stakeMusdc : null;
  const downMult = stakeMusdc > 0 && downPayout > 0 ? downPayout / stakeMusdc : null;

  return (
    <section className="card card-featured" aria-label="Live round">
      <div className="card-title market-title-row">
        <span className="market-title-left">
          <span className="live-dot" aria-hidden="true" />
          {customMarket
            ? "Custom market · unverified outcome"
            : `${pair} · Will close ≥ open?`}{" "}
          <span
            className={`badge ${roundStatus === "void" ? "down" : round ? "live" : !customMarket && (spotUnavailable || spot?.status === "stale") ? "down" : "net"}`}
          >
            {roundStatus === "void"
              ? "VOID"
              : round
                ? "LIVE"
                : !customMarket && (spotUnavailable || spot?.status === "stale")
                  ? "VOID"
                  : "PENDING"}
          </span>
        </span>
        <span className="market-rule-chip">
          {round ? (round.oddsayRound ? "UP ≥ Strike" : "Custom Market") : "900s Epoch"}
        </span>
      </div>
      <div className="grid quad live-metrics-quad">
        <div className="stat-tile">
          <div className="label">Window</div>
          <div className="value">
            {round
              ? roundWindowLabel(round.startTs, round.endTs)
              : roundWindowLabel(roundWindow.T, roundWindow.endTs)}
          </div>
        </div>
        <div
          className="stat-tile"
          title={!customMarket && strike ? `Exact Pyth open: $${strike}` : undefined}
        >
          <div className="label">{customMarket ? "Strike (unverified)" : "Strike (Pyth open)"}</div>
          <div className="value">
            {customMarket ? (
              <span className="pending">not verified</span>
            ) : strikeNum !== null && Number.isFinite(strikeNum) ? (
              formatPrice(strikeNum)
            ) : strike ? (
              `$${strike}`
            ) : (
              <span className="pending">awaiting open</span>
            )}
          </div>
        </div>
        <div
          className="stat-tile"
          title={
            !customMarket && spot
              ? `On-chain Pyth spot: $${spot.priceStr} (±$${spot.conf.toFixed(4)})`
              : undefined
          }
        >
          <div className="label">
            {customMarket ? "Pair oracle" : "Pyth spot"}{" "}
            {customMarket
              ? "(not applicable)"
              : spot?.status === "stale"
                ? pair === "XAU/USD" || pair === "EUR/USD"
                  ? "(off-hours)"
                  : "(stale)"
                : spotUnavailable
                  ? "(unavailable)"
                  : "(live)"}
          </div>
          <div className="value">
            {customMarket ? (
              <span className="pending">no canonical pair</span>
            ) : spot ? (
              <>
                <span>{formatPrice(spot.price)}</span>
                {spot.status === "stale" && <span className="spot-delta down">STALE</span>}
                {spotDelta !== null && (
                  <span className={`spot-delta ${spotDelta >= 0 ? "up" : "down"}`}>
                    {spotDelta >= 0 ? "+" : ""}
                    {spotDelta.toFixed(3)} ({spotDelta >= 0 ? "UP" : "DOWN"})
                  </span>
                )}
              </>
            ) : (
              <span className="pending">{spotUnavailable ? "unavailable" : "Syncing…"}</span>
            )}
          </div>
        </div>
        <div className="stat-tile">
          <div className="label">Closes in</div>
          <div className="value big">{formatCountdown(secondsLeft)}</div>
        </div>
      </div>

      <div className="prob-wrap">
        <div className="prob-head">
          <span className="prob-up">UP {upPct.toFixed(2)}%</span>
          <span className="label">
            {round
              ? round.oddsayRound
                ? "UP if close ≥ open · tie → UP"
                : "unverified custom market"
              : "50/50 opening reference · awaiting on-chain market"}
          </span>
          <span className="prob-down">DOWN {downPct.toFixed(2)}%</span>
        </div>
        {round ? (
          <div className="prob-track" aria-label="Market implied probability split">
            <div className="prob-fill" style={{ width: `${upPct}%` }} />
          </div>
        ) : (
          <div className="epoch-track" aria-label="Epoch timer progress">
            <div className="epoch-fill" style={{ width: `${epochProgress.toFixed(1)}%` }} />
          </div>
        )}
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

      {round && quotes ? (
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
        (() => {
          const estimatedFee =
            Number.isFinite(amountMicro) && amountMicro > 0
              ? ((amountMicro * 0.02) / 1e6).toFixed(2)
              : "—";
          const statusNote = !round
            ? updatedAt === null
              ? "Syncing active 15m market from Solana devnet…"
              : spotUnavailable
                ? `${pair} has no usable devnet Pyth Receiver oracle yet — quotes stay disabled rather than substituting another price.`
                : spot?.status === "stale"
                  ? `${pair} Pyth oracle is ${pair === "XAU/USD" || pair === "EUR/USD" ? "stale/off-hours" : "stale on devnet"} — quotes stay disabled rather than substituting another price.`
                  : expired
                    ? "Window closed — waiting for the next 15m round at the UTC quarter-hour boundary."
                    : `Keeper opening this 15m ${pair} market on devnet — quotes unlock automatically once initialized.`
            : customMarket
              ? "Enter an amount above 0 mUSDC to calculate exact AMM quotes for this unverified custom market."
              : !oracleLive
                ? spotUnavailable
                  ? `${pair} has no usable devnet Pyth Receiver oracle yet — quotes stay disabled rather than substituting another price.`
                  : spot?.status === "stale"
                    ? `${pair} Pyth oracle is ${pair === "XAU/USD" || pair === "EUR/USD" ? "stale/off-hours" : "stale on devnet"} — quotes stay disabled rather than substituting another price.`
                    : `Syncing the canonical ${pair} Pyth oracle before enabling quotes.`
                : "Enter an amount above 0 mUSDC to calculate exact token quotes.";
          return (
            <div
              className="quote-table quote-table-standby"
              role="table"
              aria-label="Quote preview (awaiting live round or amount)"
            >
              <div className="quote-row-standby" role="row">
                <span role="rowheader" />
                <span role="columnheader">UP</span>
                <span role="columnheader">DOWN</span>
              </div>
              <div className="quote-row-standby" role="row">
                <span className="label" role="rowheader">
                  Expected tokens
                </span>
                <span role="cell">—</span>
                <span role="cell">—</span>
              </div>
              <div className="quote-row-standby" role="row">
                <span className="label" role="rowheader">
                  Minimum accepted
                </span>
                <span role="cell">— (1% slippage)</span>
                <span role="cell">— (1% slippage)</span>
              </div>
              <div className="quote-row-standby" role="row">
                <span className="label" role="rowheader">
                  2% fee (USDC leg)
                </span>
                <span role="cell">{estimatedFee}</span>
                <span role="cell">{estimatedFee}</span>
              </div>
              <div className="quote-row-standby" role="row">
                <span className="label" role="rowheader">
                  Avg cost / token
                </span>
                <span role="cell">—</span>
                <span role="cell">—</span>
              </div>
              <div className="quote-standby-status" role="status">
                {statusNote}
              </div>
            </div>
          );
        })()
      )}

      <div className="cockpit-cta-dock">
        {round && quotes && upMult !== null && downMult !== null ? (
          <div className="bet-payoff-grid" aria-label="Expected payout summary">
            <div className="bet-payoff-chip up">
              <span className="bet-payoff-mult">{upMult.toFixed(2)}x</span>
              <span className="bet-payoff-detail">
                Win ${upPayout.toFixed(2)} ({upPayout - stakeMusdc >= 0 ? "+" : ""}$
                {(upPayout - stakeMusdc).toFixed(2)})
              </span>
            </div>
            <div className="bet-payoff-chip down">
              <span className="bet-payoff-mult">{downMult.toFixed(2)}x</span>
              <span className="bet-payoff-detail">
                Win ${downPayout.toFixed(2)} ({downPayout - stakeMusdc >= 0 ? "+" : ""}$
                {(downPayout - stakeMusdc).toFixed(2)})
              </span>
            </div>
          </div>
        ) : (
          <div className="bet-payoff-standby">
            1.00 mUSDC payout per winning ticket · 2% fee included upfront · 0% claim fee
          </div>
        )}
        <div className="buy-row">
          <button
            type="button"
            className="primary up"
            disabled={!round || disabled || busy !== null || !quotes || expired}
            onClick={() => onBuy("UP")}
          >
            {busy === "UP" ? "Signing…" : round ? "Buy UP" : "Buy UP · Standby"}
          </button>
          <button
            type="button"
            className="primary down"
            disabled={!round || disabled || busy !== null || !quotes || expired}
            onClick={() => onBuy("DOWN")}
          >
            {busy === "DOWN" ? "Signing…" : round ? "Buy DOWN" : "Buy DOWN · Standby"}
          </button>
        </div>
        {error ? (
          <div className="error-text">{error}</div>
        ) : fundingNotice ? (
          <div className="notice-inline warn">{fundingNotice}</div>
        ) : null}
        <div className="cockpit-fine-dock">
          <p className="fine">
            Exact-input swap with a minimum-output guard: the transaction fails rather than fill
            below the minimum. A winning token pays 1.000000 mUSDC on claim, no protocol fee.
          </p>
          {round && updatedAt && (
            <p className="fine">
              Devnet market {round.pda} · refreshed every 15 s (last{" "}
              {new Date(updatedAt).toISOString().slice(11, 19)} UTC)
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
