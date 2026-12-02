import { getHeliusRpcUrl } from "@oddsay/rpc-config";

/** Shared on-chain constants (ODDSAY shared contract, devnet). */
export const PM_AMM_PROGRAM_ID = "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y";
export const MUSDC_MINT = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ";
export const MUSDC_DECIMALS = 6;
export const SPL_TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

/**
 * Devnet RPC endpoint for every stats RPC call: Helius when HELIUS_API_KEY is
 * set, the public devnet RPC otherwise (keyless environments such as CI).
 * Helius serves the full transaction history the collector indexes
 * (getSignaturesForAddress, getTransaction); OrbitFlare is intentionally not
 * used here because its devnet node rejects those methods with -32011, which
 * would break every cold sync.
 */
export const RPC_URL = getHeliusRpcUrl();

/**
 * Auth headers for the RPC endpoint: none. The Helius key travels in the URL
 * query string (see getHeliusRpcUrl) and the public devnet RPC needs no auth.
 */
export const RPC_HEADERS: Record<string, string> = {};

/**
 * How often the server collector polls the devnet RPC (must be >= 15 s per the
 * shared contract; kept at 60 s to be a polite citizen of rate-limited
 * endpoints, including the keyless public fallback).
 */
export const REFRESH_MS = 60_000;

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
