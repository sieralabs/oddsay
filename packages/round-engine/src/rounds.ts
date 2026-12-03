/**
 * ODDSAY round identity + deterministic settlement math.
 *
 * One round ID names everything about a round:
 *   900s canonical grid: roundId = floor(T / 900)
 *   custom grid (!=900): roundId = ROUND_SECS * 1e9 + floor(T / ROUND_SECS)
 *   T       = boundary (unix seconds)
 *   endTs   = T + ROUND_SECS
 * The on-chain marketId IS the roundId, so the market PDA, the UI URL and the
 * JSON records all derive from a single number.
 *
 * Settlement rule (published, deterministic, no judgement):
 *   winner = "yes" (UP)   if close >= open   (tie -> UP)
 *   winner = "no"  (DOWN) if close <  open
 * A round with missing/unverifiable oracle data is never resolved from a
 * substituted price: it stays PENDING (retry the same timestamp) or is
 * published VOID.
 */
export const DEFAULT_ROUND_SECS = 900;
export const LAB_ID_OFFSET = 10_000_000_000; // u48-safe lab market-id namespace
const CUSTOM_DURATION_STRIDE = 1_000_000_000;

export type Side = "yes" | "no";

export type RoundStatus =
  | "open" // market created + seeded, trading live
  | "closed" // endTs passed, close evidence captured
  | "unresolvable" // oracle proof exhausted; sparse rescue/adoption only
  | "resolved" // resolve tx confirmed
  | "claimed" // claim tx confirmed (or nothing to claim)
  | "pending" // missing data, retrying the SAME timestamp
  | "void"; // published void; never resolved from bad data

export interface PriceEvidence {
  /** Where the price came from. Only `pyth-devnet-receiver` may settle live. */
  source: "pyth-devnet-receiver" | "pyth-hermes" | "pyth-pro" | "replay-fixture";
  /** Raw Pyth price (integer) at scale `expo`. */
  priceRaw: string;
  confRaw: string;
  expo: number;
  /** priceRaw * 10^expo, exact decimal string. */
  priceDecimal: string;
  /** Oracle publish time (unix seconds). */
  publishTime: number;
  /** Previous publish time in the same message (proxy for update cadence). */
  prevPublishTime: number;
  feedId: string;
  /** Pyth Solana Receiver price-update account (base58). */
  account: string;
  /** Slot of the account read. */
  slot: number;
  /** Signature of a recent transaction referencing the account (audit reference only). */
  signature?: string;
  /** EMA fields carried by the same Pyth price-feed message. */
  emaPriceRaw?: string;
  emaConfRaw?: string;
  /** Receiver slot at which the oracle message was posted, decoded from the account. */
  postedSlot?: number;
  /** Receiver write authority recorded in the price-update account. */
  writeAuthority?: string;
  /** Confirmed transaction verified as the write for this exact snapshot. */
  writeTxSignature?: string;
  writeTxSlot?: number;
  /** Verification state of `writeTxSignature`; absent means legacy/unclassified. */
  writeVerification?: "push-post-update-v1" | "unverified" | "legacy";
  /** Builder-key attestation that this exact evidence was selected for this round. */
  evidenceAttestation?: {
    scheme: "ed25519-evidence-v1";
    signer: string;
    signature: string;
  };
  /** sha256 of the raw account bytes at read time. */
  accountSha256: string;
  /** Unix seconds when we captured this. */
  fetchedAt: number;
}

export interface ManualTradeIntent {
  /** Caller-supplied idempotency key; retries with the same ID return the saved result. */
  requestId?: string;
  side: Side;
  musdc: number;
  signature: string;
  lastValidBlockHeight: number;
  /** Confirmed slot once the signature settles; required before marking confirmed. */
  slot?: number;
  status: "pending" | "confirmed" | "failed" | "expired";
  createdAt: number;
}

