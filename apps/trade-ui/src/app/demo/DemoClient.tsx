"use client";

import { useRef, useState } from "react";
import Link from "next/link";

const CHAPTERS = [
  { label: "0:00 Judging Pillars", time: 0 },
  { label: "0:07 Connect & Multi-Asset", time: 7 },
  { label: "0:23 Buy DOWN Protection", time: 23 },
  { label: "0:38 Receipt & 15m Resolve", time: 39 },
  { label: "0:55 Claim Winnings", time: 55 },
  { label: "1:13 Proof, Engine & Stats", time: 73 },
] as const;

export default function DemoClient() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [activeTime, setActiveTime] = useState(0);
  const [pitchOpen, setPitchOpen] = useState(false);
  const [techOpen, setTechOpen] = useState(false);

  const jumpVideo = (secs: number) => {
    setActiveTime(secs);
    const v = videoRef.current;
    if (!v) return;
    v.currentTime = secs;
    void v.play().catch(() => {});
  };

  return (
    <div
      className="page"
      style={{ paddingBottom: "calc(84px + env(safe-area-inset-bottom, 0px))" }}
    >
      <header className="topbar">
        <Link className="topbar-brand" href="/">
          <svg width="26" height="26" viewBox="0 0 32 32" aria-hidden="true">
            <rect width="32" height="32" rx="8" fill="#0b0e14" stroke="rgba(255,255,255,0.14)" />
            <circle cx="16" cy="16" r="8.5" fill="none" stroke="#14f195" strokeWidth="2.4" />
            <path d="M16 7.5 A8.5 8.5 0 0 1 24.5 16 L16 16 Z" fill="#9945ff" />
          </svg>
          <span>ODDSAY</span>
          <span className="badge net">DEMO</span>
        </Link>

        <nav className="topbar-nav" aria-label="Demo navigation">
          <Link href="/#live-desk">Terminal</Link>
          <Link href="/docs#pillars">Architecture</Link>
          <Link href="/docs#how-it-works">Workflow</Link>
          <Link href="/stats">Stats</Link>
          <Link href="/docs">Docs</Link>
        </nav>

        <div className="topbar-meta">
          <Link className="clock-pill" href="/#live-round">
            ← Back to Terminal
          </Link>
        </div>
      </header>

      <section className="hero-stage" id="top" style={{ paddingBottom: 24 }}>
        <span className="hero-eyebrow">
          <span className="live-dot" aria-hidden="true" />
          Full Hackathon Walkthrough · 1m 55s · Solana Devnet Live
        </span>
        <h1>
          ODDSAY <span className="serif-it grad-text">Demo &amp; Walkthrough</span>
        </h1>
        <p className="tagline">
          End-to-end live devnet walkthrough covering auto-funded onboarding, multi-asset pm-AMM
          quoting, Solflare signing, 15-minute Pyth settlement, Perp Shield, and Decision Proof.
        </p>
        <div className="hero-ctas">
          <Link className="cta-primary" href="/#live-round">
            Try Live Terminal →
          </Link>
          <Link className="cta-secondary" href="/stats">
            Live Devnet Stats
          </Link>
          <Link className="cta-secondary" href="/docs">
            Technical Docs
          </Link>
        </div>
      </section>

      <section className="card" aria-label="ODDSAY Demo Video Player" style={{ marginBottom: 22 }}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 10,
            marginBottom: 14,
          }}
        >
          <div className="card-title" style={{ margin: 0 }}>
            <span className="live-dot" aria-hidden="true" />
            ODDSAY End-to-End Product Demo (1080p)
            <span className="badge live">DEVNET VERIFIED</span>
          </div>
          <a
            className="ghost"
            href="/demo/oddsay-demo-en.mp4"
            download="ODDSAY-Demo-EN.mp4"
            style={{
              padding: "6px 12px",
              borderRadius: 999,
              fontSize: 12,
              textDecoration: "none",
              border: "1px solid rgba(255,255,255,0.14)",
            }}
          >
            Download MP4 (16 MB) ↓
          </a>
        </div>

        <div
          style={{
            borderRadius: 14,
            overflow: "hidden",
            border: "1px solid rgba(255,255,255,0.12)",
            background: "#05070b",
          }}
        >
          <video
            ref={videoRef}
            src="/demo/oddsay-demo-en.mp4"
            poster="/demo/oddsay-demo-poster.jpg"
            controls
            playsInline
            preload="metadata"
            style={{ width: "100%", display: "block", maxHeight: "72vh", background: "#05070b" }}
          />
        </div>

        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: 8,
            marginTop: 14,
          }}
          aria-label="Video chapters"
        >
          {CHAPTERS.map((ch) => (
            <button
              key={ch.time}
              type="button"
              onClick={() => jumpVideo(ch.time)}
              className={activeTime === ch.time ? "pill-btn" : "ghost"}
              style={{
                padding: "6px 12px",
                borderRadius: 999,
                fontSize: 12.5,
                cursor: "pointer",
              }}
            >
              {ch.label}
            </button>
          ))}
        </div>
      </section>

      <section
        className="sc-section"
        aria-label="Interactive Judge Walkthrough"
        style={{ paddingTop: 12 }}
      >
        <div className="sc-head">
          <span className="sc-eyebrow">60-Second Judge Test</span>
          <h2>
            Verify it yourself on <span className="serif-it grad-text">live devnet</span>
          </h2>
          <p className="sc-lead">
            Every round runs live on Solana devnet. Follow these steps without installing a browser
            extension, or connect Solflare / Phantom / WalletConnect.
          </p>
        </div>

        <div className="sc-grid-2">
          <article className="sc-demo-card">
            <button
              type="button"
              className="sc-demo-stage sc-demo-trigger"
              onClick={() => setPitchOpen((cur) => !cur)}
            >
              <div className="sc-demo-grid" aria-hidden="true" />
              <div className="sc-play-badge">
                <span className="sc-play-tri" aria-hidden="true" />
                <span>{pitchOpen ? "HIDE JUDGE PATH" : "OPEN 60S JUDGE PATH"}</span>
              </div>
              <span className="badge net">NO EXTENSION NEEDED</span>
            </button>
            <div className="sc-demo-body">
              <h3>Instant Burner &amp; Multi-Asset Trade</h3>
              <p>
                Fresh browser sessions receive starter devSOL + 50 mUSDC fallback automatically so
                you can test UP/DOWN pm-AMM trades and Perp Shield immediately.
              </p>
              {pitchOpen && (
                <ol className="sc-guide-steps">
                  <li>
                    <Link href="/#live-desk">Check auto-funded Burner Wallet</Link> — confirms SOL
                    gas + 50 mUSDC fallback.
                  </li>
                  <li>
                    <Link href="/#market-terminal">Pick SOL/USD, BTC/USD, ETH/USD, or XAU/USD</Link>{" "}
                    and execute Buy UP / Buy DOWN.
                  </li>
                  <li>
                    <Link href="/#perp-shield">Size a Perp Shield hedge</Link> with bounded max
                    debit upfront, then redeem in <Link href="/#claim-panel">Claim Winnings</Link>.
                  </li>
                </ol>
              )}
              <div className="sc-demo-actions">
                <Link className="pill-btn" href="/#live-round">
                  Open Trading Desk →
                </Link>
                <Link className="pill-btn ghost-link" href="/stats">
                  Inspect Live Stats
                </Link>
              </div>
            </div>
          </article>

          <article className="sc-demo-card">
            <button
              type="button"
              className="sc-demo-stage alt sc-demo-trigger"
              onClick={() => setTechOpen((cur) => !cur)}
            >
              <div className="sc-demo-grid" aria-hidden="true" />
              <div className="sc-play-badge">
                <span className="sc-play-tri" aria-hidden="true" />
                <span>{techOpen ? "HIDE E2E COMMANDS" : "OPEN E2E VERIFICATION"}</span>
              </div>
              <span className="badge live">ON-CHAIN PROOF</span>
            </button>
            <div className="sc-demo-body">
              <h3>Keeper, Agents &amp; Decision Proof</h3>
              <p>
                Autonomous devnet agents (C/D/E) trade continuously alongside real users while
                Decision Proof hashes every forecast and Pyth close signature.
              </p>
              {techOpen && (
                <ol className="sc-guide-steps">
                  <li>
                    <Link href="/#replay-panel">Open Decision Proof &amp; Replay</Link> on the main
                    desk to inspect round commitments.
                  </li>
                  <li>
                    Run <code>npm run lane -- verify &lt;round-dir&gt;</code> to cryptographically
                    re-hash Brier scores &amp; round receipts.
                  </li>
                  <li>
                    Explore full documentation &amp; REST API endpoints in{" "}
                    <Link href="/docs">GitBook Docs</Link>.
                  </li>
                </ol>
              )}
              <div className="sc-demo-actions">
                <Link className="pill-btn" href="/#replay-panel">
                  View Decision Proof →
                </Link>
                <Link className="pill-btn ghost-link" href="/docs">
                  Read Docs
                </Link>
              </div>
            </div>
          </article>
        </div>
      </section>
    </div>
  );
}
