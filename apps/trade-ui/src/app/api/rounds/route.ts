/**
 * GET /api/rounds — the REPLAY panel's data source.
 *
 * Reads the operator's round records in this order:
 *   1. ODDSAY_ROUNDS_FILE — a rounds.json file on the server's disk
 *      (the round engine's state file on the demo droplet).
 *   2. ODDSAY_ROUNDS_URL — an operator HTTP endpoint serving the same JSON.
 *   3. The bundled labelled fixture (replay/rounds-fixture.json), clearly
 *      marked as a fixture in the response so the UI labels it.
 *
 * Records are normalized (see src/lib/replay.ts) and capped to the newest 20.
 * This route never fabricates evidence: whatever is absent stays absent and is
 * rendered PENDING by the UI.
 */
import { readFile } from "node:fs/promises";
import { NextResponse } from "next/server";
import fixture from "../../../../replay/rounds-fixture.json";
import { normalizeRound, sortRounds, type RoundsResponse } from "@/lib/replay";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_ROUNDS = 20;

async function loadRaw(): Promise<{ source: string; fixture: boolean; raw: unknown }> {
  const file = process.env.ODDSAY_ROUNDS_FILE;
  if (file) {
    try {
      return {
        source: "operator rounds JSON (file)",
        fixture: false,
        raw: JSON.parse(await readFile(file, "utf8")),
      };
    } catch (e) {
      console.error(`ODDSAY_ROUNDS_FILE unreadable (${file}):`, e);
    }
  }
  const url = process.env.ODDSAY_ROUNDS_URL;
  if (url) {
    try {
      const res = await fetch(url, { cache: "no-store" });
      if (res.ok)
        return { source: "operator rounds JSON (url)", fixture: false, raw: await res.json() };
      console.error(`ODDSAY_ROUNDS_URL returned ${res.status}`);
    } catch (e) {
      console.error(`ODDSAY_ROUNDS_URL unreachable (${url}):`, e);
    }
  }
  return {
    source: "bundled replay fixture (illustrative, not live oracle data)",
    fixture: true,
    raw: fixture,
  };
}

export async function GET() {
  try {
    const { source, fixture, raw } = await loadRaw();
    const list = isRecordWithRounds(raw) ? raw.rounds : Array.isArray(raw) ? raw : [];
    const rounds = sortRounds(
      list.map(normalizeRound).filter((r): r is NonNullable<typeof r> => r !== null),
    ).slice(0, MAX_ROUNDS);
    const body: RoundsResponse = { source, fixture, rounds };
    return NextResponse.json(body, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    console.error("GET /api/rounds failed:", e);
    return NextResponse.json(
      { source: "unavailable", fixture: false, rounds: [] } satisfies RoundsResponse,
      {
        status: 200,
      },
    );
  }
}

function isRecordWithRounds(v: unknown): v is { rounds: unknown[] } {
  return typeof v === "object" && v !== null && Array.isArray((v as { rounds?: unknown }).rounds);
}
