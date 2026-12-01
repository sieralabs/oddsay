# @oddsay/agent-lane

Two agents, one pm-AMM pool, and a receipt that shows what each believed before anything moved.

- **Agent A** — a local logistic-regression model (`sol-15m-drift-v1`) on 15-minute SOL-USD closes.
  It holds no key and signs nothing; a separate **executor wallet** signs only the plan already
  committed to disk. The model never sets the outcome.
- **Agent B** — an explicit rule bot (1-hour momentum, 4-hour mean reversion, volatility gate).
  It re-quotes its declared 10 mUSDC after A's fill and commits `BUY` or `SKIP` with price, side,
  size and reason. A skip leaves no position — never a fabricated fill.

Both forecasts are written to `commitments.json` (canonical JSON + sha256) **before** either trade,
and the hash is re-checked after A's fill. Nothing can be re-priced after seeing the pool move.

## One round

1. Creator (market authority) opens a 900-second market, seeds 50 mUSDC at 50/50.
2. A and B precommit `p(UP)`, model/rule version, feature values and the exact input hash.
3. A's executor fills its precommitted plan (real swap, slippage `minOutput`, fee included).
4. B re-quotes at its own timestamp against the post-A pool, then commits `BUY`/`SKIP`.
5. The operator resolves once from one price snapshot; both agents claim; balances are read back.
6. Scores and PnL are computed separately, and `receipt.json` + `.sha256` + a hash-chained ledger
   are written. `lane verify` re-derives every hash and the Brier scores from the files.

## Commands

```bash
npm install                       # from the repo root, so workspaces hoist
npm run data:fetch                # refresh data/sol15m.json (committed, 30 days of 15m closes)
npm run check                     # pure-math checks: shield table, canonical hashing, model determinism
npm test                          # CI entry point, runs the same checks
npm run e2e                       # live round on devnet (~16 minutes; the market must expire)
npm run lane -- report            # running Brier / PnL across recorded rounds
npm run lane -- verify receipts/<market>
```

## Wallets and funding

Keys live in `.keys/` and are gitignored. `creator` pays for the market and is its authority
(operator); `A` is the model's executor; `B` is the rule bot. The pm-AMM faucet
(`POST https://pm-amm-devnet.vercel.app/api/faucet`) drips 1,000 mUSDC and, as of this build,
**no SOL** — fund the creator once at https://faucet.solana.com (Devnet). The lane moves 0.02 SOL
to each agent for fees and stops with the address if the creator is empty.

## What is real, what is not

- Real: market creation, swaps, quotes, resolution, claims, balances, signatures, Brier scores, PnL.
- Simulated: the Perp Shield table. There is no perp on devnet, so it re-prices a 1 SOL-equivalent
  at the round's open price using the market's actual DOWN all-in quote. The spec's worked example
  (95/101/100/90 → −2.60/−0.60/−1.60/−7.60) is asserted in `npm run check`.
- Unavailable here: a Pyth price. Hermes/Pyth Pro returns `401` without `HERMES_API_KEY`, and the
  devnet Pyth account is stale (Aug 2024). The lane records `pyth: unavailable` and settles on
  Coinbase Exchange spot, cross-checked against Kraken, with the feed id kept in the receipt.
  Set `HERMES_API_KEY` and the same code path uses Pyth as the primary price.

## Honest numbers from the build

Holdout (last 20% of 2,782 samples): Brier **0.2495**, accuracy 53.3%, vs 0.25 for always-0.5.
The model has no demonstrated edge at 15 minutes; the lane is built to measure that, not to hide it.

## Layout

```
src/model/      features + logistic regression (no chain imports)
src/rules/      rule bot
src/pmamm/      fee-inclusive quotes, accrual-corrected pool state
src/round/      phase machine, receipt builder
src/verify.ts   independent hash + Brier re-derivation
scripts/        run-round (check / live), data fetch
data/           frozen training snapshot with provenance
```
