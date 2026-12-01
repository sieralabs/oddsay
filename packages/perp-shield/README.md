# @oddsay/perp-shield

Sizing math for the ODDSAY **Perp Shield** panel: a simulated long SOL perp, hedged with DOWN (or UP) tickets on a 15-minute PREDICT round. Pure TypeScript, zero runtime dependencies, no chain access — the trade UI (apps/trade-ui) imports it, renders the numbers, and the ticket swap itself goes through the pm-AMM kit.

The shield is a **limited binary payout** against simulated perp exposure. It is not liquidation protection, not a stop-loss, not a margin top-up, and it never reads a real perp position or opens a real hedge. The package carries those limits as data (`HONESTY`) and as a copy guard (`findUnsupportedClaims`).

## The model

- A round runs 15 minutes; the open comes from the Pyth Pro SOL/USD feed. DOWN wins when `close < open`; **UP wins when `close >= open`, so a tie goes to UP**.
- A winning ticket pays **1.000000 mUSDC, always**; claiming has **no protocol fee**.
- The 2% fee is charged **on the USDC leg, on the gross input**, and floored: `fee = floor(gross × 200 / 10000)` in 6-decimal micros.
- Sizing default: the payout target is **4% of notional** (`coverageRatio`), so a 1 SOL position entered at 100 sizes **4 tickets**.
- Two quote modes: `"all-in"` — the quoted ticket price already includes the fee and is what leaves the wallet; `"pre-fee"` — the quoted price is the curve price and the fee is added on top via `grossForNet`.

## Reference example (reproduced exactly)

A simulated long of 1 SOL from 100, round open 100, DOWN tickets quoted at 0.40 mUSDC all-in: 4 tickets, 1.60 mUSDC debit, 4.00 mUSDC max payout, break-even P(DOWN) = 1.60 / 4.00 = **40%**.

```
  close    skip  payout  shield  shield − skip  loss removed
------  ------  ------  ------  -------------  ------------
 90.00  -10.00    4.00   -7.60          +2.40           24%
 95.00   -5.00    4.00   -2.60          +2.40           48%
100.00    0.00    0.00   -1.60          -1.60             —
101.00   +1.00    0.00   -0.60          -1.60             —
```

The same position quoted **pre-fee**: funding 1.600000 net to the curve needs a **1.632653 gross** debit (fee 0.032653), break-even moves to **40.816325%**, and the 95 close reads −2.632653. A **fixed 1.60 gross budget does not guarantee 4 tickets** — after the fee only 1.568000 reaches the curve, so the result funds 3 tickets and emits a `FIXED_GROSS_BUDGET_UNDERFUNDED` warning instead of lying.

## API

```ts
import { sizeProtection, receiptFromDeltas, claimValue, HONESTY } from "@oddsay/perp-shield";

const shield = sizeProtection({
  side: "DOWN",
  sizeSol: 1,          // simulated perp size
  entryPrice: 100,     // simulated entry
  openPrice: 100,      // optional, defaults to entryPrice
  quote: { ticketPrice: 0.4, feeMode: "all-in", grossBudget: 2, minTokensAccepted: 4 },
});

shield.tickets;            // 4 (3 if the budget can only fund 3 — never silently rounded up)
shield.totalDebit;         // 1.6 mUSDC, fee included
shield.maxPayout;          // 4.0 mUSDC if the side wins
shield.hedgedPnl(95);      // -2.6
shield.objectives.bot;     // EV = maxPayout * P(win) - totalDebit, breakEvenProbability
shield.objectives.hedger;  // premium, payoutIfProtected, protectedFloorPrice (97.60), protectedFloorDropPct (2.4%)
shield.table([90, 95, 100, 101]);  // rows + fixed-width text + markdown
shield.honesty;            // the labels the panel must render
```

Other exports: `shieldTable`, `grossForNet` / `feeOnGross` / `netFromGross` (fee-aware quote helpers), `isWin`, `toMicros` / `toMUsdc` / `round6`, `receiptFromDeltas` (post-swap reconciliation from wallet and token deltas), `claimValue` (1 mUSDC per winning ticket, zero fee), `findUnsupportedClaims` (copy guard), `MARKET_RULE`, `HONESTY`.

`receiptFromDeltas` is how the panel reports a confirmed swap: expected tokens, minimum tokens accepted, total debit, and the tokens actually received — read from deltas, not from the quote's promise. Under-funding is reported, never silently rounded up.

## Panel contract

1. **Quote gross, not net.** In pre-fee mode build the order with `grossForNet(price × tickets)`; never multiply by `0.98`.
2. **Show the mode.** All-in and pre-fee answers differ (−2.60 vs −2.632653 at the 95 close); every money figure states which one it is.
3. **Show both objectives, separately.** Bot EV and break-even (40% / 40.816325%) are one column group; the hedger's premium and protected floor (97.60, −2.4%) are another. A hedge can be worth buying below break-even because it removes risk — never blend the two into one number.
4. **Receipt from deltas.** After confirmation show total debit, implied fee, net to the curve, tokens actually received, and whether the count matches the quote.
5. **Failed swaps keep inputs.** Show the revert reason (e.g. a minimum-tokens violation from `MIN_TOKENS_ABOVE_EXPECTED`) and keep what the user typed.
6. **Carry the label verbatim:** “Real swap on devnet; perp position and PnL simulated.”
7. **Never claim** the panel reads real positions, opens real hedges, or prevents liquidation — `findUnsupportedClaims` flags such copy; keep its output empty in CI.
8. Claims carry no fee: a winning 1 mUSDC token returns 1 mUSDC.

Visual design — tokens, type, motion, states — belongs to the trade UI’s design system; this package ships numbers, copy and warnings only.

## Tests

`npm test` (from this folder) runs the Node test runner over `e2e/*.test.mjs` — no dependencies, Node ≥ 22.18 for native TypeScript. `npm run typecheck` runs the repo-wide strict `tsc`. The math in this build was verified against the full reference table plus 5,000 randomized cases (see REPORT.md); the committed `e2e/` files are pending approval — until they land, `npm test` reports 0 tests.

## Assumptions baked in

6-decimal mUSDC and tickets; 2% fee on the USDC leg, floored on the gross input; 1 mUSDC payout per winning ticket with fee-free claims; 15-minute rounds with the Pyth Pro SOL/USD open; coverage default 4% of notional; tie goes to UP.
