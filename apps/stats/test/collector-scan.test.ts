/**
 * Regression: settled+claimed markets older than 1h must be skipped; stale
 * unresolved (>6h) markets retire only after a clean post-endTs scan; markets
 * that resolve after their last scan bypass hourly throttling; 1h-6h
 * unresolved (scanned post-endTs) and >1h resolved-unclaimed throttle to 1x/h;
 * active, never-scanned, and unavailable-retry markets keep scanning.
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  RECENT_SETTLE_WINDOW_SECS,
  STALE_POLL_INTERVAL_SECS,
  STALE_UNRESOLVED_SECS,
  shouldScanMarket,
} from "../src/lib/scan-policy";

const NOW = 1_800_000_000;

test("terminal settled+claimed markets older than 1h are skipped", () => {
  assert.equal(shouldScanMarket({ resolved: true, endTs: NOW - 3601 }, true, false, NOW), false);
  assert.equal(shouldScanMarket({ resolved: true, endTs: NOW - 86400 }, true, false, NOW), false);
});

test("recently closed markets within the 1h boundary keep scanning", () => {
  assert.equal(shouldScanMarket({ resolved: true, endTs: NOW - 3599 }, true, false, NOW), true);
  assert.equal(
    shouldScanMarket({ resolved: true, endTs: NOW - RECENT_SETTLE_WINDOW_SECS }, true, false, NOW),
    true,
  );
  assert.equal(
    shouldScanMarket({ resolved: false, endTs: NOW - 1800 }, false, false, NOW, {
      lastScannedAtSec: NOW - 180,
      resolvedAtLastScan: false,
    }),
    true,
  );
});

test("never-scanned markets keep scanning regardless of age", () => {
  assert.equal(shouldScanMarket({ resolved: true, endTs: NOW - 86400 }, false, false, NOW), true);
  assert.equal(shouldScanMarket({ resolved: false, endTs: NOW - 86400 }, false, false, NOW), true);
  assert.equal(shouldScanMarket({ resolved: false, endTs: NOW + 600 }, false, false, NOW), true);
});

test("unresolved markets with only a pre-endTs scan are not retired or throttled", () => {
  const endTs = NOW - (STALE_UNRESOLVED_SECS + 600);
  assert.equal(
    shouldScanMarket({ resolved: false, endTs }, false, false, NOW, {
      lastScannedAtSec: endTs - 1,
      resolvedAtLastScan: false,
    }),
    true,
  );
});

test("stale unresolved markets older than 6h get a catch-up scan unless already scanned at or past the 6h cutoff", () => {
  const endTs = NOW - 86400;
  // Scanned 1h after close (< 6h cutoff) and now >1h since that scan: run catch-up scan.
  assert.equal(
    shouldScanMarket({ resolved: false, endTs }, false, false, NOW, {
      lastScannedAtSec: endTs + 3600,
      resolvedAtLastScan: false,
    }),
    true,
  );
  // Scanned cleanly at or after endTs + 6h: retired permanently.
  assert.equal(
    shouldScanMarket({ resolved: false, endTs }, false, false, NOW, {
      lastScannedAtSec: endTs + STALE_UNRESOLVED_SECS,
      resolvedAtLastScan: false,
    }),
    false,
  );
});

test("unresolved markets in 1h-6h grace window (scanned post-endTs) throttle to once per hour", () => {
  const endTs = NOW - (RECENT_SETTLE_WINDOW_SECS + 1800);
  assert.equal(
    shouldScanMarket({ resolved: false, endTs }, false, false, NOW, {
      lastScannedAtSec: NOW - 180,
      resolvedAtLastScan: false,
    }),
    false,
  );
  assert.equal(
    shouldScanMarket({ resolved: false, endTs }, false, false, NOW, {
      lastScannedAtSec: NOW - (STALE_POLL_INTERVAL_SECS - 1),
      resolvedAtLastScan: false,
    }),
    false,
  );
  // Re-check 2h after endTs with a scan >= endTs and >= 1h elapsed.
  const endTsHour = NOW - (STALE_POLL_INTERVAL_SECS + 100);
  assert.equal(
    shouldScanMarket({ resolved: false, endTs: endTsHour }, false, false, NOW, {
      lastScannedAtSec: NOW - STALE_POLL_INTERVAL_SECS,
      resolvedAtLastScan: false,
    }),
    true,
  );
});

test("resolved transition after an unresolved scan bypasses hourly throttle immediately", () => {
  const endTs = NOW - 86400;
  assert.equal(
    shouldScanMarket({ resolved: true, endTs }, false, false, NOW, {
      lastScannedAtSec: NOW - 120,
      resolvedAtLastScan: false,
    }),
    true,
  );
  assert.equal(
    shouldScanMarket({ resolved: true, endTs }, false, false, NOW, {
      lastScannedAtSec: NOW - 120,
      resolvedAtLastScan: true,
    }),
    false,
  );
});

test("resolved but unclaimed markets older than 1h throttle to once per hour", () => {
  const endTs = NOW - 86400;
  assert.equal(
    shouldScanMarket({ resolved: true, endTs }, false, false, NOW, {
      lastScannedAtSec: NOW - 180,
      resolvedAtLastScan: true,
    }),
    false,
  );
  assert.equal(
    shouldScanMarket({ resolved: true, endTs }, false, false, NOW, {
      lastScannedAtSec: NOW - STALE_POLL_INTERVAL_SECS,
      resolvedAtLastScan: true,
    }),
    true,
  );
});

test("backward clock skew on lastScannedAtSec fails open to allow scanning", () => {
  assert.equal(
    shouldScanMarket({ resolved: true, endTs: NOW - 7200 }, false, false, NOW, {
      lastScannedAtSec: NOW + 60,
      resolvedAtLastScan: true,
    }),
    true,
  );
});

test("terminal or stale markets with pending unavailable retries keep scanning", () => {
  assert.equal(shouldScanMarket({ resolved: true, endTs: NOW - 86400 }, true, true, NOW), true);
  assert.equal(
    shouldScanMarket({ resolved: false, endTs: NOW - 86400 }, false, true, NOW, {
      lastScannedAtSec: NOW - 60,
      resolvedAtLastScan: false,
    }),
    true,
  );
});
