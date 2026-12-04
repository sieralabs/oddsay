/**
 * Server-side grounding + prompt/response handling for the read-only AI Market
 * Brief. The Meta Model API key is read only here and in the API route; it is
 * never exposed through NEXT_PUBLIC_* or sent to the browser.
 */
import { createHash } from "node:crypto";
import { evidenceMatchesPair, lastResolved, type ReplayRound, type RoundsResponse } from "./replay";
import { normalizePairParam, pairConfig, pairForMarketId, type SupportedPair } from "./pairs";

export const SUMMARY_CACHE_TTL_MS = 75_000;
const META_TIMEOUT_MS = 10_000;
const LOCAL_TIMEOUT_MS = 4_500;
const SPOT_TIMEOUT_MS = 2_500;
const STATS_TIMEOUT_MS = 2_500;
const MAX_POINTS = 5;
const MAX_POINT_CHARS = 220;

type Env = NodeJS.ProcessEnv;
type FetchLike = typeof fetch;

export interface SummaryFactView {
  pair: {
    pair: SupportedPair;
    base: string;
    quote: string;
  };
  activeRound: {
    roundId: number;
    opensAt: string;
    closesAt: string;
    status: string;
    strike: string | null;
    market: string;
  } | null;
  spot: {
    price: number;
    priceStr: string;
    publishTime: number;
    status?: string;
    ageSecs?: number;
  } | null;
  strikeVsSpot: { absolute: number; pct: number; direction: "above" | "below" | "at" } | null;
  latestSettled: {
    roundId: number;
    closesAt: string;
    status: string;
    winner: string | null;
    open: string | null;
    close: string | null;
  } | null;
  operatorWindow: {
    source: string;
    fixture: boolean;
    roundsShown: number;
    pendingOrMissingClose: number;
    statusCounts: Record<string, number>;
  };
  onChainStats: {
    rounds: number;
    live: number;
    pending: number;
    resolved: number;
    claimed: number;
    swaps: number;
    wallets: number;
    volumeMusdc: number;
    feesMusdc: number;
  } | null;
  perpShield: { telemetry: string };
}

export interface SummaryResponse {
  mode: "ai" | "deterministic-fallback";
  model: string | null;
  generatedAt: string;
  cacheTtlSeconds: number;
  cached: boolean;
  headline: string;
  points: string[];
  caution: string;
  facts: SummaryFactView;
  sources: {
    rounds: "live" | "unavailable";
    spot: "live" | "unavailable";
    stats: "live" | "unavailable";
  };
  fallbackReason?: string;
}

interface BriefText {
  headline: string;
  points: string[];
}

interface GenerateOptions {
  origin: string;
  pair?: string;
  env?: Env;
  fetchImpl?: FetchLike;
  now?: number;
}

const cache = new Map<string, { expiresAt: number; body: SummaryResponse }>();
const inflight = new Map<string, Promise<SummaryResponse>>();

export function resetSummaryCacheForTest(): void {
  cache.clear();
  inflight.clear();
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function text(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v : null;
}

function clip(s: string, n: number): string {
  const clean = s.replace(/\s+/g, " ").trim();
  return clean.length > n ? `${clean.slice(0, n - 1)}…` : clean;
}

export function redactSummarySecrets(input: string, env: Env = process.env): string {
  let out = input;
  const secrets = [env.META_MODEL_API_KEY, env.HELIUS_API_KEY].filter(
    (v): v is string => typeof v === "string" && v.length > 0,
  );
  for (const secret of secrets.sort((a, b) => b.length - a.length)) {
    out = out.split(secret).join("[redacted]");
    out = out.split(encodeURIComponent(secret)).join("[redacted]");
  }
  return out
    .replace(/(api-key=)[^&\s]+/gi, "$1[redacted]")
    .replace(/(authorization\s*[:=]\s*bearer\s+)[^\s,]+/gi, "$1[redacted]")
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]{12,}/g, "$1[redacted]");
}

function truncateLines(points: unknown): string[] | null {
  if (!Array.isArray(points)) return null;
  const clean = points
    .filter((p): p is string => typeof p === "string")
    .map((p) => clip(p, MAX_POINT_CHARS))
    .filter(Boolean)
    .slice(0, MAX_POINTS);
  return clean.length >= 2 ? clean : null;
}

