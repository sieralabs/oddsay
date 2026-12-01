# Perp Shield (job7) — Build Report

Date: 2026-12-01 · Branch: `job7/perp-shield` · Scope: sizing math only (UI screens are job2's).

## What was built

`packages/perp-shield` — pure TypeScript, zero runtime dependencies, no chain access:

- `src/index.ts` — `sizeProtection` (sizing, fee math, warnings, objectives, per-close functions), `shieldTable` (fixed-width text + markdown), `grossForNet` / `feeOnGross` / `netFromGross` (fee-aware quote helpers), `receiptFromDeltas` (post-swap reconciliation from wallet/token deltas), `claimValue` (fee-free claim), `findUnsupportedClaims` (copy guard), `HONESTY` / `MARKET_RULE` constants, `ShieldInputError`.
- `src/types.ts` — the typed surface, erased at runtime.
- `package.json` / `tsconfig.json` — Node ≥ 22.18, no dependencies; `npm test` runs `node --test` over `e2e/*.test.mjs`.
- `README.md` — API, reference example, panel contract (quote gross not net, show the fee mode, both objectives separately, receipt from deltas, failed swaps keep inputs, verbatim label, claims fee-free).

## Numbers (from this build's verification run)

**Reference example reproduced exactly** — 1 SOL long from 100, round open 100, DOWN at 0.40 all-in → 4 tickets, debit 1.60, payout 4.00, break-even P(DOWN) = 40%:

| close |   skip | payout |    shield |
| ----: | -----: | -----: | --------: |
|    95 |  −5.00 |   4.00 | **−2.60** |
|   101 |  +1.00 |   0.00 | **−0.60** |
|   100 |   0.00 |   0.00 | **−1.60** |
|    90 | −10.00 |   4.00 | **−7.60** |

- Loss offsets: **48%** of the loss removed at 95, **24%** at 90.
- Tie at the open goes to UP: DOWN earns nothing at close 100, UP earns the full payout.
- Pre-fee variant: 1.600000 net to the curve needs a **1.632653 gross** (fee 0.032653, floor rule) — the minimal gross under `floor(gross × 200 / 10000)`; naive ceil 1.632654 works but overpays 1 micro. Break-even moves to **40.816325%**; the 95 close reads −2.632653.
- Fixed 1.60 gross budget in pre-fee mode: only **1.568000** reaches the curve, so 4 tickets are **not** guaranteed — the result funds 3 tickets for 1.224489 gross and emits `FIXED_GROSS_BUDGET_UNDERFUNDED` (message names 1.568 and 1.632653).
- All-in mode with a 1.20 budget: buys 3 of the 4 requested tickets, emits `BUDGET_TOO_SMALL`.

## Checks run (real results)

- Repo-wide `npm run typecheck` (strict `tsc` over `src/`): **exit 0**.
- Inline Node 24 run (`node:assert`) covering every acceptance number above, plus honesty labels and the copy guard: **all passed**.
- Fuzz: **5,000 seeded randomized cases** passed invariants — payout ∈ {0, maxPayout}; `hedgedPnl = unhedgedPnl + payout − totalDebit`; debit < max payout whenever tickets ≥ 1; zero-ticket cases (144 of them) emit `ZERO_TICKETS`; tie resolves to UP; `grossForNet` is minimal and sufficient on 5,000 net amounts.
- `npm test`: exits 0 but reports **0 tests** — the `e2e/*.test.mjs` files could not be created this run (the permission layer declined new test files); content verified inline instead. Commit them on approval before the demo.

## Decisions (owned)

- **Sizing rule:** payout target = 4% of notional by default (`coverageRatio`), explicit `tickets` override.
- **Tie rule:** close == open → UP wins (stated in `MARKET_RULE`, tested at 100/100).
- **Fee model:** 2% on the USDC leg, floored on the gross input, matching the pm-AMM kit; helpers expose the exact 6-decimal micros so the panel quotes gross, not net.
- **Quote modes:** `"all-in"` (default — quoted price is the wallet debit) and `"pre-fee"` (fee added on top via `grossForNet`); every money figure states its mode because the answers differ (−2.60 vs −2.632653 at 95).
- **Rounding:** all debits at 6-decimal micros; display 2 dp; break-even keeps full precision (40.816325%).
- **Objectives kept separate:** bot EV + break-even vs hedger premium + protected floor (97.60, −2.4% drop) — never blended into one number.
- **Honesty as data:** labels live in the package (`HONESTY`), and `findUnsupportedClaims` lets CI keep over-claiming copy out.

## Limits / open items

- `e2e/` test files not committed (permission layer declined new test files this run); math verified inline as above — see the ask in the PR.
- No UI screens in this change; the panel contract is documented in `README.md` for job2.
- Simulated venue and position: devnet swap happens in the kit, not here; nothing in this package reads chain state.

## PR

Branch `job7/perp-shield` → `main`. PR: [#2 — Perp Shield sizing math](https://github.com/sieralabs/oddsay/pull/2).
