import { DecisionProofError } from "./errors";
import { formatPrice } from "./rule";
import { computeProofHash } from "./schema";
import type { ProofRecord, VerifyResult, Winner } from "./types";

const MICRO = 1_000_000n;
const USDC = 6;

export interface ReceiptTrade {
  side: Winner;
  /** Fill price of the token in USDC, 6 decimals, as a decimal string. */
  fillPrice: string;
  /** Trade size in mUSDC (6 decimals), as a decimal string. */
  sizeUsdc: string;
}

export interface ReceiptInput {
  /** Forecast p(UP) as a decimal string in [0,1], at most 6 decimals. */
  probabilityUp: string;
  modelId: string;
  /** When the forecast was made (ISO-8601). */
  forecastAt: string;
  trade: ReceiptTrade | null;
}

export interface Receipt {
  schemaVersion: "oddsay.receipt.v1";
  roundId: string;
  network: "solana-devnet";
  marketRule: { version: string; feedId: number; channelId: number; windowSeconds: number };
  forecast: { probabilityUp: string; modelId: string; forecastAt: string };
  trade: ReceiptTrade | null;
  outcome: {
    winner: Winner | null;
    status: "verified-live" | "labelled-replay" | "unverifiable" | "pending";
    pythOpen: string | null;
    pythClose: string | null;
    evidenceTrust: "publisher-set" | "fixture" | null;
  };
  scoring: { brierScore: string; brierReference: "0.25"; directionCorrect: boolean | null } | null;
  pnl: { usdc: string; roiPct: string; directionCorrect: boolean } | null;
  proof: { evidenceHash: string | null; proofHash: string | null; resolveTx: string | null };
  rendered: string;
}

/**
 * Build the per-round receipt: forecast quality (Brier) and money (PnL) stay
 * in separate sections so neither can dress up the other.
 *
 * Trust boundary: `verify` must be a VerifyOk returned by verifyProofRecord
 * for this exact record. This function checks that the verdict names the
 * record's recomputed proof hash, but it cannot prove the verifier issued
 * the verdict. A caller that fabricates a VerifyOk (or accepts one across
 * an untrusted boundary) can publish an unauthenticated live label, winner,
 * and scores. Only pass verdicts your own verifier produced.
 */
export function buildReceipt(
  record: ProofRecord,
  verify: VerifyResult,
  input: ReceiptInput,
): Receipt {
  if (verify.ok && verify.proofHash !== computeProofHash(record)) {
    throw new DecisionProofError(
      "SCHEMA_INVALID",
      "verification result was produced for a different proof record",
    );
  }
  // A failed proof is never scored: no Brier, no PnL, no winner presented.
  const winner = verify.ok ? verify.winner : null;
  const microP = parseProbability(input.probabilityUp);
  const outcome = winner === null ? null : winner === "UP" ? 1 : 0;

  let scoring: Receipt["scoring"] = null;
  if (outcome !== null) {
    const brierMicro = (microP - BigInt(outcome) * MICRO) ** 2n; // in 1e-12 units
    const forecastSide = forecastDirection(microP);
    scoring = {
      brierScore: formatFixed(brierMicro, 12),
      brierReference: "0.25",
      directionCorrect: forecastSide === null ? null : forecastSide === winner,
    };
  }

  let pnl: Receipt["pnl"] = null;
  if (input.trade !== null && winner !== null) {
    pnl = computePnl(input.trade, winner);
  }

  const proof = {
    evidenceHash: verify.ok ? verify.evidenceHash : null,
    proofHash: verify.proofHash,
    resolveTx: record.resolution.resolveTx?.signature ?? null,
  };

  const receipt: Receipt = {
    schemaVersion: "oddsay.receipt.v1",
    roundId: record.roundId,
    network: "solana-devnet",
    marketRule: {
      version: record.rule.version,
      feedId: record.rule.feedId,
      channelId: record.rule.channelId,
      windowSeconds: 900,
    },
    forecast: {
      probabilityUp: input.probabilityUp,
      modelId: input.modelId,
      forecastAt: input.forecastAt,
    },
    trade: input.trade,
    outcome: {
      winner,
      status: verify.ok ? verify.status : "unverifiable",
      pythOpen: verify.ok ? formatPrice(verify.open.price) : null,
      pythClose: verify.ok ? formatPrice(verify.close.price) : null,
      evidenceTrust: verify.ok ? verify.evidenceTrust : null,
    },
    scoring,
    pnl,
    proof,
    rendered: "",
  };
  receipt.rendered = renderReceipt(receipt);
  return receipt;
}

