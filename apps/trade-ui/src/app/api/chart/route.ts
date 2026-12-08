/**
 * GET /api/chart?pair=SOL/USD&tf=15s — OHLCV-style Pyth price candles aggregated
 * from canonical Pyth Solana Receiver devnet ticks (via OrbitFlare) and seeded
 * with recorded round open/close prices when available. Zero Helius credits.
 */
import { NextResponse } from "next/server";
import { DEFAULT_PAIR, isSupportedPair, pairConfig } from "@/lib/pairs";
import {
  ensureSeededFromRoundsFile,
  getChartSeries,
  normalizeTimeframeParam,
} from "@/lib/pyth-chart";
import { GET as getSpot } from "@/app/api/spot/route";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: Request) {
  const url = new URL(req.url);
  const pairParam = url.searchParams.get("pair");
  const pair = pairParam ?? DEFAULT_PAIR;
  if (!isSupportedPair(pair)) {
    return NextResponse.json(
      { error: `unsupported pair: ${pair}` },
      { status: 400, headers: { "cache-control": "no-store" } },
    );
  }
  const tf = normalizeTimeframeParam(url.searchParams.get("tf"));
  await ensureSeededFromRoundsFile();

  const cfg = pairConfig(pair);
  const current = getChartSeries(pair, tf);
  const nowSecs = Math.floor(Date.now() / 1000);
  if (cfg.available && (!current.lastTick || nowSecs - current.lastTick.publishTime > 5)) {
    try {
      await getSpot(new Request(`http://localhost/api/spot?pair=${encodeURIComponent(pair)}`));
    } catch {
      // Serve whatever seeded/buffered candles exist when upstream is momentarily unavailable.
    }
  }

  return NextResponse.json(getChartSeries(pair, tf), {
    headers: { "cache-control": "no-store" },
  });
}
