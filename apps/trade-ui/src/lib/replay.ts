import {
  isSupportedPair,
  marketIdForRound,
  pairConfig,
  pairForMarketId,
  type SupportedPair,
} from "./pairs";

/**
 * ODDSAY round records for the REPLAY panel.
 *
 * The trade UI does not invent oracle evidence. It reads the operator's round
 * records (the round engine's JSON — one record per round, Pyth open/close
 * evidence, resolve and claim signatures) through /api/rounds, and renders
 * exactly what is there. When evidence is missing, the round is shown PENDING:
 * a missing close is never filled with a later price.
 *
 * The shape mirrors the round engine's RoundRecord / PriceEvidence (see
 * packages/round-engine/src/rounds.ts in this repo). The UI is defensive: it
 * accepts subsets and labels its data source on screen.
 */

export interface ReplayEvidence {
  /** Exact decimal price, e.g. "73.02204357". */
  price: string;
  /** Pyth oracle publish time (unix seconds). */
  publishTime: number;
  /** Confidence interval, raw Pyth units at `expo`; absent when the record omits it. */
  conf?: string;
  /** Price exponent (Pyth SOL/USD uses -8); absent when the record omits it. */
  expo?: number;
  /** Feed id (hex) the price came from. */
  feedId: string;
  /** Posted Pyth Solana Receiver price-update account (base58). */
  account: string;
  /** Signature of the push that posted the account, when recorded. */
  signature?: string;
}

export interface ReplayRound {
  roundId: number;
  /** On-chain market id when the operator record carries it. */
  marketId?: number;
  /** Canonical ODDSAY pair namespace; legacy SOL records may omit it upstream. */
  pair?: SupportedPair;
  /** Round open boundary (unix seconds). */
  T: number;
  endTs: number;
  market: string;
  name: string;
  status: "open" | "closed" | "resolved" | "claimed" | "pending" | "void" | string;
  winner?: "yes" | "no" | "UP" | "DOWN" | string;
  reason?: string;
  open?: ReplayEvidence;
  close?: ReplayEvidence;
  resolveSignature?: string;
  claimSignature?: string;
}

export interface PairRoundStatus {
  pair: SupportedPair;
  activeRoundId: number | null;
  activeStatus: string | null;
  records: number;
}

