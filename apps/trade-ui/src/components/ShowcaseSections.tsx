"use client";
/**
 * Flagship showcase sections:
 *   - PartnerTicker: branded marquee strip (Solana Devnet, PREDICT pm-AMM,
 *     Pyth SOL/USD, Helius RPC, OrbitFlare RPC, Phoenix, Solflare, TypeScript)
 *   - ShowcaseSections: Architecture Pillars, 6-step Workflow, Interactive Demo
 *     Walkthroughs + Command Copy, Built-For Participants, and FAQ Accordion.
 */
import { useEffect, useRef, useState } from "react";
import Link from "next/link";

interface TickerItem {
  name: string;
  tag: string;
  icon: React.ReactNode;
}

const TICKER_ITEMS: readonly TickerItem[] = [
  {
    name: "Solana Devnet",
    tag: "L1 SETTLEMENT",
    icon: (
      <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
        <path d="M5 7h12l2-2.5H7L5 7Zm0 10h12l2-2.5H7L5 17Zm2-5h12l-2 2.5H5L7 12Z" fill="#5eead4" />
      </svg>
    ),
  },
  {
    name: "PREDICT pm-AMM",
    tag: "CURVE POOL",
    icon: (
      <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
        <path
          d="M4 18C7 10 11 7 20 6"
          fill="none"
          stroke="#d6adf2"
          strokeWidth="2.2"
          strokeLinecap="round"
        />
        <circle cx="11.5" cy="10.2" r="2.2" fill="#5eead4" />
      </svg>
    ),
  },
  {
    name: "Pyth Multi-Asset Feeds",
    tag: "ORACLE PROOF",
    icon: (
      <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
        <path
          d="M12 3 19 8.5v7L12 21l-7-5.5v-7L12 3Z"
          fill="none"
          stroke="#d6adf2"
          strokeWidth="1.9"
        />
        <circle cx="12" cy="12" r="2.5" fill="#d6adf2" />
      </svg>
    ),
  },
  {
    name: "Helius RPC",
    tag: "DEVNET NODE",
    icon: (
      <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
        <circle cx="12" cy="12" r="4" fill="#fb923c" />
        <path
          d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2.2 2.2M16.8 16.8 19 19M19 5l-2.2 2.2M7.2 16.8 5 19"
          stroke="#fdba74"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
      </svg>
    ),
  },
  {
    name: "OrbitFlare RPC",
    tag: "HIGH AVAILABILITY",
    icon: (
      <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
        <ellipse
          cx="12"
          cy="12"
          rx="9"
          ry="4.2"
          transform="rotate(-24 12 12)"
          fill="none"
          stroke="#7dd3fc"
          strokeWidth="1.8"
        />
        <circle cx="16.5" cy="9" r="2.2" fill="#5eead4" />
      </svg>
    ),
  },
  {
    name: "Phoenix Reference",
    tag: "SPOT BENCHMARK",
    icon: (
      <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
        <path
          d="M12 3c2.5 3.6 5.5 6.3 5.5 10.5a5.5 5.5 0 1 1-11 0C6.5 9.8 9.2 7.2 12 3Z"
          fill="none"
          stroke="#34d399"
          strokeWidth="2"
        />
        <circle cx="12" cy="14" r="2" fill="#34d399" />
      </svg>
    ),
  },
  {
    name: "Solflare Adapter",
    tag: "WALLET SPEC",
    icon: (
      <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
        <path
          d="M6 15.5 11.5 4 18 9.5 12.5 20 6 15.5Z"
          fill="none"
          stroke="#fbbf24"
          strokeWidth="1.9"
          strokeLinejoin="round"
        />
      </svg>
    ),
  },
  {
    name: "TypeScript End-to-End",
    tag: "STRICT SDK",
    icon: (
      <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
        <rect x="3" y="3" width="18" height="18" rx="4" fill="#3178c6" />
        <path
          d="M7.5 10.5h4.2M9.6 10.5v6.5M14.2 16.4c.5.5 1.3.7 2.1.7 1 0 1.7-.4 1.7-1.2 0-.7-.5-1-1.6-1.3-.9-.2-1.9-.6-1.9-1.7 0-1 .8-1.7 2-1.7.7 0 1.4.2 1.8.5"
          fill="none"
          stroke="#fff"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    ),
  },
];

