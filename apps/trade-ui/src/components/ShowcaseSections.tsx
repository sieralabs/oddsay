"use client";
/**
 * Flagship showcase sections below the interactive devnet trading workstation:
 * Pillars (Perp Shield + Decision Proof), 6-step Workflow, Demo Stage,
 * Built-For Participants, Interactive FAQ Accordion, and Built-On Strip.
 *
 * Every statement reflects the verified devnet implementation cleanly without
 * fabricating metrics or unsupported protection claims.
 */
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

const BUILT_ON = [
  "Solana Devnet",
  "PREDICT pm-AMM",
  "Pyth SOL/USD Feed",
  "Phoenix Reference",
  "Solflare Adapter",
  "OrbitFlare RPC",
  "TypeScript End-to-End",
] as const;

export default function ShowcaseSections() {
  return (
    <div className="showcase">
      {/* ---------- Section 1: Core Pillars ---------- */}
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

      {/* ---------- Section 2: 6-Step Workflow ---------- */}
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
          <a className="pill-btn" href="#live-desk">
            Try live terminal ↑
          </a>
        </div>
      </section>

      {/* ---------- Section 3: Future Demo & Video Walkthrough Showcase ---------- */}
      <section className="sc-section" id="demo" aria-label="Demo and video walkthroughs">
        <div className="sc-head">
          <span className="sc-eyebrow">Demo &amp; Walkthroughs</span>
          <h2>
            Judge walkthroughs &amp;{" "}
            <span className="serif-it grad-text">live devnet verification</span>
          </h2>
          <p className="sc-lead">
            Dedicated slots prepared for upcoming pitch &amp; technical deep-dive recordings, plus
            reproducible end-to-end verification against Solana devnet.
          </p>
        </div>

        <div className="sc-grid-2">
          <article className="sc-demo-card">
            <div className="sc-demo-stage">
              <div className="sc-demo-grid" aria-hidden="true" />
              <div className="sc-play-badge">
                <span className="sc-play-tri" aria-hidden="true" />
                <span>PITCH WALKTHROUGH · MAX 3:00</span>
              </div>
              <span className="badge net">VIDEO SLOT READY</span>
            </div>
            <div className="sc-demo-body">
              <h3>Product &amp; Problem Pitch</h3>
              <p>
                Walkthrough covering why 15-minute SOL perp tail risk needs capped binary hedging,
                how burner onboarding eliminates wallet friction, and live claim settlement.
              </p>
              <div className="sc-demo-actions">
                <a className="pill-btn" href="#live-desk">
                  Open interactive desk ↑
                </a>
                <a
                  className="pill-btn ghost-link"
                  href="https://oddsay.sieralabs.com/stats"
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  Inspect on-chain stats ↗
                </a>
              </div>
            </div>
          </article>

          <article className="sc-demo-card">
            <div className="sc-demo-stage alt">
              <div className="sc-demo-grid" aria-hidden="true" />
              <div className="sc-play-badge">
                <span className="sc-play-tri" aria-hidden="true" />
                <span>TECHNICAL DEMO · MAX 5:00</span>
              </div>
              <span className="badge replay">DEVNET E2E VERIFIED</span>
            </div>
            <div className="sc-demo-body">
              <h3>pm-AMM Curve, Pyth Proof &amp; Recovery Lock</h3>
              <p>
                Technical showcase spanning invariant quoting, cross-tab crash-recovery locking,
                Pyth oracle evidence verification, and automated Playwright E2E flow.
              </p>
              <pre className="sc-cmd-pre">
                <code>ODDSAY_E2E_DEVNET=1 npm run test --workspace @oddsay/trade-ui</code>
              </pre>
            </div>
          </article>
        </div>
      </section>

      {/* ---------- Section 4: Built for Three Participants ---------- */}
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

      {/* ---------- Section 5: Interactive FAQ ---------- */}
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

        <div className="sc-built-on">
          <span className="label">Stack &amp; Integrations</span>
          <div className="sc-pill-list">
            {BUILT_ON.map((item) => (
              <span key={item} className="badge net">
                {item}
              </span>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
}
