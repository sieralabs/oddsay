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
 * A missing-close example may be supplied separately from operator history or
 * the labelled fixture; it is never mixed into the operator round list. This
 * route never fabricates evidence as live/operator evidence.
 */
import { readFile, stat } from "node:fs/promises";
import { NextResponse } from "next/server";
import bundledFixture from "../../../../replay/rounds-fixture.json";
import {
  missingDataExample,
  normalizeRound,
  sortRounds,
  type ReplayRound,
  type RoundsResponse,
} from "@/lib/replay";
import { DEFAULT_PAIR, normalizePairParam, TRADE_PAIRS, type SupportedPair } from "@/lib/pairs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_ROUNDS = 20;
const MAX_UPSTREAM_BYTES = 1_000_000;
const MAX_LOCAL_FILE_BYTES = 64_000_000;
const UPSTREAM_TIMEOUT_MS = 5_000;
const SHARED_CACHE_MS = 5_000;

const sharedCache = new Map<SupportedPair, { expiresAt: number; body: RoundsResponse }>();
const sharedInflight = new Map<SupportedPair, Promise<RoundsResponse>>();
interface SharedRoundsSource {
  source: string;
  fixture: boolean;
  allNormalized: ReplayRound[];
}

let rawCache: { expiresAt: number; value: SharedRoundsSource } | null = null;
let rawInflight: Promise<SharedRoundsSource> | null = null;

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
    raw: bundledFixture,
  };
}

function normalizedRounds(raw: unknown): ReplayRound[] {
  const list = isRecordWithRounds(raw) ? raw.rounds : Array.isArray(raw) ? raw : [];
  return sortRounds(list.map(normalizeRound).filter((r): r is NonNullable<typeof r> => r !== null));
}

function missingExampleSummary(round: ReplayRound): ReplayRound {
  return {
    roundId: round.roundId,
    marketId: round.marketId,
    pair: round.pair,
    T: round.T,
    endTs: round.endTs,
    market: "",
    name: `ODDSAY round ${round.roundId}`,
    status: round.status,
  };
}

function rowsForPair(rounds: RoundsResponse["rounds"], pair: SupportedPair) {
  return rounds.filter((r) => (r.pair ?? DEFAULT_PAIR) === pair);
}

function pairStatuses(allNormalized: RoundsResponse["rounds"], nowSecs: number) {
  return TRADE_PAIRS.map((cfg) => {
    const rows = rowsForPair(allNormalized, cfg.pair);
    const active =
      rows.find((r) => r.status === "open" && r.endTs > nowSecs) ??
      rows.find((r) => r.endTs > nowSecs) ??
      null;
    return {
      pair: cfg.pair,
      activeRoundId: active?.roundId ?? null,
      activeStatus: active?.status ?? null,
      records: rows.length,
    };
  });
}

async function loadSharedRaw(): Promise<SharedRoundsSource> {
  if (rawCache && rawCache.expiresAt > Date.now()) return rawCache.value;
  if (!rawInflight) {
    rawInflight = loadRaw()
      .then((value) => {
        // Read, JSON parse, and normalization are shared across all supported
        // pairs; pair fan-out only filters this one normalized snapshot.
        const shared = {
          source: value.source,
          fixture: value.fixture,
          allNormalized: normalizedRounds(value.raw),
        };
        rawCache = { expiresAt: Date.now() + SHARED_CACHE_MS, value: shared };
        return shared;
      })
      .finally(() => {
        rawInflight = null;
      });
  }
  return rawInflight;
}

async function loadSharedRounds(pair: SupportedPair): Promise<RoundsResponse> {
  const hit = sharedCache.get(pair);
  if (hit && hit.expiresAt > Date.now()) return hit.body;
  let promise = sharedInflight.get(pair);
  if (!promise) {
    promise = (async () => {
      const { source, fixture, allNormalized } = await loadSharedRaw();
      const pairRows = rowsForPair(allNormalized, pair);
      const rounds = pairRows.slice(0, MAX_ROUNDS);
      const nowSecs = Math.floor(Date.now() / 1000);

      // Prefer a real operator example even when it is older than the displayed
      // newest-20 window. Only when operator records have no missing-close example
      // do we expose the bundled fixture as separate, explicitly-labelled metadata.
      const operatorMissingExample = fixture ? null : missingDataExample(pairRows);
      const missingExampleRaw =
        operatorMissingExample ??
        missingDataExample(rowsForPair(normalizedRounds(bundledFixture), pair));
      const missingExample = missingExampleRaw ? missingExampleSummary(missingExampleRaw) : null;
      const missingExampleFixture =
        missingExample !== null && (fixture || operatorMissingExample === null);
      const body: RoundsResponse = {
        source,
        fixture,
        rounds,
        missingExample,
        missingExampleFixture,
        pair,
        pairs: pairStatuses(allNormalized, nowSecs),
      };
      sharedCache.set(pair, { expiresAt: Date.now() + SHARED_CACHE_MS, body });
      return body;
    })().finally(() => {
      if (sharedInflight.get(pair) === promise) sharedInflight.delete(pair);
    });
    sharedInflight.set(pair, promise);
  }
  return promise;
}

export async function GET(req: Request) {
  const pair = normalizePairParam(new URL(req.url).searchParams.get("pair"));
  try {
    const body = await loadSharedRounds(pair);
    return NextResponse.json(body, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    console.error("GET /api/rounds failed:", e);
    return NextResponse.json(
      {
        source: "unavailable",
        fixture: false,
        rounds: [],
        missingExample: null,
        missingExampleFixture: false,
        pair,
        pairs: [],
      } satisfies RoundsResponse,
      {
        status: 200,
      },
    );
  }
}

function isRecordWithRounds(v: unknown): v is { rounds: unknown[] } {
  return typeof v === "object" && v !== null && Array.isArray((v as { rounds?: unknown }).rounds);
}
