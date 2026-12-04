"use client";

import { useEffect, useState } from "react";
import { ASSET_PAIRS, type AssetPair } from "@/lib/pairs";
import type { CohortStats, PairStats, RoundView, Snapshot } from "@/lib/types";

type ClientSnapshot = Snapshot & { pairBreakdownUnavailable?: boolean };

const TRADE_UI_URL = "https://oddsay.sieralabs.com";
const SOLSCAN_TX = (signature: string) => `https://solscan.io/tx/${signature}?cluster=devnet`;
const SOLSCAN_ACCOUNT = (address: string) => `https://solscan.io/account/${address}?cluster=devnet`;
const DEFAULT_VISIBLE_ROUNDS = 40;

function emptyPairTotals(): Record<AssetPair, PairStats> {
  return Object.fromEntries(
    ASSET_PAIRS.map((pair) => [
      pair,
      {
        rounds: 0,
        swaps: 0,
        wallets: 0,
        volumeMusdc: 0,
        feesMusdc: 0,
        protocolFeesMusdc: 0,
        creatorFeesMusdc: 0,
      },
    ]),
  ) as Record<AssetPair, PairStats>;
}

/** Tolerate a briefly rolled-back API without inventing pair attribution it does not carry. */
function normalizeSnapshot(snapshot: Snapshot): ClientSnapshot {
  const pairBreakdownUnavailable = snapshot.pairs == null;
  return {
    ...snapshot,
    pairs: snapshot.pairs ?? emptyPairTotals(),
    pairBreakdownUnavailable,
  };
}

function pairLabel(pair: AssetPair | undefined): string {
  return pair ?? "legacy";
}

function fmt(value: number, digits = 2): string {
  return value.toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function fmtInt(value: number): string {
  return value.toLocaleString("en-US");
}

function fmtMusdc(value: number): string {
  return value.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  });
}

function short(signature: string): string {
  return `${signature.slice(0, 5)}…${signature.slice(-4)}`;
}

function iso(ts: number): string {
  return new Date(ts * 1000).toISOString().replace(".000Z", "Z");
}

function StatusChip({ status }: { status: RoundView["status"] }) {
  return <span className={`status status-${status}`}>{status}</span>;
}

