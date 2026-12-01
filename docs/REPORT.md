# Agent 4 documentation report

Date: 2026-12-01 · Branch: `agent4/submission-docs` · Scope: documentation only.

## Deliverables

- `docs/submission.md` — copy-paste-ready hackathon submission description covering the product, user problem, judge flow, Solana rationale, hackathon build scope, sponsor integrations, links, and devnet disclosure. The demo-video URL is intentionally left as `<VIDEO_URL_TO_BE_FILLED_IN>` because no video URL exists yet.
- `docs/why-pm-amm.md` — the pm-AMM bounty write-up comparing pm-AMM with order books, LMSR, constant-product AMMs, and parimutuel pools for a 900-second binary SOL/USD protection market.

No code files were created or modified.

## Sources used

- `/root/solana-nonstop/oddsay-research-v2-2026-12-01.md` on the VPS, especially the official submission fields, pm-AMM constants and fee split, fixed-expiry liquidity schedule, judge-path constraints, and Perp Shield example.
- Root `README.md` on `main` for the canonical one-paragraph product description, layout, devnet scope, and live-demo URL.
- `apps/landing/README.md` and `apps/landing/REPORT.md` for what the merged landing page actually does, including pending `/app` and `/stats` routes.
- `packages/perp-shield/README.md` and `packages/perp-shield/REPORT.md` for the fee-aware hedging maths, the 4% default coverage target, the 0.40 all-in reference example, tie-to-UP rule, and honesty limits.
- Branch/worktree documentation already produced by the parallel implementation jobs for accuracy checks: `apps/trade-ui/README.md`, `packages/round-engine/README.md`, `packages/agent-lane/README.md` and report, `packages/decision-proof/README.md` and report, `apps/stats/README.md` and report, `packages/rpc-config/README.md`, and `packages/solflare-wallet/README.md`.

## Accuracy choices

- No live traction, volume, user, price, or performance numbers are invented. Concrete protocol facts are limited to values found in the research spec or package documentation: the 900-second round, 300-second kit minimum, pm-AMM program id, mUSDC mint and decimals, 2% USDC-leg fee, 50/50 protocol/creator fee split, and fee-free claims.
- The submission text distinguishes the 15-minute product round from the roughly five-minute judge path. It also preserves the fail-closed rule: missing close evidence leaves a round pending rather than replacing it with a later price.
- Devnet values are described as test-network values, not real-money traction. Perp Shield is described as simulated exposure, not liquidation protection, a stop-loss, or a margin top-up.
- `docs/why-pm-amm.md` frames mechanism comparisons as product-fit analysis. It does not claim that alternative mechanisms are broken in general; it explains why they fit ODDSAY's 900-second binary market worse than pm-AMM.

## Validation run

All commands were run in `/root/solana-nonstop/worktrees/agent4-docs` after `npm ci` on 2026-12-01:

| Check               | Result                                                                                                                                                         |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run typecheck` | PASS                                                                                                                                                           |
| `npm run lint`      | PASS — no workspace defines `lint` yet, so the root runner exits successfully with nothing to do                                                               |
| `npm run build`     | PASS — landing build produced 5 files, 19.8 KiB                                                                                                                |
| `npm run test`      | PASS — landing link check passed with the known `/app` and `/stats` pending deployment routes; Perp Shield test command exits 0 with 0 tests on current `main` |
| `npm run format`    | PASS — Prettier check clean                                                                                                                                    |

## Known limitations

- The documents describe the intended integrated hackathon submission while implementation work is still being merged from parallel branches. No claim is made that every integration is already merged to `main` as of this documentation commit.
- The demo-video URL remains a required placeholder.
- The landing-page test reports `/app` and `/stats` as expected pending deployment routes on current `main`; this is a pre-existing deployment status, not caused by the documentation change.
