"use client";
/**
 * Market pair selector bar displayed inside the trading workstation.
 *
 * Truthful availability labelling: ONLY SOL/USD has live 15-minute devnet
 * rounds today. All other 30 Pyth crypto, FX, and Gold feeds are explicitly
 * marked UNDER LISTING with zero fabricated prices or quotes.
 */
import { useMemo, useState } from "react";

type MarketCategory = "crypto" | "fx-gold";
type FilterTab = "featured" | "all" | "live" | MarketCategory;

export interface MarketCatalogItem {
  pair: string;
  category: MarketCategory;
  status: "live" | "in-build";
  featured?: boolean;
  tag?: string;
}

export const MARKET_CATALOG: readonly MarketCatalogItem[] = [
  { pair: "SOL/USD", category: "crypto", status: "live", featured: true },
  { pair: "BTC/USD", category: "crypto", status: "in-build", featured: true },
  { pair: "ETH/USD", category: "crypto", status: "in-build", featured: true },
  { pair: "XAU/USD", category: "fx-gold", status: "in-build", featured: true, tag: "Gold" },
  { pair: "EUR/USD", category: "fx-gold", status: "in-build", featured: true, tag: "FX" },
  { pair: "XRP/USD", category: "crypto", status: "in-build" },
  { pair: "DOGE/USD", category: "crypto", status: "in-build" },
  { pair: "ADA/USD", category: "crypto", status: "in-build" },
  { pair: "AVAX/USD", category: "crypto", status: "in-build" },
  { pair: "LINK/USD", category: "crypto", status: "in-build" },
  { pair: "LTC/USD", category: "crypto", status: "in-build" },
  { pair: "BNB/USD", category: "crypto", status: "in-build" },
  { pair: "BONK/USD", category: "crypto", status: "in-build" },
  { pair: "WIF/USD", category: "crypto", status: "in-build" },
  { pair: "JUP/USD", category: "crypto", status: "in-build" },
  { pair: "JTO/USD", category: "crypto", status: "in-build" },
  { pair: "RENDER/USD", category: "crypto", status: "in-build" },
  { pair: "PYTH/USD", category: "crypto", status: "in-build" },
  { pair: "PEPE/USD", category: "crypto", status: "in-build" },
  { pair: "SUI/USD", category: "crypto", status: "in-build" },
  { pair: "TON/USD", category: "crypto", status: "in-build" },
  { pair: "TRX/USD", category: "crypto", status: "in-build" },
  { pair: "NEAR/USD", category: "crypto", status: "in-build" },
  { pair: "DOT/USD", category: "crypto", status: "in-build" },
  { pair: "UNI/USD", category: "crypto", status: "in-build" },
  { pair: "AAVE/USD", category: "crypto", status: "in-build" },
  { pair: "TAO/USD", category: "crypto", status: "in-build" },
  { pair: "ARB/USD", category: "crypto", status: "in-build" },
  { pair: "OP/USD", category: "crypto", status: "in-build" },
  { pair: "FIL/USD", category: "crypto", status: "in-build" },
  { pair: "ALGO/USD", category: "crypto", status: "in-build" },
] as const;

export default function MarketSelector() {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [filter, setFilter] = useState<FilterTab>("featured");
  const [selectedPair, setSelectedPair] = useState<string>("SOL/USD");

  const visible = useMemo(() => {
    if (filter === "featured") return MARKET_CATALOG.filter((m) => m.featured);
    if (filter === "all") return MARKET_CATALOG;
    if (filter === "live") return MARKET_CATALOG.filter((m) => m.status === "live");
    return MARKET_CATALOG.filter((m) => m.category === filter);
  }, [filter]);

  const previewItem =
    selectedPair !== "SOL/USD"
      ? (MARKET_CATALOG.find((m) => m.pair === selectedPair) ?? null)
      : null;

  return (
    <section
      className="market-strip market-strip-compact"
      aria-label="Prediction markets directory"
    >
      <div className="market-strip-head">
        <div className="market-strip-title">
          <span className="market-strip-label">Active Market</span>
          <button
            type="button"
            className={`market-chip live ${selectedPair === "SOL/USD" ? "selected" : ""}`}
            onClick={() => setSelectedPair("SOL/USD")}
            title="SOL/USD — Live 15-minute rounds on Solana devnet"
          >
            <span className="market-chip-left">
              <span className="live-dot" aria-hidden="true" />
              <span className="market-chip-pair">SOL/USD</span>
            </span>
            <span className="market-chip-pill live">15m LIVE</span>
          </button>
          <span className="market-strip-sub">
            Pyth Receiver oracle on Solana devnet · 900s rounds
          </span>
        </div>

        <button
          type="button"
          className={`market-tab ${drawerOpen ? "active" : ""}`}
          aria-expanded={drawerOpen}
          onClick={() => setDrawerOpen((v) => !v)}
        >
          {drawerOpen ? "Hide upcoming feeds (30) ▴" : "Upcoming feeds (30) ▾"}
        </button>
      </div>

      {drawerOpen && (
        <>
          <div className="market-tabs" role="group" aria-label="Filter market feeds">
            <button
              type="button"
              aria-pressed={filter === "featured"}
              className={`market-tab ${filter === "featured" ? "active" : ""}`}
              onClick={() => setFilter("featured")}
            >
              Top (5)
            </button>
            <button
              type="button"
              aria-pressed={filter === "all"}
              className={`market-tab ${filter === "all" ? "active" : ""}`}
              onClick={() => setFilter("all")}
            >
              All (31)
            </button>
            <button
              type="button"
              aria-pressed={filter === "crypto"}
              className={`market-tab ${filter === "crypto" ? "active" : ""}`}
              onClick={() => setFilter("crypto")}
            >
              Crypto (29)
            </button>
            <button
              type="button"
              aria-pressed={filter === "fx-gold"}
              className={`market-tab ${filter === "fx-gold" ? "active" : ""}`}
              onClick={() => setFilter("fx-gold")}
            >
              FX &amp; Gold (2)
            </button>
          </div>

          <div className="market-grid">
            {visible.map((m) => {
              const isSelected = selectedPair === m.pair;
              const isLive = m.status === "live";
              return (
                <button
                  key={m.pair}
                  type="button"
                  className={`market-chip ${isLive ? "live" : "soon"} ${isSelected ? "selected" : ""}`}
                  onClick={() => setSelectedPair(m.pair)}
                  title={
                    isLive
                      ? "SOL/USD — Live 15-minute rounds on Solana devnet"
                      : `${m.pair}${m.tag ? ` (${m.tag})` : ""} — Under listing`
                  }
                >
                  <span className="market-chip-left">
                    {isLive && <span className="live-dot" aria-hidden="true" />}
                    <span className="market-chip-pair">{m.pair}</span>
                    {m.tag ? <span className="market-chip-tag">{m.tag}</span> : null}
                  </span>
                  <span className={`market-chip-pill ${isLive ? "live" : ""}`}>
                    {isLive ? "LIVE" : "LISTING"}
                  </span>
                </button>
              );
            })}
          </div>
        </>
      )}

      {previewItem && (
        <div className="market-preview-note">
          <span>
            <strong>
              {previewItem.pair}
              {previewItem.tag ? ` (${previewItem.tag})` : ""}
            </strong>{" "}
            feed &amp; pm-AMM market are <strong>under listing</strong> (upcoming onboarding). Live
            quotes and bets below run on <strong>SOL/USD</strong>.
          </span>
          <button type="button" className="ghost" onClick={() => setSelectedPair("SOL/USD")}>
            Back to live SOL/USD
          </button>
        </div>
      )}
    </section>
  );
}
