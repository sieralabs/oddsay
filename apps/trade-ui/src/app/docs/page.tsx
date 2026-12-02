import type { Metadata } from "next";
import Link from "next/link";
import ShowcaseSections from "@/components/ShowcaseSections";
import SiteFooter from "@/components/SiteFooter";

export const metadata: Metadata = {
  title: "ODDSAY — Technical Docs, Workflow & FAQ",
  description:
    "Protocol architecture, pm-AMM pricing invariants, 6-step hedging workflow, demo walkthroughs, and FAQ for ODDSAY on Solana devnet.",
};

export default function DocsPage() {
  return (
    <>
      <div className="aurora" aria-hidden="true">
        <i />
        <i />
      </div>
      <div className="gridlines" aria-hidden="true" />

      <main className="page">
        <header className="topbar">
          <Link className="topbar-brand" href="/" aria-label="ODDSAY Trade Terminal">
            <svg viewBox="0 0 32 32" width="26" height="26" aria-hidden="true">
              <rect width="32" height="32" rx="8" fill="#0b0e14" stroke="rgba(255,255,255,0.14)" />
              <circle cx="16" cy="16" r="8.5" fill="none" stroke="#14f195" strokeWidth="2.4" />
              <path d="M16 7.5 A8.5 8.5 0 0 1 24.5 16 L16 16 Z" fill="#9945ff" />
            </svg>
            <span>ODDSAY</span>
            <span className="badge net">DOCS</span>
          </Link>

          <nav className="topbar-nav" aria-label="Documentation sections">
            <Link href="/#live-desk">Terminal</Link>
            <a href="#pillars">Architecture</a>
            <a href="#how-it-works">Workflow</a>
            <a href="#demo">Demo</a>
            <a href="#faq">FAQ</a>
            <a href="https://oddsay-stats.sieralabs.com" target="_blank" rel="noreferrer noopener">
              Stats ↗
            </a>
          </nav>

          <div className="topbar-meta">
            <Link className="clock-pill" href="/#live-desk">
              ← Back to Terminal
            </Link>
          </div>
        </header>

        <section className="hero-stage" id="top">
          <span className="hero-eyebrow">
            <span className="live-dot" aria-hidden="true" />
            Protocol Architecture · 15m pm-AMM · Pyth Settlement Proof
          </span>
          <h1>
            ODDSAY <span className="serif-it grad-text">technical guide</span>
          </h1>
          <p className="tagline">
            Complete reference for ODDSAY&apos;s invariant quoting, perp-hedge math, crash-safe
            recovery locking, reproducible devnet E2E verification, and FAQ.
          </p>
          <div className="hero-ctas">
            <Link className="cta-primary" href="/#live-desk">
              ← Open Trading Terminal
            </Link>
            <a className="cta-secondary" href="#pillars">
              Architecture
            </a>
            <a className="cta-secondary" href="#how-it-works">
              6-Step Workflow
            </a>
            <a className="cta-secondary" href="#demo">
              Demo &amp; E2E
            </a>
          </div>
        </section>

        <ShowcaseSections />

        <SiteFooter />
      </main>
    </>
  );
}
