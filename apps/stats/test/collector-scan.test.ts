/**
 * Regression: settled+claimed markets older than 1h must be skipped from
 * getSignaturesForAddress scanning; active, unclaimed, recently closed, and
 * unavailable-retry markets must keep scanning.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { shouldScanMarket } from "../src/lib/scan-policy";

const NOW = 1_800_000_000;

test("terminal settled+claimed markets older than 1h are skipped", () => {
  assert.equal(shouldScanMarket({ resolved: true, endTs: NOW - 3601 }, true, false, NOW), false);
  // Far past: same skip.
  assert.equal(shouldScanMarket({ resolved: true, endTs: NOW - 86400 }, true, false, NOW), false);
});

test("recently closed markets within the 1h boundary keep scanning", () => {
  assert.equal(shouldScanMarket({ resolved: true, endTs: NOW - 3599 }, true, false, NOW), true);
  assert.equal(shouldScanMarket({ resolved: true, endTs: NOW - 3600 }, true, false, NOW), true);
});

test("resolved but unclaimed markets keep scanning forever", () => {
  assert.equal(shouldScanMarket({ resolved: true, endTs: NOW - 86400 }, false, false, NOW), true);
});

test("unresolved markets keep scanning regardless of age", () => {
  assert.equal(shouldScanMarket({ resolved: false, endTs: NOW - 86400 }, true, false, NOW), true);
  assert.equal(shouldScanMarket({ resolved: false, endTs: NOW + 600 }, false, false, NOW), true);
});

test("terminal markets with pending unavailable retries keep scanning", () => {
  assert.equal(shouldScanMarket({ resolved: true, endTs: NOW - 86400 }, true, true, NOW), true);
});
