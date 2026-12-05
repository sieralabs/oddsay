/**
 * Terminal markets no longer change on-chain: once a market is resolved, its
 * claim is recorded, it settled over an hour ago, and no signature is still
 * pending an availability retry, rescanning it every cycle is pure RPC burn.
 *
 * Stale unresolved markets (>6h past endTs) are retired only after completing
 * a clean scan at or after endTs (`lastScannedAtSec >= market.endTs`), so an
 * interruption before close can never skip post-close transactions. If
 * `market.resolved` later transitions from false to true (observed by
 * fetchAllMarkets), the hourly throttle is bypassed immediately to capture the
 * resolution and claim.
 *
 * Kept dependency-free so the policy is unit-testable without RPC config.
 */
export const RECENT_SETTLE_WINDOW_SECS = 3600;
export const STALE_UNRESOLVED_SECS = 6 * 3600;
export const STALE_POLL_INTERVAL_SECS = 3600;

export interface ScanHistoryState {
  /** Epoch seconds when this market last completed a clean signature scan. */
  lastScannedAtSec?: number;
  /** Whether the market was already resolved when that clean scan ran. */
  resolvedAtLastScan?: boolean;
}

export function shouldScanMarket(
  market: { resolved: boolean; endTs: number },
  hasClaim: boolean,
  hasPendingUnavailable: boolean,
  nowSec: number,
  history?: ScanHistoryState,
): boolean {
  if (hasPendingUnavailable) return true;
  const ageSec = nowSec - market.endTs;
  if (ageSec <= RECENT_SETTLE_WINDOW_SECS) return true;
  if (market.resolved === true && hasClaim) return false;

  const lastScannedAtSec = history?.lastScannedAtSec;
  if (lastScannedAtSec === undefined) return true;
  if (!Number.isFinite(lastScannedAtSec) || lastScannedAtSec > nowSec) return true;

  // Resolution observed after the last scan must bypass throttling/retirement immediately.
  if (market.resolved === true && history?.resolvedAtLastScan === false) return true;

  if (market.resolved !== true) {
    // Only consider retiring/throttling once a clean scan completed at or after endTs.
    if (lastScannedAtSec < market.endTs) return true;
    if (ageSec > STALE_UNRESOLVED_SECS) return false;
  }

  return nowSec - lastScannedAtSec >= STALE_POLL_INTERVAL_SECS;
}
