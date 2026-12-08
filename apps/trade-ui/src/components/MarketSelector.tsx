"use client";
/**
 * Market pair selector bar displayed inside the trading workstation.
 *
 * SOL/BTC/ETH/XAU/EUR are wired to the multi-market contract. Their pill is
 * still dynamic and honest: LIVE only when an active operator round exists,
 * OFF-HOURS when the selected oracle snapshot is stale, otherwise PENDING.
 * The remaining catalog feeds stay explicitly LISTING and are not selectable.
 */
import { useMemo, useState } from "react";
import { isSupportedPair, pairConfig, type SupportedPair } from "@/lib/pairs";

type MarketCategory = "crypto" | "fx-gold";
type FilterTab = "featured" | "all" | "live" | MarketCategory;

export interface MarketCatalogItem {
  pair: string;
  category: MarketCategory;
  status: "live" | "in-build";
  featured?: boolean;
  tag?: string;
}

export interface PairAvailability {
  activeRoundId?: number | null;
  spotStatus?: "live" | "stale" | "unavailable" | "unknown";
}

export const MARKET_CATALOG: readonly MarketCatalogItem[] = [
  { pair: "SOL/USD", category: "crypto", status: "live", featured: true },
  { pair: "BTC/USD", category: "crypto", status: "live", featured: true },
  { pair: "ETH/USD", category: "crypto", status: "live", featured: true },
  { pair: "XAU/USD", category: "fx-gold", status: "live", featured: true, tag: "Gold" },
  { pair: "EUR/USD", category: "fx-gold", status: "live", featured: true, tag: "FX" },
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

function availabilityFor(
  pair: string,
  availability: Partial<Record<SupportedPair, PairAvailability>>,
  loading = false,
): { label: string; className: string; live: boolean } {
  if (!isSupportedPair(pair)) return { label: "LISTING", className: "soon", live: false };
  const state = availability[pair];
  if (state?.spotStatus === "stale") {
    const traditional = pairConfig(pair).assetClass !== "crypto";
    return { label: traditional ? "OFF-HOURS" : "PENDING", className: "soon", live: false };
  }
  if (state?.activeRoundId) return { label: "LIVE", className: "live", live: true };
  if (
    loading &&
    pairConfig(pair).available &&
    (!state?.spotStatus || state.spotStatus === "unknown")
  ) {
    return { label: "SYNCING", className: "live", live: false };
  }
  return { label: "PENDING", className: "soon", live: false };
}

export default function MarketSelector({
  selectedPair,
  onSelectPair,
  availability = {},
  loading = false,
}: {
  selectedPair: SupportedPair;
  onSelectPair: (pair: SupportedPair) => void;
  availability?: Partial<Record<SupportedPair, PairAvailability>>;
  loading?: boolean;
}) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [filter, setFilter] = useState<FilterTab>("featured");

  const visible = useMemo(() => {
    if (filter === "featured") return MARKET_CATALOG.filter((m) => m.featured);
    if (filter === "all") return MARKET_CATALOG;
    if (filter === "live") return MARKET_CATALOG.filter((m) => m.status === "live");
    return MARKET_CATALOG.filter((m) => m.category === filter);
  }, [filter]);

  const selectedCatalog = MARKET_CATALOG.find((m) => m.pair === selectedPair) ?? null;
  const selectedState = availabilityFor(selectedPair, availability, loading);
  const selectedHasActiveRound = Boolean(availability[selectedPair]?.activeRoundId);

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
            className={`market-chip ${selectedState.className} selected`}
            onClick={() => setDrawerOpen((v) => !v)}
            title={`${selectedPair} — ${selectedState.label} 15-minute round namespace`}
          >
            <span className="market-chip-left">
              {selectedState.live && <span className="live-dot" aria-hidden="true" />}
              <span className="market-chip-pair">{selectedPair}</span>
              {selectedCatalog?.tag ? (
                <span className="market-chip-tag">{selectedCatalog.tag}</span>
              ) : null}
            </span>
            <span className={`market-chip-pill ${selectedState.live ? "live" : ""}`}>
              {selectedState.label}
            </span>
          </button>
          <span className="market-strip-sub">
            Pyth Receiver oracle on Solana devnet · pair-isolated 900s rounds
          </span>
        </div>

        <button
          type="button"
          className={`market-tab ${drawerOpen ? "active" : ""}`}
          aria-expanded={drawerOpen}
          onClick={() => setDrawerOpen((v) => !v)}
        >
          {drawerOpen ? "Hide market directory (31) ▴" : "Market directory (31) ▾"}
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
              const state = availabilityFor(m.pair, availability, loading);
              const selectable = isSupportedPair(m.pair);
              return (
                <button
                  key={m.pair}
                  type="button"
                  className={`market-chip ${state.className} ${isSelected ? "selected" : ""}`}
                  disabled={!selectable}
                  onClick={() => {
                    if (selectable) onSelectPair(m.pair as SupportedPair);
                  }}
                  title={
                    selectable
                      ? `${m.pair}${m.tag ? ` (${m.tag})` : ""} — ${state.label}; pair-isolated 15m rounds`
                      : `${m.pair}${m.tag ? ` (${m.tag})` : ""} — Under listing`
                  }
                >
                  <span className="market-chip-left">
                    {state.live && <span className="live-dot" aria-hidden="true" />}
                    <span className="market-chip-pair">{m.pair}</span>
                    {m.tag ? <span className="market-chip-tag">{m.tag}</span> : null}
                  </span>
                  <span className={`market-chip-pill ${state.live ? "live" : ""}`}>
                    {state.label}
                  </span>
                </button>
              );
            })}
          </div>
        </>
      )}

      {!loading && !selectedHasActiveRound && (
        <div className="market-preview-note">
          <span>
            {availability[selectedPair]?.spotStatus === "unavailable" ? (
              <>
                <strong>{selectedPair}</strong> has no usable devnet Pyth Receiver oracle yet.
                Quotes stay disabled rather than borrowing another pair&apos;s price or market.
              </>
            ) : (
              <>
                <strong>{selectedPair}</strong> is wired to its canonical Pyth feed and market
                namespace, but no active operator round is visible yet. Quotes stay disabled rather
                than borrowing another pair&apos;s price or market.
              </>
            )}
          </span>
        </div>
      )}
    </section>
  );
}
