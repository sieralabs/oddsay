# REPORT — job3: Stats page

Date: 2026-12-01 · Branch: `job3/stats` · Module: `apps/stats`

## What was built

A Next.js (App Router) + TypeScript app in `apps/stats` that shows live ODDSAY
statistics read directly from Solana devnet. No invented numbers, no fixtures
presented as real data — every figure decodes from on-chain transactions of the
pm-AMM program (`fetchAllMarkets(443)` via `@pm-amm/sdk` plus a per-market
transaction indexer).

**Numbers from chain.** Unique participating wallets (reported as wallets,
never as unique humans — swap signers plus liquidity depositors), swap count,
mUSDC volume (the gross USDC leg of every swap), the actual fee amounts
transferred to the `daoUsdc` / `creatorUsdc` token accounts (reported separately,
not inferred as an exact percentage or an exactly equal split), and rounds by
state.

**Cohort split.** Every figure splits three ways — builder wallets /
agent wallets / external testers — from the explicit wallet lists in
`config/cohorts.json`. The agent list is empty by design: **job8 (agent-lane)
must add its wallets to `agentWallets` in `apps/stats/config/cohorts.json`** —
no wallet is ever classified by guessing. Everything not on the two lists is
reported as the external-tester cohort by definition (that includes other
ODDSAY jobs' devnet lab wallets, which cannot be enumerated).

**Honest labels.** The page states plainly: "Devnet demo data — test trades,
not paying demand." Every figure is labeled devnet; the footer names the exact
sources (public devnet RPC, program id, mUSDC mint) and states that swaps,
volume and fees are decoded from pm-AMM transactions, never estimated.

**Round list.** Every round with status (live / pending / resolved / claimed),
winner, swaps, volume, resolve tx and claim tx (Solscan devnet links), and the
pair-aware Pyth open/close prices **when the decision-proof store publishes
them** (`ODDSAY_PROOF_STORE` env, keyed by pair and round, with legacy SOL-only
close-stamp rows preserved). Pyth prices are
never invented: rounds without published evidence show "—". A round whose
oracle data is missing stays **pending** and the page says so (the published
VOID rule — never a winner from bad data).

**Fast and cache-friendly.** The server-side collector polls the devnet RPC
(Helius when `HELIUS_API_KEY` is set, the public devnet endpoint otherwise)
once every 60 s (limit: no more than once per 15 s) with polite 429 backoff;
the browser polls the app's own `/api/stats` every 15 s (5 s while indexing,
which never touches the RPC). A disk cache (`.cache/oddsay-stats-cache.json`)
persists the last snapshot so a cold server start serves real numbers
instantly; the collector indexes each transaction exactly once (per-market
signature cursors) and only fetches new ones.

## Real devnet figures at the time of the e2e run

All figures are devnet test activity (ODDSAY markets only):

| Figure (devnet)          | Value                                                 |
| ------------------------ | ----------------------------------------------------- |
| Rounds tracked           | 19                                                    |
| Rounds resolved on chain | 9                                                     |
| Swaps                    | 21                                                    |
| Participating wallets    | 15                                                    |
| mUSDC volume             | 94.028869                                             |
| Fees generated           | 1.830577 mUSDC (protocol 0.940288 / creator 0.890289) |
| Cohorts (wallets)        | builder 1 · agent 0 · external 14                     |

These numbers move live — other ODDSAY jobs are creating and trading markets
on the same devnet program while this branch was being built, and the page
tracks all of it. A seeded real round (created from the builder wallet, LP
seeded, traded by a fresh faucet-funded burner wallet) adds buy **and** sell
activity so both volume paths (USDC in on buys; net out + fee on sells) show on
the page. `npm run seed` (droplet-only, `ODDSAY_SEED_KEYPAIR` env) reproduces
it; the keypair is never committed.

## E2E acceptance