export interface HistoryEntry {
  ts: number;
  event: string;
  detail?: string;
  signature?: string;
  /** Number of consecutive identical occurrences represented by this entry. */
  count?: number;
  /** Unix milliseconds of the latest occurrence when `count` is greater than one. */
  lastAt?: number;
  /** Hash of the preceding entry (empty for the first entry). */
  prevHash?: string;
  /** sha256 of this entry's canonical audit payload plus prevHash. */
  hash?: string;
}

export interface RoundRecord {
  roundId: number;
  /** Oracle pair; absent in pre-multi-asset files means SOL/USD. */
  pair?: string;
  kind: "round" | "lab";
  /** Round open boundary (unix seconds). */
  T: number;
  endTs: number;
  /** On-chain marketId (== roundId for production rounds). */
  marketId: number;
  market: string;
  name: string;
  status: RoundStatus;
  reason?: string;
  winner?: Side;
  open?: PriceEvidence;
  close?: PriceEvidence;
  /** Seed deposit (raw 6dp micro-USDC). */
  seedRaw?: string;
  seedSignature?: string;
  /** Confirmed slot of the create+seed transaction; LP reads must reach it. */
  seedSlot?: number;
  tradeSignatures: string[];
  /** Leg submitted but not yet persisted as complete (crash recovery marker). */
  pendingTradeSide?: Side;
  /** Signed swap identity persisted before submission. */
  pendingTradeSignature?: string;
  pendingTradeLastValidBlockHeight?: number;
  /** Highest confirmed slot among reconciled keeper swaps for this round. */
  lastTradeSlot?: number;
  /** Highest confirmed slot among manual CLI swaps for this round. */
  lastManualTradeSlot?: number;
  /** Signed create+seed identity persisted before submission. */
  pendingSeedSignature?: string;
  pendingSeedLastValidBlockHeight?: number;
  /** Exact seed amount (raw 6dp micro-USDC) persisted with pendingSeedSignature. */
  pendingSeedRaw?: string;
  resolveSignature?: string;
  /** Signed resolution identity persisted before submission. */
  pendingResolveSignature?: string;
  pendingResolveLastValidBlockHeight?: number;
  /** claim_lp_residuals transaction (post-resolution LP recovery leg). */
  residualSignature?: string;
  /** Confirmed slot of the residual transaction; balance reads must reach it. */
  residualSlot?: number;
  /** Signed residual transaction identity persisted before submission. */
  pendingResidualSignature?: string;
  pendingResidualLastValidBlockHeight?: number;
  /** claim_winnings transaction. */
  claimSignature?: string;
  /** Signed claim transaction identity persisted before submission. */
  pendingClaimSignature?: string;
  pendingClaimLastValidBlockHeight?: number;
  /** Open evidence skew captured when the round was queued. */
  openSkewSecs?: number;
  /** Open evidence tolerance captured when the round was queued. */
  openToleranceSecs?: number;
  /** Close evidence window captured when the round was queued. */
  closeWindowSecs?: number;
  /** Best-effort unresolved-market recovery transactions for a void round. */
  voidWithdrawSignature?: string;
  /** Confirmed slot of the void withdrawal; pair balance reads must reach it. */
  voidWithdrawSlot?: number;
  /** Exact LP shares burned by the keeper-initiated withdrawal transaction. */
  voidWithdrawSharesRaw?: string;
  voidRedeemSignature?: string;
  /** Signed void withdrawal identity persisted before submission. */
  pendingVoidWithdrawSignature?: string;
  pendingVoidWithdrawLastValidBlockHeight?: number;
  /** Signed void redemption identity persisted before submission. */
  pendingVoidRedeemSignature?: string;
  pendingVoidRedeemLastValidBlockHeight?: number;
  /** Manual CLI swap intents, tracked separately from automatic keeper legs. */
  manualTrades?: ManualTradeIntent[];
  claimNote?: string;
  /** Void is terminal for settlement, but collateral recovery may still need retries. */
  voidRecoveryPending?: boolean;
  voidRecoveryError?: string;
  /** Number of failed oracle write-proof verification attempts before resolution. */
  oracleProofAttempts?: number;
  /** Unix seconds before which oracle write-proof verification must not be retried. */
  oracleProofRetryAfterTs?: number;
  /** Unix seconds when automatic oracle proof retries stopped; manual advance may retry. */
  oracleProofHaltedTs?: number;
  oracleProofHaltReason?: string;
  createdAt: number;
  updatedAt: number;
  /** Monotonic store revision used for cross-process conflict detection. */
  revision?: number;
  history: HistoryEntry[];
}

