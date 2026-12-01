# REPORT — job4: Landing page

## What was built

A static, zero-dependency landing page for ODDSAY in `apps/landing`, deploy-ready for
https://oddsay.sieralabs.com. Plain HTML/CSS/JS (no framework, no external fonts, no
blocking resources), dark theme, mobile-friendly (fluid type, wrapping nav, responsive
card grids), and a small progressive-enhancement script that shows a live countdown to
the next 900-second round boundary (UTC :00/:15/:30/:45).

Page content (all English, positive framing, per the research spec):

- **What ODDSAY is**: 15-minute SOL/USD rounds on Solana devnet, built on the PREDICT
  pm-AMM with Pyth as the published price reference; buy UP/DOWN tickets sized to a
  simulated perp position at a known, fee-inclusive maximum cost.
- **The wedge, one line each**: Perp Shield (protect a simulated perp position for 15
  minutes at a known all-in debit; not a stop-loss, not a margin top-up) and Decision
  Proof (forecast committed before expiry, fee-inclusive fill, signed Pyth evidence,
  operator resolve/claim signatures; closed → evidence verified → authority resolved →
  claimed).
- **The three users**: SOL perp trader (hedged vs unhedged P&L, exact quote first), AI
  model builder (precommitted forecasts, Brier and PnL kept separate), bot operator
  (fee-inclusive quote vs model probability → trade or abstain; checkable skips).
- **How the demo works**: 6 steps matching the judge path (burner wallet funded with
  1,000 mUSDC → live round with strike/countdown/fee-inclusive quote → simulated
  position → Perp Shield sizing → one-tap buy → replay of the last resolved round with
  the Pyth proof and PENDING/void rule → claim at 1 mUSDC per winning token, no claim
  fee), plus the locked round rule (900-second boundaries, tie → UP).
- **Video placeholders**: two clearly marked cards ("Pitch video — coming soon, max
  3:00" / "Technical video — coming soon, max 5:00") with HTML comments telling the
  team where to paste the embeds. No video was generated.
- **Links**: live demo (https://oddsay.sieralabs.com/app), stats page
  (https://oddsay.sieralabs.com/stats), GitHub repo, pm-AMM docs, Pyth, and the
  hackathon page. Footer carries the mandatory devnet disclosure (all users/trades/
  volume/fees are devnet numbers; test trades are never presented as paying demand).

Engineering details:

- `npm run build` → `build.mjs` copies `src/` to `dist/` (5 files, 20.0 KiB, ~3 ms).
  Zero npm dependencies; only Node built-ins (Node >= 22).
- `src/site.routes.ts` is the typed single source of truth for the ODDSAY routes; the
  e2e check cross-validates the page against it, and it is the file's second job: the
  bare repo skeleton had **zero TypeScript files anywhere**, so root
  `npm run typecheck` failed with TS18003 ("no inputs found") on main. Adding this file
  gives `tsc -p tsconfig.json` an input and root typecheck now passes.
- `apps/landing/README.md` documents build / test / preview commands and the deploy
  expectation for job1 (serve `dist/` as static files, route `/app` and `/stats`).

## E2E results (all commands run in the worktree, 2026-12-01)

| Check                               | Command                             | Result                                                                                                                      |
| ----------------------------------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Build                               | `npm run build` (in `apps/landing`) | PASS — 5 files, 20.0 KiB -> `dist/` in ~3 ms                                                                                |
| Link check                          | `npm test` (in `apps/landing`)      | PASS — page GET 200 (`text/html`); 12 references: 3 internal ok, 3 in-page anchors ok, 4 external ok, 2 PENDING, 0 failures |
| Root typecheck                      | `npm run typecheck` (repo root)     | PASS                                                                                                                        |
| Negative test (temp, not committed) | injected a dead external link       | run FAILED with exit 1 as designed; page restored, run passes again                                                         |
| Prettier                            | `npx prettier --check apps/landing` | PASS (matches root `npm run format` style)                                                                                  |

External links verified live at check time: GitHub repo (github.com/sieralabs/oddsay),
the Solana Foundation hackathon page, predict-pm-amm.dev, pyth.network.

The two PENDING routes are the ODDSAY deployment routes `/app` (trade UI demo) and
`/stats` (stats page), listed in `apps/landing/e2e/pending-links.json`. They currently
return 404/503 because the deploy service (job1) is not live yet; the checker reports
them loudly instead of failing, fails if the allowlist goes stale, and tells you to
remove them from the file once they return 200.

## Verdict

Done. The page builds to static files in milliseconds with zero dependencies, the page
loads with HTTP 200, every reference on the page is verified by a committed,
one-command e2e check that also fails on dead links (proven by a negative test), and
root typecheck passes.

## Assumptions and shared-contract notes (for the coordinator)

- **Demo/stats URLs are my assumption**: the shared contracts do not name the demo and
  stats URLs, so I used same-domain paths `https://oddsay.sieralabs.com/app` and
  `https://oddsay.sieralabs.com/stats`. If job1 routes them differently, change
  `apps/landing/src/site.routes.ts`, `src/index.html` and `e2e/pending-links.json`
  together, then rebuild (`npm run build`) so `dist/` picks up the new links
  (the link check will catch a missed one). Nothing here requires a shared
  contract change.
- **Root `tsconfig.json` has no `include`** (shared file, not edited by me): `tsc`
  currently compiles `**/*`. The TS18003 failure on the bare skeleton is masked by any
  TypeScript file existing; a later job may want to add an explicit `include`.
- Before submission, once the deploy service is live: re-run `npm test` in
  `apps/landing` and confirm `/app` and `/stats` return 200 (the checker then says
  "now LIVE — remove from pending-links.json"), and fill in the two video placeholders.

## Risk (one paragraph)

The only open risk is sequencing: the two deployment routes are asserted PENDING, so if
job1's routing for `/app` and `/stats` never matches this page's links, the landing
would ship dead links — the committed link check catches exactly this when re-run
after deploy, so the remaining work is a one-line config change in my module, not a
rebuild.