| Requirement                                                           | Result                                                                                                                                                       |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `npm test` (one command) passes                                       | PASS — `node e2e/run-e2e.mjs`: "ALL CHECKS PASSED"                                                                                                           |
| Page renders real devnet data matching an independent direct RPC read | PASS — page {swaps=21, volume=94.028869 mUSDC, fees=1.830577 mUSDC, wallets=15, rounds=19} equals `e2e/verify-chain.mjs` (own decoding path) in the same run |
| Page loads in under 3 s on a cold hit                                 | PASS — 133 ms server-rendered after sync (dynamic page, disk-cached snapshot on cold boot)                                                                   |
| `npm run build` passes in `apps/stats`                                | PASS — `next build`, all routes dynamic                                                                                                                      |
| `npm run typecheck` passes at root                                    | PASS — root tsc + `tsc --noEmit` in apps/stats                                                                                                               |
| Honest labelling present                                              | PASS — asserted in e2e: banner text "Devnet demo data — test trades, not paying demand"                                                                      |
| RPC poll cadence                                                      | PASS — collector 60 s; browser → app only                                                                                                                    |

The e2e is committed under `apps/stats/e2e/` and documented in `README.md`
(`npm test` inside `apps/stats`). It is also what the root `npm run test` runs
via the workspace script.

## Shared files touched (declared, not silent)

- **`package-lock.json` (repo root)** — regenerated by `npm install` at the
  root, as required by the new `@oddsay/stats` workspace (Next.js, React,
  `@pm-amm/sdk` and peers). Mechanical lockfile update only.
- **`.prettierignore` (repo root)** — added one generic line `.cache` so the
  stats app's local disk cache (and any workspace's) is not format-checked;
  same category as the existing `dist`/`.next` entries.
- No other files outside `apps/stats` were modified. If the shared contract
  must change (it does not in this job), this report is where it is said.

## Notes for the coordinator and other jobs

- **job8 (agent-lane):** add your bot wallets to
  `apps/stats/config/cohorts.json` → `agentWallets`. Until then the agent
  cohort shows zero by definition.
- **job1/round-engine:** if rounds will be created from a keeper wallet other
  than the documented builder wallet, add that authority to `creatorWallets`
  in the same file. Markets tagged `ODDSAY…` in their name are picked up
  automatically regardless of creator.
- **job6 (decision-proof):** the stats page reads your JSON proof store
  (`ODDSAY_PROOF_STORE` path to the `JsonFileProofStore` file) and shows each
  round's signed Pyth open/close prices, proof status and hash, keyed by
  `rule.closeAtUs == market.endTs * 1e6`.
- **Pyth feed id discrepancy (flagged, not changed):** the shared contract and
  `packages/decision-proof` say "Pyth Pro SOL/USD feed 5", but Pyth's own
  symbology (`https://pyth.dourolabs.app/v1/symbols`) lists feed id **5 =
  Crypto.NEIRO/USD** and **6 = Crypto.SOL/USD**. This module follows the
  shared contract and only _displays_ what the decision-proof store publishes;
  job6 should confirm the feed id before settlement matters. Multi-asset proof
  records should carry explicit pair metadata (or a pair-qualified round id);
  the stats reader treats feed ids only as a compatibility fallback. All Pyth API
  endpoints (Hermes v2, Pyth Pro) now require an API key we do not have —
  same finding as job6's report.
- No secrets, keys or tokens are committed; the seed script reads the builder
  keypair from an env var and never prints it.

## Risks

The one real dependency is the devnet RPC: the public endpoint rate-limits
(HTTP 429) under load, so the collector retries with exponential backoff and
the e2e tolerates slow cycles (runtime is 3–8 minutes, dominated by the
independent RPC read). If the coordinator's deployment wants faster sync, set
`HELIUS_API_KEY` — the app and the e2e scripts then route every call through
the Helius devnet RPC, with the key in the URL query string (see
`getHeliusRpcUrl()` in `@oddsay/rpc-config`); nothing else changes.
