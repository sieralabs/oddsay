# ODDSAY stats (`apps/stats`)

Live on-chain statistics for ODDSAY — 15-minute SOL/USD, BTC/USD, ETH/USD,
XAU/USD and EUR/USD rounds on the PREDICT pm-AMM, Solana **devnet**. Every figure is read from chain; nothing is invented
and nothing is estimated.

- Numbers: unique participating wallets (wallets, never asserted unique
  humans), swap count, mUSDC volume (USDC leg of every swap), the 2% fees with
  the 50% protocol / 50% market-creator split, and rounds by state
  (live / pending / resolved / claimed).
- Cohorts: participating-wallet count, swap count, mUSDC volume, and combined
  fees are split three ways — builder wallets / agent wallets / external testers —
  from the explicit wallet lists in
  [`config/cohorts.json`](./config/cohorts.json). **job8 (agent-lane) must add
  its wallet list to `agentWallets` there** — agent wallets are never guessed.
- Pair breakdown: rounds, participating wallets, swaps, mUSDC volume and
  protocol/creator fee halves are split across the five supported assets.
- Round list: pair, status, Pyth open/close prices (from the decision-proof
  store when published), winner, resolve tx and claim tx (Solscan devnet links).
- Honest labelling: the page states plainly that this is devnet demo data and
  that test trades are not paying demand.

## Run

```bash
npm run dev          # develop on http://localhost:3213
npm run build        # production build
npm start            # serve the production build on port 3213
npm test             # unit tests + end-to-end test (see below)
```

## End-to-end test (one command)

```bash
npm test             # inside apps/stats
```

`npm test` first runs the pure multi-asset regression tests with node:test, then
`node e2e/run-e2e.mjs` builds the app, starts it, waits for the collector's
first sync, then asserts:

1. the page loads in under 3 s and carries the honest devnet labelling, and
2. the page's swap count, mUSDC volume, fees, participating wallets, rounds and
   cohort split equal an **independent direct-RPC read**
   (`e2e/verify-chain.mjs`, a separate decoding path that walks the same
   devnet transactions) in the same test run.

Both scripts poll the public devnet RPC with polite backoff. The whole run
takes a few minutes (the app's collector refreshes every 60 s, so the
comparison retries until the page catches up with chain activity — other
ODDSAY jobs are trading on the same devnet program concurrently).

### Optional devnet seeding (droplet only)

```bash
ODDSAY_SEED_KEYPAIR=/path/to/builder-keypair.json npm run seed
```

Creates one real ODDSAY round, seeds LP from the builder wallet, and trades
with a fresh faucet-funded burner wallet so the page has real activity. The
keypair is read from the environment and never committed. The market is NOT
resolved by this script (no verified Pyth evidence in this environment), so
the round stays pending per the published VOID rule.

## Configuration

| Variable             | Default            | Meaning                                                                                                             |
| -------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `HELIUS_API_KEY`     | unset              | When set, RPC calls use the Helius devnet RPC with the key in the URL query string; otherwise the public devnet RPC |
| `ODDSAY_PROOF_STORE` | unset              | Path to the decision-proof JSON store (per-round Pyth)                                                              |
| `ODDSAY_CACHE_DIR`   | `.cache` (app dir) | Disk cache for the last snapshot (fast cold start)                                                                  |

## How it works

- `src/lib/collector.ts` — singleton collector: `fetchAllMarkets(443)` via
  `@pm-amm/sdk`, selects ODDSAY markets (configured creator authorities OR an
  `ODDSAY` name tag), indexes each market's transactions once, decodes swaps /
  liquidity / resolutions / claims with the program's own Anchor IDL, and
  aggregates totals + cohorts + per-pair totals. Pair attribution uses the exact
  `ODDSAY <PAIR> 15m` question first, the shared `pairSlot * 100_000_000 + roundId`
  market-id namespace as a contract check/fallback, and SOL/USD for legacy rows.
  Refreshes every 60 s; a disk cache makes a cold
  server start serve the previous snapshot instantly.
- `src/app/page.tsx` + `src/components/StatsClient.tsx` — server-rendered page
  (dynamic), client polls `/api/stats` every 15 s (5 s while indexing).
- `src/lib/proofStore.ts` — optional reader for the decision-proof store
  (packages/decision-proof) to show each round's signed Pyth open/close prices,
  indexed per pair/round so simultaneous SOL, BTC, ETH, XAU and EUR rounds do
  not collide; legacy unpaired records remain SOL/USD.
- Fees and volume are decoded from the actual SPL token transfers inside each
  swap transaction (USDC leg in, out, and to the `daoUsdc` / `creatorUsdc`
  fee accounts), not estimated from a formula.

## Shared-contract notes

- If a new keeper wallet starts creating rounds, add it to
  `creatorWallets` in `config/cohorts.json` (markets tagged `ODDSAY` are
  picked up automatically by name).
- This workspace needs its dependencies registered in the root
  `package-lock.json`; run `npm install` at the repo root after pulling.
