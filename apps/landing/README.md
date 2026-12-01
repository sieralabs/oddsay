# ODDSAY landing page

Static, zero-dependency landing page for ODDSAY — 15-minute SOL/USD protection markets on
Solana devnet. Served at <https://oddsay.sieralabs.com>.

No framework, no external fonts, no build toolchain: `src/` is plain HTML/CSS/JS and the
"build" copies it to `dist/`.

## Commands

```bash
# Build static files -> dist/
npm run build

# E2E link check (builds are not required first, but run it to be safe):
# serves dist/ locally, asserts the page returns 200, then checks every
# link and asset reference on the page.
npm test

# Build + preview on http://127.0.0.1:4173/
npm run preview
```

No `npm install` is needed — there are no dependencies. Node >= 22 is required
(built-in `fetch` and `node:` modules only).

## Deploy

Serve `dist/` as static files with any static web server; that is the only output.
The page links to the live demo and the stats page on the same domain:

- Landing: `https://oddsay.sieralabs.com/`
- Live demo (trade UI): `https://oddsay.sieralabs.com/app`
- Stats page: `https://oddsay.sieralabs.com/stats`

Routing of `/app` and `/stats` is owned by the deploy service (job1). If those routes
change, update the URLs in `src/site.routes.ts`, `src/index.html` and `e2e/pending-links.json` together.

## E2E link check

`npm test` runs `e2e/link-check.mjs`:

1. Serves `dist/` on a local port.
2. Fetches `/` and asserts HTTP 200 with `text/html`.
3. Extracts every `href`/`src` reference (HTML comments excluded) and checks each one:
   - same-document anchors must match an `id` in the page,
   - internal files must return 200 from the built site,
   - external URLs must return a 2xx response.
4. Cross-validates routes with `src/site.routes.ts` (the canonical route list):
   every `oddsay.sieralabs.com` link on the page must be a canonical route, the demo
   and stats routes must be linked, and pending links must be canonical.
5. Routes listed in `e2e/pending-links.json` (the ODDSAY deployment routes that go live
   with the deploy service) are reported as `PENDING` instead of failing; the allowlist
   must stay in sync with the page and the route list (stale entries fail the run).
   Remove entries from that file once a route is live — the checker flags them when
   they return 200.

Any other dead link fails the run with a non-zero exit code.

## Videos

The pitch video (max 3:00) and technical video (max 5:00) are **not** part of this build.
`src/index.html` contains two clearly marked placeholder cards with instructions in HTML
comments: replace each card's contents with an embed (e.g. an `<iframe>`) once the
videos exist.
