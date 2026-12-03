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
import { readFile, stat } from "node:fs/promises";
import { NextResponse } from "next/server";
import fixture from "../../../../replay/rounds-fixture.json";
import { normalizeRound, sortRounds, type RoundsResponse } from "@/lib/replay";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_ROUNDS = 20;
const MAX_UPSTREAM_BYTES = 1_000_000;
const MAX_LOCAL_FILE_BYTES = 64_000_000;
const UPSTREAM_TIMEOUT_MS = 5_000;
const SHARED_CACHE_MS = 5_000;

let sharedCache: { expiresAt: number; body: RoundsResponse } | null = null;
let sharedInflight: Promise<RoundsResponse> | null = null;

function parseJsonText(text: string, maxBytes = MAX_UPSTREAM_BYTES): unknown {
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    throw new Error(`rounds payload exceeds ${Math.round(maxBytes / 1_000_000)} MB input budget`);
  }
  return JSON.parse(text);
}

async function readResponseJsonLimited(res: Response): Promise<unknown> {
  const length = Number(res.headers.get("content-length") ?? 0);
  if (length > MAX_UPSTREAM_BYTES) throw new Error("rounds payload exceeds 1 MB input budget");
  if (!res.body) return parseJsonText(await res.text());

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_UPSTREAM_BYTES) {
      await reader.cancel();
      throw new Error("rounds payload exceeds 1 MB input budget");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return parseJsonText(new TextDecoder().decode(bytes));
}

async function readRoundsFileLimited(file: string): Promise<string> {
  const info = await stat(file);
  if (info.size > MAX_LOCAL_FILE_BYTES) {
    throw new Error("rounds payload exceeds 64 MB local file budget");
  }
  return readFile(file, "utf8");
}

async function loadRaw(): Promise<{ source: string; fixture: boolean; raw: unknown }> {
  const file = process.env.ODDSAY_ROUNDS_FILE;
  if (file) {
    try {
      return {
        source: "operator rounds JSON (file)",
        fixture: false,
        raw: parseJsonText(await readRoundsFileLimited(file), MAX_LOCAL_FILE_BYTES),
      };
    } catch (e) {
      console.error(`ODDSAY_ROUNDS_FILE unreadable (${file}):`, e);
    }
  }
  const url = process.env.ODDSAY_ROUNDS_URL;
  if (url) {
    try {
      const res = await fetch(url, {
        cache: "no-store",
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
      if (res.ok)
        return {
          source: "operator rounds JSON (url)",
          fixture: false,
          raw: await readResponseJsonLimited(res),
        };
      console.error(`ODDSAY_ROUNDS_URL returned ${res.status}`);
    } catch (e) {
      console.error("ODDSAY_ROUNDS_URL unreachable or invalid:", e);
    }
  }
  return {
    source: "bundled replay fixture (illustrative, not live oracle data)",
    fixture: true,
    raw: fixture,
  };
}

async function loadSharedRounds(): Promise<RoundsResponse> {
  if (sharedCache && sharedCache.expiresAt > Date.now()) return sharedCache.body;
  sharedInflight ??= (async () => {
    const { source, fixture, raw } = await loadRaw();
    const list = isRecordWithRounds(raw) ? raw.rounds : Array.isArray(raw) ? raw : [];
    const rounds = sortRounds(
      list.map(normalizeRound).filter((r): r is NonNullable<typeof r> => r !== null),
    ).slice(0, MAX_ROUNDS);
    const body: RoundsResponse = { source, fixture, rounds };
    sharedCache = { expiresAt: Date.now() + SHARED_CACHE_MS, body };
    return body;
  })().finally(() => {
    sharedInflight = null;
  });
  return sharedInflight;
}

export async function GET() {
  try {
    const body = await loadSharedRounds();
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
