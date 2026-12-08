"use client";

import { useEffect, useState } from "react";
import type { SupportedPair } from "@/lib/pairs";

interface CompactStatsResponse {
  available: boolean;
  totals?: {
    rounds: number;
    roundsLive: number;
    roundsResolved: number;
    roundsClaimed: number;
    swaps: number;
    wallets: number;
    volumeMusdc: number;
    feesMusdc: number;
  };
  pairs?: Record<
    string,
    {
      rounds: number;
      swaps: number;
      volumeMusdc: number;
    }
  >;
}

const FEATURED_PAIRS: readonly SupportedPair[] = ["SOL/USD", "BTC/USD", "ETH/USD", "XAU/USD"];

function fmtInt(n: number | undefined): string {
  return typeof n === "number" ? n.toLocaleString("en-US") : "—";
}

function fmtMusdc(n: number | undefined): string {
  return typeof n === "number"
    ? n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : "—";
}

export default function ProtocolTelemetryStrip({
  onSelectPair,
}: {
  onSelectPair?: (pair: SupportedPair) => void;
}) {
  const [data, setData] = useState<CompactStatsResponse | null>(null);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    try {
      if (window.localStorage.getItem("oddsay.telemetry.expanded") === "1") {
        setExpanded(true);
      }
    } catch {}
  }, []);

  const toggleExpanded = () => {
    setExpanded((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem("oddsay.telemetry.expanded", next ? "1" : "0");
      } catch {}
      return next;
    });
  };

  useEffect(() => {
    let active = true;
    const load = async () => {
      if (typeof document !== "undefined" && document.hidden) return;
      try {
        const res = await fetch("/api/stats", { cache: "no-store" });
        if (!res.ok) return;
        const json = (await res.json()) as CompactStatsResponse;
        if (active && json.available) setData(json);
      } catch {
        // non-blocking landing telemetry
      }
    };
    void load();
    const timer = setInterval(() => void load(), 30_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);

  const totals = data?.totals;
  const settled = totals !== undefined ? totals.roundsResolved + totals.roundsClaimed : undefined;

  return (
    <section
      className={`telemetry-strip${expanded ? "" : " telemetry-strip-collapsed"}`}
      id="telemetry-stats"
      aria-label="Live devnet protocol statistics"
    >
      <div className="telemetry-head">
        <div className="telemetry-title">
          <span className="live-dot" aria-hidden="true" />
          <span>On-Chain Devnet Telemetry</span>
          <span className="badge net">PREDICT pm-AMM</span>
        </div>
        <div className="telemetry-pair-pills">
          {expanded &&
            FEATURED_PAIRS.map((pair) => {
              const p = data?.pairs?.[pair];
              return (
                <button
                  key={pair}
                  type="button"
                  className="telemetry-pair-chip"
                  onClick={() => onSelectPair?.(pair)}
                  title={`Switch terminal to ${pair}`}
                >
                  <span>{pair}</span>
                  {p && (
                    <span className="mono muted-num">
                      {p.rounds}r · {p.swaps}s
                    </span>
                  )}
                </button>
              );
            })}
          <a
            className="telemetry-cta"
            href="https://oddsay-stats.sieralabs.com"
            target="_blank"
            rel="noreferrer noopener"
          >
            Explore full stats &amp; proofs ↗
          </a>
          <button
            type="button"
            className="ghost telemetry-toggle-btn"
            aria-expanded={expanded}
            onClick={toggleExpanded}
          >
            {expanded ? "Hide ▴" : "Show ▾"}
          </button>
        </div>
      </div>

      {expanded && (
        <div className="telemetry-metrics">
          <div className="telemetry-metric">
            <div className="telemetry-label">On-Chain Rounds</div>
            <div className="telemetry-value">{fmtInt(totals?.rounds)}</div>
          </div>
          <div className="telemetry-metric">
            <div className="telemetry-label">Settled &amp; Claimed</div>
            <div className="telemetry-value mint">{fmtInt(settled)}</div>
          </div>
          <div className="telemetry-metric">
            <div className="telemetry-label">Devnet Swaps</div>
            <div className="telemetry-value">{fmtInt(totals?.swaps)}</div>
          </div>
          <div className="telemetry-metric">
            <div className="telemetry-label">mUSDC Volume</div>
            <div className="telemetry-value violet">{fmtMusdc(totals?.volumeMusdc)}</div>
          </div>
          <div className="telemetry-metric">
            <div className="telemetry-label">Unique Wallets</div>
            <div className="telemetry-value">{fmtInt(totals?.wallets)}</div>
          </div>
          <div className="telemetry-metric">
            <div className="telemetry-label">Fees Collected</div>
            <div className="telemetry-value">{fmtMusdc(totals?.feesMusdc)}</div>
          </div>
        </div>
      )}
    </section>
  );
}
