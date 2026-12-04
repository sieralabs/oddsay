import Link from "next/link";

export interface SiteFooterProps {
  /** Compact 3-card resource strip rendered above the footer on the main trading view. */
  showExplore?: boolean;
  /** Optional countdown (seconds) to the next 15-minute UTC boundary. */
  nextRoundHint?: number;
}

export default function SiteFooter({ showExplore = false, nextRoundHint }: SiteFooterProps) {
  return (
    <>
      {showExplore && (
        <section className="explore-section" aria-label="More from ODDSAY">
          <h2 className="explore-heading">More from ODDSAY</h2>
          <div className="explore-grid">
            <a
              className="explore-card"
              data-accent="analytics"
              href="https://oddsay-stats.sieralabs.com"
              target="_blank"
              rel="noreferrer noopener"
            >
              <span className="explore-eyebrow violet">ON-CHAIN ANALYTICS</span>
              <h3>Inspect devnet fills live.</h3>
              <p>
                Inspect live round settlement, pair volume, protocol vs creator fee splits, and
                Solscan proof transactions across all devnet rounds.
              </p>
              <span className="explore-link">Open stats dashboard ↗</span>
            </a>

            <Link className="explore-card" href="/docs#demo">
              <span className="explore-eyebrow">FOR BUILDERS &amp; BOTS</span>
              <h3>Verify curves &amp; E2E flow.</h3>
              <p>
                Audit fee-inclusive pm-AMM quoting, protected-floor sizing math, and reproducible
                automated Playwright devnet tests.
              </p>
              <span className="explore-link">Inspect workflow &amp; E2E →</span>
            </Link>

            <Link className="explore-card" href="/docs">
              <span className="explore-eyebrow">TECHNICAL DOCS</span>
              <h3>Every rule, explained.</h3>
              <p>
                How 15-minute UTC windows resolve against multi-asset Pyth feeds, why stale feeds
                stay voided rather than guessing, and full FAQ.
              </p>
              <span className="explore-link">Read the docs →</span>
            </Link>
          </div>
        </section>
      )}

      <footer className="site-footer" aria-label="ODDSAY links">
        <div className="footer-main">
          <div className="footer-brand">
            <Link className="topbar-brand" href="/#top" aria-label="ODDSAY Home">
              <svg viewBox="0 0 32 32" width="28" height="28" aria-hidden="true">
                <rect
                  width="32"
                  height="32"
                  rx="8"
                  fill="#0b0e14"
                  stroke="rgba(255,255,255,0.14)"
                />
                <circle cx="16" cy="16" r="8.5" fill="none" stroke="#5eead4" strokeWidth="2.4" />
                <path d="M16 7.5 A8.5 8.5 0 0 1 24.5 16 L16 16 Z" fill="#d6adf2" />
              </svg>
              <span>ODDSAY</span>
              <span className="badge net">DEVNET</span>
            </Link>

            <p className="footer-tagline">
              15-minute multi-asset protection markets (SOL, BTC, XAU) with a fee-aware hedger under
              every trade. Settled in devnet mUSDC via PREDICT pm-AMM and Pyth Oracle.
            </p>

            <div className="footer-chain-row">
              <span className="solana-pill">
                <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
                  <defs>
                    <linearGradient id="solGrad" x1="0%" y1="100%" x2="100%" y2="0%">
                      <stop offset="0%" stopColor="#5eead4" />
                      <stop offset="100%" stopColor="#d6adf2" />
                    </linearGradient>
                  </defs>
                  <path
                    fill="url(#solGrad)"
                    d="M4.2 16.4h13.6l2-2.2H6.2l-2 2.2zm0-6.6h13.6l2-2.2H6.2l-2 2.2zm15.6 1.1H6.2l-2 2.2h13.6l2-2.2z"
                  />
                </svg>
                <span>Built on Solana</span>
              </span>
              <span className="footer-disclaimer">
                Devnet play money only — missing oracle rounds stay PENDING.
              </span>
            </div>
          </div>

          <div className="footer-cols">
            <nav className="footer-col" aria-label="Product">
              <div className="footer-col-title">PRODUCT</div>
              <Link href="/#live-desk">Live Terminal</Link>
              <Link href="/#perp-shield">Perp Shield</Link>
              <Link href="/#claim-panel">Claim Winnings</Link>
              <Link href="/#replay-panel">Decision Proof</Link>
              <a
                href="https://oddsay-stats.sieralabs.com"
                target="_blank"
                rel="noreferrer noopener"
              >
                On-chain Stats ↗
              </a>
            </nav>

            <nav className="footer-col" aria-label="Resources">
              <div className="footer-col-title">RESOURCES</div>
              <Link href="/docs">Docs</Link>
              <Link href="/docs#pillars">Architecture</Link>
              <Link href="/docs#how-it-works">6-Step Workflow</Link>
              <Link href="/docs#demo">Demo &amp; E2E</Link>
              <Link href="/docs#faq">FAQ</Link>
            </nav>

            <nav className="footer-col" aria-label="Ecosystem">
              <div className="footer-col-title">ECOSYSTEM</div>
              <a
                className="footer-eco-row"
                href="https://explorer.solana.com/?cluster=devnet"
                target="_blank"
                rel="noreferrer noopener"
              >
                <span>Network</span>
                <span className="eco-handle">Solana Devnet</span>
              </a>
              <a
                className="footer-eco-row"
                href="https://www.pyth.network/"
                target="_blank"
                rel="noreferrer noopener"
              >
                <span>Oracle</span>
                <span className="eco-handle">Pyth Multi-Asset</span>
              </a>
              <a
                className="footer-eco-row"
                href="https://faucet.solana.com/"
                target="_blank"
                rel="noreferrer noopener"
              >
                <span>Faucet</span>
                <span className="eco-handle">devSOL Drip</span>
              </a>
              <a
                className="footer-eco-row"
                href="https://github.com/sieralabs/oddsay"
                target="_blank"
                rel="noreferrer noopener"
              >
                <span>GitHub</span>
                <span className="eco-handle">@sieralabs</span>
              </a>
            </nav>
          </div>
        </div>

        <div className="footer-colophon">
          <span>ODDSAY · BUILT ON SOLANA</span>
          <span>
            {typeof nextRoundHint === "number"
              ? `15M UTC ROUNDS · NEXT WINDOW IN ${nextRoundHint}S`
              : "15M MULTI-ASSET PROTECTION MARKETS"}
          </span>
        </div>
      </footer>
    </>
  );
}
