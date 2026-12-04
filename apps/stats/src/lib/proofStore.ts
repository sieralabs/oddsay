/**
 * Optional reader for the decision-proof store (packages/decision-proof,
 * JsonFileProofStore): an array of per-round proof records with two signed
 * Pyth payloads (open at T, close at T+900). Set ODDSAY_PROOF_STORE to the
 * store file path to show per-round Pyth prices on the stats page.
 *
 * Multi-asset indexing is keyed by (pair, close timestamp). Legacy SOL-only
 * records carry no pair field and are indexed as SOL/USD without changing the
 * historical cache or proof-store format.
 */
import { readFile, stat } from "node:fs/promises";
import { PROOF_STORE_PATH } from "./config";
import {
  normalizeAssetPair,
  pairFromPythFeedId,
  pairKey,
  splitPairRoundId,
  type AssetPair,
} from "./pairs";
import type { PythView } from "./types";

interface IndexedPythView {
  view: PythView;
  closeTsUs: number;
  /** Resolve transaction recorded by the proof writer, when already available. */
  resolveTxSignature?: string;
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
  market?: { pair?: unknown; assetPair?: unknown };
  resolution?: { resolveTx?: { signature?: unknown } | null };
  rule?: { closeAtUs?: string; pair?: unknown; assetPair?: unknown; feedId?: unknown };
  evidence?: { open?: FeedEvidence | null; close?: FeedEvidence | null };
}

const NOT_CONFIGURED: ProofIndex = {
  configured: false,
  rounds: 0,
  note: "No decision-proof store configured (set ODDSAY_PROOF_STORE).",
  byCloseTs: new Map(),
  byRoundId: new Map(),
  byPairRoundId: new Map(),
  byPairCloseTs: new Map(),
};

const NOT_READABLE: ProofIndex = {
  configured: false,
  rounds: 0,
  note: "Decision-proof store not readable at ODDSAY_PROOF_STORE.",
  byCloseTs: new Map(),
  byRoundId: new Map(),
  byPairRoundId: new Map(),
  byPairCloseTs: new Map(),
};

let cache: { filePath: string; mtimeMs: number; index: ProofIndex } | null = null;

interface RoundEnginePriceLike {
  priceDecimal?: string;
  priceRaw?: string;
  confRaw?: string;
  expo?: number;
  publishTime?: number;
}

interface RoundEngineRecordLike {
  roundId?: number;
  pair?: string;
  kind?: string;
  T?: number;
  endTs?: number;
  status?: string;
  resolveSignature?: string;
  open?: RoundEnginePriceLike | null;
  close?: RoundEnginePriceLike | null;
}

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

