"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";

export default function MobileTabBar() {
  const pathname = usePathname() ?? "/";
  const [moreOpen, setMoreOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<"home" | "shield" | "trade" | "stats">("home");
  const sheetRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setMoreOpen(false);
  }, [pathname]);

  useEffect(() => {
    if ((pathname !== "/" && pathname !== "/market") || typeof window === "undefined") return;
    const hash = window.location.hash.replace(/^#/, "");
    if (!hash) return;
    const align = () => {
      const el = document.getElementById(hash);
      if (!el) return;
      const targetTop = Math.max(0, el.getBoundingClientRect().top + window.scrollY - 86);
      window.scrollTo({ top: targetTop, behavior: "smooth" });
    };
    const t1 = window.setTimeout(align, 250);
    const t2 = window.setTimeout(align, 850);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [pathname]);

  useEffect(() => {
    if (!moreOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMoreOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [moreOpen]);

  const jumpTo = (id: string, tab: "home" | "shield" | "trade" | "stats") => {
    setMoreOpen(false);
    setActiveTab(tab);
    const pairParam =
      typeof window !== "undefined"
        ? new URLSearchParams(window.location.search).get("pair")
        : null;
    const qs = pairParam ? `?pair=${encodeURIComponent(pairParam)}` : "";
    if (id === "top") {
      if (pathname !== "/") {
        window.location.href = `/${qs}`;
        return;
      }
    } else if (pathname !== "/market") {
      window.location.href = `/market${qs}#${id}`;
      return;
    }
    window.requestAnimationFrame(() => {
      window.setTimeout(() => {
        if (id === "top") {
          window.scrollTo({ top: 0, behavior: "smooth" });
          return;
        }
        const el = document.getElementById(id);
        if (el) {
          const targetTop = Math.max(0, el.getBoundingClientRect().top + window.scrollY - 86);
          window.scrollTo({ top: targetTop, behavior: "smooth" });
        }
      }, 60);
    });
  };

  return (
    <>
      <div
        aria-hidden="true"
        onClick={() => setMoreOpen(false)}
        className={`mobile-sheet-backdrop ${moreOpen ? "open" : ""}`}
      />

      <div
        ref={sheetRef}
        id="mobile-more-sheet"
        role="dialog"
        aria-label="More navigation"
        aria-hidden={!moreOpen}
        className={`mobile-more-sheet ${moreOpen ? "open" : ""}`}
      >
        <div aria-hidden="true" className="mobile-sheet-handle" />
        <nav aria-label="More ODDSAY sections" className="mobile-sheet-nav">
          <button
            type="button"
            onClick={() => jumpTo("claim-panel", "trade")}
            className="mobile-sheet-item"
          >
            <span className="mobile-sheet-dot" />
            <span>Claim Winnings &amp; Receipts</span>
          </button>
          <button
            type="button"
            onClick={() => jumpTo("replay-panel", "trade")}
            className="mobile-sheet-item"
          >
            <span className="mobile-sheet-dot" />
            <span>Decision Proof &amp; Replay</span>
          </button>
          <Link href="/demo" onClick={() => setMoreOpen(false)} className="mobile-sheet-item">
            <span className="mobile-sheet-dot" />
            <span>Demo Video &amp; Walkthrough</span>
          </Link>
          <Link href="/docs" onClick={() => setMoreOpen(false)} className="mobile-sheet-item">
            <span className="mobile-sheet-dot" />
            <span>Docs &amp; FAQ</span>
          </Link>
          <Link
            href="/docs#pillars"
            onClick={() => setMoreOpen(false)}
            className="mobile-sheet-item"
          >
            <span className="mobile-sheet-dot" />
            <span>Architecture &amp; Workflow</span>
          </Link>
          <Link href="/stats" onClick={() => setMoreOpen(false)} className="mobile-sheet-item">
            <span className="mobile-sheet-dot" />
            <span>Full Devnet Stats Dashboard</span>
          </Link>
        </nav>
      </div>

      <nav aria-label="Mobile bottom navigation" className="mobile-tabbar">
        <ul className="mobile-tabbar-grid">
          <li className="mobile-tab-cell">
            <button
              type="button"
              onClick={() => jumpTo("top", "home")}
              className={`mobile-tab-btn ${pathname === "/" && activeTab === "home" ? "active" : ""}`}
            >
              <svg
                viewBox="0 0 24 24"
                className="mobile-tab-icon"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M3 10.5 12 3l9 7.5" />
                <path d="M5 9.5V20a1 1 0 0 0 1 1h4v-6h4v6h4a1 1 0 0 0 1-1V9.5" />
              </svg>
              <span>Home</span>
            </button>
          </li>

          <li className="mobile-tab-cell">
            <button
              type="button"
              onClick={() => jumpTo("perp-shield", "shield")}
              className={`mobile-tab-btn ${pathname === "/market" && activeTab === "shield" ? "active" : ""}`}
            >
              <svg
                viewBox="0 0 24 24"
                className="mobile-tab-icon"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
              </svg>
              <span>Shield</span>
            </button>
          </li>

          <li className="mobile-tab-cell">
            <button
              type="button"
              onClick={() => {
                setMoreOpen(false);
                setActiveTab("trade");
                if (pathname !== "/market") {
                  const pairParam =
                    typeof window !== "undefined"
                      ? new URLSearchParams(window.location.search).get("pair")
                      : null;
                  const qs = pairParam ? `?pair=${encodeURIComponent(pairParam)}` : "";
                  window.location.href = `/market${qs}`;
                  return;
                }
                window.scrollTo({ top: 0, behavior: "smooth" });
              }}
              className={`mobile-tab-btn ${pathname === "/market" && activeTab !== "shield" ? "active" : ""}`}
            >
              <span className="mobile-tab-pill">
                <svg
                  viewBox="0 0 24 24"
                  width="18"
                  height="18"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="m7 15 5 5 5-5" />
                  <path d="m7 9 5-5 5 5" />
                </svg>
              </span>
              <span>Trade</span>
            </button>
          </li>

          <li className="mobile-tab-cell">
            <Link
              href="/stats"
              onClick={() => setMoreOpen(false)}
              className={`mobile-tab-btn ${pathname === "/stats" ? "active" : ""}`}
            >
              <svg
                viewBox="0 0 24 24"
                className="mobile-tab-icon"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <line x1="18" y1="20" x2="18" y2="10" />
                <line x1="12" y1="20" x2="12" y2="4" />
                <line x1="6" y1="20" x2="6" y2="14" />
              </svg>
              <span>Stats</span>
            </Link>
          </li>

          <li className="mobile-tab-cell">
            <button
              type="button"
              onClick={() => setMoreOpen((v) => !v)}
              aria-expanded={moreOpen}
              aria-controls="mobile-more-sheet"
              className={`mobile-tab-btn ${moreOpen || pathname === "/docs" || pathname === "/demo" ? "active" : ""}`}
            >
              <svg
                viewBox="0 0 24 24"
                className="mobile-tab-icon"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <rect x="3" y="3" width="7" height="7" rx="1" />
                <rect x="14" y="3" width="7" height="7" rx="1" />
                <rect x="3" y="14" width="7" height="7" rx="1" />
                <rect x="14" y="14" width="7" height="7" rx="1" />
              </svg>
              <span>More</span>
            </button>
          </li>
        </ul>
      </nav>
    </>
  );
}
