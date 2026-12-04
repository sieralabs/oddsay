"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { SummaryResponse } from "@/lib/summary";
import type { SupportedPair } from "@/lib/pairs";

const POLL_MS = 90_000;
const REFRESH_COOLDOWN_MS = 45_000;

function timeLabel(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "unknown time" : d.toISOString().slice(11, 19) + " UTC";
}

/** Read-only AI market digest; additive context, never a trading control. */
export default function AiMarketBrief({ pair }: { pair: SupportedPair }) {
  const [brief, setBrief] = useState<SummaryResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const [clock, setClock] = useState(() => Date.now());
  const requestSeq = useRef(0);
  const pairRef = useRef(pair);
  pairRef.current = pair;

  const load = useCallback(
    async (manual = false) => {
      const seq = ++requestSeq.current;
      const requestPair = pair;
      const current = () => seq === requestSeq.current && pairRef.current === requestPair;
      if (manual) setCooldownUntil(Date.now() + REFRESH_COOLDOWN_MS);
      setLoading(true);
      try {
        const res = await fetch(`/api/summary?pair=${encodeURIComponent(requestPair)}`, {
          cache: "no-store",
        });
        if (!res.ok) throw new Error(`summary HTTP ${res.status}`);
        const body = (await res.json()) as SummaryResponse;
        if (!current() || body.facts.pair.pair !== requestPair) return;
        setBrief(body);
        setUnavailable(false);
      } catch {
        if (current()) setUnavailable(true);
      } finally {
        if (current()) setLoading(false);
      }
    },
    [pair],
  );

  useEffect(() => {
    setBrief((current) => (current?.facts.pair.pair === pair ? current : null));
    void load();
    const id = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, POLL_MS);
    const clockId = setInterval(() => setClock(Date.now()), 1000);
    return () => {
      clearInterval(id);
      clearInterval(clockId);
    };
  }, [load]);

  const cooldownLeft = Math.max(0, Math.ceil((cooldownUntil - clock) / 1000));
  const ai = brief?.mode === "ai";

  return (
    <section className="card ai-brief-card" aria-labelledby="ai-market-brief-title">
      <div className="card-title-row ai-brief-head">
        <div className="card-title" id="ai-market-brief-title">
          AI Market Brief <span className="badge net">{pair}</span>
          <span className={`badge ${brief ? (ai ? "live" : "replay") : "net"}`}>
            {brief ? (ai ? "Live brief" : "Fallback") : "Preparing"}
          </span>
          <span className="badge net">Read-only</span>
        </div>
        <button
          type="button"
          className="ghost ai-refresh"
          disabled={loading || cooldownLeft > 0}
          onClick={() => void load(true)}
        >
          {loading
            ? "Refreshing…"
            : cooldownLeft > 0
              ? `Refresh in ${cooldownLeft}s`
              : "Refresh brief"}
        </button>
      </div>

      {brief ? (
        <>
          <p className="ai-headline">{brief.headline}</p>
          <ul className="ai-points">
            {brief.points.map((point) => (
              <li key={point}>{point}</li>
            ))}
          </ul>
          <p className="fine ai-caution">{brief.caution}</p>
          <div className="ai-meta mono">
            <span>updated {timeLabel(brief.generatedAt)}</span>
            <span>{brief.cached ? `cached ≤${brief.cacheTtlSeconds}s` : "fresh model call"}</span>
            <span>
              sources: rounds {brief.sources.rounds} · spot {brief.sources.spot} · stats{" "}
              {brief.sources.stats}
            </span>
          </div>
          {brief.mode === "deterministic-fallback" && brief.fallbackReason && (
            <p className="fine ai-fallback-note">AI fallback: {brief.fallbackReason}</p>
          )}
        </>
      ) : (
        <div className="ai-empty">
          <span className="live-dot" aria-hidden="true" />
          {unavailable
            ? "Brief temporarily unavailable — trading terminal data is unaffected."
            : "Reading round facts and preparing the first brief…"}
        </div>
      )}
    </section>
  );
}
