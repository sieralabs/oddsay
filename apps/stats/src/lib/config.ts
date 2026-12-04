import { getHeliusRpcUrl } from "@oddsay/rpc-config";

/** Shared on-chain constants (ODDSAY shared contract, devnet). */
export const PM_AMM_PROGRAM_ID = "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y";
export const MUSDC_MINT = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ";
export const MUSDC_DECIMALS = 6;
export const SPL_TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

/**
 * Devnet RPC endpoint for every stats RPC call: ODDSAY_RPC_URL when set,
 * otherwise the Helius endpoint built from HELIUS_API_KEY. When neither is
 * configured this module throws at startup: the public devnet RPC is never a
 * silent fallback. Helius serves the full transaction history the collector
 * indexes (getSignaturesForAddress, getTransaction); OrbitFlare is
 * intentionally not used here because its devnet node rejects those methods
 * with -32011, which would break every cold sync.
 */
/**
 * `next build` imports this module while collecting route metadata, and CI
 * builds keyless — a throw here must mean "the server started without RPC
 * configuration", not "the bundle was compiled". During the build phase the
 * URL is therefore an invalid placeholder that fails loudly if anything ever
 * uses it; at server runtime (no NEXT_PHASE) the strict resolution applies
 * and a missing configuration throws at startup.
 */
function resolveRpcUrl(): string {
  try {
    return getHeliusRpcUrl();
  } catch (err) {
    if (process.env.NEXT_PHASE === "phase-production-build") {
      return "http://unconfigured-rpc.invalid";
    }
    throw err;
  }
}

export const RPC_URL = resolveRpcUrl();

/**
 * Auth headers for the RPC endpoint: none. The Helius key travels in the URL
 * query string (see getHeliusRpcUrl).
 */
export const RPC_HEADERS: Record<string, string> = {};

/**
 * How often the server collector polls the devnet RPC (must be >= 15 s per the
 * shared contract; kept at 60 s to be a polite citizen of rate-limited
 * endpoints, including the keyless public fallback).
 */
// Idle polling budget: 3 minutes by default (down from 1) — settled markets
// are terminal and live rounds only need a handful of polls per 15-minute
// round. Tests/operators can tighten via env; the floor keeps it sane.
export const REFRESH_MS = (() => {
  const parsed = Number(process.env.ODDSAY_STATS_REFRESH_MS ?? 180_000);
  // Non-numeric (e.g. "180_000" is not numeric input), non-finite or oversized
  // values would collapse the timer to ~1ms and hot-loop the collector — fall
  // back to the default instead, then apply the floor.
  const valid = Number.isFinite(parsed) && parsed > 0 && parsed <= 2_147_483_647;
  return Math.max(valid ? parsed : 180_000, 15_000);
})();

/** Optional path to the decision-proof JSON store (packages/decision-proof). */
export const PROOF_STORE_PATH = process.env.ODDSAY_PROOF_STORE ?? "";

/** On-disk cache directory so a cold server start serves the last snapshot. */
export const CACHE_DIR = process.env.ODDSAY_CACHE_DIR ?? "";

export type Cohort = "builder" | "agent" | "external";

export interface CohortConfig {
  $comment?: string;
  builderWallets: string[];
  agentWallets: string[];
  creatorWallets: string[];
}

// Bundled at build time from config/cohorts.json (see that file for ownership notes).
import rawCohorts from "../../config/cohorts.json";

let cohortConfig: CohortConfig | null = null;

export function getCohortConfig(): CohortConfig {
  if (cohortConfig) return cohortConfig;
  const raw = rawCohorts as CohortConfig;
  cohortConfig = {
    builderWallets: (raw.builderWallets ?? []).filter((w) => typeof w === "string"),
    agentWallets: (raw.agentWallets ?? []).filter((w) => typeof w === "string"),
    creatorWallets: (raw.creatorWallets ?? []).filter((w) => typeof w === "string"),
  };
  return cohortConfig;
}

/** Cohort of a wallet, by explicit list. Everyone else is an external tester. */
export function cohortOf(wallet: string): Cohort {
  const config = getCohortConfig();
  if (config.builderWallets.includes(wallet)) return "builder";
  if (config.agentWallets.includes(wallet)) return "agent";
  return "external";
}
