/**
 * Terminal markets no longer change on-chain: once a market is resolved, its
 * claim is recorded, it settled over an hour ago, and no signature is still
 * pending an availability retry, rescanning it every cycle is pure RPC burn.
 * Live/pending/recently-closed/unresolved/unclaimed markets keep scanning.
 * Kept dependency-free so the policy is unit-testable without RPC config.
 */
export function shouldScanMarket(
  market: { resolved: boolean; endTs: number },
  hasClaim: boolean,
  hasPendingUnavailable: boolean,
  nowSec: number,
): boolean {
  if (market.resolved !== true) return true;
  if (!hasClaim) return true;
  if (nowSec - market.endTs <= 3600) return true;
  if (hasPendingUnavailable) return true;
  return false;
}
