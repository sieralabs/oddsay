"use client";
/**
 * REPLAY panel: the last RESOLVED round with its Pyth evidence and the
 * operator's resolve transaction, plus a missing-data example rendered PENDING.
 *
 * Everything here is labelled REPLAY — none of it is live. A round whose close
 * evidence is missing is shown PENDING with the exact timestamp being retried;
 * a later price is never substituted.
 */
import type { ReplayRound, RoundsResponse } from "@/lib/replay";
import { lastResolved, missingDataExample } from "@/lib/replay";
import { roundWindowLabel, shortAddress, sideOfWinner } from "@/lib/rounds";
import type { RoundView } from "@/lib/views";
import type { SupportedPair } from "@/lib/pairs";

function iso(sec: number): string {
  return new Date(sec * 1000).toISOString().replace(".000Z", "Z");
}

function utcShort(sec: number): string {
  return new Date(sec * 1000).toISOString().replace(".000Z", " UTC").replace("T", " ");
}

function EvidenceTile({ label, e }: { label: string; e: ReplayRound["open"] }) {
  if (!e) {
    return (
      <div className="evidence-tile">
        <div className="label">{label}</div>
        <div className="pending">missing</div>
      </div>
    );
  }
  return (
    <div className="evidence-tile">
      <div className="label">{label}</div>
      <div className="evidence-price">${e.price}</div>
      <div className="evidence-meta" title={iso(e.publishTime)}>
        {utcShort(e.publishTime)}
      </div>
      <div className="evidence-meta">
        conf {e.conf ?? "missing"} (expo {e.expo ?? "missing"})
      </div>
    </div>
  );
}

export interface ReplayPanelProps {
  records: RoundsResponse | null;
  /** Pair currently selected in the trading terminal. */
  pair: SupportedPair;
  /** On-chain fallback when no operator records are available. */
  onChainResolved: RoundView[];
}

function winnerLabel(winner: ReplayRound["winner"]): string {
  if (winner === "yes" || winner === "UP") return "UP won";
  if (winner === "no" || winner === "DOWN") return "DOWN won";
  return "winner unknown";
}

function winnerBadgeClass(winner: ReplayRound["winner"]): string {
  if (winner === "yes" || winner === "UP") return "badge up";
  if (winner === "no" || winner === "DOWN") return "badge down";
  return "badge net";
}

