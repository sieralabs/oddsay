/**
 * Regression: settled+claimed markets older than 1h must be skipped from
 * getSignaturesForAddress scanning; stale unresolved (>6h) already-scanned
 * markets stop polling; 1h-6h unresolved and >1h resolved-unclaimed markets
 * throttle to at most 1x/hour; active, never-scanned, and unavailable-retry
 * markets keep scanning.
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
    }),
    true,
  );
});

test("never-scanned markets keep scanning regardless of age", () => {
  assert.equal(shouldScanMarket({ resolved: true, endTs: NOW - 86400 }, false, false, NOW), true);
  assert.equal(shouldScanMarket({ resolved: false, endTs: NOW - 86400 }, false, false, NOW), true);
  assert.equal(shouldScanMarket({ resolved: false, endTs: NOW + 600 }, false, false, NOW), true);
});

test("stale unresolved markets older than 6h already scanned are skipped", () => {
  assert.equal(
    shouldScanMarket(
      { resolved: false, endTs: NOW - (STALE_UNRESOLVED_SECS + 1) },
      false,
      false,
      NOW,
      { lastScannedAtSec: NOW - 7200 },
    ),
    false,
  );
  assert.equal(
    shouldScanMarket({ resolved: false, endTs: NOW - 86400 }, true, false, NOW, {
      lastScannedAtSec: NOW - 86400,
    }),
    false,
  );
});

test("unresolved markets in 1h-6h grace window throttle to once per hour", () => {
  const endTs = NOW - (RECENT_SETTLE_WINDOW_SECS + 600);
  assert.equal(
    shouldScanMarket({ resolved: false, endTs }, false, false, NOW, {
      lastScannedAtSec: NOW - 180,
    }),
    false,
  );
  assert.equal(
    shouldScanMarket({ resolved: false, endTs }, false, false, NOW, {
      lastScannedAtSec: NOW - (STALE_POLL_INTERVAL_SECS - 1),
    }),
    false,
  );
  assert.equal(
    shouldScanMarket({ resolved: false, endTs }, false, false, NOW, {
      lastScannedAtSec: NOW - STALE_POLL_INTERVAL_SECS,
    }),
    true,
  );
});

test("resolved but unclaimed markets older than 1h throttle to once per hour", () => {
  const endTs = NOW - 86400;
  assert.equal(
    shouldScanMarket({ resolved: true, endTs }, false, false, NOW, { lastScannedAtSec: NOW - 180 }),
    false,
  );
  assert.equal(
    shouldScanMarket({ resolved: true, endTs }, false, false, NOW, {
      lastScannedAtSec: NOW - STALE_POLL_INTERVAL_SECS,
    }),
    true,
  );
});

test("backward clock skew on lastScannedAtSec fails open to allow scanning", () => {
  assert.equal(
    shouldScanMarket({ resolved: true, endTs: NOW - 7200 }, false, false, NOW, {
      lastScannedAtSec: NOW + 60,
    }),
    true,
  );
});

test("terminal or stale markets with pending unavailable retries keep scanning", () => {
  assert.equal(shouldScanMarket({ resolved: true, endTs: NOW - 86400 }, true, true, NOW), true);
  assert.equal(
    shouldScanMarket({ resolved: false, endTs: NOW - 86400 }, false, true, NOW, {
      lastScannedAtSec: NOW - 60,
    }),
    true,
  );
});
