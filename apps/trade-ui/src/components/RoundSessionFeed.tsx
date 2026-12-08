"use client";

import { useEffect, useMemo, useState } from "react";
import type { SupportedPair } from "@/lib/pairs";
import type { TxReceipt } from "@/lib/views";

interface RecentSwap {
  signature: string;
  blockTime: number | null;
  wallet: string;
  marketPda: string;
  direction: "usdcToYes" | "usdcToNo";
  amountInRaw: string;
  pair: string;
  cohort: "builder" | "agent" | "external";
}

function shortAddr(addr: string): string {
  return addr.length > 10 ? `${addr.slice(0, 4)}…${addr.slice(-4)}` : addr;
}

function relTime(blockTime: number | null, nowSec: number): string {
  if (!blockTime) return "recent";
  const diff = Math.max(0, nowSec - blockTime);
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  return `${Math.floor(diff / 3600)}h ago`;
}

function cohortLabel(cohort: RecentSwap["cohort"]): { text: string; cls: string } {
  if (cohort === "agent") return { text: "AUTONOMOUS AGENT", cls: "agent" };
  if (cohort === "builder") return { text: "KEEPER", cls: "builder" };
  return { text: "TRADER", cls: "external" };
}

export default function RoundSessionFeed({
  pair,
  activeMarket,
  walletAddress,
  receipts = [],
}: {
  pair: SupportedPair;
  activeMarket: string | null;
  walletAddress: string | null;
  receipts?: TxReceipt[];
}) {
  const [swaps, setSwaps] = useState<RecentSwap[]>([]);
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch("/api/stats", { cache: "no-store" });
        if (!res.ok) return;
        const d = (await res.json()) as { available?: boolean; recentSwaps?: RecentSwap[] };
        if (alive && d.available && Array.isArray(d.recentSwaps)) {
          setSwaps(d.recentSwaps);
        }
      } catch {}
    };
    void load();
    const id = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, 15_000);
    const clk = setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 5_000);
    return () => {
      alive = false;
      clearInterval(id);
      clearInterval(clk);
    };
  }, [receipts.length]);

  const mergedSwaps = useMemo(() => {
    const indexedSigs = new Set(swaps.map((s) => s.signature));
    const localSwaps: RecentSwap[] = [];
    if (walletAddress) {
      for (const r of receipts) {
        if (r.kind !== "swap" || !r.signature || indexedSigs.has(r.signature)) continue;
        if ((r.pair ?? "SOL/USD") !== pair) continue;
        if (r.debitMicro === undefined || r.debitMicro <= 0n) continue;
        localSwaps.push({
          signature: r.signature,
          blockTime: Math.floor(r.at / 1000),
          wallet: walletAddress,
          marketPda: r.marketPda ?? "",
          direction: r.side === "DOWN" ? "usdcToNo" : "usdcToYes",
          amountInRaw: r.debitMicro.toString(),
          pair,
          cohort: "external",
        });
      }
    }
    return [...localSwaps, ...swaps].sort((a, b) => (b.blockTime ?? 0) - (a.blockTime ?? 0));
  }, [swaps, receipts, walletAddress, pair, activeMarket]);

  const currentRoundSwaps = activeMarket
    ? mergedSwaps.filter((x) => x.marketPda === activeMarket)
    : [];
  const pairSwaps = mergedSwaps.filter((x) => x.pair === pair);
  const rows = (currentRoundSwaps.length > 0 ? currentRoundSwaps : pairSwaps).slice(0, 6);
  const scopeLabel =
    currentRoundSwaps.length > 0
      ? `Current round (${currentRoundSwaps.length} live)`
      : `Recent ${pair} swaps`;

  return (
    <section className="panel session-feed-panel" aria-label="Live session activity">
      <div className="panel-head">
        <div className="panel-title-wrap">
          <h3 className="panel-title">
            Live Session Activity <span className="badge net">{pair}</span>
          </h3>
          <span className="badge live">{scopeLabel}</span>
        </div>
        <span className="fine">
          On-chain devnet tape — autonomous bots &amp; human traders transparently labeled
        </span>
      </div>

      {rows.length === 0 ? (
        <div className="notice" style={{ marginTop: 10 }}>
          Waiting for the first on-chain swap on {pair} — place a trade above or wait for the
          autonomous agents.
        </div>
      ) : (
        <div className="session-feed-list">
          {rows.map((row) => {
            const side = row.direction === "usdcToYes" ? "UP" : "DOWN";
            const amt = (Number(row.amountInRaw) / 1_000_000).toFixed(2);
            const tag = cohortLabel(row.cohort);
            const isYou = walletAddress && row.wallet === walletAddress;
            const href = `https://solscan.io/tx/${row.signature}?cluster=devnet`;
            return (
              <div key={row.signature} className="session-feed-row">
                <span className={`sf-cohort ${tag.cls}`}>{tag.text}</span>
                <span className="sf-wallet mono">
                  {shortAddr(row.wallet)}
                  {isYou ? " (You)" : ""}
                </span>
                <span className={`sf-side ${side.toLowerCase()}`}>{side}</span>
                <span className="sf-amt mono">{amt} mUSDC</span>
                <span className="sf-time">{relTime(row.blockTime, nowSec)}</span>
                <a className="sf-tx" href={href} target="_blank" rel="noreferrer noopener">
                  Solscan ↗
                </a>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
