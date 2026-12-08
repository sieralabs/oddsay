"use client";
/**
 * Perp Shield panel — sizes a simulated base-asset perp hedge with DOWN/UP tickets,
 * using @oddsay/perp-shield for all the math (the UI renders, it does not
 * reimplement the model).
 *
 * The user enters a SIMULATED perp size and entry. The panel quotes the real
 * round market (fee included), sizes the ticket count, and shows both
 * objectives separately: the bot's EV/break-even and the hedger's premium and
 * protected floor. "Size this trade" prefills the live trade panel with the
 * exact gross input and an exact ticket-count guard.
 */
import { useEffect, useMemo, useState } from "react";
import {
  sizeProtection,
  HONESTY,
  DEFAULT_COVERAGE_RATIO,
  TICKET_PAYOUT_MUSDC,
  type ShieldSide,
} from "@oddsay/perp-shield";
import type { MarketAccount } from "@pm-amm/sdk";
import { amountInForTokens } from "@/lib/quote";
import { MICROS } from "@/lib/config";
import type { RoundView } from "@/lib/views";
import { pairConfig, type SupportedPair } from "@/lib/pairs";

function scenarioLevels(openPrice: number): number[] {
  // Percentage scenarios keep the payoff table meaningful for BTC-scale,
  // SOL-scale, gold, and FX prices instead of using fixed dollar offsets that
  // can go negative on FX pairs.
  return [-0.02, -0.005, 0, 0.005, 0.01].map((pct) => Number((openPrice * (1 + pct)).toFixed(6)));
}

export interface ShieldPrefill {
  side: "UP" | "DOWN";
  amountMusdc: number;
  minTokens: number;
  marketPda: string;
}

export interface PerpShieldPanelProps {
  round: RoundView | null;
  /** Operator lifecycle status (void/open/...) when the caller has it. */
  roundStatus?: string | null;
  pair: SupportedPair;
  oracleLive?: boolean;
  strike: string | null;
  loading?: boolean;
  onPrefill: (p: ShieldPrefill) => void;
}

function defaultSizeForPair(pair: SupportedPair): string {
  switch (pair) {
    case "BTC/USD":
      return "0.01";
    case "XAU/USD":
    case "ETH/USD":
    case "EUR/USD":
      return "0.1";
    default:
      return "1";
  }
}

function valTone(v: string): string {
  if (v.startsWith("-")) return "neg";
  if (v.startsWith("+") || v.endsWith("%")) return "pos";
  if (v === "—") return "muted";
  return "";
}

