import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

const PRIMARY_STATS_URL =
  process.env.ODDSAY_STATS_INTERNAL_URL || "http://127.0.0.1:3108/api/stats";
const FALLBACK_STATS_URL = "https://oddsay-stats.sieralabs.com/api/stats";
const CACHE_TTL_MS = 15_000;

interface CompactStats {
  available: boolean;
  generatedAt?: string;
  totals?: {
    rounds: number;
    roundsLive: number;
    roundsPending: number;
    roundsResolved: number;
    roundsClaimed: number;
    roundsVoid?: number;
    swaps: number;
    wallets: number;
    volumeMusdc: number;
    feesMusdc: number;
  };
  pairs?: Record<
    string,
    {
      rounds: number;
      swaps: number;
      wallets: number;
      volumeMusdc: number;
      feesMusdc: number;
    }
  >;
  collector?: {
    syncStatus: string;
    lastSyncAt: string | null;
  };
  recentSwaps?: Array<{
    signature: string;
    blockTime: number | null;
    wallet: string;
    marketPda: string;
    direction: "usdcToYes" | "usdcToNo";
    amountInRaw: string;
    pair: string;
    cohort: "builder" | "agent" | "external";
  }>;
}

let cached: { at: number; payload: CompactStats } | null = null;

async function fetchStatsJson(url: string): Promise<CompactStats | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3_000);
  try {
    const res = await fetch(url, { cache: "no-store", signal: controller.signal });
    if (!res.ok) return null;
    const raw = (await res.json()) as Partial<CompactStats>;
    if (!raw?.totals || typeof raw.totals.rounds !== "number") return null;
    return {
      available: true,
      generatedAt: raw.generatedAt,
      totals: raw.totals,
      pairs: raw.pairs,
      collector: raw.collector,
      recentSwaps: Array.isArray(raw.recentSwaps) ? raw.recentSwaps.slice(0, 25) : [],
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function GET(): Promise<NextResponse> {
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return NextResponse.json(cached.payload, {
      headers: { "Cache-Control": "public, max-age=10, stale-while-revalidate=20" },
    });
  }
  const primary = await fetchStatsJson(PRIMARY_STATS_URL);
  const resolved =
    primary ??
    (PRIMARY_STATS_URL !== FALLBACK_STATS_URL ? await fetchStatsJson(FALLBACK_STATS_URL) : null);
  if (resolved) {
    cached = { at: Date.now(), payload: resolved };
    return NextResponse.json(resolved, {
      headers: { "Cache-Control": "public, max-age=10, stale-while-revalidate=20" },
    });
  }
  if (cached) {
    return NextResponse.json(cached.payload, {
      headers: { "Cache-Control": "no-store" },
    });
  }
  return NextResponse.json({ available: false } satisfies CompactStats, {
    headers: { "Cache-Control": "no-store" },
  });
}