export default function ReplayPanel({ records, pair, onChainResolved }: ReplayPanelProps) {
  // A response for a previously selected pair must never render under the new
  // pair while its replacement request is still in flight.
  const visibleRecords = records?.pair === pair ? records : null;
  const rounds = visibleRecords?.rounds ?? [];
  const resolved = lastResolved(rounds, pair);
  const latestMissingExample = missingDataExample(rounds);
  const missing = latestMissingExample ?? visibleRecords?.missingExample ?? null;
  const missingIsFixture =
    missing !== null &&
    ((latestMissingExample !== null && visibleRecords?.fixture === true) ||
      (latestMissingExample === null && visibleRecords?.missingExampleFixture === true));
  const missingIsOperatorHistory =
    missing !== null && latestMissingExample === null && !missingIsFixture;
  let missingExampleNote: string | null = null;
  if (missingIsFixture) {
    missingExampleNote = visibleRecords?.fixture
      ? "Illustrative fixture example; not live operator/oracle data."
      : "Illustrative fixture example (no missing oracle event in the latest 20 operator rounds).";
  } else if (missingIsOperatorHistory) {
    missingExampleNote = "Historical operator example outside the latest 20 rounds.";
  }
  const chainRound = onChainResolved[0] ?? null;

  return (
    <>
      <section className="card" aria-label="Replay of the last resolved round">
        <div className="card-title">
          Last resolved round <span className="badge replay">REPLAY</span>
        </div>
        <p className="fine">
          Replay data is history, not live. Source:{" "}
          {visibleRecords?.source ?? `syncing ${pair} records…`}
          {visibleRecords?.fixture ? " — FIXTURE: illustrative numbers, not live oracle data." : ""}
        </p>

        {resolved ? (
          <div className="replay-card">
            <div className="replay-head">
              <div>
                <div className="label">Round</div>
                <div className="value">{roundWindowLabel(resolved.T, resolved.endTs)}</div>
              </div>
              <span className={winnerBadgeClass(resolved.winner)}>
                {winnerLabel(resolved.winner)} (close vs open)
              </span>
            </div>

            <div className="evidence-grid">
              <EvidenceTile label="Pyth open" e={resolved.open} />
              <EvidenceTile label="Pyth close" e={resolved.close} />
            </div>

            {(resolved.close?.account || resolved.resolveSignature || resolved.claimSignature) && (
              <div className="proof-links">
                {resolved.close?.account && (
                  <div className="proof-link">
                    <span className="label">Update account</span>
                    <a
                      className="mono link"
                      href={`https://solscan.io/account/${resolved.close.account}?cluster=devnet`}
                      target="_blank"
                      rel="noreferrer noopener"
                      title={resolved.close.account}
                    >
                      {shortAddress(resolved.close.account)} ↗
                    </a>
                  </div>
                )}
                {resolved.resolveSignature && (
                  <div className="proof-link">
                    <span className="label">Resolve tx</span>
                    <a
                      className="mono link"
                      href={`https://solscan.io/tx/${resolved.resolveSignature}?cluster=devnet`}
                      target="_blank"
                      rel="noreferrer noopener"
                      title={resolved.resolveSignature}
                    >
                      {resolved.resolveSignature.slice(0, 12)}… ↗
                    </a>
                  </div>
                )}
                {resolved.claimSignature && (
                  <div className="proof-link">
                    <span className="label">Claim tx</span>
                    <a
                      className="mono link"
                      href={`https://solscan.io/tx/${resolved.claimSignature}?cluster=devnet`}
                      target="_blank"
                      rel="noreferrer noopener"
                      title={resolved.claimSignature}
                    >
                      {resolved.claimSignature.slice(0, 12)}… ↗
                    </a>
                  </div>
                )}
              </div>
            )}
          </div>
        ) : chainRound && chainRound.state.winner ? (
          <div className="replay-card">
            <div className="replay-head">
              <div>
                <div className="label">On-chain round</div>
                <div className="value">
                  {roundWindowLabel(chainRound.startTs, chainRound.endTs)}
                </div>
              </div>
              <span className="badge ok">
                {sideOfWinner(chainRound.state.winner)} won (authority)
              </span>
            </div>
            <div className="kv">
              <span className="label">Pyth evidence</span>
              <span className="pending">
                unavailable from the operator feed — PENDING, never a later price
              </span>
            </div>
          </div>
        ) : (
          <div className="notice">No resolved round records yet.</div>
        )}
      </section>

      <section className="card" aria-label="Missing-data replay example">
        <div className="card-title">
          Missing-data example <span className="badge replay">REPLAY</span>
          {missingIsFixture ? <span className="badge net">FIXTURE EXAMPLE</span> : null}
        </div>
        <p className="fine">
          {missingExampleNote ? `${missingExampleNote} ` : ""}
          Rounds missing close oracle evidence remain PENDING on the exact close timestamp — a later
          price is never substituted.
        </p>
        {missing ? (
          <div className="replay-card">
            <div className="kv">
              <span className="label">Round</span>
              <span className="value">{roundWindowLabel(missing.T, missing.endTs)}</span>
            </div>
            <div className="kv">
              <span className="label">Status</span>
              <span className="pending">
                PENDING — {missing.reason ?? "close evidence missing"}
              </span>
            </div>
            <div className="kv">
              <span className="label">Rule</span>
              <span className="muted">
                retries the SAME timestamp ({iso(missing.endTs)}); a later price is never
                substituted, and the round is never resolved from bad data.
              </span>
            </div>
          </div>
        ) : (
          <div className="notice">
            No pending example in the current records — every listed round has complete evidence or
            is still open.
          </div>
        )}
      </section>
    </>
  );
}