export interface Settlement {
  roundId: number;
  T: number;
  endTs: number;
  status: RoundStatus;
  /** Recorded/on-chain winner adopted by the keeper. */
  winner?: Side;
  /** Purely price-derived winner, exposed separately for audit. */
  recomputedWinner?: Side;
  winnerMismatch?: boolean;
  /** Why price-derived recomputation could not be performed, if it failed. */
  recomputeError?: string;
  reason?: string;
  open?: { price: string; publishTime: number; source: string };
  close?: { price: string; publishTime: number; source: string };
}

/** A Pyth price normalised to a common exponent for exact BigInt comparison. */
function scaled(priceRaw: bigint, expo: number, targetExpo: number): bigint {
  const diff = expo - targetExpo;
  if (diff < 0) throw new Error("target exponent must be less than or equal to source exponent");
  return priceRaw * 10n ** BigInt(diff);
}

export function priceDecimal(priceRaw: string | bigint, expo: number): string {
  const neg = priceRaw.toString().startsWith("-");
  const digits = (neg ? priceRaw.toString().slice(1) : priceRaw.toString()).replace(
    /^0+(?=\d)/,
    "",
  );
  if (expo >= 0) return `${neg ? "-" : ""}${digits}${"0".repeat(expo)}`;
  const fractionalDigits = -expo;
  const padded = digits.padStart(fractionalDigits + 1, "0");
  const cut = padded.length - fractionalDigits;
  return `${neg ? "-" : ""}${padded.slice(0, cut)}.${padded.slice(cut)}`;
}

/**
 * Deterministic winner from open/close evidence. Pure: no network, no state.
 * Returns undefined when the rule cannot be applied (missing side).
 */
export function winnerFrom(open: PriceEvidence, close: PriceEvidence): Side {
  const targetExpo = Math.min(open.expo, close.expo);
  const o = scaled(BigInt(open.priceRaw), open.expo, targetExpo);
  const c = scaled(BigInt(close.priceRaw), close.expo, targetExpo);
  return c >= o ? "yes" : "no";
}

function displayPrice(evidence: PriceEvidence): string {
  if (/^-?\d+$/.test(evidence.priceRaw) && Number.isSafeInteger(evidence.expo)) {
    try {
      return priceDecimal(BigInt(evidence.priceRaw), evidence.expo);
    } catch {
      return `invalid exponent ${evidence.expo}`;
    }
  }
  return evidence.priceDecimal;
}

/** Pure settlement view of a round record — what `recompute` prints. */
export function recompute(round: RoundRecord): Settlement {
  const out: Settlement = {
    roundId: round.roundId,
    T: round.T,
    endTs: round.endTs,
    status: round.status,
    winner: round.winner,
    reason: round.reason,
  };
  if (round.open) {
    out.open = {
      price: displayPrice(round.open),
      publishTime: round.open.publishTime,
      source: round.open.source,
    };
  }
  if (round.close) {
    out.close = {
      price: displayPrice(round.close),
      publishTime: round.close.publishTime,
      source: round.close.source,
    };
  }
  if (round.open && round.close) {
    try {
      out.recomputedWinner = winnerFrom(round.open, round.close);
      out.winnerMismatch = out.winner !== undefined && out.winner !== out.recomputedWinner;
    } catch (err) {
      out.recomputeError = err instanceof Error ? err.message : String(err);
    }
  }
  return out;
}

/** Round id for a boundary: floor(T / roundSecs) — one id per alignment. */
export function roundIdFor(T: number, roundSecs: number): number {
  return Math.floor(T / roundSecs);
}

