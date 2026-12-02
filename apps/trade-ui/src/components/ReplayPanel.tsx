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
import { roundWindowLabel, sideOfWinner } from "@/lib/rounds";
import type { RoundView } from "@/lib/views";

function iso(sec: number): string {
  return new Date(sec * 1000).toISOString().replace(".000Z", "Z");
}

function EvidenceRow({ label, e }: { label: string; e: ReplayRound["open"] }) {
  if (!e) return <div className="pending">{label}: missing</div>;
  return (
    <div className="kv">
      <span className="label">{label}</span>
      <span className="mono">
        ${e.price} @ publish_time {iso(e.publishTime)} · conf {e.conf ?? "missing"} (expo{" "}
        {e.expo ?? "missing"})
      </span>
    </div>
  );
}

export interface ReplayPanelProps {
  records: RoundsResponse | null;
  /** On-chain fallback when no operator records are available. */
  onChainResolved: RoundView[];
}

function winnerLabel(winner: ReplayRound["winner"]): string {
  if (winner === "yes" || winner === "UP") return "UP won";
  if (winner === "no" || winner === "DOWN") return "DOWN won";
  return "winner unknown";
}

export default function ReplayPanel({ records, onChainResolved }: ReplayPanelProps) {
  const rounds = records?.rounds ?? [];
  const resolved = lastResolved(rounds);
  const missing = missingDataExample(rounds);
  const chainRound = onChainResolved[0] ?? null;

  return (
    <section className="card" aria-label="Replay of the last resolved round">
      <div className="card-title">
        Last resolved round <span className="badge replay">REPLAY</span>
      </div>
      <p className="fine">
        Replay data is history, not live. Source: {records?.source ?? "loading…"}
        {records?.fixture ? " — FIXTURE: illustrative numbers, not live oracle data." : ""}
      </p>

      {resolved ? (
        <div className="replay-card">
          <div className="kv">
            <span className="label">Round</span>
            <span className="value">
              {roundWindowLabel(resolved.T, resolved.endTs)} · {winnerLabel(resolved.winner)} (close
              vs open)
            </span>
          </div>
          <EvidenceRow label="Pyth open" e={resolved.open} />
          <EvidenceRow label="Pyth close" e={resolved.close} />
          {resolved.close?.account && (
            <div className="kv">
              <span className="label">Posted update account</span>
              <a
                className="mono link"
                href={`https://solscan.io/account/${resolved.close.account}?cluster=devnet`}
                target="_blank"
                rel="noreferrer noopener"
              >
                {resolved.close.account}
              </a>
            </div>
          )}
          {resolved.resolveSignature && (
            <div className="kv">
              <span className="label">Operator resolve tx</span>
              <a
                className="mono link"
                href={`https://solscan.io/tx/${resolved.resolveSignature}?cluster=devnet`}
                target="_blank"
                rel="noreferrer noopener"
              >
                {resolved.resolveSignature.slice(0, 24)}…
              </a>
            </div>
          )}
          {resolved.claimSignature && (
            <div className="kv">
              <span className="label">Claim tx</span>
              <a
                className="mono link"
                href={`https://solscan.io/tx/${resolved.claimSignature}?cluster=devnet`}
                target="_blank"
                rel="noreferrer noopener"
              >
                {resolved.claimSignature.slice(0, 24)}…
              </a>
            </div>
          )}
        </div>
      ) : chainRound && chainRound.state.winner ? (
        <div className="replay-card">
          <div className="kv">
            <span className="label">On-chain round</span>
            <span className="value">
              {roundWindowLabel(chainRound.startTs, chainRound.endTs)} ·{" "}
              {sideOfWinner(chainRound.state.winner)} won (authority resolution on chain)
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

      <h3 className="sub">
        Missing-data example <span className="badge replay">REPLAY</span>
      </h3>
      {missing ? (
        <div className="replay-card">
          <div className="kv">
            <span className="label">Round</span>
            <span className="value">{roundWindowLabel(missing.T, missing.endTs)}</span>
          </div>
          <div className="kv">
            <span className="label">Status</span>
            <span className="pending">PENDING — {missing.reason ?? "close evidence missing"}</span>
          </div>
          <div className="kv">
            <span className="label">Rule</span>
            <span className="muted">
              retries the SAME timestamp ({iso(missing.endTs)}); a later price is never substituted,
              and the round is never resolved from bad data.
            </span>
          </div>
        </div>
      ) : (
        <div className="notice">
          No pending example in the current records — every listed round has complete evidence or is
          still open.
        </div>
      )}
    </section>
  );
}