function parseProbability(value: string): bigint {
  if (!/^\d+(\.\d{1,6})?$/.test(value)) {
    throw new DecisionProofError(
      "SCHEMA_INVALID",
      `probabilityUp ${value} must be a decimal in [0,1] with <= 6 dp`,
    );
  }
  const [whole, fraction = ""] = value.split(".");
  const micro = BigInt(whole) * MICRO + BigInt(fraction.padEnd(6, "0"));
  if (micro > MICRO) {
    throw new DecisionProofError("SCHEMA_INVALID", `probabilityUp ${value} is above 1`);
  }
  return micro;
}

function parseMicro(value: string): bigint {
  if (!/^\d+(\.\d{1,6})?$/.test(value)) {
    throw new DecisionProofError("SCHEMA_INVALID", `${value} must be a decimal with <= 6 dp`);
  }
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole) * MICRO + BigInt(fraction.padEnd(6, "0"));
}

/** Direction the forecast itself called; 0.5 is no call. */
function forecastDirection(microP: bigint): Winner | null {
  if (microP === MICRO / 2n) {
    return null;
  }
  return microP > MICRO / 2n ? "UP" : "DOWN";
}

function computePnl(
  trade: ReceiptTrade,
  winner: Winner,
): { usdc: string; roiPct: string; directionCorrect: boolean } {
  const size = parseMicro(trade.sizeUsdc);
  const fill = parseMicro(trade.fillPrice);
  if (size === 0n) {
    throw new DecisionProofError("SCHEMA_INVALID", "trade size cannot be zero");
  }
  if (fill === 0n) {
    throw new DecisionProofError("SCHEMA_INVALID", "fill price cannot be zero");
  }
  const correct = trade.side === winner;
  const tokensMicro = (size * MICRO) / fill;
  const pnlMicro = correct ? tokensMicro - size : -size;
  const roiPpm = (pnlMicro * 1_000_000n) / size;
  return {
    usdc: formatUsdc(pnlMicro),
    roiPct: formatFixed(roiPpm, 4),
    directionCorrect: correct,
  };
}

function formatFixed(valueMicroScaled: bigint, decimals: number): string {
  // value is in units of 1e-12 when derived from Brier, or 1e-6 based below.
  const negative = valueMicroScaled < 0n;
  const abs = negative ? -valueMicroScaled : valueMicroScaled;
  const whole = abs / 10n ** BigInt(decimals);
  const fraction = (abs % 10n ** BigInt(decimals)).toString().padStart(decimals, "0");
  return `${negative ? "-" : ""}${whole}.${fraction}`;
}

function formatUsdc(micro: bigint): string {
  const negative = micro < 0n;
  const abs = negative ? -micro : micro;
  const whole = abs / MICRO;
  const fraction = (abs % MICRO).toString().padStart(USDC, "0");
  return `${negative ? "-" : ""}${whole}.${fraction}`;
}

/** Human-readable receipt block (devnet-labelled, no price ticks omitted). */
export function renderReceipt(receipt: Receipt): string {
  const lines: string[] = [];
  lines.push(`ODDSAY decision receipt — round ${receipt.roundId} (${receipt.network})`);
  lines.push(
    `Forecast  p(UP) ${receipt.forecast.probabilityUp} · model ${receipt.forecast.modelId} · at ${receipt.forecast.forecastAt}`,
  );
  if (receipt.trade !== null) {
    lines.push(
      `Trade     ${receipt.trade.side} ${receipt.trade.sizeUsdc} mUSDC @ ${receipt.trade.fillPrice} (devnet fill)`,
    );
  } else {
    lines.push("Trade     none recorded");
  }
  const outcome = receipt.outcome;
  const open = outcome.pythOpen ?? "n/a";
  const close = outcome.pythClose ?? "n/a";
  const basis =
    outcome.winner === null ? "outcome not verifiable" : `close ${close} vs open ${open}`;
  lines.push(
    `Outcome   ${outcome.winner ?? "—"} (${basis}) · ${outcome.status}${
      outcome.evidenceTrust === "fixture" ? " · FIXTURE, not live settlement" : ""
    }`,
  );
  if (receipt.scoring !== null) {
    lines.push(
      `Scoring   Brier ${receipt.scoring.brierScore} (coin-flip reference 0.25) · forecast ${
        receipt.scoring.directionCorrect === null
          ? "n/a"
          : receipt.scoring.directionCorrect
            ? "correct"
            : "wrong"
      }`,
    );
  } else {
    lines.push("Scoring   pending (outcome not verifiable yet)");
  }
  if (receipt.pnl !== null) {
    lines.push(
      `P&L       ${receipt.pnl.usdc} mUSDC (${receipt.pnl.roiPct}%) · trade ${
        receipt.pnl.directionCorrect ? "correct" : "wrong"
      }  [devnet]`,
    );
  }
  lines.push(
    `Proof     evidence ${receipt.proof.evidenceHash ?? "n/a"} · record ${receipt.proof.proofHash ?? "n/a"} · resolve ${receipt.proof.resolveTx ?? "n/a"}`,
  );
  return lines.join("\n");
}