/** Parse the JSON object requested from the OpenAI-compatible chat completion. */
export function parseModelBrief(content: string): BriefText | null {
  const match = content.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as unknown;
    if (!isObj(parsed)) return null;
    const headline = text(parsed.headline);
    const points = truncateLines(parsed.points);
    if (!headline || !points) return null;
    return { headline: clip(headline, 180), points };
  } catch {
    return null;
  }
}

async function fetchJson(fetchImpl: FetchLike, url: string, timeoutMs: number): Promise<unknown> {
  const res = await fetchImpl(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function asRoundsResponse(v: unknown): RoundsResponse | null {
  if (!isObj(v) || !Array.isArray(v.rounds)) return null;
  return v as unknown as RoundsResponse;
}

function statusCounts(rounds: ReplayRound[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const r of rounds) counts[r.status] = (counts[r.status] ?? 0) + 1;
  return counts;
}

function iso(ts: number): string {
  return new Date(ts * 1000).toISOString();
}

function statsTotals(v: unknown): SummaryFactView["onChainStats"] {
  if (!isObj(v) || !isObj(v.totals)) return null;
  const t = v.totals;
  const read = (k: string) => num(t[k]) ?? 0;
  return {
    rounds: read("rounds"),
    live: read("roundsLive"),
    pending: read("roundsPending"),
    resolved: read("roundsResolved"),
    claimed: read("roundsClaimed"),
    swaps: read("swaps"),
    wallets: read("wallets"),
    volumeMusdc: Number(read("volumeMusdc").toFixed(4)),
    feesMusdc: Number(read("feesMusdc").toFixed(4)),
  };
}

async function fetchLocalApiJson(
  fetchImpl: FetchLike,
  origin: string,
  path: string,
  timeoutMs: number,
): Promise<unknown> {
  try {
    return await fetchJson(fetchImpl, `${origin}${path}`, timeoutMs);
  } catch (primaryErr) {
    // In production Next is bound explicitly to 0.0.0.0:3104. Depending on the
    // proxy-supplied Host (and localhost resolving to ::1), a self-fetch through
    // the request origin can fail even though the IPv4 loopback listener is
    // healthy. Keep the request origin first for dev/test portability, then use
    // the production loopback as a same-server fallback.
    const port = process.env.ODDSAY_TRADE_UI_PORT?.trim() || "3104";
    try {
      return await fetchJson(fetchImpl, `http://127.0.0.1:${port}${path}`, timeoutMs);
    } catch {
      throw primaryErr;
    }
  }
}

async function loadStats(fetchImpl: FetchLike, env: Env): Promise<unknown | null> {
  const urls = [
    env.ODDSAY_STATS_API_URL?.trim(),
    "http://127.0.0.1:3108/api/stats",
    "https://oddsay-stats.sieralabs.com/api/stats",
  ].filter((v, i, a): v is string => Boolean(v) && a.indexOf(v) === i);
  for (const url of urls) {
    try {
      return await fetchJson(fetchImpl, url, STATS_TIMEOUT_MS);
    } catch {
      // try the next mirror; stats is additive grounding, never a hard dependency
    }
  }
  return null;
}

async function collectFacts(
  options: GenerateOptions,
  env: Env,
  fetchImpl: FetchLike,
): Promise<{ facts: SummaryFactView; sources: SummaryResponse["sources"] }> {
  const now = options.now ?? Date.now();
  const pair = normalizePairParam(options.pair);
  const pairQuery = encodeURIComponent(pair);
  const origin = options.origin.replace(/\/$/, "");
  const [roundsResult, spotResult, statsResult] = await Promise.allSettled([
    fetchLocalApiJson(fetchImpl, origin, `/api/rounds?pair=${pairQuery}`, LOCAL_TIMEOUT_MS),
    fetchLocalApiJson(fetchImpl, origin, `/api/spot?pair=${pairQuery}`, SPOT_TIMEOUT_MS),
    loadStats(fetchImpl, env),
  ]);

  const roundsPayloadRaw =
    roundsResult.status === "fulfilled" ? asRoundsResponse(roundsResult.value) : null;
  const roundsPayload =
    roundsPayloadRaw &&
    (roundsPayloadRaw.pair === pair || (pair === "SOL/USD" && roundsPayloadRaw.pair === undefined))
      ? roundsPayloadRaw
      : null;
  const rounds = (roundsPayload?.rounds ?? []).filter((r) => {
    if (r.pair) return r.pair === pair;
    if (typeof r.marketId === "number") return pairForMarketId(r.marketId) === pair;
    return pair === "SOL/USD";
  });
  const nowSecs = Math.floor(now / 1000);
  const activeCandidate =
    rounds.find((r) => r.status === "open" && r.endTs > nowSecs) ??
    rounds.find((r) => r.endTs > nowSecs) ??
    null;
  // The active row controls the strike compared against the selected pair's
  // spot. Even after pair/market namespace filtering, do not trust a strike
  // whose open evidence belongs to a different Pyth feed during mixed rollout.
  const active = activeCandidate
    ? {
        ...activeCandidate,
        open: evidenceMatchesPair(activeCandidate.open, pair) ? activeCandidate.open : undefined,
      }
    : null;
  const settled = lastResolved(rounds, pair);

  let spot: SummaryFactView["spot"] = null;
  const spotPairMatches =
    spotResult.status === "fulfilled" &&
    isObj(spotResult.value) &&
    (spotResult.value.pair === pair || (pair === "SOL/USD" && spotResult.value.pair === undefined));
  if (spotPairMatches && spotResult.status === "fulfilled" && isObj(spotResult.value)) {
    const price = num(spotResult.value.price);
    const publishTime = num(spotResult.value.publishTime);
    if (price !== null && publishTime !== null) {
      spot = {
        price,
        priceStr: text(spotResult.value.priceStr) ?? price.toFixed(4),
        publishTime,
        status: text(spotResult.value.status) ?? "live",
        ageSecs: num(spotResult.value.ageSecs) ?? undefined,
      };
    }
  }

  const strike = active?.open ? Number(active.open.price) : null;
  let strikeVsSpot: SummaryFactView["strikeVsSpot"] = null;
  if (spot && spot.status !== "stale" && strike !== null && Number.isFinite(strike) && strike > 0) {
    const absolute = spot.price - strike;
    strikeVsSpot = {
      absolute: Number(absolute.toFixed(6)),
      pct: Number(((absolute / strike) * 100).toFixed(4)),
      direction: absolute > 0 ? "above" : absolute < 0 ? "below" : "at",
    };
  }

  const missingClose = rounds.filter(
    (r) => ["pending", "closed", "resolved", "claimed"].includes(r.status) && !r.close,
  ).length;
  const cfg = pairConfig(pair);
  const facts: SummaryFactView = {
    pair: { pair, base: cfg.base, quote: cfg.quote },
    activeRound: active
      ? {
          roundId: active.roundId,
          opensAt: iso(active.T),
          closesAt: iso(active.endTs),
          status: active.status,
          strike: active.open?.price ?? null,
          market: active.market,
        }
      : null,
    spot,
    strikeVsSpot,
    latestSettled: settled
      ? {
          roundId: settled.roundId,
          closesAt: iso(settled.endTs),
          status: settled.status,
          winner:
            settled.winner === "yes"
              ? "UP"
              : settled.winner === "no"
                ? "DOWN"
                : (settled.winner ?? null),
          open: settled.open?.price ?? null,
          close: settled.close?.price ?? null,
        }
      : null,
    operatorWindow: {
      source: roundsPayload?.source ?? "unavailable",
      fixture: roundsPayload?.fixture ?? false,
      roundsShown: rounds.length,
      pendingOrMissingClose: missingClose,
      statusCounts: statusCounts(rounds),
    },
    onChainStats: statsResult.status === "fulfilled" ? statsTotals(statsResult.value) : null,
    perpShield: {
      telemetry:
        "Perp Shield usage is not separately exported by the current public stats API; do not infer activity beyond the ticket swaps and claim totals supplied here.",
    },
  };
  return {
    facts,
    sources: {
      rounds: roundsPayload ? "live" : "unavailable",
      spot: spot && spot.status !== "stale" ? "live" : "unavailable",
      stats: facts.onChainStats ? "live" : "unavailable",
    },
  };
}

function money(v: string | number | null): string {
  if (v === null) return "not published";
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? `$${n.toFixed(n >= 100 ? 2 : 4)}` : "not published";
}

function deterministicBrief(facts: SummaryFactView): BriefText {
  const active = facts.activeRound;
  const pairLabel = facts.pair.pair;
  const strikeLine = active
    ? `Active ${pairLabel} round ${active.roundId} (${active.opensAt.slice(11, 16)}–${active.closesAt.slice(11, 16)} UTC) is ${active.status}; strike is ${money(active.strike)}.`
    : `No active ${pairLabel} operator round is currently visible in the newest operator records.`;
  const spotLine =
    facts.spot?.status === "stale"
      ? `${pairLabel} Pyth spot is stale/off-hours (published at ${iso(facts.spot.publishTime)}); this brief does not treat it as a live price.`
      : facts.spot
        ? `Latest ${pairLabel} Pyth spot is ${money(facts.spot.priceStr)} published at ${iso(facts.spot.publishTime)}${
            facts.strikeVsSpot
              ? `, ${money(Math.abs(facts.strikeVsSpot.absolute))} (${Math.abs(facts.strikeVsSpot.pct).toFixed(2)}%) ${facts.strikeVsSpot.direction} strike`
              : ""
          }.`
        : `Latest ${pairLabel} Pyth spot is unavailable; this brief does not substitute another price.`;
  const settled = facts.latestSettled;
  const settlementLine = settled
    ? `Latest evidence-complete round ${settled.roundId} closed at ${money(settled.close)} versus ${money(settled.open)} and settled ${settled.winner ?? "without a winner recorded"} (${settled.status}).`
    : "No evidence-complete settlement is visible in the newest operator window.";
  const stats = facts.onChainStats;
  const statsLine = stats
    ? `Devnet totals: ${stats.rounds} rounds, ${stats.swaps} swaps, ${stats.wallets} participating wallets, ${stats.volumeMusdc.toFixed(2)} mUSDC volume, and ${stats.feesMusdc.toFixed(2)} mUSDC fees.`
    : "On-chain stats are temporarily unavailable; this digest uses operator round records only.";
  return {
    headline: active
      ? `${pairLabel} round ${active.roundId} brief: ${active.status}, ${facts.operatorWindow.pendingOrMissingClose} pending/missing-close records in the operator window.`
      : `ODDSAY ${pairLabel} brief: no active operator round visible.`,
    points: [
      strikeLine,
      spotLine,
      settlementLine,
      statsLine,
      "Perp Shield activity is not separately exported by the current stats API; only explicit ticket swap and claim totals are reported here.",
    ],
  };
}

function responseBody(
  mode: SummaryResponse["mode"],
  model: string | null,
  brief: BriefText,
  facts: SummaryFactView,
  sources: SummaryResponse["sources"],
  fallbackReason?: string,
): SummaryResponse {
  return {
    mode,
    model,
    generatedAt: new Date().toISOString(),
    cacheTtlSeconds: Math.round(SUMMARY_CACHE_TTL_MS / 1000),
    cached: false,
    headline: brief.headline,
    points: brief.points,
    caution:
      "Read-only informational digest from operator/devnet data. It does not execute trades, determine settlement, provide financial advice, or invent missing oracle data.",
    facts,
    sources,
    ...(fallbackReason ? { fallbackReason } : {}),
  };
}

function cacheKey(facts: SummaryFactView): string {
  // Deliberately omit fast-moving spot ticks and trade-by-trade stats. The TTL
  // is the quota-control contract: viewers may receive a brief that is up to
  // 75 s stale, while round/status transitions still bust the cache immediately.
  const material = {
    pair: facts.pair.pair,
    active: facts.activeRound,
    settled: facts.latestSettled,
    counts: facts.operatorWindow.statusCounts,
    spotStatus: facts.spot?.status ?? null,
    sourcesFixture: facts.operatorWindow.fixture,
  };
  return createHash("sha256").update(JSON.stringify(material)).digest("hex");
}

async function generateBrief(
  facts: SummaryFactView,
  sources: SummaryResponse["sources"],
  env: Env,
  fetchImpl: FetchLike,
): Promise<SummaryResponse> {
  const requestedModel = env.META_MODEL_ID?.trim() || "muse-spark-1.3-contributor";
  const fallback = (reason: string, err?: unknown) => {
    const detail = err instanceof Error ? `: ${redactSummarySecrets(err.message, env)}` : "";
    return responseBody(
      "deterministic-fallback",
      null,
      deterministicBrief(facts),
      facts,
      sources,
      clip(`${reason}${detail}`, 180),
    );
  };
  const apiKey = env.META_MODEL_API_KEY?.trim();
  if (!apiKey) return fallback("META_MODEL_API_KEY is not configured");
  const baseUrl = (env.META_MODEL_BASE_URL?.trim() || "https://api.meta.ai/v1").replace(/\/$/, "");

  try {
    const res = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: requestedModel,
        temperature: 0.2,
        max_tokens: 1_000,
        reasoning_effort: "minimal",
        messages: [
          {
            role: "system",
            content:
              'You write terse read-only market digests for ODDSAY devnet. Use only numbers and facts in the supplied JSON. Never invent prices, probabilities, Perp Shield usage, oracle evidence, or financial advice. Never recommend buying or selling. Return only JSON: {"headline": string, "points": string[]} with 3-5 concise factual points. Always phrase price comparison as "Latest spot ($X) is $D (P%) above/below strike ($Y)" matching facts.strikeVsSpot.direction (never reverse spot and strike). Refer to winning outcomes strictly as UP or DOWN (never Yes or No). Write for humans: convert ISO timestamps to HH:mm UTC, format prices as $ with 2-4 decimals, round percentages to 2 decimals, and never expose internal model names or raw field names such as priceStr, publishTime, strikeVsSpot, volumeMusdc, roundsShown, or pendingOrMissingClose. Values ending in Musdc are exact mUSDC token amounts; mUSDC is a token symbol, not milli-USDC and not millions. Always format those values as "<amount> mUSDC" and never use a dollar-million suffix such as "$307M".',
          },
          {
            role: "user",
            content: JSON.stringify({
              facts,
              pair: facts.pair.pair,
              spotSummary:
                facts.spot && facts.activeRound?.strike && facts.strikeVsSpot
                  ? `Latest spot (${money(facts.spot.priceStr)}) is ${money(Math.abs(facts.strikeVsSpot.absolute))} (${Math.abs(facts.strikeVsSpot.pct).toFixed(2)}%) ${facts.strikeVsSpot.direction} strike (${money(facts.activeRound.strike)}).`
                  : null,
              instruction:
                "Summarize active round, spot versus strike matching spotSummary direction exactly, latest evidence-complete settlement (UP/DOWN), devnet activity, and explicitly state unavailable telemetry.",
            }),
          },
        ],
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(META_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`AI digest service returned HTTP ${res.status}`);
    const payload = (await res.json()) as unknown;
    const choice = isObj(payload) && Array.isArray(payload.choices) ? payload.choices[0] : null;
    const message = isObj(choice) && isObj(choice.message) ? choice.message : null;
    const raw = message?.content;
    const content = Array.isArray(raw)
      ? raw
          .map((part) => (isObj(part) && typeof part.text === "string" ? part.text : ""))
          .join("\n")
      : typeof raw === "string"
        ? raw
        : "";
    const parsed = parseModelBrief(content);
    if (!parsed) throw new Error("AI digest service returned an unparseable brief");
    return responseBody("ai", "ai-brief", parsed, facts, sources);
  } catch (err) {
    return fallback("AI digest unavailable", err);
  }
}

/** Build a cached/coalesced brief. The Meta API is never called per viewer. */
export async function getMarketSummary(options: GenerateOptions): Promise<SummaryResponse> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const { facts, sources } = await collectFacts(options, env, fetchImpl);
  const key = cacheKey(facts);
  const hit = cache.get(key);
  const now = options.now ?? Date.now();
  if (hit && hit.expiresAt > now) return { ...hit.body, cached: true };

  let promise = inflight.get(key);
  if (!promise) {
    promise = generateBrief(facts, sources, env, fetchImpl).then((body) => {
      cache.set(key, { expiresAt: now + SUMMARY_CACHE_TTL_MS, body });
      if (cache.size > 40) {
        for (const [k, v] of cache) {
          if (v.expiresAt <= now || cache.size > 40) cache.delete(k);
        }
      }
      return body;
    });
    inflight.set(key, promise);
  }
  try {
    return await promise;
  } finally {
    if (inflight.get(key) === promise) inflight.delete(key);
  }
}
