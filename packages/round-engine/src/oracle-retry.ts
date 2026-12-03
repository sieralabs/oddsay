/** Retry policy for oracle write-proof verification before resolution. */
export const ORACLE_PROOF_FAILURE_NEEDLE = "oracle write proof is missing or invalid";
export const ORACLE_PROOF_RETRY_BASE_SECS = 60;
export const ORACLE_PROOF_RETRY_MAX_SECS = 30 * 60;
export const ORACLE_PROOF_MAX_ATTEMPTS = 10;
export const ORACLE_PROOF_TTL_SECS = 6 * 60 * 60;

export function isOracleProofFailure(message: string): boolean {
  return (
    message.includes(ORACLE_PROOF_FAILURE_NEEDLE) ||
    message.includes("oracle write proof verification failed")
  );
}

/** Exponential delay in seconds for the failure attempt number (1-based). */
export function oracleProofRetryDelaySecs(attempt: number): number {
  const exponent = Math.max(0, attempt - 1);
  return Math.min(ORACLE_PROOF_RETRY_MAX_SECS, ORACLE_PROOF_RETRY_BASE_SECS * 2 ** exponent);
}