function pairOfProof(record: ProofRecordLike): AssetPair | undefined {
  const declared = new Set<AssetPair>();
  for (const value of [
    record.pair,
    record.assetPair,
    record.rule?.pair,
    record.rule?.assetPair,
    record.market?.pair,
    record.market?.assetPair,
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

export function lookupProof(
  index: ProofIndex | null,
  pair: AssetPair,
  roundId: string,
  closeTsUs: number,
  expectedResolveTx: string | null,
  allowCloseFallback = true,
): PythView | null {
  if (!index) return null;
  const canonicalRoundId = splitPairRoundId(roundId).roundId || roundId;
  const roundMatch =
    index.byPairRoundId.get(pairKey(pair, canonicalRoundId)) ??
    (pair === "SOL/USD" ? index.byRoundId.get(canonicalRoundId) : undefined);
  if (roundMatch && proofMatchesMarketWindow(roundMatch, closeTsUs, expectedResolveTx)) {
    return roundMatch.view;
  }
  if (!allowCloseFallback) return null;
  const closeMatch =
    index.byPairCloseTs.get(pairKey(pair, closeTsUs)) ??
    (pair === "SOL/USD" ? index.byCloseTs.get(closeTsUs) : undefined);
  return closeMatch && proofMatchesMarketWindow(closeMatch, closeTsUs, expectedResolveTx)
    ? closeMatch.view
    : null;
}

/**
 * Load the proof index. Re-reads the file only when its mtime changed.
 * Returns NOT_CONFIGURED when ODDSAY_PROOF_STORE is unset.
 */
function toRoundEngineEvidence(ev: RoundEnginePriceLike | null | undefined): FeedEvidence | null {
  if (!ev || typeof ev.publishTime !== "number") return null;
  const expo = typeof ev.expo === "number" ? ev.expo : -8;
  const priceMantissa =
    typeof ev.priceRaw === "string" && /^-?\d+$/u.test(ev.priceRaw) ? ev.priceRaw : undefined;
  if (!priceMantissa) return null;
  const confMantissa =
    typeof ev.confRaw === "string" && /^\d+$/u.test(ev.confRaw) ? ev.confRaw : "0";
  const tsUs = String(ev.publishTime * 1_000_000);
  return {
    channelTimestampUs: tsUs,
    feedUpdateTimestampUs: tsUs,
    price: { mantissa: priceMantissa, exponent: expo },
    confidence: { mantissa: confMantissa, exponent: expo },
  };
}

function normalizeRecords(parsed: unknown): ProofRecordLike[] {
  if (Array.isArray(parsed)) return parsed as ProofRecordLike[];
  if (
    parsed &&
    typeof parsed === "object" &&
    Array.isArray((parsed as { rounds?: unknown }).rounds)
  ) {
    const out: ProofRecordLike[] = [];
    for (const rec of (parsed as { rounds: RoundEngineRecordLike[] }).rounds) {
      if (typeof rec.endTs !== "number" || typeof rec.T !== "number") continue;
      const isoId = new Date(rec.T * 1000).toISOString().replace(".000Z", "Z");
      out.push({
        pair: rec.pair ?? "SOL/USD",
        roundId: isoId,
        status: rec.status,
        rule: { closeAtUs: String(rec.endTs * 1_000_000) },
        resolution: {
          resolveTx: rec.resolveSignature ? { signature: rec.resolveSignature } : null,
        },
        evidence: {
          open: toRoundEngineEvidence(rec.open),
          close: toRoundEngineEvidence(rec.close),
        },
      });
    }
    return out;
  }
  throw new Error("proof store is neither a JSON array nor a round-engine rounds store");
}

export async function loadProofs(): Promise<ProofIndex> {
  const proofPath = process.env.ODDSAY_PROOF_STORE || PROOF_STORE_PATH;
  if (!proofPath) return NOT_CONFIGURED;
  try {
    const stats = await stat(proofPath);
    if (cache && cache.filePath === proofPath && cache.mtimeMs === stats.mtimeMs) {
      return cache.index;
    }
    const raw = normalizeRecords(JSON.parse(await readFile(proofPath, "utf8")));
    const byCloseTs = new Map<number, IndexedPythView>();
    const byRoundId = new Map<string, IndexedPythView>();
    const byPairRoundId = new Map<string, IndexedPythView>();
    const byPairCloseTs = new Map<string, IndexedPythView>();
    for (const record of raw) {
      const closeAtUs = record.rule?.closeAtUs;
      if (!closeAtUs || !/^\d+$/u.test(closeAtUs)) continue;
      const closeTs = Number(closeAtUs);
      const pair = pairOfProof(record);
      if (!pair) continue;
      const open = record.evidence?.open ?? null;
      const close = record.evidence?.close ?? null;
      const view: PythView = {
        pair,
        openPrice: formatDecimal(open?.price),
        closePrice: formatDecimal(close?.price),
        confidence: formatDecimal(close?.confidence),
        openFeedTime: usToIso(open?.feedUpdateTimestampUs),
        closeFeedTime: usToIso(close?.feedUpdateTimestampUs),
        proofStatus: record.status ?? null,
        proofHash: record.proofHash ?? null,
      };
      const resolveTxSignature = record.resolution?.resolveTx?.signature;
      const indexed: IndexedPythView = {
        view,
        closeTsUs: closeTs,
        ...(typeof resolveTxSignature === "string" && resolveTxSignature
          ? { resolveTxSignature }
          : {}),
      };
      const canonicalRoundId = splitPairRoundId(record.roundId).roundId;
      if (canonicalRoundId) {
        byPairRoundId.set(pairKey(pair, canonicalRoundId), indexed);
        if (pair === "SOL/USD") byRoundId.set(canonicalRoundId, indexed);
      }
      byPairCloseTs.set(pairKey(pair, closeTs), indexed);
      if (pair === "SOL/USD") byCloseTs.set(closeTs, indexed);
    }
    const index: ProofIndex = {
      configured: true,
      rounds: Math.max(byPairCloseTs.size, byPairRoundId.size),
      note: "Decision-proof store loaded.",
      byCloseTs,
      byRoundId,
      byPairRoundId,
      byPairCloseTs,
    };
    cache = { filePath: proofPath, mtimeMs: stats.mtimeMs, index };
    return index;
  } catch {
    return NOT_READABLE;
  }
}
