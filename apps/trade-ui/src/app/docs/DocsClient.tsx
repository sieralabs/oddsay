"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";

interface NavItem {
  id: string;
  label: string;
  keywords: string;
}

interface NavGroup {
  title: string;
  items: NavItem[];
}

const NAV_GROUPS: NavGroup[] = [
  {
    title: "Getting Started",
    items: [
      { id: "overview", label: "Overview", keywords: "intro oddsay solana devnet pm-amm" },
      {
        id: "quickstart",
        label: "Quick Start Guide",
        keywords: "how to use trade burner faucet buy claim",
      },
      {
        id: "wallets",
        label: "Burner & External Wallets",
        keywords: "solflare phantom keypair archive recovery lock",
      },
    ],
  },
  {
    title: "Core Architecture",
    items: [
      {
        id: "pillars",
        label: "Architecture & Data Flow",
        keywords: "diagram keeper pyth hermes receiver pm-amm",
      },
      {
        id: "pm-amm",
        label: "pm-AMM Invariant Math",
        keywords: "gaussian cdf phi pricing liquidity bounded loss",
      },
      {
        id: "oracles",
        label: "Multi-Asset & Pyth Oracles",
        keywords: "sol btc eth xau eur slot namespace stale",
      },
    ],
  },
  {
    title: "Trading & Risk",
    items: [
      {
        id: "how-it-works",
        label: "6-Step Round Lifecycle",
        keywords: "workflow open lock resolve settle claim",
      },
      {
        id: "perp-shield",
        label: "Perp Shield Hedging",
        keywords: "delta hedge long short drawdown size",
      },
    ],
  },
  {
    title: "Agents & Verification",
    items: [
      {
        id: "agents",
        label: "Autonomous Market Agents",
        keywords: "momentum mean revert hedge lane daemon cli",
      },
      {
        id: "decision-proof",
        label: "Decision Proof & Replay",
        keywords: "hash commitment receipt audit pyth write proof",
      },
    ],
  },
  {
    title: "API & Developers",
    items: [
      {
        id: "api",
        label: "Trade UI REST API",
        keywords: "endpoints get post rounds spot stats summary starter-musdc rpc",
      },
      {
        id: "packages",
        label: "Workspace Packages & CLI",
        keywords: "monorepo round-engine agent-lane perp-shield",
      },
      { id: "faq", label: "FAQ & Troubleshooting", keywords: "faucet 429 stale price claim error" },
    ],
  },
];