function ScenarioTable({ text }: { text: string }) {
  const rows = text
    .split("\n")
    .slice(2)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.split(/\s+/));

  return (
    <div className="shield-table-wrap">
      <table className="shield-table" aria-label="Perp Shield payoff scenarios">
        <thead>
          <tr>
            <th>close</th>
            <th>skip</th>
            <th>payout</th>
            <th>shield</th>
            <th>shield − skip</th>
            <th title="Loss reduction = (shield − skip) / |skip|; >100% means hedge turns loss into net profit">
              loss cut
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((cols, idx) => (
            <tr key={idx}>
              <td className="mono">{cols[0] ?? "—"}</td>
              <td className={`mono ${valTone(cols[1] ?? "")}`}>{cols[1] ?? "—"}</td>
              <td className="mono">{cols[2] ?? "—"}</td>
              <td className={`mono ${valTone(cols[3] ?? "")}`}>{cols[3] ?? "—"}</td>
              <td className={`mono ${valTone(cols[4] ?? "")}`}>{cols[4] ?? "—"}</td>
              <td className={`mono ${valTone(cols[5] ?? "")}`}>{cols[5] ?? "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function PerpShieldPanel({
  round,
  roundStatus = null,
  pair,
  oracleLive = true,
  strike,
  loading = false,
  onPrefill,
}: PerpShieldPanelProps) {
  const cfg = pairConfig(pair);
  const [sizeSol, setSizeSol] = useState(() => defaultSizeForPair(pair));
  const [sizeTouched, setSizeTouched] = useState(false);
  useEffect(() => {
    if (!sizeTouched) setSizeSol(defaultSizeForPair(pair));
  }, [pair, sizeTouched]);
  const [entry, setEntry] = useState("100");
  const [side, setSide] = useState<ShieldSide>("DOWN");

  const strikeNum = strike !== null && Number(strike) > 0 ? Number(strike) : null;

  // Follow the round's strike into the entry field until the user edits it.
  const [entryTouched, setEntryTouched] = useState(false);
  useEffect(() => {
    if (!entryTouched && strikeNum !== null) setEntry(String(strikeNum));
  }, [entryTouched, strikeNum]);

  const openPrice = strikeNum ?? (Number(entry) || 100);

  const shield = useMemo<
    (ReturnType<typeof sizeProtection> & { exactGrossMicro: number }) | null
  >(() => {
    const size = Number(sizeSol);
    const entryPrice = Number(entry);
    if (
      !round ||
      !Number.isFinite(size) ||
      size <= 0 ||
      !Number.isFinite(entryPrice) ||
      entryPrice <= 0
    )
      return null;
    const account: MarketAccount = round.account;
    const direction = side === "DOWN" ? "usdcToNo" : "usdcToYes";
    const notional = size * entryPrice;
    if (!oracleLive) return null;
    try {
      // Default coverage is a payout target, not a premium budget: 4% of
      // notional means four 1-mUSDC tickets for a 100-mUSDC notional.
      const requested = Math.max(
        1,
        Math.round((notional * DEFAULT_COVERAGE_RATIO) / TICKET_PAYOUT_MUSDC),
      );
      const nowSecs = Math.floor(Date.now() / 1000);
      const bufferSecs = Math.min(round.endTs - 1, nowSecs + 30);
      // Reserve small execution headroom (+0.5%, min 0.05 ticket, and +30s decay)
      // so the minTokensAccepted guard survives normal click-to-block latency.
      const targetTokensMicro =
        requested * Number(MICROS) +
        Math.max(50_000, Math.round(requested * Number(MICROS) * 0.005));
      const grossNow = amountInForTokens(account, direction, targetTokensMicro, nowSecs);
      if (grossNow === null) return null;
      const grossLater =
        bufferSecs > nowSecs
          ? amountInForTokens(account, direction, targetTokensMicro, bufferSecs)
          : grossNow;
      const minimumGrossMicro = grossLater !== null ? Math.max(grossNow, grossLater) : grossNow;
      // Round the per-ticket price up to an integer micro and carry the same
      // total into sizeProtection and the prefill. The dust difference from the
      // curve minimum is below one micro per ticket and keeps displayed debit,
      // model debit, and executable input exactly equal at 6 decimals.
      const priceMicroPerTicket = Math.ceil(minimumGrossMicro / requested);
      const exactGrossMicro = priceMicroPerTicket * requested;
      const ticketPrice = priceMicroPerTicket / Number(MICROS);
      return {
        ...sizeProtection({
          side,
          sizeSol: size,
          entryPrice,
          openPrice,
          tickets: requested,
          quote: {
            ticketPrice,
            feeMode: "all-in",
            grossBudget: exactGrossMicro / 1e6,
            minTokensAccepted: requested,
          },
        }),
        exactGrossMicro,
      };
    } catch {
      return null;
    }
  }, [round, sizeSol, entry, side, openPrice]);

  const table = useMemo(
    () => (shield ? shield.table(scenarioLevels(openPrice)) : null),
    [shield, openPrice],
  );

  const quoteStatusMessage = !round
    ? loading
      ? `Syncing live 15m ${pair} pool reserves from Solana devnet.`
      : `Awaiting the next 15m ${pair} round on Solana devnet.`
    : !shield
      ? "Enter a size and entry price to size the Perp Shield quote."
      : `Quote ready: ${shield.tickets} ${side} tickets for ${(shield.exactGrossMicro / 1e6).toFixed(6)} mUSDC.`;

  return (
    <section className="card" aria-label="Perp Shield">
      <div className="card-title">
        Perp Shield{" "}
        <span
          className={`badge ${roundStatus === "void" ? "down" : round && oracleLive ? "live" : "net"}`}
        >
          {roundStatus === "void" ? "VOID" : round && oracleLive ? "LIVE" : "STANDBY"}
        </span>
        <span className="badge sim">SIMULATED POSITION</span>
      </div>
      <p className="fine">{HONESTY.liveSwap}</p>
      <p className="fine">{HONESTY.scope}</p>
      <div className="grid trio">
        <div>
          <label className="label perp-label" htmlFor="shield-size">
            Perp size ({cfg.base})
          </label>
          <input
            id="shield-size"
            aria-label={`Perp size (${cfg.base}, simulated)`}
            inputMode="decimal"
            value={sizeSol}
            onChange={(e) => {
              setSizeTouched(true);
              setSizeSol(e.target.value.replace(/[^0-9.]/g, ""));
            }}
          />
        </div>
        <div>
          <label className="label perp-label" htmlFor="shield-entry">
            Entry ($/{cfg.base})
          </label>
          <input
            id="shield-entry"
            aria-label={`Entry ($/${cfg.base}, simulated)`}
            inputMode="decimal"
            value={entry}
            onChange={(e) => {
              setEntryTouched(true);
              setEntry(e.target.value.replace(/[^0-9.]/g, ""));
            }}
          />
        </div>
        <div>
          <span className="label perp-label">Ticket side</span>
          <div className="seg">
            <button
              type="button"
              className={side === "DOWN" ? "active down" : ""}
              onClick={() => setSide("DOWN")}
            >
              DOWN
            </button>
            <button
              type="button"
              className={side === "UP" ? "active up" : ""}
              onClick={() => setSide("UP")}
            >
              UP
            </button>
          </div>
        </div>
      </div>

      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {quoteStatusMessage}
      </div>

      {!round ? (
        (() => {
          const simSize = Number(sizeSol) || 0;
          const simEntry = Number(entry) || 0;
          const notional = simSize * simEntry;
          const refBase = strikeNum ?? (simEntry > 0 ? simEntry : 100);
          const standbyTable = [
            "close   skip   payout  shield  shield - skip  loss removed",
            "-----  -----  -------  ------  -------------  ------------",
            ...scenarioLevels(refBase).map(
              (lvl) => `${lvl.toFixed(2).padStart(6)}    —       —       —          —            —`,
            ),
          ].join("\n");
          return (
            <>
              <div className="grid quad">
                <div className="stat-tile">
                  <div className="label">Tickets ({side})</div>
                  <div className="value pending">—</div>
                </div>
                <div className="stat-tile">
                  <div className="label">Simulated exposure</div>
                  <div className="value">${notional.toFixed(2)}</div>
                </div>
                <div className="stat-tile">
                  <div className="label">Selected side</div>
                  <div className="value">
                    <span className={`badge ${side === "DOWN" ? "down" : "up"}`}>
                      {side} TICKET
                    </span>
                  </div>
                </div>
                <div className="stat-tile">
                  <div className="label">On-chain quote</div>
                  <div className="value pending">{loading ? "Syncing…" : "Awaiting round"}</div>
                </div>
              </div>
              <div className="grid duo">
                <div className="objective">
                  <div className="label">Bot objective — EV</div>
                  <div>
                    EV = maxPayout * P(win) - totalDebit; break-even P({side}) updates once live
                    reserves load.
                  </div>
                </div>
                <div className="objective">
                  <div className="label">Hedger objective — risk</div>
                  <div>
                    {loading
                      ? "Syncing live pm-AMM reserves from Solana devnet for protected floor sizing."
                      : `Awaiting the next 15m devnet round (simulated perp entry: $${simEntry.toFixed(2)}).`}
                  </div>
                </div>
              </div>
              <div className="notice">
                {loading
                  ? `Syncing live 15m ${pair} pool reserves from Solana devnet…`
                  : side === "DOWN"
                    ? `DOWN selected: tickets win if the next 15m round closes below its opening strike (simulated perp entry: $${simEntry.toFixed(2)}).`
                    : `UP selected: tickets win if the next 15m round closes ≥ its opening strike (simulated perp entry: $${simEntry.toFixed(2)}).`}
              </div>
              <ScenarioTable text={standbyTable} />
              <div className="cockpit-cta-dock">
                <div className="shield-payoff-summary">
                  Example hedge: fixed upfront mUSDC cost → 1.00 mUSDC payout per winning ticket
                </div>
                <button type="button" className="primary" disabled>
                  Size this trade in the live round
                </button>
                <div className="cockpit-fine-dock">
                  <p className="fine">
                    Prefills the trade panel once the next 15m devnet round opens on chain with an
                    exact minimum-output guard.
                  </p>
                  <p className="fine">
                    Simulated: {HONESTY.simulated.join(", ")}. Excluded:{" "}
                    {HONESTY.excluded.join(", ")}.
                  </p>
                </div>
              </div>
            </>
          );
        })()
      ) : !shield ? (
        <div className="notice">
          {!oracleLive
            ? `${pair} oracle is paused — Perp Shield sizing resumes when live ticks return.`
            : Number(sizeSol) > 0 && Number(entry) > 0
              ? `Simulated hedge notional exceeds current devnet pool depth — reduce Perp size (e.g. ${defaultSizeForPair(pair)} ${pair.split("/")[0]}) to size against live reserves.`
              : "Enter a size and entry to size the shield."}
        </div>
      ) : (
        <>
          <div className="grid quad">
            <div className="stat-tile">
              <div className="label">Tickets ({side})</div>
              <div className="value">{shield.tickets}</div>
            </div>
            <div className="stat-tile">
              <div className="label">Total debit (all-in)</div>
              <div className="value">{(shield.exactGrossMicro / 1e6).toFixed(6)} mUSDC</div>
            </div>
            <div className="stat-tile">
              <div className="label">Max payout if {side} wins</div>
              <div className="value">{shield.maxPayout.toFixed(2)} mUSDC</div>
            </div>
            <div className="stat-tile">
              <div className="label">All-in price / ticket</div>
              <div className="value">{shield.ticketPrice.toFixed(6)}</div>
            </div>
          </div>

          <div className="grid duo">
            <div className="objective">
              <div className="label">Bot objective — EV</div>
              <div>
                {shield.objectives.bot.formula}; break-even P({side}) ={" "}
                <b>{shield.objectives.bot.breakEvenPercent?.toFixed(4)}%</b>
              </div>
            </div>
            <div className="objective">
              <div className="label">Hedger objective — risk</div>
              <div>
                premium {shield.objectives.hedger.premium.toFixed(2)} mUSDC · protected floor{" "}
                <b>${shield.objectives.hedger.protectedFloorPrice.toFixed(2)}</b> (
                {shield.objectives.hedger.protectedFloorDropPct.toFixed(2)}% below entry)
              </div>
            </div>
          </div>

          {shield.warnings.length > 0 && (
            <ul className="warnings">
              {shield.warnings.map((w) => (
                <li key={w.code}>{w.message}</li>
              ))}
            </ul>
          )}

          {table && <ScenarioTable text={table.text} />}

          <div className="cockpit-cta-dock">
            <div className="shield-payoff-summary">
              Pay <strong>{(shield.exactGrossMicro / 1e6).toFixed(2)} mUSDC</strong> → Collect{" "}
              <strong>{shield.maxPayout.toFixed(2)} mUSDC</strong> (
              {shield.exactGrossMicro > 0
                ? `+${(((shield.maxPayout - shield.exactGrossMicro / 1e6) / (shield.exactGrossMicro / 1e6)) * 100).toFixed(0)}%`
                : "0%"}{" "}
              max){" "}
              {strikeNum !== null
                ? `if ${cfg.base} ${side === "DOWN" ? "<" : "≥"} $${strikeNum.toFixed(2)}`
                : "while opening strike is pending"}
            </div>
            <button
              type="button"
              className="primary"
              disabled={shield.tickets <= 0 || !oracleLive || roundStatus === "void"}
              onClick={() => {
                if (!round) return;
                onPrefill({
                  side: side === "DOWN" ? "DOWN" : "UP",
                  amountMusdc: shield.exactGrossMicro / 1e6,
                  minTokens: shield.tickets,
                  marketPda: round.pda,
                });
              }}
            >
              Size this trade in the live round
            </button>
            <div className="cockpit-fine-dock">
              <p className="fine">
                {oracleLive
                  ? `Prefills the trade panel with the exact gross input and a ${shield.tickets}-token minimum-output guard — it never silently under-delivers.`
                  : "Oracle is not live; executable prefill is paused while the simulation remains available."}
              </p>
              <p className="fine">
                Simulated: {HONESTY.simulated.join(", ")}. Excluded: {HONESTY.excluded.join(", ")}.
              </p>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
