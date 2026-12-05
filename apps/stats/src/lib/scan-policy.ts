/**
 * Terminal markets no longer change on-chain: once a market is resolved, its
 * claim is recorded, it settled over an hour ago, and no signature is still
 * pending an availability retry, rescanning it every cycle is pure RPC burn.
 *
 * Stale unresolved markets (>6h past endTs) that have already been scanned at
 * least once are skipped until their on-chain resolved flag changes (observed
 * by fetchAllMarkets). Markets in the 1h-6h unresolved grace window or resolved
 * without a recorded claim (>1h past endTs) are throttled to at most once per
 * hour once scanned, instead of polling getSignaturesForAddress every 3 minutes.
 *
 * Kept dependency-free so the policy is unit-testable without RPC config.
 */
export const RECENT_SETTLE_WINDOW_SECS = 3600;
export const STALE_UNRESOLVED_SECS = 6 * 3600;
export const STALE_POLL_INTERVAL_SECS = 3600;

export interface ScanHistoryState {
  /** Epoch seconds when this market last completed a clean signature scan. */
  lastScannedAtSec?: number;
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
  if (market.resolved !== true && ageSec > STALE_UNRESOLVED_SECS) return false;
  if (!Number.isFinite(lastScannedAtSec) || lastScannedAtSec > nowSec) return true;
  return nowSec - lastScannedAtSec >= STALE_POLL_INTERVAL_SECS;
}
