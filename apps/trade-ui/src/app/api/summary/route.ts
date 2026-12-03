import { NextResponse } from "next/server";
import { getMarketSummary, redactSummarySecrets } from "@/lib/summary";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: Request) {
  try {
    const origin = new URL(req.url).origin;
    const body = await getMarketSummary({ origin });
    return NextResponse.json(body, { headers: { "cache-control": "no-store" } });
  } catch (err) {
    // The brief is additive UI context. Even an unexpected internal failure must
    // not break the trading terminal or echo credentials back to a client.
    const detail = redactSummarySecrets(err instanceof Error ? err.message : String(err));
    console.error("GET /api/summary failed:", detail);
    return NextResponse.json(
      {
        mode: "deterministic-fallback",
        model: null,
        requestedModel: process.env.META_MODEL_ID?.trim() || "muse-spark-1.3-contributor",
        generatedAt: new Date().toISOString(),
        cacheTtlSeconds: 75,
        cached: false,
        headline: "ODDSAY market brief is temporarily unavailable.",
        points: [
          "Live trading data remains available in the terminal cards.",
          "This read-only digest does not affect trading, claims, or settlement.",
        ],
        caution:
          "Read-only informational digest from operator/devnet data. It does not execute trades, determine settlement, provide financial advice, or invent missing oracle data.",
        facts: {
          activeRound: null,
          spot: null,
          strikeVsSpot: null,
          latestSettled: null,
          operatorWindow: {
            source: "unavailable",
            fixture: false,
            roundsShown: 0,
            pendingOrMissingClose: 0,
            statusCounts: {},
          },
          onChainStats: null,
          perpShield: { telemetry: "unavailable" },
        },
        sources: { rounds: "unavailable", spot: "unavailable", stats: "unavailable" },
        fallbackReason: "internal summary generation failure",
      },
      { status: 200, headers: { "cache-control": "no-store" } },
    );
  }
}
