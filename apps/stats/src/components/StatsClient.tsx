"use client";

import { useEffect, useState } from "react";
import { ASSET_PAIRS, type AssetPair } from "@/lib/pairs";
import type { CohortStats, PairStats, RoundView, Snapshot } from "@/lib/types";

type ClientSnapshot = Snapshot & { pairBreakdownUnavailable?: boolean };

const SOLSCAN_TX = (signature: string) => `https://solscan.io/tx/${signature}?cluster=devnet`;
const SOLSCAN_ACCOUNT = (address: string) => `https://solscan.io/account/${address}?cluster=devnet`;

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

function short(signature: string): string {
  return `${signature.slice(0, 6)}…${signature.slice(-4)}`;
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
              <td className="left">{label}</td>
              <td>{fmtInt(cohorts[cohort].wallets)}</td>
              <td>{fmtInt(cohorts[cohort].swaps)}</td>
              <td>{fmt(cohorts[cohort].volumeMusdc)}</td>
              <td>{fmt(cohorts[cohort].feesMusdc)}</td>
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
            <th>Protocol half</th>
            <th>Creator half</th>
          </tr>
        </thead>
        <tbody>
          {ASSET_PAIRS.map((pair) => (
            <tr key={pair}>
              <td className="left">{pair}</td>
              <td>{fmtInt(pairs[pair].rounds)}</td>
              <td>{fmtInt(pairs[pair].wallets)}</td>
              <td>{fmtInt(pairs[pair].swaps)}</td>
              <td>{fmt(pairs[pair].volumeMusdc)}</td>
              <td>{fmt(pairs[pair].feesMusdc)}</td>
              <td>{fmt(pairs[pair].protocolFeesMusdc)}</td>
              <td>{fmt(pairs[pair].creatorFeesMusdc)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function RoundTable({ rounds }: { rounds: RoundView[] }) {
  return (
    <div className="panel">
      <table>
        <thead>
          <tr>
            <th className="left">Round</th>
            <th className="left">Pair</th>
            <th className="left">Status</th>
            <th className="left">Winner</th>
            <th title="Pyth open price for the round pair, from the decision-proof store when published">
              Strike (open)
            </th>
            <th title="Pyth close price for the round pair at T+900">Close</th>
            <th>Swaps</th>
            <th>Volume (mUSDC)</th>
            <th className="left">Resolve tx</th>
            <th className="left">Claim tx</th>
            <th className="left">Market</th>
          </tr>
        </thead>
        <tbody>
          {rounds.map((round) => (
            <tr key={round.marketPda}>
              <td className="left" title={round.name}>
                {round.roundId}
              </td>
              <td className="left">{pairLabel(round.pair)}</td>
              <td className="left">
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
                  <span title={round.pyth ? "" : "Pyth evidence not published yet"}>—</span>
                )}
              </td>
              <td title={round.pyth?.closeFeedTime ?? undefined}>
                {round.pyth?.closePrice ?? (
                  <span title={round.pyth ? "" : "Pyth evidence not published yet"}>—</span>
                )}
              </td>
              <td>{fmtInt(round.swaps)}</td>
              <td>{fmt(round.volumeMusdc)}</td>
              <td className="left">
                {round.resolveTx ? (
                  <a href={SOLSCAN_TX(round.resolveTx)} target="_blank" rel="noreferrer">
                    {short(round.resolveTx)}
                  </a>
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
                <a href={SOLSCAN_ACCOUNT(round.marketPda)} target="_blank" rel="noreferrer">
                  {short(round.marketPda)}
                </a>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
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
              <td className="left" style={{ padding: "14px 12px", color: "var(--muted)" }}>
                No swaps indexed on ODDSAY devnet markets yet.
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
              <td>{fmt(Number(swap.amountInRaw) / 1_000_000)}</td>
              <td>{fmt(Number(swap.volumeRaw) / 1_000_000)}</td>
              <td>{fmt(Number(swap.feeRaw) / 1_000_000)}</td>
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

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    // Polls the app's own /api/stats endpoint (never the RPC directly).
    // Faster while the collector is still indexing, then every 15 s.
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
  return (
    <main>
      <header>
        <h1>ODDSAY — devnet stats</h1>
        <p className="subtitle">
          15-minute SOL/USD, BTC/USD, ETH/USD, XAU/USD and EUR/USD rounds on the PREDICT pm-AMM,
          Solana devnet. Every figure below is read directly from chain.
        </p>
      </header>

      <div className="banner" role="note">
        Devnet demo data — test trades, not paying demand. All wallets, trades, volume and fees are
        devnet test activity.
      </div>
      <p className="note">
        Wallet counts are unique participating wallets — wallets, never asserted to be unique
        humans. Polls the public devnet RPC at most every 15 seconds.
      </p>

      <div className="cards">
        <div className="card">
          <div className="value">{fmtInt(totals.rounds)}</div>
          <div className="label">Rounds (devnet)</div>
        </div>
        <div className="card">
          <div className="value">{fmtInt(totals.roundsResolved + totals.roundsClaimed)}</div>
          <div className="label">Rounds resolved on chain</div>
        </div>
        <div className="card">
          <div className="value">{fmtInt(totals.swaps)}</div>
          <div className="label">Swaps (devnet)</div>
        </div>
        <div className="card">
          <div className="value">{fmtInt(totals.wallets)}</div>
          <div className="label">Participating wallets (devnet)</div>
        </div>
        <div className="card">
          <div className="value">{fmt(totals.volumeMusdc)}</div>
          <div className="label">mUSDC volume (devnet)</div>
        </div>
        <div className="card">
          <div className="value">{fmt(totals.feesMusdc)}</div>
          <div className="label">Fees generated, mUSDC (devnet)</div>
        </div>
      </div>
      <p className="note">
        Standard swaps carry a 2% fee (USDC leg) and builder test wallets 1%, split 50% protocol DAO
        / 50% market creator; ODDSAY creates its own markets, so it receives the creator half:{" "}
        {fmt(totals.creatorFeesMusdc)} mUSDC (protocol half {fmt(totals.protocolFeesMusdc)} mUSDC).
        Claims carry no protocol fee.
      </p>

      <h2>By cohort (all figures devnet)</h2>
      <CohortTable cohorts={cohorts} />

      <h2>By pair (all figures devnet)</h2>
      {snapshot.pairBreakdownUnavailable ? (
        <p className="note">
          Pair breakdown is unavailable while this browser session is receiving a legacy
          pre-multi-asset API snapshot; aggregate totals above remain unchanged.
        </p>
      ) : (
        <PairTable pairs={snapshot.pairs} />
      )}

      <h2>Rounds</h2>
      <p className="note">
        Rule: 900-second rounds at UTC boundaries for each supported pair, UP if close ≥ open, tie →
        UP. Resolution is authority-only (the operator resolves and posts the Pyth proof); if oracle
        data is stale or missing the round stays <strong>pending</strong> and is voided — a winner
        is never picked from bad data. Pyth open/close prices are shown when the decision-proof
        store publishes them for the round.
      </p>
      <RoundTable rounds={snapshot.rounds} />

      <h2>Recent swaps (devnet)</h2>
      <SwapTable swaps={snapshot.recentSwaps} />

      <p className="sync">
        collector: {collector.syncStatus} · last sync {collector.lastSyncAt ?? "never"} · markets
        tracked {collector.marketsTracked} · txs indexed {collector.transactionsIndexed}
        {collector.syncError ? ` · last sync error: ${collector.syncError}` : ""}
      </p>

      <footer>
        <p>
          Sources (read-only, public): Solana devnet RPC <code>https://api.devnet.solana.com</code>{" "}
          · pm-AMM program <code>GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y</code> · mUSDC mint{" "}
          <code>3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ</code> (6 decimals). Swaps, volume
          (USDC leg) and the 2% fees are decoded from pm-AMM transactions; nothing on this page is
          estimated or invented.
        </p>
        <p>
          {snapshot.proofStore.note} — {snapshot.proofStore.rounds} round proof
          {snapshot.proofStore.rounds === 1 ? "" : "s"} loaded.
        </p>
        <p>
          ODDSAY is a hackathon build for the Solana Foundation “Perps &amp; Prediction Markets”
          event. Devnet only, mock USDC, no real money.
        </p>
      </footer>
    </main>
  );
}