export interface RoundsResponse {
  /** Where the records came from; rendered verbatim in the UI. */
  source: string;
  /** True when the records are illustrative fixtures, not operator output. */
  fixture: boolean;
  rounds: ReplayRound[];
  /**
   * Missing-close example kept outside `rounds` so fixture data is never mixed
   * into the operator's newest-round list. Null only when no example is available.
   */
  missingExample: ReplayRound | null;
  /** True when `missingExample` came from the labelled bundled fixture. */
  missingExampleFixture: boolean;
  /** Pair selected by the request (or the SOL/USD default). */
  pair?: SupportedPair;
  /** Per-pair visibility across the full operator record set, before filtering. */
  pairs?: PairRoundStatus[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

function num(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v !== "string" || v.trim() === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

// JavaScript Date supports +/-8.64e15 ms, i.e. +/-8.64e12 unix seconds.
function unixSeconds(v: unknown): number | undefined {
  const n = num(v);
  return n !== undefined && Math.abs(n) <= 8.64e12 ? n : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/** Infer a record's pair without ever crossing another pair's namespace. */
export function inferRecordPair(input: {
  pair?: unknown;
  name?: unknown;
  marketId?: unknown;
}): SupportedPair {
  if (typeof input.pair === "string" && isSupportedPair(input.pair)) return input.pair;
  if (typeof input.name === "string") {
    const match = input.name.match(
      /ODDSAY\s+(SOL\/USD|BTC\/USD|ETH\/USD|XAU\/USD|EUR\/USD)\s+15m/i,
    );
    if (match && isSupportedPair(match[1].toUpperCase()))
      return match[1].toUpperCase() as SupportedPair;
  }
  const marketId = num(input.marketId);
  if (marketId !== undefined) {
    const byMarket = pairForMarketId(marketId);
    if (byMarket) return byMarket;
  }
  return "SOL/USD";
}

function evidence(v: unknown): ReplayEvidence | undefined {
  if (!isObj(v)) return undefined;
  const price = str(v.priceDecimal) ?? str(v.price);
  const publishTime = unixSeconds(v.publishTime);
  if (price === undefined || publishTime === undefined) return undefined;
  return {
    price,
    publishTime,
    conf: str(v.confRaw) ?? str(v.conf),
    expo: num(v.expo),
    feedId: str(v.feedId) ?? "",
    account: str(v.account) ?? "",
    signature: str(v.signature),
  };
}

/** Normalize one operator round record; returns null when it is unusable. */
export function normalizeRound(v: unknown): ReplayRound | null {
  if (!isObj(v)) return null;
  const T = unixSeconds(v.T);
  const endTs = unixSeconds(v.endTs);
  const roundId = num(v.roundId);
  if (T === undefined || endTs === undefined || roundId === undefined) return null;
  if (Math.floor(T / 900) !== roundId || T % 900 !== 0 || endTs - T !== 900) return null;
  const marketId = num(v.marketId);
  const pair = inferRecordPair({ pair: v.pair, name: v.name, marketId });
  if (marketId !== undefined && marketId !== marketIdForRound(pair, roundId)) return null;
  return {
    roundId,
    marketId,
    pair,
    T,
    endTs,
    market: str(v.market) ?? "",
    name: str(v.name) ?? `ODDSAY round ${roundId}`,
    status: typeof v.status === "string" ? v.status : "unknown",
    winner: typeof v.winner === "string" ? v.winner : undefined,
    reason: str(v.reason),
    open: evidence(v.open),
    close: evidence(v.close),
    resolveSignature: str(v.resolveSignature),
    claimSignature: str(v.claimSignature),
  };
}

/** Sort rounds newest-first by endTs. */
export function sortRounds(rounds: ReplayRound[]): ReplayRound[] {
  return [...rounds].sort((a, b) => b.endTs - a.endTs);
}

/** True when evidence belongs to the canonical feed for the selected pair. */
export function evidenceMatchesPair(
  evidence: ReplayEvidence | undefined,
  pair: SupportedPair,
): boolean {
  if (!evidence) return false;
  const feed = evidence.feedId.toLowerCase().replace(/^0x/, "");
  // Early SOL-only operator records used the legacy numeric SOL feed marker
  // "5". Accept it only in the SOL namespace; non-SOL pairs always require
  // their canonical hex Pyth feed id.
  return feed === pairConfig(pair).feedId || (pair === "SOL/USD" && feed === "5");
}

/**
 * The last RESOLVED round for the replay card: newest round that the operator
 * resolved with close evidence on chain. `resolvedLike` also accepts the
 * older "closed + winner" phrasing so the card survives schema drift, but it
 * never accepts a pending round as evidence-complete.
 */
export function lastResolved(rounds: ReplayRound[], pair?: SupportedPair): ReplayRound | null {
  const recognizedWinner = (winner: ReplayRound["winner"]) =>
    winner === "yes" || winner === "no" || winner === "UP" || winner === "DOWN";
  const done = (r: ReplayRound) =>
    (pair === undefined || (r.pair ?? "SOL/USD") === pair) &&
    (r.status === "resolved" ||
      r.status === "claimed" ||
      (r.status === "closed" && recognizedWinner(r.winner))) &&
    Boolean(r.close) &&
    Boolean(r.resolveSignature) &&
    (pair === undefined ||
      (evidenceMatchesPair(r.close, pair) && (!r.open || evidenceMatchesPair(r.open, pair))));
  return sortRounds(rounds).find(done) ?? null;
}

/**
 * The missing-data example: a round whose close evidence is absent. Rendered
 * PENDING with the exact timestamp being retried — never a later price.
 */
export function missingDataExample(rounds: ReplayRound[]): ReplayRound | null {
  const nowSecs = Math.floor(Date.now() / 1000);
  return (
    sortRounds(rounds).find(
      (r) =>
        (r.status === "void" ||
          (r.status === "pending" && r.endTs <= nowSecs) ||
          r.status === "closed" ||
          r.status === "resolved" ||
          r.status === "claimed") &&
        !r.close,
    ) ?? null
  );
}

/** The open evidence (strike) for a round ID, when the operator published it. */
export function openEvidenceFor(
  rounds: ReplayRound[],
  roundId: number,
  market?: string,
): ReplayEvidence | null {
  const round = rounds.find((r) => r.roundId === roundId);
  if (!round) return null;
  if (market !== undefined && round.market !== market) return null;
  return round.open ?? null;
}

const OPEN_PUBLISH_LEAD_SECS = 15;
const OPEN_PUBLISH_GRACE_SECS = 60;

/** Open evidence only when it is the expected pair Pyth feed at the round opening. */
export function trustedOpenEvidenceFor(
  rounds: ReplayRound[],
  roundId: number,
  market?: string,
  pair: SupportedPair = "SOL/USD",
): ReplayEvidence | null {
  const round = rounds.find((r) => r.roundId === roundId && (r.pair ?? "SOL/USD") === pair);
  const open =
    round && (market === undefined || round.market === market) ? (round.open ?? null) : null;
  if (!round || !open) return null;
  const validFeed = evidenceMatchesPair(open, pair);
  const validTime =
    open.publishTime >= round.T - OPEN_PUBLISH_LEAD_SECS &&
    open.publishTime <= round.T + OPEN_PUBLISH_GRACE_SECS;
  return validFeed && validTime ? open : null;
}