/** Base region for non-default lab alignment grids; above every production namespace. */
const CUSTOM_LAB_BASE = 6_000_000_000_000_000; // 6e15; production custom ids stay below ~2.6e15

function validBoundary(T: number, namespace: string): void {
  if (!Number.isFinite(T) || T < 0) {
    throw new Error(`invalid round boundary for ${namespace}: ${T}`);
  }
}

function checkedSlot(T: number, gridSecs: number, namespace: string): number {
  const slot = roundIdFor(T, gridSecs);
  if (!Number.isSafeInteger(slot) || slot < 0 || slot >= CUSTOM_DURATION_STRIDE) {
    throw new Error(`boundary ${T} overflows the ${gridSecs}s ${namespace} namespace`);
  }
  return slot;
}

/**
 * Production round ID for a boundary and duration grid.
 * Preserves canonical 900s IDs (`floor(T / 900)`) and isolates every non-default
 * duration in a disjoint `roundSecs * 1e9 + floor(T / roundSecs)` namespace so
 * changing `ODDSAY_ROUND_SECS` cannot collide with historical records or PDAs.
 */
export function productionRoundIdFor(T: number, roundSecs: number): number {
  if (!Number.isSafeInteger(roundSecs) || roundSecs < 305) {
    throw new Error(`invalid production round duration: ${roundSecs}`);
  }
  validBoundary(T, `${roundSecs}s production grid`);
  const slot = checkedSlot(T, roundSecs, "production");
  if (roundSecs === DEFAULT_ROUND_SECS) return slot;
  const id = roundSecs * CUSTOM_DURATION_STRIDE + slot;
  if (!Number.isSafeInteger(id)) {
    throw new Error(`production round id exceeds safe integer range for ${roundSecs}s`);
  }
  if (id >= CUSTOM_LAB_BASE) {
    throw new Error(`production round id enters the lab namespace for ${roundSecs}s`);
  }
  return id;
}

/**
 * Lab round ID for a boundary and alignment grid. Preserves canonical 300s
 * alignment IDs (`LAB_ID_OFFSET + floor(T / 300)`) and isolates every non-default
 * alignment in a disjoint high region so changing `ODDSAY_LAB_ALIGN_SECS` cannot
 * collide with historical lab or production records.
 */
export function labRoundIdFor(T: number, labAlignSecs: number): number {
  if (!Number.isSafeInteger(labAlignSecs) || labAlignSecs < 1) {
    throw new Error(`invalid lab alignment: ${labAlignSecs}`);
  }
  validBoundary(T, `${labAlignSecs}s lab grid`);
  const slot = checkedSlot(T, labAlignSecs, "lab");
  if (labAlignSecs === 300) return LAB_ID_OFFSET + slot;
  const id = CUSTOM_LAB_BASE + labAlignSecs * CUSTOM_DURATION_STRIDE + slot;
  if (!Number.isSafeInteger(id)) {
    throw new Error(`lab round id exceeds safe integer range for ${labAlignSecs}s`);
  }
  return id;
}

/** Human label for a round boundary, e.g. "2026-12-01T13:45Z". */
export function roundLabel(T: number): string {
  return new Date(T * 1000).toISOString().replace(/\.000Z$/, "Z");
}

export function roundName(
  T: number,
  roundSecs: number,
  kind: "round" | "lab",
  pair = "SOL/USD",
): string {
  const mins = roundSecs / 60;
  return `ODDSAY ${pair} ${mins}m ${kind === "lab" ? "lab " : ""}${roundLabel(T)}`;
}

/** Canonical pair of a record; files written before multi-asset support are SOL/USD. */
export function pairOf(rec: Pick<RoundRecord, "pair">): string {
  return rec.pair ?? "SOL/USD";
}

/** Composite runtime key for pair-aware stores/indexes. */
export function roundKey(pair: string | undefined, roundId: number): string {
  return `${pair ?? "SOL/USD"}#${roundId}`;
}
