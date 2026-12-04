/**
 * Optional reader for the decision-proof store (packages/decision-proof,
 * JsonFileProofStore): an array of per-round proof records with two signed
 * Pyth payloads (open at T, close at T+900). Set ODDSAY_PROOF_STORE to the
 * store file path to show per-round Pyth prices on the stats page.
 *
 * The reader also accepts the round-engine v2 rounds.json shape
 * (`{ version: 2, rounds: [...] }`). Multi-asset indexing is keyed by
 * (pair, close timestamp). Legacy SOL-only records carry no pair field and
 * are indexed as SOL/USD without changing the historical cache format.
 */
import { readFile, stat } from "node:fs/promises";
import { PROOF_STORE_PATH } from "./config";
import {
  ASSET_PAIRS,
  normalizeAssetPair,
  pairFromPythFeedId,
  pairKey,
  splitPairRoundId,
  type AssetPair,
} from "./pairs";
import type { PythView } from "./types";

export interface IndexedPythView {
  view: PythView;
  closeTsUs: number;
  pair: AssetPair;
  /** Display round id used by stats markets (normally the ISO open timestamp). */
  roundId?: string;
  /** Numeric round-engine id, when the backing record carries one. */
  numericRoundId?: string;
  startTs?: number;
  endTs?: number;
  marketPda?: string;
  marketId?: string;
  status?: string;
  reason?: string;
  winner?: "UP" | "DOWN" | null;
  /** Resolve transaction recorded by the proof writer, when already available. */
  resolveTxSignature?: string;
  claimTxSignature?: string;
}

export interface ProofIndex {
  configured: boolean;
  rounds: number;
  note: string;
  /** Legacy SOL/USD rows keyed by close stamp in microseconds (market.endTs * 1e6). */
  byCloseTs: Map<number, IndexedPythView>;
  /** Legacy SOL/USD rows keyed by unqualified round id. */
  byRoundId: Map<string, IndexedPythView>;
  /** All rows keyed as `${pair}:${roundId}`. */
  byPairRoundId: Map<string, IndexedPythView>;
  /** All rows keyed as `${pair}:${closeTsInMicroseconds}`. */
  byPairCloseTs: Map<string, IndexedPythView>;
  /** Row metadata in file order, including round-engine void records. */
  records: IndexedPythView[];
}

interface DecimalPrice {
  mantissa: string;
  exponent: number;
}

interface FeedEvidence {
  feedId?: number;
  channelTimestampUs: string;
  feedUpdateTimestampUs: string;
  price: DecimalPrice;
  confidence: DecimalPrice;
}

interface ProofRecordLike {
  pair?: unknown;
  assetPair?: unknown;
  roundId?: unknown;
  status?: string;
  proofHash?: string | null;
  market?: { pair?: unknown; assetPair?: unknown } | unknown;
  resolution?: { resolveTx?: { signature?: unknown } | null };
  rule?: { closeAtUs?: string; pair?: unknown; assetPair?: unknown; feedId?: unknown };
  evidence?: { open?: FeedEvidence | null; close?: FeedEvidence | null };
}

interface EngineEvidenceLike {
  priceRaw?: unknown;
  confRaw?: unknown;
  expo?: unknown;
  priceDecimal?: unknown;
  publishTime?: unknown;
}

interface EngineRoundLike {
  roundId?: unknown;
  pair?: unknown;
  kind?: unknown;
  T?: unknown;
  endTs?: unknown;
  marketId?: unknown;
  market?: unknown;
  name?: unknown;
  status?: unknown;
  reason?: unknown;
  winner?: unknown;
  open?: EngineEvidenceLike | null;
  close?: EngineEvidenceLike | null;
  resolveSignature?: unknown;
  claimSignature?: unknown;
}

const emptyIndex = (note: string): ProofIndex => ({
  configured: false,
  rounds: 0,
  note,
  byCloseTs: new Map(),
  byRoundId: new Map(),
  byPairRoundId: new Map(),
  byPairCloseTs: new Map(),
  records: [],
});

const NOT_CONFIGURED: ProofIndex = emptyIndex(
  "No decision-proof store configured (set ODDSAY_PROOF_STORE).",
);
const NOT_READABLE: ProofIndex = emptyIndex(
  "Decision-proof store not readable at ODDSAY_PROOF_STORE.",
);

