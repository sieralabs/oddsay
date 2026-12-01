/**
 * Optional reader for the decision-proof store (packages/decision-proof,
 * JsonFileProofStore): an array of per-round proof records with two signed
 * Pyth payloads (open at T, close at T+900). Set ODDSAY_PROOF_STORE to the
 * store file path to show per-round Pyth prices on the stats page.
 *
 * The stats page never invents prices: when no store is configured (or a
 * round has no published evidence) the round list shows "not published".
 */
import { readFile, stat } from "node:fs/promises";
import { PROOF_STORE_PATH } from "./config";
import type { PythView } from "./types";

export interface ProofIndex {
  configured: boolean;
  rounds: number;
  note: string;
  /** Rounds keyed by close stamp in microseconds (market.endTs * 1e6). */
  byCloseTs: Map<number, PythView>;
}

interface DecimalPrice {
  mantissa: string;
  exponent: number;
}

interface FeedEvidence {
  channelTimestampUs: string;
  feedUpdateTimestampUs: string;
  price: DecimalPrice;
  confidence: DecimalPrice;
}

interface ProofRecordLike {
  status?: string;
  proofHash?: string | null;
  rule?: { closeAtUs?: string };
  evidence?: { open?: FeedEvidence | null; close?: FeedEvidence | null };
}

const NOT_CONFIGURED: ProofIndex = {
  configured: false,
  rounds: 0,
  note: "No decision-proof store configured (set ODDSAY_PROOF_STORE).",
  byCloseTs: new Map(),
};

const NOT_READABLE: ProofIndex = {
  configured: false,
  rounds: 0,
  note: "Decision-proof store not readable at ODDSAY_PROOF_STORE.",
  byCloseTs: new Map(),
};

let cache: { mtimeMs: number; index: ProofIndex } | null = null;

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

/**
 * Load the proof index. Re-reads the file only when its mtime changed.
 * Returns NOT_CONFIGURED when ODDSAY_PROOF_STORE is unset.
 */
export async function loadProofs(): Promise<ProofIndex> {
  if (!PROOF_STORE_PATH) return NOT_CONFIGURED;
  try {
    const stats = await stat(PROOF_STORE_PATH);
    if (cache && cache.mtimeMs === stats.mtimeMs) return cache.index;
    const raw = JSON.parse(await readFile(PROOF_STORE_PATH, "utf8")) as ProofRecordLike[];
    if (!Array.isArray(raw)) throw new Error("proof store is not a JSON array");
    const byCloseTs = new Map<number, PythView>();
    for (const record of raw) {
      const closeAtUs = record.rule?.closeAtUs;
      if (!closeAtUs || !/^\d+$/u.test(closeAtUs)) continue;
      const open = record.evidence?.open ?? null;
      const close = record.evidence?.close ?? null;
      byCloseTs.set(Number(closeAtUs), {
        openPrice: formatDecimal(open?.price),
        closePrice: formatDecimal(close?.price),
        confidence: formatDecimal(close?.confidence),
        openFeedTime: usToIso(open?.feedUpdateTimestampUs),
        closeFeedTime: usToIso(close?.feedUpdateTimestampUs),
        proofStatus: record.status ?? null,
        proofHash: record.proofHash ?? null,
      });
    }
    const index: ProofIndex = {
      configured: true,
      rounds: byCloseTs.size,
      note: `Decision-proof store: ${PROOF_STORE_PATH}`,
      byCloseTs,
    };
    cache = { mtimeMs: stats.mtimeMs, index };
    return index;
  } catch {
    return NOT_READABLE;
  }
}
