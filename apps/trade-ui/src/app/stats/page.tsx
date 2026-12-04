import Link from "next/link";

export const metadata = {
  title: "ODDSAY — Live Devnet Stats",
  description:
    "On-chain pm-AMM rounds, swaps, autonomous market agents, and settlement proofs on Solana devnet.",
};

export default function StatsPage() {
  return (
    <div
      className="page"
      style={{ paddingBottom: "calc(64px + env(safe-area-inset-bottom, 0px))" }}
    >
      <header className="topbar">
        <Link className="brand" href="/">
          <svg width="26" height="26" viewBox="0 0 32 32" aria-hidden="true">
            <rect width="32" height="32" rx="8" fill="#0b0e14" stroke="rgba(255,255,255,0.14)" />
            <circle cx="16" cy="16" r="8.5" fill="none" stroke="#14f195" strokeWidth="2.4" />
            <path d="M16 7.5 A8.5 8.5 0 0 1 24.5 16 L16 16 Z" fill="#9945ff" />
          </svg>
          <span>ODDSAY</span>
          <span className="badge net">STATS</span>
        </Link>

        <nav className="topbar-nav" aria-label="Stats navigation">
          <Link href="/#market-terminal">Terminal</Link>
          <Link href="/#live-round">Trade</Link>
          <Link href="/#perp-shield-panel">Shield</Link>
          <Link href="/docs">Docs</Link>
        </nav>

        <div className="topbar-meta">
          <Link className="clock-pill" href="/#market-terminal">
            ← Back to Terminal
          </Link>
        </div>
      </header>

      <main style={{ width: "100%", flex: 1 }}>
        <iframe
          src="https://oddsay-stats.sieralabs.com/"
          title="ODDSAY Devnet Stats Dashboard"
          style={{
            width: "100%",
            height: "calc(100dvh - 128px)",
            minHeight: "620px",
            border: 0,
            display: "block",
            background: "#05070b",
          }}
        />
      </main>
    </div>
  );
}
