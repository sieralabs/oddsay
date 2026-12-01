# REPORT — job2: Trade UI (apps/trade-ui)

## What was built

A Next.js 15 (App Router, strict TypeScript) trade UI for ODDSAY, on the real PREDICT pm-AMM program on Solana devnet — no mocks, no custom AMM code. Every quote, swap, resolve check and claim goes through `@pm-amm/sdk` 0.2.0 against program `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`.

1. **Burner wallet (kit `useBurnerWallet`)** — opening the page creates a keypair in the browser and funds it from the pm-AMM faucet (1,000 mUSDC + devnet SOL). No wallet install. The header shows the address and live SOL/mUSDC balances, with copy/reset. Verified live: e2e burner `4sMw3Q3YLAFrjvw86eyQpdchJBpumXBVb3uMzSrkJCnH` was auto-funded with 1,000 mUSDC by the faucet on first load. Note: at build time the faucet's devnet-SOL reserve was empty (`solSkipped: "reserve"`), so the UI shows an explicit low-SOL notice in that case (trades need devnet SOL for fees/rent), and the e2e tops the burner up from its authority wallet.
2. **Live round view** — the current 15-minute round: window at UTC 900 s boundaries, strike (Pyth open from the operator records, PENDING-labeled while absent), countdown, market probability, and an **exact quote including the 2% fee** via the kit's fee-aware helpers (`quoteSwap`, `minOutput`, reserves rescaled to `now` the way the program accrues). Round discovery needs no scanning: the shared contract (round engine) fixes `marketId == roundId == T/900`, so the UI derives the current + last 4 round PDAs from the clock and reads them all in **one** batched RPC call every 15 s, paused when the tab is hidden.
3. **Buy UP / DOWN in one tap** — exact-input swap with a minimum-output guard (1% slippage, or an exact token-count guard when prefilled by Perp Shield). After confirmation the receipt shows expected tokens, minimum accepted, actual tokens received, total debit and fee, computed from wallet + tx deltas (via `@oddsay/perp-shield`'s `receiptFromDeltas`), with a Solscan devnet link on every transaction.
4. **Claim** — resolved rounds where the wallet holds winning tokens are found by one `getParsedTokenAccountsByOwner` read per poll; a winning token claims exactly 1 mUSDC, no protocol fee. Fractional balances (6 dp) are handled exactly (`round6(tickets × 1 mUSDC)`); the claim receipt shows expected payout vs received and links Solscan.
5. **Replay (labelled)** — the REPLAY panel reads the operator's round records through `/api/rounds` (`ODDSAY_ROUNDS_FILE` or `ODDSAY_ROUNDS_URL`, matching the round engine's `RoundRecord`/`PriceEvidence` shape) and renders the last RESOLVED round: Pyth `publish_time`, price, confidence, the posted update account, the operator's resolve tx (and claim tx), all as Solscan devnet links. A missing-close round renders **PENDING with the exact retried timestamp — never a later price**. With no operator feed wired it falls back to a clearly-labelled bundled fixture (`replay/rounds-fixture.json`, "FIXTURE" badge) plus on-chain facts, and labels Pyth evidence as unavailable → PENDING.
6. **Perp Shield panel** — imports `@oddsay/perp-shield` (job7, merged) for all sizing math; the UI only renders. The user enters a simulated SOL perp size/entry; the panel inverts the real curve for the ticket count (`amountInForTokens`, a bisection over the same fee-aware quote the swap uses), shows tickets, all-in debit, max payout, both objectives separately (bot EV/break-even and hedger premium/protected floor), warnings, the close-price table, and the honesty labels verbatim. "Size this trade" prefills the trade panel with the exact gross input and an exact ticket-count minimum-output guard (the swap fails rather than under-deliver — the spec's 4-token-minimum semantics).
7. **Mobile-friendly** — single-column dark layout, no CSS framework, every LIVE vs REPLAY vs SIMULATED element explicitly badged.

## Numbers

- `next build`: **PASS**, ~10 s warm (page 270 kB First Load JS, `/api/rounds` 103 kB).
- Root `npm run typecheck`: **PASS** (root + both workspaces).
- Offline tests: **13/13 PASS** (round grid math, kit fee/quote math on a valid i80f48 fixture, curve inversion round-trip, reserve rescaling, receipt-from-deltas, replay normalization/PENDING rules, the Perp Shield reference example 0.40 × 4 = 40% break-even, Solscan link format, honesty copy guard).
- **Devnet e2e (full judge flow, Playwright against the production build): PASS, 7.4 min, 1/1** — market `GgoZv7gHz8gaiDAeWNEJ5BDaTJNWAGdsEXWDtjHx2z9Z` (id 179602949077331, 420 s, off the production 900 s grid, reached via `?market=`), authority `FCJGFgVdH2nCNQaDU9a9duruhCgxcZusEYsjMmV1bikc` (e2e-drip wallet):
  - burner faucet-funded: 1,000 mUSDC, SOL top-up tx `UoCaQ3tYfpFpWpCh2t7eCqUnRbKxQdBiXg9THZHyq3AbvyCdyuzYnBHgDYMMXjk9joNEiBvJNgBWG3wQpZTzf9J`
  - quote on page 9.136735 tokens vs SDK quoteSwap 9.134662 (drift 0.023%, pure timing), fee exactly 100,000 micros = 2% of the 5 mUSDC input
  - swap sig `3JbrVLosKY5b6yAra7m89usDVyQdfQK92Ko58NeriuvedLccpJo6ULq6RvARjYzhWN7Bi6TKeTap8dDXKXLvhCaL` → 9.134661 UP tokens received, Solscan devnet link rendered and signature confirmed on RPC
  - resolve sig `dHYqhbUnbCHkCXShuBvY9Qv2N2JhdMktBGbVjHC68fzaD58iUTKrHDhwABjkYNf5kZJf8e3PiFxCTH8EBgT6WAf` (UP)
  - claim sig `4Lfh4Asd5qFhMKZcZnxYH5wC4y4MaGWBhd4aXAgV61ZmNA9Jg3x92YdtyJCJUNuFKfDrpciHM5YwxTfcpuMGTZee` → balance **995 → 1004.13 mUSDC** (exactly 1 mUSDC per winning token, zero fee)
- A second independent claim verification on an earlier resolved market: `2nKHoyYqyy8Gtw9aMELbbfkRZBkQ5qhYKCQwWDi1bXZgyJfyCVDJ2f69AR2keVoQG4XAbwAJ8UyqspjtBim2sU8E`, 995 → 1004.136042 mUSDC.
- One command documented in `apps/trade-ui/README.md`: `ODDSAY_E2E_DEVNET=1 ODDSAY_E2E_AUTHORITY=<devnet-keypair> npm test -w apps/trade-ui`. CI runs the offline suite (13 tests) and skips the devnet leg (no devnet authority wallet in CI; the faucet allows one claim per wallet per hour) — this is stated in the README and the runner output.
- Root `npm run build`, `npm run lint`, `npm run format` (prettier): **PASS**.

## Shared-contract notes (for the coordinator)

- The UI implements the round engine's published identity: `roundId = T/900`, `marketId == roundId`, builder-wallet authority, 900 s window on the grid. It consumes the round engine's `rounds.json` via `ODDSAY_ROUNDS_FILE`/`ODDSAY_ROUNDS_URL` for the strike and the REPLAY panel — no schema changes requested.
- `package-lock.json` at the repo root was updated to add the trade-ui workspace (same as the landing/perp-shield PRs did) — shared file, unavoidable for a new workspace.
- The pm-AMM faucet currently sends no devnet SOL (`solSkipped: "reserve"`); the UI surfaces this honestly instead of failing silently.

## Verdict

The trade UI meets its acceptance end to end on devnet with real transactions and a real faucet-funded burner wallet: open → funded → exact fee-inclusive quote (cross-checked against the SDK) → one-tap buy → Solscan devnet → operator resolve → claim credited at exactly 1 mUSDC per winning token. Build, typecheck, lint and format are green.

## Risk (one paragraph)

Devnet reliability is the residual risk: the public RPC returns 429s under load from a shared IP (the UI batches reads and retries every 15 s, but a judge hitting sustained 429s sees stale quotes), and the faucet's SOL reserve being empty means a first-time visitor cannot trade until it drips SOL again (the UI says so and the e2e covers the top-up path). Production rounds only appear when the round engine's keeper runs; until then the live panel honestly shows the deterministic window and "market not on chain yet", and the REPLAY panel falls back to its clearly-labelled fixture.
