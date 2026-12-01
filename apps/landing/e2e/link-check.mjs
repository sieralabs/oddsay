// E2E link check for the ODDSAY landing page.
//
// Serves dist/ on a local port, fetches the page (asserts HTTP 200 + HTML),
// then verifies every link and asset reference on the page:
//   - same-document anchors (#id) must match an id in the page
//   - internal files must return 200 from the built site
//   - external URLs must return a 2xx response
//   - URLs listed in pending-links.json are ODDSAY deployment routes that go
//     live with job1's deploy service; they are reported as PENDING (loudly)
//     instead of failing the build. Every other dead link fails the run.
//   - the page's oddsay.sieralabs.com routes must match src/site.routes.ts
//
// Run with: npm test   (from apps/landing)

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const dist = join(here, "..", "dist");

const pending = JSON.parse(readFileSync(join(here, "pending-links.json"), "utf8"));
const pendingUrls = new Set(pending.map((p) => p.url));

// Canonical routes from src/site.routes.ts (kept plain so it can be read
// without a TS runtime; the root typecheck still typechecks the file).
const routesSource = readFileSync(join(here, "..", "src", "site.routes.ts"), "utf8");
const routes = {};
for (const m of routesSource.matchAll(/export const (\w+)[^=\n]*=\s*(?:\n\s*)?(['"])([^'"]+)\2/g)) {
  routes[m[1]] = m[3];
}
const routeListMatch = routesSource.match(/ODDSAY_ROUTES[^=]*=\s*\[([^\]]*)\]/);
if (!routeListMatch) {
  console.error("  FAIL cannot parse ODDSAY_ROUTES in src/site.routes.ts");
  process.exit(1);
}
const oddsayRoutes = new Set(
  routeListMatch[1]
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => routes[item.replace(/\W/g, "")])
    .filter(Boolean),
);

const { serveStatic } = await import(join(here, "serve.mjs"));

const server = await serveStatic(dist);
const { port } = server.address();
const base = `http://127.0.0.1:${port}/`;

const FETCH_TIMEOUT_MS = 15000;
let failures = 0;
const results = { live: 0, pending: 0, anchors: 0, internal: 0, external: 0 };

function fail(message) {
  failures += 1;
  console.error(`  FAIL ${message}`);
}

async function fetchOk(url, { external = false } = {}) {
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: external ? { "user-agent": "oddsay-landing-linkcheck/1.0" } : {},
    });
    return res.status;
  } catch (err) {
    return `${err.name}: ${err.message}`;
  }
}

function is2xx(status) {
  return typeof status === "number" && status >= 200 && status < 300;
}

// 1. The page itself must load.
const pageRes = await fetch(base);
const pageStatus = pageRes.status;
const pageBody = pageStatus === 200 ? await pageRes.text() : "";
console.log(`page GET ${base} -> ${pageStatus}`);
if (pageStatus !== 200) fail(`page did not return 200 (got ${pageStatus})`);
if (!pageRes.headers.get("content-type")?.includes("text/html")) {
  fail(`page content-type is not text/html (got ${pageRes.headers.get("content-type")})`);
}

// 2. Collect every href/src reference on the page (HTML comments excluded,
//    so commented-out embed examples are not checked as live links).
const refBody = pageBody.replace(/<!--[\s\S]*?-->/g, "");
const refs = new Set();
for (const m of refBody.matchAll(/\b(?:href|src)\s*=\s*"([^"]+)"/g)) refs.add(m[1]);
for (const m of refBody.matchAll(/\b(?:href|src)\s*=\s*'([^']+)'/g)) refs.add(m[1]);
refs.delete("");

// 3. Check each reference.
for (const raw of refs) {
  if (raw.startsWith("#")) {
    // Same-document anchor: must match an id in the page.
    const id = raw.slice(1);
    const re = new RegExp(`\\bid\\s*=\\s*(["'])${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\1`);
    if (re.test(pageBody)) {
      results.anchors += 1;
      console.log(`  ok   anchor ${raw}`);
    } else {
      fail(`anchor ${raw} has no matching id in the page`);
    }
    continue;
  }

  let url;
  try {
    url = new URL(raw, base);
  } catch {
    fail(`unparseable reference ${raw}`);
    continue;
  }

  if (url.origin === new URL(base).origin) {
    // Internal: must exist in the built site.
    const status = await fetchOk(url.href);
    if (status === 200) {
      results.internal += 1;
      console.log(`  ok   internal ${url.pathname}`);
    } else {
      fail(`internal ${url.pathname} returned ${status}`);
    }
    continue;
  }

  // External: must be reachable, unless it is a listed deployment-pending route.
  const status = await fetchOk(url.href, { external: true });
  if (pendingUrls.has(url.href)) {
    if (is2xx(status)) {
      results.live += 1;
      console.log(`  ok   external ${url.href} (now LIVE - remove from pending-links.json)`);
    } else {
      results.pending += 1;
      console.log(
        `  PENDING ${url.href} -> ${status} (listed in pending-links.json, expected live before submission)`,
      );
    }
  } else if (is2xx(status)) {
    results.external += 1;
    console.log(`  ok   external ${url.href}`);
  } else {
    fail(`external ${url.href} returned ${status}`);
  }
}

// 4. Route consistency with src/site.routes.ts:
//    a. every ODDSAY-domain URL on the page must be a canonical route;
//    b. the demo and stats routes must actually appear on the page;
//    c. every pending link must be a canonical route and appear on the page.
for (const raw of refs) {
  if (raw.startsWith("https://oddsay.sieralabs.com") && !oddsayRoutes.has(raw)) {
    fail(`page links to ${raw} which is not in ODDSAY_ROUTES (src/site.routes.ts)`);
  }
}
for (const route of [routes.DEMO_URL, routes.STATS_URL]) {
  if (!route || !refs.has(route)) {
    fail(`canonical route ${route} (src/site.routes.ts) is not linked on the page`);
  }
}
for (const p of pending) {
  if (!oddsayRoutes.has(p.url)) {
    fail(`pending-links.json lists ${p.url} which is not in ODDSAY_ROUTES (src/site.routes.ts)`);
  }
  if (!refs.has(p.url)) {
    fail(`pending-links.json lists ${p.url} but the page does not link to it`);
  }
}

server.close();

console.log(
  `\nlink check: ${refs.size} reference(s) | ` +
    `${results.internal} internal ok, ${results.anchors} anchor(s) ok, ` +
    `${results.external} external ok, ${results.live} live, ${results.pending} pending, ` +
    `${failures} failure(s)`,
);

if (failures > 0) {
  process.exit(1);
}
if (results.pending > 0) {
  console.log(
    "PASS with pending deployment route(s): the landing link check passes, but these routes must be live before submission.",
  );
}