export function PartnerTicker() {
  useEffect(() => {
    const root = document.documentElement;
    const updateViewportInlineSize = () => {
      root.style.setProperty("--viewport-inline-size", `${root.clientWidth}px`);
    };
    updateViewportInlineSize();
    const observer = new ResizeObserver(updateViewportInlineSize);
    observer.observe(root);
    return () => observer.disconnect();
  }, []);

  return (
    <div className="ticker-wrap" aria-label="Infrastructure and ecosystem partners">
      <div className="ticker-track">
        {[0, 1].map((dup) => (
          <div key={dup} className="ticker-group" aria-hidden={dup === 1}>
            {TICKER_ITEMS.map((item) => (
              <div key={`${dup}-${item.name}`} className="ticker-item">
                <span className="ticker-logo">{item.icon}</span>
                <span className="ticker-name">{item.name}</span>
                <span className="ticker-tag">{item.tag}</span>
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

const WORKFLOW_STEPS = [
  {
    num: "01",
    title: "Auto-funded devnet burner",
    body: "Opening the desk generates a browser keypair stored locally and requests 1,000 mUSDC plus devnet SOL from the faucet — zero wallet install or mainnet risk.",
  },
  {
    num: "02",
    title: "Deterministic 15-min UTC clock",
    body: "Rounds align strictly to 900-second boundaries (:00, :15, :30, :45 UTC). Live Pyth SOL/USD open evidence sets the strike price for UP vs DOWN settlement.",
  },
  {
    num: "03",
    title: "Perp Shield risk sizing",
    body: "Enter simulated SOL perp exposure and entry price to calculate the exact binary ticket count, maximum all-in debit (2% fee included), and protected floor.",
  },
  {
    num: "04",
    title: "One-tap quote & guarded swap",
    body: "Every buy carries an explicit minimum-output token guard checked on-chain. If liquidity shifts past your tolerance, the swap reverts instead of under-delivering.",
  },
  {
    num: "05",
    title: "Signed Pyth close proof",
    body: "At expiry, resolution checks signed Pyth open/close evidence. UP wins if close ≥ open (ties resolve UP); missing close data remains PENDING cleanly.",
  },
  {
    num: "06",
    title: "Zero-fee ticket claim",
    body: "Winning UP or DOWN tickets redeem at 1.000000 mUSDC per token directly from the Claim panel with zero claim protocol fee and instant Solscan verification.",
  },
] as const;

const FAQ_ITEMS = [
  {
    q: "How do 15-minute rounds stay fair and deterministic?",
    a: "Every production ODDSAY round derives its PDA from the UTC 900-second bucket (T / 900) and the verified builder authority. Outcomes follow one fixed rule: UP wins when Pyth SOL/USD close ≥ open (ties go to UP).",
  },
  {
    q: "Is real money or mainnet SOL involved?",
    a: "No. Everything runs exclusively on Solana devnet using test mUSDC and play-money burner keys stored in localStorage. Devnet volumes, fees, and faucet claims are never real-money demand.",
  },
  {
    q: "How does Perp Shield differ from a stop-loss or margin top-up?",
    a: "Perp Shield sizes binary tickets against a simulated perp position so your maximum hedge loss is capped upfront at the ticket debit, with a fixed payout at expiry. It provides bounded binary payout rather than liquidation protection or margin replenishment.",
  },
  {
    q: "What happens if Pyth close price evidence is missing at expiry?",
    a: "The round stays PENDING and retries the exact expiry timestamp. Under the published void/pending policy, ODDSAY never substitutes a later oracle timestamp or resolves a market from incomplete data.",
  },
  {
    q: "How does ODDSAY track Decision Proof and agent accuracy?",
    a: "Each round separates forecast calibration from capital outcome: committed probabilities, Brier score, fee-inclusive fills, Pyth update accounts, and operator resolve/claim transactions remain auditable side by side.",
  },
  {
    q: "Is it safe to test custom ?market= links on devnet?",
    a: "Direct ?market= links that do not match the verified ODDSAY builder authority and 900-second window trigger an explicit unverified-market warning displaying both the market address and authority, requiring confirmation before buying.",
  },
] as const;

const E2E_COMMAND = "ODDSAY_E2E_DEVNET=1 npm run test --workspace @oddsay/trade-ui";

export default function ShowcaseSections() {
  const [pitchOpen, setPitchOpen] = useState(false);
  const [techOpen, setTechOpen] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  const copyE2e = () => {
    navigator.clipboard
      ?.writeText(E2E_COMMAND)
      .then(() => {
        setCopiedCmd(true);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setCopiedCmd(false), 1_500);
      })
      .catch(() => {});
  };

  return (
    <div className="showcase">
      <section className="sc-section" id="pillars" aria-label="Core protocol primitives">
        <div className="sc-head">
          <span className="sc-eyebrow">Protocol architecture</span>
          <h2>
            Two primitives engineered for{" "}
            <span className="serif-it grad-text">verifiable odds</span>
          </h2>
          <p className="sc-lead">
            Known upfront hedging cost paired with cryptographic settlement auditability across
            every quarter-hour SOL/USD window.
          </p>
        </div>

        <div className="sc-grid-2">
          <article className="sc-card sc-card-accent-mint">
            <div className="sc-card-top">
              <span className="sc-icon-pill mint">01 · PERP SHIELD</span>
              <span className="badge net">BOUNDED HEDGE</span>
            </div>
            <h3>Sized binary hedge with exact all-in pricing</h3>
            <p>
              Protect a simulated SOL perpetual position over the next 15 minutes without closing
              exposure. Perp Shield computes ticket count and total debit — including the 2% fee —
              before signature so worst-case hedge cost is fixed from the start.
            </p>
            <div className="sc-spec-row">
              <span>Fixed max debit</span>
              <span>Min-output guard</span>
              <span>Bot EV + floor view</span>
            </div>
          </article>

          <article className="sc-card sc-card-accent-lavender">
            <div className="sc-card-top">
              <span className="sc-icon-pill lavender">02 · DECISION PROOF</span>
              <span className="badge replay">AUDIT TRAIL</span>
            </div>
            <h3>Cryptographic Pyth open &amp; close verification</h3>
            <p>
              Every resolved round anchors committed predictions, fill execution, posted Pyth
              SOL/USD open/close update accounts, and operator resolve/claim signatures on devnet.
              Calibration (Brier) and PnL stay strictly separated.
            </p>
            <div className="sc-spec-row">
              <span>Posted Pyth accounts</span>
              <span>Solscan devnet links</span>
              <span>Zero bad-data resolves</span>
            </div>
          </article>
        </div>
      </section>

      <section className="sc-section" id="how-it-works" aria-label="Trading workflow">
        <div className="sc-head">
          <span className="sc-eyebrow">Workflow</span>
          <h2>
            From burner drip to claim in{" "}
            <span className="serif-it grad-text">six deterministic steps</span>
          </h2>
          <p className="sc-lead">
            Live devnet steps run on-chain above; historical replay rows demonstrate settlement
            verification and missing-evidence safety.
          </p>
        </div>

        <div className="sc-grid-3">
          {WORKFLOW_STEPS.map((step) => (
            <article key={step.num} className="sc-step-card">
              <div className="sc-step-num mono">{step.num}</div>
              <h3>{step.title}</h3>
              <p>{step.body}</p>
            </article>
          ))}
        </div>

        <div className="sc-rule-banner">
          <div>
            <span className="sc-icon-pill mint">LOCKED SETTLEMENT RULE</span>
            <p>
              Rounds open at :00, :15, :30, and :45 UTC on 900s boundaries.{" "}
              <strong>UP wins if close &ge; open</strong> (exact ties resolve UP). Missing close
              evidence stays PENDING until verified.
            </p>
          </div>
          <Link className="pill-btn" href="/#live-desk">
            Open live terminal →
          </Link>
        </div>
      </section>

      <section className="sc-section" id="demo" aria-label="Demo and video walkthroughs">
        <div className="sc-head">
          <span className="sc-eyebrow">Demo &amp; Walkthroughs</span>
          <h2>
            Judge walkthroughs &amp;{" "}
            <span className="serif-it grad-text">live devnet verification</span>
          </h2>
          <p className="sc-lead">
            Interactive guided judge paths right inside the live terminal, plus reproducible
            end-to-end verification against Solana devnet.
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
                <span>{pitchOpen ? "HIDE PITCH SCRIPT" : "OPEN PITCH SCRIPT · 3:00"}</span>
              </div>
              <span className="badge net">INTERACTIVE GUIDE</span>
            </button>
            <div className="sc-demo-body">
              <h3>Product &amp; Problem Pitch</h3>
              <p>
                Walkthrough covering why 15-minute SOL perp tail risk needs capped binary hedging,
                how burner onboarding eliminates wallet friction, and live claim settlement.
              </p>
              {pitchOpen && (
                <ol className="sc-guide-steps">
                  <li>
                    <Link href="/#live-desk">Check auto-funded Burner Wallet</Link> — no extension
                    install.
                  </li>
                  <li>
                    <Link href="/#perp-shield">Size a hedge in Perp Shield</Link> — bounded max
                    debit upfront.
                  </li>
                  <li>
                    <Link href="/#live-round">Execute guarded Buy UP / Buy DOWN</Link> — verify tx
                    on Solscan.
                  </li>
                </ol>
              )}
              <div className="sc-demo-actions">
                <Link className="pill-btn" href="/#live-desk">
                  Open interactive desk →
                </Link>
                <a
                  className="pill-btn ghost-link"
                  href="https://oddsay-stats.sieralabs.com"
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  Inspect on-chain stats ↗
                </a>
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
                <span>{techOpen ? "HIDE TECHNICAL SPEC" : "OPEN TECHNICAL CHECKLIST · 5:00"}</span>
              </div>
              <span className="badge replay">DEVNET E2E VERIFIED</span>
            </button>
            <div className="sc-demo-body">
              <h3>pm-AMM Curve, Pyth Proof &amp; Recovery Lock</h3>
              <p>
                Technical showcase spanning invariant quoting, cross-tab crash-recovery locking,
                Pyth oracle evidence verification, and automated Playwright E2E flow.
              </p>
              {techOpen && (
                <ol className="sc-guide-steps">
                  <li>Curve accrual rescaling (`L_eff = L_0 * sqrt(T - t)`) + 2% USDC fee.</li>
                  <li>Crash-safe localStorage tx intent lock reconciled against wallet history.</li>
                  <li>Deterministic close ≥ open winner check with PENDING missing-data safety.</li>
                </ol>
              )}
              <div className="sc-cmd-row">
                <pre className="sc-cmd-pre">
                  <code>{E2E_COMMAND}</code>
                </pre>
                <button type="button" className="ghost" onClick={copyE2e}>
                  {copiedCmd ? "Copied" : "Copy"}
                </button>
              </div>
            </div>
          </article>
        </div>
      </section>

      <section className="sc-section" id="operators" aria-label="Built for participants">
        <div className="sc-head">
          <span className="sc-eyebrow">Participants</span>
          <h2>
            Designed for <span className="serif-it grad-text">three market operators</span>
          </h2>
        </div>

        <div className="sc-grid-3">
          <article className="sc-card">
            <span className="badge live">SOL PERP TRADER</span>
            <h3>Hold position through event risk</h3>
            <p>
              See hedged vs unhedged payoff across simulated size before committing, with fee-aware
              pm-AMM quotes replacing guesswork.
            </p>
          </article>
          <article className="sc-card">
            <span className="badge replay">AI MODEL BUILDER</span>
            <h3>Forecasts anchored on chain</h3>
            <p>
              Commit round probabilities before close and audit prediction calibration (Brier score)
              independently alongside trade PnL.
            </p>
          </article>
          <article className="sc-card">
            <span className="badge net">BOT OPERATOR</span>
            <h3>Positive-EV execution gating</h3>
            <p>
              Compare model win probability against exact fee-inclusive quotes to choose trade vs
              abstain cleanly on every UTC quarter-hour window.
            </p>
          </article>
        </div>
      </section>

      <section className="sc-section" id="faq" aria-label="Frequently asked questions">
        <div className="sc-head">
          <span className="sc-eyebrow">FAQ</span>
          <h2>
            Questions &amp; <span className="serif-it grad-text">protocol guarantees</span>
          </h2>
        </div>

        <div className="sc-faq-list">
          {FAQ_ITEMS.map((item, idx) => (
            <details key={item.q} className="sc-faq-item" open={idx === 0}>
              <summary>{item.q}</summary>
              <p>{item.a}</p>
            </details>
          ))}
        </div>
      </section>
    </div>
  );
}
