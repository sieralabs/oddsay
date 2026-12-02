# @oddsay/trade-ui

The ODDSAY trade UI: a judge or tester opens the page and gets a **devnet burner wallet funded by the pm-AMM faucet** (1,000 mUSDC + 0.02 SOL, no wallet install), sees the **current 15-minute SOL/USD round**, gets an **exact quote with the 2% fee included**, buys **UP or DOWN in one tap** with a minimum-output guard, **claims** winning positions from resolved rounds, and sees the **REPLAY** of the last resolved round with its Pyth evidence — all against the real PREDICT pm-AMM program on Solana devnet. The AMM is never mocked: every quote, swap and claim goes through `@pm-amm/sdk` and the on-chain program.

Stack: Next.js (App Router) + TypeScript + `@pm-amm/sdk` + the kit's `useBurnerWallet`/`pm-amm-helpers`, with the Perp Shield panel imported from `@oddsay/perp-shield` (the UI renders, that package owns the sizing math).

## Run

```bash
npm install          # repo root (npm workspaces)
npm run dev -w apps/trade-ui     # http://localhost:3000
# production:
npm run build -w apps/trade-ui
npm run start -w apps/trade-ui
```

Environment (all optional):

| Variable                 | Meaning                                                                                                                                                    |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NEXT_PUBLIC_ODDSAY_RPC` | RPC endpoint (default `https://api.devnet.solana.com`; the public RPC is rate-limited — the UI polls at most every 15 s and pauses when the tab is hidden) |
| `ODDSAY_ROUNDS_FILE`     | Server-side path to the round engine's `rounds.json` (REPLAY panel + strike evidence)                                                                      |
| `ODDSAY_ROUNDS_URL`      | HTTP alternative to `ODDSAY_ROUNDS_FILE`                                                                                                                   |
| `ODDSAY_E2E_AUTHORITY`   | E2E only: path to a devnet keypair JSON that creates the e2e market (on the droplet this is the ODDSAY builder wallet; never commit it)                    |
| `ODDSAY_E2E_DEVNET=1`    | E2E only: opt in to the devnet end-to-end flow                                                                                                             |

Without `ODDSAY_ROUNDS_FILE`/`ODDSAY_ROUNDS_URL` the REPLAY panel falls back to a **clearly labelled bundled fixture** (illustrative numbers, marked as a fixture on screen) and to on-chain facts; a round with missing close evidence is rendered **PENDING**, never a later price.

## How the round view works

Rounds follow the shared contract: one round per 900 s UTC boundary, `roundId = T/900`, and the on-chain `marketId == roundId`. The UI therefore derives the current and recent round **market PDAs from the clock** and fetches them all in ONE batched RPC call every 15 s. A production round is a market created by the ODDSAY builder wallet with a 900 s window aligned to the grid; everything else on the shared pm-AMM program is ignored by discovery. A `?market=<pubkey>` URL shows one specific market directly (used by the e2e and shareable links) without changing any labels.

## Tests

One command, from the repo root:

```bash
npm test -w apps/trade-ui
```

- **Always**: offline unit tests (`node --test e2e/offline.test.mjs`) — round grid math, kit fee/quote math, curve inversion for ticket sizing, receipt-from-deltas, replay normalization, the Perp Shield reference example, and the honesty copy guard. No network.
- **Devnet e2e (opt-in)**: the full judge flow on Solana devnet, driving the **built** app with Playwright and a real faucet-funded burner wallet:

```bash
ODDSAY_E2E_DEVNET=1 \
ODDSAY_E2E_AUTHORITY=/path/to/devnet-authority.json \
npm test -w apps/trade-ui
```

The devnet flow: builds the app → serves the production build on `127.0.0.1:3199` → creates a dedicated 420 s e2e market (off the production 900 s grid, reached via `?market=`) → opens the page → waits for the faucet-funded burner → cross-checks the on-page quote against the SDK's fee-aware quote → clicks **Buy UP** → verifies the receipt (expected/minimum/actual tokens, debit, Solscan devnet link) → confirms the signature on devnet → waits for expiry → resolves the round as the authority → reloads → **claims** through the UI → verifies the claim tx and the mUSDC balance increase. It is opt-in because CI has no devnet authority keypair and the faucet allows one claim per wallet per hour; results (signatures, balances) are written to `e2e/.results/devnet-flow.json`.

Playwright's browser is needed for the devnet flow only:

```bash
npx playwright install chromium   # once
```

## Layout

```
src/
  app/                 Next.js App Router: page, layout, /api/rounds
  components/          TradeApp + panels (wallet, live round, receipt, claim, Perp Shield, replay)
  lib/
    kit/               PREDICT kit copies: burner.ts, useBurnerWallet.ts, pm-amm-helpers.ts
    config.ts          shared devnet constants (program, mUSDC, builder authority, 900 s)
    rounds.ts          round identity/discovery math (shared contract with packages/round-engine)
    quote.ts           exact quotes + curve inversion for ticket counts
    receipt.ts         receipts from wallet/tx deltas (via @oddsay/perp-shield)
    replay.ts          operator round-record normalization (PENDING rules)
replay/rounds-fixture.json   labelled fallback fixture for the REPLAY panel
e2e/                   run.mjs, offline.test.mjs, devnet.spec.mjs, serve.mjs, playwright.config.mjs
```

Devnet only. mUSDC and tickets have no real value; devnet trades are never presented as paying demand. Burner keys live in the browser's localStorage — never reuse the pattern with real funds.