function CodeBlock({ code, label }: { code: string; label?: string }) {
  const [copied, setCopied] = useState(false);

  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // clipboard unavailable
    }
  };

  return (
    <div className="gb-pre-wrap" aria-label={label ?? "Code snippet"}>
      <button
        type="button"
        onClick={() => void onCopy()}
        className={`gb-copy ${copied ? "done" : ""}`}
      >
        {copied ? "Copied ✓" : "Copy"}
      </button>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

export default function DocsClient() {
  const [query, setQuery] = useState("");
  const [activeId, setActiveId] = useState("overview");
  const [menuOpen, setMenuOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "/" && document.activeElement?.tagName !== "INPUT") {
        e.preventDefault();
        searchRef.current?.focus();
      }
      if (e.key === "Escape") {
        setQuery("");
        setMenuOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    const ids = NAV_GROUPS.flatMap((g) => g.items.map((i) => i.id));
    const sections = ids
      .map((id) => document.getElementById(id))
      .filter((el): el is HTMLElement => el !== null);
    if (sections.length === 0) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (visible[0]?.target.id) {
          setActiveId(visible[0].target.id);
        }
      },
      { rootMargin: "-90px 0px -65% 0px", threshold: 0.01 },
    );

    for (const s of sections) observer.observe(s);
    return () => observer.disconnect();
  }, []);

  const filteredGroups = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return NAV_GROUPS;
    return NAV_GROUPS.map((g) => ({
      ...g,
      items: g.items.filter(
        (item) =>
          item.label.toLowerCase().includes(q) ||
          item.keywords.toLowerCase().includes(q) ||
          item.id.toLowerCase().includes(q),
      ),
    })).filter((g) => g.items.length > 0);
  }, [query]);

  const jumpLink = (id: string) => {
    setMenuOpen(false);
    setActiveId(id);
  };

  return (
    <div className="gb-page">
      <header className="gb-nav">
        <div className="gb-nav-in">
          <Link className="brand" href="/">
            <svg width="26" height="26" viewBox="0 0 32 32" aria-hidden="true">
              <rect width="32" height="32" rx="8" fill="#0b0e14" stroke="rgba(255,255,255,0.14)" />
              <circle cx="16" cy="16" r="8.5" fill="none" stroke="#14f195" strokeWidth="2.4" />
              <path d="M16 7.5 A8.5 8.5 0 0 1 24.5 16 L16 16 Z" fill="#9945ff" />
            </svg>
            <span>ODDSAY</span>
            <span className="badge net">DOCS</span>
          </Link>

          <div className="gb-search">
            <span className="gb-s-ico" aria-hidden="true">
              ⌕
            </span>
            <input
              ref={searchRef}
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search docs..."
              aria-label="Search ODDSAY documentation"
            />
            <kbd>/</kbd>
          </div>

          <button
            type="button"
            className="gb-burger"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((v) => !v)}
          >
            <span>{menuOpen ? "Close" : "Menu"}</span>
          </button>

          <div className="gb-actions">
            <Link className="clock-pill" href="/demo">
              Demo
            </Link>
            <Link className="clock-pill" href="/stats">
              Stats
            </Link>
            <Link className="clock-pill" href="/#live-round">
              ← Open Terminal
            </Link>
          </div>
        </div>
      </header>

      <div className="gb-shell">
        <aside className={`gb-side ${menuOpen ? "open" : ""}`} aria-label="Documentation sidebar">
          {filteredGroups.length === 0 ? (
            <p style={{ color: "rgba(255,255,255,0.5)", fontSize: "13px", padding: "8px 12px" }}>
              No matching sections for &ldquo;{query}&rdquo;.
            </p>
          ) : (
            filteredGroups.map((group) => (
              <div className="gb-group" key={group.title}>
                <h4>{group.title}</h4>
                {group.items.map((item) => (
                  <a
                    key={item.id}
                    href={`#${item.id}`}
                    onClick={() => jumpLink(item.id)}
                    className={activeId === item.id ? "active" : ""}
                  >
                    {item.label}
                  </a>
                ))}
              </div>
            ))
          )}
        </aside>

        <main className="gb-main">
          <section className="gb-hero" id="top">
            <span className="hero-eyebrow">
              <span className="live-dot" aria-hidden="true" />
              ODDSAY Protocol Documentation · Solana Devnet
            </span>
            <h1>
              ODDSAY <span className="serif-it grad-text">Technical Handbook</span>
            </h1>
            <p>
              Complete user and developer documentation for ODDSAY&apos;s 15-minute multi-asset
              pm-AMM markets, Perp Shield delta hedging, Pyth Receiver settlement proofs, autonomous
              market-making agents, and Trade UI REST endpoints.
            </p>

            <div className="gb-cards">
              <a className="gb-card" href="#quickstart">
                <b>1. Quick Start (60s) →</b>
                <span>
                  Trade immediately with an auto-funded devnet burner wallet or Solflare/Phantom.
                </span>
              </a>
              <a className="gb-card" href="#pillars">
                <b>2. Protocol Architecture →</b>
                <span>Keeper lifecycle, Pyth Receiver feeds, and multi-asset marketId slots.</span>
              </a>
              <a className="gb-card" href="#perp-shield">
                <b>3. Perp Shield Hedging →</b>
                <span>Size bounded-loss UP/DOWN tickets to protect open perp positions.</span>
              </a>
              <a className="gb-card" href="#api">
                <b>4. REST API &amp; CLI →</b>
                <span>
                  Endpoints for rounds, spot quotes, starter faucets, stats, and agent-lane.
                </span>
              </a>
            </div>
          </section>

          <section className="gb-sec" id="overview">
            <h2>
              Overview
              <a className="gb-anchor" href="#overview" aria-label="Anchor Overview">
                #
              </a>
            </h2>
            <p className="gb-lead">
              ODDSAY runs continuous <strong>15-minute (900-second) UTC prediction rounds</strong>{" "}
              on Solana devnet using a <strong>Prediction Market AMM (pm-AMM)</strong> curve. Every
              round locks a Pyth strike price at epoch open, quotes live UP / DOWN probabilities,
              and settles deterministically on-chain at epoch close.
            </p>
            <ul>
              <li>
                <strong>No orderbook thinness:</strong> The pm-AMM invariant quotes continuous
                two-sided liquidity from the first second of every round.
              </li>
              <li>
                <strong>Zero-friction devnet onboarding:</strong> Fresh browser sessions generate an
                ephemeral burner keypair and auto-drip <code>0.015 devSOL</code> +{" "}
                <code>50 mUSDC</code>.
              </li>
              <li>
                <strong>Bounded-risk hedging:</strong> Traders with open perpetual futures can use{" "}
                <strong>Perp Shield</strong> to cap downside with fixed-cost binary tickets.
              </li>
              <li>
                <strong>Verifiable settlement:</strong> Every strike, close price, and autonomous
                agent decision is cryptographically hashed and replayable in{" "}
                <strong>Decision Proof &amp; Replay</strong>.
              </li>
            </ul>
          </section>

          <section className="gb-sec" id="quickstart">
            <h2>
              Quick Start Guide
              <a className="gb-anchor" href="#quickstart" aria-label="Anchor Quick Start">
                #
              </a>
            </h2>
            <p className="gb-lead">
              You can place a live devnet trade on <Link href="/">oddsay.sieralabs.com</Link> in
              under one minute without installing a browser extension.
            </p>
            <ol>
              <li>
                <strong>Wallet Auto-Setup:</strong> On first load, the{" "}
                <strong>Burner wallet</strong> panel creates a local keypair in{" "}
                <code>localStorage</code> and automatically calls <code>POST /api/starter-sol</code>{" "}
                and <code>POST /api/starter-musdc</code> (up to <code>50 mUSDC</code>). Wait until
                the balance pill shows SOL + mUSDC.
              </li>
              <li>
                <strong>Pick a Market:</strong> Use the <strong>Market Directory</strong> chips to
                select <code>SOL/USD</code>, <code>BTC/USD</code>, <code>ETH/USD</code>, or{" "}
                <code>XAU/USD</code>.
              </li>
              <li>
                <strong>Enter Size &amp; Direction:</strong> Choose a stake (e.g.{" "}
                <code>1–10 mUSDC</code> for crypto or <code>0.1</code> units where pool depth
                suggests), review the live pm-AMM implied probability and max payout, then click{" "}
                <strong>Buy UP</strong> or <strong>Buy DOWN</strong>.
              </li>
              <li>
                <strong>Monitor &amp; Claim:</strong> Watch the 15-minute epoch countdown and live{" "}
                <strong>Live Session Activity</strong> feed. Once the round settles on-chain, open{" "}
                <strong>Claim Winnings &amp; Receipts</strong> to collect <code>1.00 mUSDC</code>{" "}
                per winning share.
              </li>
            </ol>
            <div className="gb-callout tip">
              <span>💡</span>
              <p>
                <strong>Using Solflare or Phantom instead?</strong> Click{" "}
                <strong>Connect Wallet</strong> in the Wallet Bar, switch to Solana Devnet, and use
                the built-in external faucet button if you need devSOL or mUSDC.
              </p>
            </div>
          </section>

          <section className="gb-sec" id="wallets">
            <h2>
              Burner &amp; External Wallets
              <a className="gb-anchor" href="#wallets" aria-label="Anchor Wallets">
                #
              </a>
            </h2>
            <p className="gb-lead">
              ODDSAY supports instant local burner wallets for Frictionless Hackathon / Judge QA as
              well as Wallet Standard extensions (Solflare / Phantom).
            </p>
            <ul>
              <li>
                <strong>Auto-Archive Protection:</strong> Replacing or generating a{" "}
                <strong>New wallet</strong> automatically archives your previous burner secret key
                in browser storage so held positions or unclaimed winnings are never lost.
              </li>
              <li>
                <strong>Import / Export:</strong> Use <strong>Copy key</strong> or{" "}
                <strong>Download key</strong> to back up your burner, or <strong>Import key</strong>{" "}
                to restore an existing devnet keypair.
              </li>
              <li>
                <strong>Uncertain-Tx Recovery Lock:</strong> If an RPC timeout leaves a trade
                transaction unconfirmed, the UI locks trading until on-chain reconciliation verifies
                whether the swap landed.
              </li>
            </ul>
            <div className="gb-callout warn">
              <span>⚠️</span>
              <p>
                <strong>Reset Guard:</strong> The UI blocks resetting or switching wallets while a
                buy/claim transaction is in flight or while you hold active claimable tickets,
                preventing accidental loss of unclaimed funds.
              </p>
            </div>
          </section>

          <section className="gb-sec" id="pillars">
            <h2>
              Architecture &amp; Data Flow
              <a className="gb-anchor" href="#pillars" aria-label="Anchor Architecture">
                #
              </a>
            </h2>
            <p className="gb-lead">
              ODDSAY separates on-chain settlement, deterministic round keeping, autonomous market
              making, and web presentation into clean modular services.
            </p>

            <figure className="gb-diagram">
              <svg viewBox="0 0 760 230" role="img" aria-label="ODDSAY System Architecture">
                <rect
                  x="16"
                  y="24"
                  width="160"
                  height="72"
                  rx="12"
                  fill="rgba(255,255,255,0.04)"
                  stroke="rgba(255,255,255,0.18)"
                />
                <text
                  x="96"
                  y="54"
                  textAnchor="middle"
                  fill="#f4f7ff"
                  fontSize="13"
                  fontWeight="600"
                >
                  Pyth Network
                </text>
                <text x="96" y="74" textAnchor="middle" fill="#9aa3bd" fontSize="11">
                  Receiver + Hermes
                </text>

                <rect
                  x="230"
                  y="24"
                  width="180"
                  height="72"
                  rx="12"
                  fill="rgba(20,241,149,0.09)"
                  stroke="rgba(20,241,149,0.5)"
                />
                <text
                  x="320"
                  y="54"
                  textAnchor="middle"
                  fill="#14f195"
                  fontSize="13"
                  fontWeight="600"
                >
                  Round Engine Keeper
                </text>
                <text x="320" y="74" textAnchor="middle" fill="#c9f5ea" fontSize="11">
                  900s Epochs · Multi-Asset
                </text>

                <rect
                  x="464"
                  y="24"
                  width="180"
                  height="72"
                  rx="12"
                  fill="rgba(153,69,255,0.12)"
                  stroke="rgba(153,69,255,0.55)"
                />
                <text
                  x="554"
                  y="54"
                  textAnchor="middle"
                  fill="#f4f7ff"
                  fontSize="13"
                  fontWeight="600"
                >
                  Solana pm-AMM
                </text>
                <text x="554" y="74" textAnchor="middle" fill="#d6adf2" fontSize="11">
                  On-Chain Vault &amp; Claims
                </text>

                <rect
                  x="96"
                  y="138"
                  width="175"
                  height="68"
                  rx="12"
                  fill="rgba(125,211,252,0.08)"
                  stroke="rgba(125,211,252,0.4)"
                />
                <text
                  x="183"
                  y="166"
                  textAnchor="middle"
                  fill="#7dd3fc"
                  fontSize="13"
                  fontWeight="600"
                >
                  Trade UI + Perp Shield
                </text>
                <text x="183" y="185" textAnchor="middle" fill="#9aa3bd" fontSize="11">
                  oddsay.sieralabs.com
                </text>

                <rect
                  x="305"
                  y="138"
                  width="185"
                  height="68"
                  rx="12"
                  fill="rgba(255,255,255,0.04)"
                  stroke="rgba(255,255,255,0.18)"
                />
                <text
                  x="397"
                  y="166"
                  textAnchor="middle"
                  fill="#f4f7ff"
                  fontSize="13"
                  fontWeight="600"
                >
                  Market Agents (C/D/E)
                </text>
                <text x="397" y="185" textAnchor="middle" fill="#9aa3bd" fontSize="11">
                  Momentum · Mean-Rev · Hedge
                </text>

                <rect
                  x="524"
                  y="138"
                  width="180"
                  height="68"
                  rx="12"
                  fill="rgba(255,255,255,0.04)"
                  stroke="rgba(255,255,255,0.18)"
                />
                <text
                  x="614"
                  y="166"
                  textAnchor="middle"
                  fill="#f4f7ff"
                  fontSize="13"
                  fontWeight="600"
                >
                  Stats &amp; Decision Proof
                </text>
                <text x="614" y="185" textAnchor="middle" fill="#9aa3bd" fontSize="11">
                  oddsay-stats.sieralabs.com
                </text>

                <path d="M176 60 L230 60" stroke="#14f195" strokeWidth="1.6" />
                <path d="M410 60 L464 60" stroke="#9945ff" strokeWidth="1.6" />
                <path d="M320 96 L183 138" stroke="rgba(255,255,255,0.3)" strokeWidth="1.4" />
                <path d="M554 96 L397 138" stroke="rgba(255,255,255,0.3)" strokeWidth="1.4" />
                <path d="M554 96 L614 138" stroke="rgba(255,255,255,0.3)" strokeWidth="1.4" />
              </svg>
              <figcaption>
                ODDSAY end-to-end architecture across Pyth feeds, Round Engine Keeper, Solana
                pm-AMM, Autonomous Agents, and Trade/Stats apps.
              </figcaption>
            </figure>

            <h3>Multi-Asset Market ID Namespace</h3>
            <p>
              To keep legacy <code>SOL/USD</code> markets backward-compatible while supporting
              multiple concurrent assets on the same program, ODDSAY derives each market ID from its
              asset slot:
            </p>
            <CodeBlock
              label="Market ID namespace formula"
              code={`marketId = slot * 100_000_000 + roundId
// Slot 0 (SOL/USD): marketId = roundId
// Slot 1 (BTC/USD): marketId = 100_000_000 + roundId
// Slot 2 (ETH/USD): marketId = 200_000_000 + roundId
// Slot 3 (XAU/USD): marketId = 300_000_000 + roundId`}
            />
          </section>

          <section className="gb-sec" id="pm-amm">
            <h2>
              pm-AMM Invariant Math
              <a className="gb-anchor" href="#pm-amm" aria-label="Anchor pm-AMM">
                #
              </a>
            </h2>
            <p className="gb-lead">
              Unlike constant-product CPMM pools where binary outcome tokens misprice near
              settlement, ODDSAY uses a Gaussian-CDF <strong>pm-AMM</strong> invariant tailored to
              bounded <code>[0, 1]</code> binary payoffs.
            </p>
            <ul>
              <li>
                <strong>Dynamic Probability Quoting:</strong> Buying <code>UP</code> shifts pool
                reserves so implied <code>P(UP)</code> moves smoothly along the normal CDF{" "}
                <code>Φ(z)</code>, keeping slippage bounded and predictable.
              </li>
              <li>
                <strong>Time-Aware Liquidity:</strong> Reserve sensitivity naturally reflects the
                900-second round horizon, preventing stale quotes as expiry approaches.
              </li>
              <li>
                <strong>1:1 Settlement Redemption:</strong> Winning shares redeem for exactly{" "}
                <code>1.00 mUSDC</code> per share directly from the on-chain market vault; losing
                shares expire at <code>0.00 mUSDC</code>.
              </li>
            </ul>
          </section>

          <section className="gb-sec" id="oracles">
            <h2>
              Multi-Asset &amp; Pyth Oracles
              <a className="gb-anchor" href="#oracles" aria-label="Anchor Oracles">
                #
              </a>
            </h2>
            <p className="gb-lead">
              Every asset reads directly from pinned shard-0 Solana Pyth Receiver price-feed
              accounts with strict staleness thresholds—never fabricated prices.
            </p>
            <div className="gb-table-wrap">
              <table className="gb-table">
                <thead>
                  <tr>
                    <th>Pair</th>
                    <th>Slot</th>
                    <th>Asset Class</th>
                    <th>Pyth Receiver Account</th>
                    <th>Stale Guard</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>
                      <code>SOL/USD</code>
                    </td>
                    <td>
                      <code>0</code>
                    </td>
                    <td>Crypto</td>
                    <td>
                      <code>7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE</code>
                    </td>
                    <td>
                      <code>300s</code>
                    </td>
                    <td>Live</td>
                  </tr>
                  <tr>
                    <td>
                      <code>BTC/USD</code>
                    </td>
                    <td>
                      <code>1</code>
                    </td>
                    <td>Crypto</td>
                    <td>
                      <code>4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo</code>
                    </td>
                    <td>
                      <code>300s</code>
                    </td>
                    <td>Live</td>
                  </tr>
                  <tr>
                    <td>
                      <code>ETH/USD</code>
                    </td>
                    <td>
                      <code>2</code>
                    </td>
                    <td>Crypto</td>
                    <td>
                      <code>42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC</code>
                    </td>
                    <td>
                      <code>300s</code>
                    </td>
                    <td>Live</td>
                  </tr>
                  <tr>
                    <td>
                      <code>XAU/USD</code>
                    </td>
                    <td>
                      <code>3</code>
                    </td>
                    <td>Metal</td>
                    <td>
                      <code>2uPQGpm8X4ZkxMHxrAW1QuhXcse1AHEgPih6Xp9NuEWW</code>
                    </td>
                    <td>
                      <code>2,700s</code>
                    </td>
                    <td>Live</td>
                  </tr>
                  <tr>
                    <td>
                      <code>EUR/USD</code>
                    </td>
                    <td>
                      <code>4</code>
                    </td>
                    <td>FX</td>
                    <td>
                      <code>11111111111111111111111111111111</code>
                    </td>
                    <td>
                      <code>2,700s</code>
                    </td>
                    <td>Sentinel (Disabled)</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p>
              Server-side RPC calls use <strong>Helius Devnet</strong> as primary with automatic{" "}
              <strong>OrbitFlare</strong> fallback on HTTP <code>429</code>, <code>5xx</code>, or
              network timeouts.
            </p>
          </section>

          <section className="gb-sec" id="how-it-works">
            <h2>
              6-Step Round Lifecycle
              <a className="gb-anchor" href="#how-it-works" aria-label="Anchor Lifecycle">
                #
              </a>
            </h2>
            <p className="gb-lead">
              Each 15-minute UTC window follows an automated, auditable six-step state machine:
            </p>
            <ol>
              <li>
                <strong>Epoch Open:</strong> Keeper initializes the round account for{" "}
                <code>roundId = floor(now / 900)</code> and captures the opening Pyth strike price.
              </li>
              <li>
                <strong>Active Trading:</strong> Users and Autonomous Agents swap <code>mUSDC</code>{" "}
                for <code>UP</code> or <code>DOWN</code> shares on the pm-AMM curve.
              </li>
              <li>
                <strong>Live Session Tape:</strong> Trades appear in{" "}
                <strong>Live Session Activity</strong> above the AI Market Brief with cohort badges.
              </li>
              <li>
                <strong>Epoch Close &amp; Pyth Capture:</strong> At <code>endTs</code>, the keeper
                fetches the close-time Pyth price and verifies the write signature before resolving.
              </li>
              <li>
                <strong>On-Chain Resolution:</strong> If <code>closePrice &gt;= strikePrice</code>,{" "}
                <code>UP</code> wins; otherwise <code>DOWN</code> wins.
              </li>
              <li>
                <strong>Settlement &amp; Claim:</strong> Winning tickets are redeemable for{" "}
                <code>1.00 mUSDC</code> per share in <strong>Claim Winnings &amp; Receipts</strong>.
              </li>
            </ol>
          </section>

          <section className="gb-sec" id="perp-shield">
            <h2>
              Perp Shield Hedging
              <a className="gb-anchor" href="#perp-shield" aria-label="Anchor Perp Shield">
                #
              </a>
            </h2>
            <p className="gb-lead">
              <strong>Perp Shield</strong> (<code>@oddsay/perp-shield</code>) converts your open
              perpetual position into a sized protective binary hedge in one click.
            </p>
            <ul>
              <li>
                <strong>Long Perp Protection:</strong> Recommends buying <strong>DOWN</strong>{" "}
                tickets so a 15-minute drawdown pays out fixed mUSDC to offset perp losses.
              </li>
              <li>
                <strong>Short Perp Protection:</strong> Recommends buying <strong>UP</strong>{" "}
                tickets to cap upside squeeze risk during volatile windows.
              </li>
              <li>
                <strong>Bounded Max Loss:</strong> Unlike adding margin to a leveraged perp, your
                maximum hedge cost is strictly capped at the ticket premium paid.
              </li>
            </ul>
          </section>

          <section className="gb-sec" id="agents">
            <h2>
              Autonomous Market Agents
              <a className="gb-anchor" href="#agents" aria-label="Anchor Agents">
                #
              </a>
            </h2>
            <p className="gb-lead">
              Three transparently labeled autonomous devnet agents keep odds moving dynamically
              across rounds without draining sponsor ATA rent on throwaway wallets:
            </p>
            <ul>
              <li>
                <strong>Cohort C — Momentum Bot:</strong> Follows short-term Pyth price drift
                relative to the round strike.
              </li>
              <li>
                <strong>Cohort D — Mean-Revert Bot:</strong> Fades extreme pm-AMM skew when implied
                odds overshoot fair value.
              </li>
              <li>
                <strong>Cohort E — Hedge Bot:</strong> Balances directional exposure across active
                windows to maintain two-sided liquidity.
              </li>
            </ul>
            <CodeBlock
              label="Agent Lane CLI commands"
              code={`# Run or resume a single 900s agent-lane round
npm run lane -- run [--resume <market>]

# Report running Brier score and PnL across recorded rounds
npm run lane -- report

# Cryptographically re-hash and verify a recorded round directory
npm run lane -- verify <dir>`}
            />
          </section>

          <section className="gb-sec" id="decision-proof">
            <h2>
              Decision Proof &amp; Replay
              <a className="gb-anchor" href="#decision-proof" aria-label="Anchor Decision Proof">
                #
              </a>
            </h2>
            <p className="gb-lead">
              <code>@oddsay/decision-proof</code> ensures every agent prediction and round
              resolution can be independently verified after settlement.
            </p>
            <ul>
              <li>
                <strong>Pre-Resolution Commitments:</strong> Agents commit canonical SHA-256 hashes
                of their probability forecast before round outcome is known.
              </li>
              <li>
                <strong>Pyth Write-Proof Binding:</strong> Resolution binds the exact Pyth price
                account slot and write transaction signature into the round proof record.
              </li>
              <li>
                <strong>In-UI Replay:</strong> Open <strong>Decision Proof &amp; Replay</strong> on
                the home page or inspect full cohort Brier scores on{" "}
                <Link href="/stats">/stats</Link>.
              </li>
            </ul>
          </section>

          <section className="gb-sec" id="api">
            <h2>
              Trade UI REST API
              <a className="gb-anchor" href="#api" aria-label="Anchor REST API">
                #
              </a>
            </h2>
            <p className="gb-lead">
              All endpoints below are served directly from <code>https://oddsay.sieralabs.com</code>{" "}
              and back the live Trade UI and mobile shell.
            </p>
            <div className="gb-table-wrap">
              <table className="gb-table">
                <thead>
                  <tr>
                    <th>Method</th>
                    <th>Endpoint</th>
                    <th>Description</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>
                      <span className="gb-meth get">GET</span>
                    </td>
                    <td>
                      <code>/api/rounds</code>
                    </td>
                    <td>
                      Returns active, pending, and recently settled round markets across supported
                      pairs.
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <span className="gb-meth get">GET</span>
                    </td>
                    <td>
                      <code>/api/spot</code>
                    </td>
                    <td>Fetches live Pyth Receiver spot prices and staleness status per pair.</td>
                  </tr>
                  <tr>
                    <td>
                      <span className="gb-meth get">GET</span>
                    </td>
                    <td>
                      <code>/api/stats</code>
                    </td>
                    <td>
                      Compact devnet telemetry (total rounds, settled count, swaps, volume, per-pair
                      activity).
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <span className="gb-meth get">GET</span>
                    </td>
                    <td>
                      <code>/api/summary</code>
                    </td>
                    <td>
                      Aggregated round history, cohort metrics, and recent trade session feed.
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <span className="gb-meth post">POST</span>
                    </td>
                    <td>
                      <code>/api/starter-sol</code>
                    </td>
                    <td>
                      Drips starter <code>0.015 devSOL</code> gas to a fresh burner wallet.
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <span className="gb-meth post">POST</span>
                    </td>
                    <td>
                      <code>/api/starter-musdc</code>
                    </td>
                    <td>
                      Server-side fallback transferring <code>50 mUSDC</code> if the external faucet
                      hits its daily 429 cap.
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <span className="gb-meth post">POST</span>
                    </td>
                    <td>
                      <code>/api/rpc</code>
                    </td>
                    <td>
                      Authenticated JSON-RPC proxy to Helius Devnet with automatic OrbitFlare
                      failover.
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <section className="gb-sec" id="packages">
            <h2>
              Workspace Packages &amp; CLI
              <a className="gb-anchor" href="#packages" aria-label="Anchor Packages">
                #
              </a>
            </h2>
            <p className="gb-lead">
              ODDSAY is organized as a Node 22+ TypeScript monorepo with shared domain packages:
            </p>
            <CodeBlock
              label="Monorepo checks"
              code={`# Typecheck all apps and packages
npm run typecheck

# Run Prettier / ESLint checks across workspaces
npm run lint && npm run format

# Run unit & integration test suites
npm run test

# Build all workspaces
npm run build`}
            />
            <ul>
              <li>
                <code>apps/trade-ui</code> — Next.js 15 trading terminal, Perp Shield, mobile shell,{" "}
                <code>/stats</code>, and <code>/docs</code>.
              </li>
              <li>
                <code>apps/stats</code> — Dedicated telemetry, cohort leaderboard, and proof
                explorer.
              </li>
              <li>
                <code>packages/round-engine</code> — Keeper daemon, Pyth write-proof verifier, and
                market registry.
              </li>
              <li>
                <code>packages/perp-shield</code> — Delta-hedge sizing and bounded-loss receipt
                math.
              </li>
              <li>
                <code>packages/agent-lane</code> — Autonomous agent execution, scoring, and Brier
                verification.
              </li>
              <li>
                <code>packages/decision-proof</code> — Canonical commitment hashing and replay
                verification.
              </li>
            </ul>
          </section>

          <section className="gb-sec" id="faq">
            <h2>
              FAQ &amp; Troubleshooting
              <a className="gb-anchor" href="#faq" aria-label="Anchor FAQ">
                #
              </a>
            </h2>
            <h3>Why did the external faucet say daily cap reached?</h3>
            <p>
              If the upstream pm-AMM devnet faucet returns HTTP <code>429</code>,{" "}
              <code>POST /api/starter-musdc</code> automatically falls back to ODDSAY&apos;s sponsor
              reserve and sends <code>50 mUSDC</code> directly to your burner wallet.
            </p>
            <h3>Why is EUR/USD disabled in the Market Directory?</h3>
            <p>
              <code>EUR/USD</code> (slot 4) has no active devnet Pyth Receiver account yet and is
              pinned to the zero-key sentinel (<code>11111111111111111111111111111111</code>) so the
              UI never displays fabricated FX prices.
            </p>
            <h3>Where can I inspect full historical rounds and agent Brier scores?</h3>
            <p>
              Tap <strong>Stats</strong> in the bottom bar (or visit{" "}
              <Link href="/stats">/stats</Link>) to view the live telemetry dashboard without
              leaving your current session.
            </p>
          </section>
        </main>
      </div>
    </div>
  );
}