function CohortTable({
  cohorts,
}: {
  cohorts: Record<"builder" | "agent" | "external", CohortStats>;
}) {
  const rows: Array<{ label: string; cohort: "builder" | "agent" | "external" }> = [
    { label: "Builder wallets (devnet)", cohort: "builder" },
    { label: "Agent wallets (devnet)", cohort: "agent" },
    { label: "External testers (devnet)", cohort: "external" },
  ];
  return (
    <div className="panel">
      <table>
        <thead>
          <tr>
            <th className="left">Cohort</th>
            <th title="Unique wallets that swapped or deposited liquidity; wallets, never asserted unique humans">
              Wallets
            </th>
            <th>Swaps</th>
            <th>mUSDC volume</th>
            <th>Fees (mUSDC)</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ label, cohort }) => (
            <tr key={cohort}>
              <td className="left text-label">{label}</td>
              <td>{fmtInt(cohorts[cohort].wallets)}</td>
              <td>{fmtInt(cohorts[cohort].swaps)}</td>
              <td>{fmtMusdc(cohorts[cohort].volumeMusdc)}</td>
              <td>{fmtMusdc(cohorts[cohort].feesMusdc)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function PairTable({ pairs }: { pairs: Record<AssetPair, PairStats> }) {
  return (
    <div className="panel">
      <table>
        <thead>
          <tr>
            <th className="left">Pair</th>
            <th>Rounds</th>
            <th title="Unique wallets that swapped or deposited liquidity on this pair">Wallets</th>
            <th>Swaps</th>
            <th>mUSDC volume</th>
            <th>Fees (mUSDC)</th>
            <th title="1% fee accrued to the protocol DAO vault">Protocol fee</th>
            <th title="1% creator fee paid by non-builder wallets">Creator fee</th>
          </tr>
        </thead>
        <tbody>
          {ASSET_PAIRS.map((pair) => (
            <tr key={pair}>
              <td className="left">{pair}</td>
              <td>{fmtInt(pairs[pair].rounds)}</td>
              <td>{fmtInt(pairs[pair].wallets)}</td>
              <td>{fmtInt(pairs[pair].swaps)}</td>
              <td>{fmtMusdc(pairs[pair].volumeMusdc)}</td>
              <td>{fmtMusdc(pairs[pair].feesMusdc)}</td>
              <td>{fmtMusdc(pairs[pair].protocolFeesMusdc)}</td>
              <td>{fmtMusdc(pairs[pair].creatorFeesMusdc)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function RoundTable({
  rounds,
  showAll,
  onToggleShowAll,
}: {
  rounds: RoundView[];
  showAll: boolean;
  onToggleShowAll: () => void;
}) {
  const visible = showAll ? rounds : rounds.slice(0, DEFAULT_VISIBLE_ROUNDS);
  return (
    <div className="panel">
      <table>
        <thead>
          <tr>
            <th className="left">Round (UTC)</th>
            <th className="left">Pair</th>
            <th className="left">Status</th>
            <th className="left">Winner</th>
            <th title="Pyth open price for the round pair, from the decision-proof store when published">
              Strike (open)
            </th>
            <th title="Pyth close price for the round pair at T+900">Close</th>
            <th>Swaps</th>
            <th>Volume</th>
            <th className="left">Resolve tx</th>
            <th className="left">Claim tx</th>
            <th className="left">Market</th>
          </tr>
        </thead>
        <tbody>
          {visible.map((round) => (
            <tr key={`${round.pair}:${round.roundId}:${round.marketPda || "proof-only"}`}>
              <td className="left" title={round.name}>
                {round.roundId}
              </td>
              <td className="left">{pairLabel(round.pair)}</td>
              <td className="left" title={round.statusReason ?? undefined}>
                <StatusChip status={round.status} />
              </td>
              <td className="left">
                {round.winner ? (
                  <span className={round.winner === "UP" ? "winner-up" : "winner-down"}>
                    {round.winner}
                  </span>
                ) : (
                  "—"
                )}
              </td>
              <td title={round.pyth?.openFeedTime ?? undefined}>
                {round.pyth?.openPrice ?? (
                  <span
                    title={round.pyth ? "Open price omitted" : "Pyth evidence not published yet"}
                  >
                    —
                  </span>
                )}
              </td>
              <td title={round.pyth?.closeFeedTime ?? undefined}>
                {round.pyth?.closePrice ?? (
                  <span
                    title={round.pyth ? "Close price omitted" : "Pyth evidence not published yet"}
                  >
                    —
                  </span>
                )}
              </td>
              <td>{fmtInt(round.swaps)}</td>
              <td>{fmtMusdc(round.volumeMusdc)}</td>
              <td className="left">
                {round.resolveTx ? (
                  <a href={SOLSCAN_TX(round.resolveTx)} target="_blank" rel="noreferrer">
                    {short(round.resolveTx)}
                  </a>
                ) : round.status === "void" ? (
                  <span style={{ color: "var(--err)" }} title={round.statusReason ?? undefined}>
                    voided
                  </span>
                ) : round.status === "pending" ? (
                  <span title="Round ended; on-chain resolution is pending">pending</span>
                ) : (
                  "—"
                )}
              </td>
              <td className="left">
                {round.claimTx ? (
                  <a href={SOLSCAN_TX(round.claimTx)} target="_blank" rel="noreferrer">
                    {short(round.claimTx)}
                  </a>
                ) : (
                  "—"
                )}
              </td>
              <td className="left">
                {round.marketPda ? (
                  <a href={SOLSCAN_ACCOUNT(round.marketPda)} target="_blank" rel="noreferrer">
                    {short(round.marketPda)}
                  </a>
                ) : (
                  <span title="The operator voided this round before market creation">
                    not created
                  </span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {rounds.length > DEFAULT_VISIBLE_ROUNDS && (
        <div className="table-footer-bar">
          <span>
            Showing {visible.length} of {rounds.length} matching rounds
          </span>
          <button type="button" className="filter-pill" onClick={onToggleShowAll}>
            {showAll ? `Show latest ${DEFAULT_VISIBLE_ROUNDS}` : `Show all ${rounds.length} rounds`}
          </button>
        </div>
      )}
    </div>
  );
}

function directionLabel(direction: string): string {
  switch (direction) {
    case "usdcToYes":
      return "Buy UP";
    case "usdcToNo":
      return "Buy DOWN";
    case "yesToUsdc":
      return "Sell UP";
    case "noToUsdc":
      return "Sell DOWN";
    default:
      return direction;
  }
}

function SwapTable({ swaps }: { swaps: Snapshot["recentSwaps"] }) {
  if (swaps.length === 0) {
    return (
      <div className="panel">
        <table>
          <tbody>
            <tr>
              <td
                className="left text-label"
                style={{ padding: "14px 12px", color: "var(--muted)" }}
              >
                No swaps indexed for this selection yet.
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    );
  }
  return (
    <div className="panel">
      <table>
        <thead>
          <tr>
            <th className="left">Tx</th>
            <th className="left">Wallet</th>
            <th className="left">Cohort</th>
            <th className="left">Pair</th>
            <th className="left">Direction</th>
            <th>Amount in</th>
            <th>USDC leg (mUSDC)</th>
            <th>Fee (mUSDC)</th>
            <th className="left">Time (UTC)</th>
          </tr>
        </thead>
        <tbody>
          {swaps.map((swap) => (
            <tr key={swap.signature}>
              <td className="left">
                <a href={SOLSCAN_TX(swap.signature)} target="_blank" rel="noreferrer">
                  {short(swap.signature)}
                </a>
              </td>
              <td className="left">
                <a href={SOLSCAN_ACCOUNT(swap.wallet)} target="_blank" rel="noreferrer">
                  {short(swap.wallet)}
                </a>
              </td>
              <td className="left">{swap.cohort}</td>
              <td className="left">{pairLabel(swap.pair)}</td>
              <td className="left">{directionLabel(swap.direction)}</td>
              <td>{fmtMusdc(Number(swap.amountInRaw) / 1e6)}</td>
              <td>{fmtMusdc(Number(swap.volumeRaw) / 1e6)}</td>
              <td>{fmtMusdc(Number(swap.feeRaw) / 1e6)}</td>
              <td className="left">{swap.blockTime ? iso(swap.blockTime) : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function StatsClient({ initial }: { initial: Snapshot }) {
  const [snapshot, setSnapshot] = useState<ClientSnapshot>(() => normalizeSnapshot(initial));
  const [selectedPair, setSelectedPair] = useState<AssetPair | "ALL">("ALL");
  const [showAllRounds, setShowAllRounds] = useState(false);

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      let status: string = "syncing";
      try {
        const response = await fetch("/api/stats", { cache: "no-store" });
        if (response.ok) {
          const data = (await response.json()) as Snapshot;
          if (!stop) {
            setSnapshot(normalizeSnapshot(data));
            status = data.collector.syncStatus;
          }
        }
      } catch {
        // transient fetch failure: keep last snapshot, try again next tick
      }
      if (!stop) {
        timer = setTimeout(tick, status === "synced" ? 15_000 : 5_000);
      }
    };
    timer = setTimeout(tick, snapshot.collector.syncStatus === "synced" ? 15_000 : 3_000);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, []);

  const { totals, cohorts, collector } = snapshot;
  const filteredRounds =
    selectedPair === "ALL"
      ? snapshot.rounds
      : snapshot.rounds.filter((r) => r.pair === selectedPair);
  const filteredSwaps =
    selectedPair === "ALL"
      ? snapshot.recentSwaps
      : snapshot.recentSwaps.filter((s) => s.pair === selectedPair);

  return (
    <>
      <div className="aurora" aria-hidden="true">
        <i />
        <i />
      </div>
      <main className="page">
        <header className="topbar">
          <a className="topbar-brand" href={TRADE_UI_URL} aria-label="Back to ODDSAY Home">
            <svg viewBox="0 0 32 32" width="26" height="26" aria-hidden="true">
              <rect width="32" height="32" rx="8" fill="#0b0e14" stroke="rgba(255,255,255,0.14)" />
              <circle cx="16" cy="16" r="8.5" fill="none" stroke="#5eead4" strokeWidth="2.4" />
              <path d="M16 7.5 A8.5 8.5 0 0 1 24.5 16 L16 16 Z" fill="#d6adf2" />
            </svg>
            <span>ODDSAY</span>
            <span className="badge-net">DEVNET STATS</span>
          </a>

          <nav className="topbar-nav" aria-label="Primary navigation">
            <a href={TRADE_UI_URL}>Terminal</a>
            <a href={`${TRADE_UI_URL}/docs#pillars`}>Architecture</a>
            <a href={`${TRADE_UI_URL}/docs#how-it-works`}>Workflow</a>
            <a href={`${TRADE_UI_URL}/docs`}>Docs &amp; FAQ</a>
            <a className="active" href="#top">
              Stats
            </a>
          </nav>

          <div className="topbar-meta">
            <span className="sync-pill" title="Live Solana devnet collector sync state">
              <span
                className={`live-dot ${collector.syncStatus === "synced" ? "" : "warn"}`}
                aria-hidden="true"
              />
              {collector.syncStatus === "synced" ? "Live · 15s" : collector.syncStatus}
            </span>
            <a className="back-btn" href={TRADE_UI_URL}>
              ← Back to ODDSAY
            </a>
          </div>
        </header>

        <div className="banner" role="note">
          Devnet demo data — test trades, not paying demand. All wallets, trades, volume and fees
          are devnet test activity.
        </div>

        <section className="hero-compact" id="top">
          <span className="hero-eyebrow">
            <span className="live-dot" aria-hidden="true" />
            Solana Devnet · PREDICT pm-AMM · Verifiable Pyth Proofs
          </span>
          <h1>
            ODDSAY <span className="serif-it grad-text">on-chain telemetry</span>
          </h1>
          <p className="subtitle">
            Live devnet activity across 15-minute SOL/USD, BTC/USD, ETH/USD, XAU/USD, and EUR/USD
            protection markets — decoded directly from on-chain pm-AMM transactions and keeper
            settlement proofs.
          </p>
        </section>

        <div className="banner" role="note">
          <span>
            Devnet telemetry — builder, agent-lane, and external tester trades in mUSDC (test
            assets, not mainnet TVL).
          </span>
          <a href={TRADE_UI_URL}>Launch trading desk →</a>
        </div>

        <p className="note">
          Wallet counts measure unique participating addresses (never asserted as unique humans).
          Polls Solana devnet every 15 seconds.
        </p>

        <div className="cards">
          <div className="card">
            <div className="value">{fmtInt(totals.rounds)}</div>
            <div className="label">Total Rounds</div>
          </div>
          <div className="card">
            <div className="value mint">{fmtInt(totals.roundsResolved + totals.roundsClaimed)}</div>
            <div className="label">Settled On Chain</div>
          </div>
          <div className="card">
            <div className="value">{fmtInt(totals.swaps)}</div>
            <div className="label">Devnet Swaps</div>
          </div>
          <div className="card">
            <div className="value">{fmtInt(totals.wallets)}</div>
            <div className="label">Unique Wallets</div>
          </div>
          <div className="card">
            <div className="value violet">{fmtMusdc(totals.volumeMusdc)}</div>
            <div className="label">mUSDC Volume</div>
          </div>
          <div className="card">
            <div className="value">{fmtMusdc(totals.feesMusdc)}</div>
            <div className="label">Fees Generated</div>
          </div>
        </div>

        <p className="note">
          Standard external &amp; agent swaps carry a 2% USDC-leg fee split 50% protocol DAO (1%) /
          50% market creator (1%). Builder/keeper self-swaps carry only the 1% protocol DAO fee (0%
          creator fee), so markets traded solely by the keeper show Creator fee 0.00. Total
          collected: {fmtMusdc(totals.protocolFeesMusdc)} mUSDC protocol +{" "}
          {fmtMusdc(totals.creatorFeesMusdc)} mUSDC creator. Claims carry 0% fee.
        </p>

        <div className="section-head">
          <h2>By cohort (all figures devnet)</h2>
        </div>
        <CohortTable cohorts={cohorts} />

        <div className="section-head">
          <h2>By pair (all figures devnet)</h2>
        </div>
        {snapshot.pairBreakdownUnavailable ? (
          <p className="note">
            Pair breakdown is unavailable while this browser session is receiving a legacy
            pre-multi-asset API snapshot; aggregate totals above remain unchanged.
          </p>
        ) : (
          <PairTable pairs={snapshot.pairs} />
        )}

        <div className="section-head">
          <h2>Rounds ({fmtInt(filteredRounds.length)})</h2>
          <div className="filter-bar" role="group" aria-label="Filter by asset pair">
            <button
              type="button"
              className={`filter-pill ${selectedPair === "ALL" ? "active" : ""}`}
              onClick={() => {
                setSelectedPair("ALL");
                setShowAllRounds(false);
              }}
            >
              All ({snapshot.rounds.length})
            </button>
            {ASSET_PAIRS.map((pair) => (
              <button
                key={pair}
                type="button"
                className={`filter-pill ${selectedPair === pair ? "active" : ""}`}
                onClick={() => {
                  setSelectedPair(pair);
                  setShowAllRounds(false);
                }}
              >
                {pair} ({snapshot.pairs[pair].rounds})
              </button>
            ))}
          </div>
        </div>
        <p className="note">
          Rule: 900-second rounds at UTC quarter-hour boundaries, UP if close ≥ open (tie → UP). If
          a Pyth oracle feed is stale or missing evidence at open/close, the keeper refuses to
          substitute a bad price and marks the round void rather than guessing a winner. When the
          proof store is configured, operator-voided rounds that never reached market creation are
          included and shown as not created rather than remaining pending forever.
        </p>
        <RoundTable
          rounds={filteredRounds}
          showAll={showAllRounds}
          onToggleShowAll={() => setShowAllRounds((v) => !v)}
        />

        <div className="section-head">
          <h2>Recent swaps ({filteredSwaps.length})</h2>
        </div>
        <SwapTable swaps={filteredSwaps} />

        <p className="sync">
          collector: {collector.syncStatus} · last sync {collector.lastSyncAt ?? "never"} · markets
          tracked {collector.marketsTracked} · txs indexed {collector.transactionsIndexed}
          {collector.syncError ? ` · last sync error: ${collector.syncError}` : ""}
        </p>

        <footer>
          <div>
            Sources (read-only): Solana devnet RPC <code>https://api.devnet.solana.com</code> ·
            pm-AMM program <code>GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y</code> · mUSDC mint{" "}
            <code>3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ</code> (6 decimals).{" "}
            {snapshot.proofStore.note} ({snapshot.proofStore.rounds} round proof
            {snapshot.proofStore.rounds === 1 ? "" : "s"} loaded.)
          </div>
          <div className="footer-links">
            <a href={TRADE_UI_URL}>← Back to ODDSAY Terminal</a>
            <a href={`${TRADE_UI_URL}/docs`}>Technical Docs &amp; FAQ</a>
            <a href={`${TRADE_UI_URL}/docs#demo`}>Demo &amp; E2E Verification</a>
          </div>
        </footer>
      </main>
    </>
  );
}