let cache: { path: string; mtimeMs: number; index: ProofIndex } | null = null;

/** Format a Pyth decimal (mantissa/exponent) exactly, e.g. "249.72914999". */
function formatDecimal(price: DecimalPrice | null | undefined): string | null {
  if (!price || typeof price.mantissa !== "string") return null;
  const negative = price.mantissa.startsWith("-");
  const digits = negative ? price.mantissa.slice(1) : price.mantissa;
  const exponent = typeof price.exponent === "number" ? price.exponent : 0;
  if (exponent >= 0) {
    return (negative ? "-" : "") + digits + "0".repeat(exponent);
  }
  const places = -exponent;
  const padded = digits.padStart(places + 1, "0");
  const formatted = `${padded.slice(0, padded.length - places)}.${padded.slice(padded.length - places)}`;
  return negative ? `-${formatted}` : formatted;
}

function usToIso(us: string | undefined): string | null {
  if (!us || !/^\d+$/u.test(us)) return null;
  return new Date(Number(us) / 1000).toISOString();
}

function secsToIso(ts: unknown): string | null {
  return typeof ts === "number" && Number.isFinite(ts) ? new Date(ts * 1000).toISOString() : null;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function pairOfProof(record: ProofRecordLike): AssetPair | undefined {
  const declared = new Set<AssetPair>();
  const market = record.market as { pair?: unknown; assetPair?: unknown } | undefined;
  for (const value of [
    record.pair,
    record.assetPair,
    record.rule?.pair,
    record.rule?.assetPair,
    market?.pair,
    market?.assetPair,
  ]) {
    if (value !== undefined && value !== null) {
      const pair = normalizeAssetPair(value);
      if (!pair) return undefined;
      declared.add(pair);
    }
  }
  const qualified = splitPairRoundId(record.roundId).pair;
  if (qualified) declared.add(qualified);
  if (
    typeof record.roundId === "string" &&
    /^[A-Z0-9]+\/[A-Z0-9]+:/iu.test(record.roundId) &&
    !qualified
  ) {
    return undefined;
  }

  const feedIds = [
    record.rule?.feedId,
    record.evidence?.close?.feedId,
    record.evidence?.open?.feedId,
  ];
  const presentFeedIds = feedIds.filter((feedId) => feedId !== undefined && feedId !== null);
  const feedPairs = new Set<AssetPair>();
  for (const feedId of presentFeedIds) {
    const pair = pairFromPythFeedId(feedId);
    if (!pair) return undefined;
    feedPairs.add(pair);
  }

  // Conflicting or unsupported metadata is malformed evidence: display nothing
  // rather than attributing one asset's proof to another asset's market.
  if (declared.size > 1 || feedPairs.size > 1) return undefined;
  const declaredPair = [...declared][0];
  const feedPair = [...feedPairs][0];
  if (declaredPair && feedPair && declaredPair !== feedPair) return undefined;
  if (declaredPair) return declaredPair;
  if (feedPair) return feedPair;

  // Only truly legacy records with no feed/pair metadata at all default to SOL/USD.
  if (presentFeedIds.length > 0) return undefined;
  return "SOL/USD";
}

function engineEvidence(evidence: EngineEvidenceLike | null | undefined): {
  price: string | null;
  confidence: string | null;
  feedTime: string | null;
} {
  if (!evidence) return { price: null, confidence: null, feedTime: null };
  const expo = finiteNumber(evidence.expo) ?? 0;
  const priceRaw = text(evidence.priceRaw);
  const confRaw = text(evidence.confRaw);
  return {
    price:
      text(evidence.priceDecimal) ??
      (priceRaw ? formatDecimal({ mantissa: priceRaw, exponent: expo }) : null),
    confidence: confRaw ? formatDecimal({ mantissa: confRaw, exponent: expo }) : null,
    feedTime: secsToIso(evidence.publishTime),
  };
}

function expectedEngineMarketId(pair: AssetPair, roundId: number): number {
  const slot = ASSET_PAIRS.indexOf(pair);
  return slot === 0 ? roundId : slot * 100_000_000 + roundId;
}

function engineRoundEntry(record: EngineRoundLike): IndexedPythView | null {
  if (record.kind !== undefined && record.kind !== "round") return null;
  const numericRoundId = finiteNumber(record.roundId);
  const startTs = finiteNumber(record.T);
  const endTs = finiteNumber(record.endTs);
  const marketId = finiteNumber(record.marketId);
  if (
    numericRoundId === undefined ||
    !Number.isSafeInteger(numericRoundId) ||
    startTs === undefined ||
    endTs === undefined ||
    endTs <= startTs ||
    marketId === undefined ||
    !Number.isSafeInteger(marketId)
  ) {
    return null;
  }
  const pair = record.pair == null ? "SOL/USD" : normalizeAssetPair(record.pair);
  if (!pair || expectedEngineMarketId(pair, numericRoundId) !== marketId) return null;

  const open = engineEvidence(record.open);
  const close = engineEvidence(record.close);
  const status = text(record.status) ?? null;
  const roundId = new Date(startTs * 1000).toISOString().replace(".000Z", "Z");
  const view: PythView = {
    pair,
    openPrice: open.price,
    closePrice: close.price,
    confidence: close.confidence,
    openFeedTime: open.feedTime,
    closeFeedTime: close.feedTime,
    proofStatus: status,
    proofHash: null,
  };
  return {
    view,
    closeTsUs: endTs * 1_000_000,
    pair,
    roundId,
    numericRoundId: String(numericRoundId),
    startTs,
    endTs,
    ...(text(record.market) ? { marketPda: text(record.market) } : {}),
    marketId: String(marketId),
    ...(status ? { status } : {}),
    ...(text(record.reason) ? { reason: text(record.reason) } : {}),
    winner: record.winner === "yes" ? "UP" : record.winner === "no" ? "DOWN" : null,
    ...(text(record.resolveSignature) ? { resolveTxSignature: text(record.resolveSignature) } : {}),
    ...(text(record.claimSignature) ? { claimTxSignature: text(record.claimSignature) } : {}),
  };
}

function isEngineRound(record: ProofRecordLike | EngineRoundLike): record is EngineRoundLike {
  return typeof record.roundId === "number" && typeof (record as EngineRoundLike).T === "number";
}

/** Lookup pair-aware proof evidence, with the legacy SOL timestamp map as a fallback. */
function proofMatchesMarketWindow(
  indexed: IndexedPythView,
  closeTsUs: number,
  expectedResolveTx: string | null,
): boolean {
  if (indexed.closeTsUs !== closeTsUs) return false;
  // A resolved market accepts only the proof row whose recorded resolve
  // transaction matches the transaction independently indexed from chain. An
  // unresolved market may show pre-resolution evidence only while that evidence
  // has not been bound to another resolve transaction.
  if ((indexed.resolveTxSignature ?? null) !== expectedResolveTx) return false;
  return true;
}

export function lookupProofEntry(
  index: ProofIndex | null,
  pair: AssetPair,
  roundId: string,
  closeTsUs: number,
  expectedResolveTx: string | null,
  allowCloseFallback = true,
): IndexedPythView | null {
  if (!index) return null;
  const canonicalRoundId = splitPairRoundId(roundId).roundId || roundId;
  const roundMatch =
    index.byPairRoundId.get(pairKey(pair, canonicalRoundId)) ??
    (pair === "SOL/USD" ? index.byRoundId.get(canonicalRoundId) : undefined);
  if (roundMatch && proofMatchesMarketWindow(roundMatch, closeTsUs, expectedResolveTx)) {
    return roundMatch;
  }
  if (!allowCloseFallback) return null;
  const closeMatch =
    index.byPairCloseTs.get(pairKey(pair, closeTsUs)) ??
    (pair === "SOL/USD" ? index.byCloseTs.get(closeTsUs) : undefined);
  return closeMatch && proofMatchesMarketWindow(closeMatch, closeTsUs, expectedResolveTx)
    ? closeMatch
    : null;
}

export function lookupProof(
  index: ProofIndex | null,
  pair: AssetPair,
  roundId: string,
  closeTsUs: number,
  expectedResolveTx: string | null,
  allowCloseFallback = true,
): PythView | null {
  return (
    lookupProofEntry(index, pair, roundId, closeTsUs, expectedResolveTx, allowCloseFallback)
      ?.view ?? null
  );
}

function indexEntry(
  indexed: IndexedPythView,
  maps: Pick<ProofIndex, "byCloseTs" | "byRoundId" | "byPairRoundId" | "byPairCloseTs">,
  records: IndexedPythView[],
): void {
  records.push(indexed);
  const roundIds = new Set([indexed.roundId, indexed.numericRoundId].filter(Boolean) as string[]);
  for (const roundId of roundIds) {
    maps.byPairRoundId.set(pairKey(indexed.pair, roundId), indexed);
    if (indexed.pair === "SOL/USD") maps.byRoundId.set(roundId, indexed);
  }
  maps.byPairCloseTs.set(pairKey(indexed.pair, indexed.closeTsUs), indexed);
  if (indexed.pair === "SOL/USD") maps.byCloseTs.set(indexed.closeTsUs, indexed);
}

/**
 * Load the proof index. Re-reads the file only when its mtime changed.
 * Returns NOT_CONFIGURED when ODDSAY_PROOF_STORE is unset.
 */
export async function loadProofs(): Promise<ProofIndex> {
  const proofPath = process.env.ODDSAY_PROOF_STORE || PROOF_STORE_PATH;
  if (!proofPath) return NOT_CONFIGURED;
  try {
    const stats = await stat(proofPath);
    if (cache && cache.path === proofPath && cache.mtimeMs === stats.mtimeMs) {
      return cache.index;
    }
    const parsed = JSON.parse(await readFile(proofPath, "utf8")) as unknown;
    const raw = Array.isArray(parsed)
      ? parsed
      : typeof parsed === "object" &&
          parsed !== null &&
          Array.isArray((parsed as { rounds?: unknown }).rounds)
        ? ((parsed as { rounds: unknown[] }).rounds as unknown[])
        : null;
    if (!raw) throw new Error("proof store is neither a JSON array nor a rounds.json object");
    const byCloseTs = new Map<number, IndexedPythView>();
    const byRoundId = new Map<string, IndexedPythView>();
    const byPairRoundId = new Map<string, IndexedPythView>();
    const byPairCloseTs = new Map<string, IndexedPythView>();
    const records: IndexedPythView[] = [];
    const maps = { byCloseTs, byRoundId, byPairRoundId, byPairCloseTs };
    let sawEngineRounds = false;
    for (const value of raw) {
      if (typeof value !== "object" || value === null) continue;
      const record = value as ProofRecordLike | EngineRoundLike;
      if (isEngineRound(record)) {
        const indexed = engineRoundEntry(record);
        if (indexed) {
          sawEngineRounds = true;
          indexEntry(indexed, maps, records);
        }
        continue;
      }

      const proof = record as ProofRecordLike;
      const closeAtUs = proof.rule?.closeAtUs;
      if (!closeAtUs || !/^\d+$/u.test(closeAtUs)) continue;
      const closeTs = Number(closeAtUs);
      const pair = pairOfProof(proof);
      if (!pair) continue;
      const open = proof.evidence?.open ?? null;
      const close = proof.evidence?.close ?? null;
      const view: PythView = {
        pair,
        openPrice: formatDecimal(open?.price),
        closePrice: formatDecimal(close?.price),
        confidence: formatDecimal(close?.confidence),
        openFeedTime: usToIso(open?.feedUpdateTimestampUs),
        closeFeedTime: usToIso(close?.feedUpdateTimestampUs),
        proofStatus: proof.status ?? null,
        proofHash: proof.proofHash ?? null,
      };
      const resolveTxSignature = proof.resolution?.resolveTx?.signature;
      const canonicalRoundId = splitPairRoundId(proof.roundId).roundId;
      const endTs = Math.floor(closeTs / 1_000_000);
      const indexed: IndexedPythView = {
        view,
        closeTsUs: closeTs,
        pair,
        ...(canonicalRoundId ? { roundId: canonicalRoundId } : {}),
        startTs: endTs - 900,
        endTs,
        ...(proof.status ? { status: proof.status } : {}),
        ...(typeof resolveTxSignature === "string" && resolveTxSignature
          ? { resolveTxSignature }
          : {}),
      };
      indexEntry(indexed, maps, records);
    }
    const index: ProofIndex = {
      configured: true,
      rounds: byPairCloseTs.size,
      note: sawEngineRounds ? "Round-engine proof store loaded." : "Decision-proof store loaded.",
      byCloseTs,
      byRoundId,
      byPairRoundId,
      byPairCloseTs,
      records,
    };
    cache = { path: proofPath, mtimeMs: stats.mtimeMs, index };
    return index;
  } catch {
    return NOT_READABLE;
  }
}
