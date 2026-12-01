# Job 5 Report — Round engine / keeper

Branch: `job5/round-engine`. Scope: `packages/round-engine` plus the workspace
dependency registration in `package-lock.json`. No root `package.json` or
`tsconfig.json` change was needed; the existing `packages/*` workspace already
picks up the module.

## What was built

- A TypeScript round engine for ODDSAY binary SOL up/down markets on PREDICT
  pm-AMM devnet. Production rounds use `roundId = floor(T / 900)` on the
  canonical 900-second grid (`T = roundId * 900`); a changed `ODDSAY_ROUND_SECS`
  shifts new rounds into a disjoint `roundSecs * 1e9 + floor(T / roundSecs)` id
  namespace so historical records and market PDAs never collide. Lab e2e rounds
  use a separate id range, align to five-minute boundaries, and run for six
  minutes so pm-AMM's minimum market duration is not violated by a late open.
- An idempotent keeper that captures Pyth SOL/USD open and close evidence,
  creates and seeds the market, executes the configured builder trade legs,
  resolves exactly from integer Pyth prices (`close >= open` means YES/UP; a tie
  is UP), claims LP residuals, claims winnings, persists every state transition,
  and can recover after a crash without double-sending resolved markets. Signed transaction identities for create/seed, swaps, resolution, residual/claim, and void recovery are persisted before network submission and reconciled after restart; token-account heuristics are not used to attribute financial transactions. Before signing, stored market state is rebound to the derived PDA, keeper authority, collateral mint, market id, and end timestamp.
- An atomic JSON round store with cross-process write serialization and
  per-record conflict detection and hash-chained history verification. The e2e runner uses isolated temporary state
  while executing, then publishes the successful final round record into
  `state/rounds.json`; `e2e/last-run.json` contains the complete evidence record
  and signatures.
- Correct post-resolution LP recovery: pm-AMM does not allow
  `withdraw_liquidity` after resolution, so the keeper first calls
  `claim_lp_residuals` and then `claim_winnings`. On-chain `winning_side` is
  decoded as `1 = YES`, `2 = NO` (`0` is unresolved).

## Devnet e2e proof

Command: `npm run e2e` — PASS in 428.8 seconds (2026-12-02T04:24:23Z to
04:31:32Z), including the deliberate wait for the next lab boundary. All
transactions below are real confirmed Solana devnet transactions paid by the
builder wallet `4P27XqtyGqDNiXG4Ca9ag7iDrQ5VXQzsL9FJaqX55dEF`.

- Round: lab `10005987285`
- Market: `EhGc1PnjHJtLM6Ht86m87Jo6ZFrcLancnkApCwfriSC6`
- Window: open `2026-12-02T04:25:00Z`, close `2026-12-02T04:31:00Z`
- Open evidence: `72.64090575` at `2026-12-02T04:25:22Z`, slot `528544115`,
  account SHA-256 `4d6788d63f3dfc8a86e89a34a0e834c9193d56c69d57b801b6207f42e9e57a62`
- Close evidence: `72.60798137` at `2026-12-02T04:31:13Z`, slot `528545589`,
  account SHA-256 `727817b5b7c13e197d81ab355f90f92de04a3cf4a655501457add6bc1f95c2bc`
- Exact outcome: close `<` open, therefore NO/DOWN; final status `claimed`

| Step                   | Devnet signature                                                                           |
| ---------------------- | ------------------------------------------------------------------------------------------ |
| create + seed 10 mUSDC | `pcMvDBTDb9EqVGXtEKsa9eYvah8Vp75n5nsDB9w2tTiomJdeGDjtiayFpMjexFRR5bP9MHKjM3iU4bM5kaMQXGs`  |
| buy YES 1 mUSDC        | `4TcHw2syZA2VHsZS2KNKi3ZUbmXGCKoAs3BJJwNYfuWTisdaKq4JzvvB4qZuienLzXmWCV1xoPXx5cPGdnkKkqrx` |
| buy NO 1 mUSDC         | `3B8oegVn6UzhXEmuekuuHmsPBNc5ZF6vs49Di4dZAT6qsL5S25xCxEJD3L6q4XjT6zqZ16yXzaivkuocxrtfrvz6` |
| resolve                | `wGiaoRD6rkn4A6yRoZZVQggdQNsTZoSNfT8oHa36iuK6f4CYs7czuwk9JdD4mtN3avTwH3wZgJkD2acG96uEMQK`  |
| claim LP residuals     | `26grkeYrdZasJpu9zHAL5BHLAPfPXbQtrDkdGt3D5R6noShSRSgDCbSDaHKoQWsmQ6iEwrUQMGVfQY1ZCwEpcxjz` |
| claim winnings         | `5hx2iahKR8jQoCEdjfhzy34uFzdHfQH2ANaMyQQV3XSk7hfgCsczBH6BBVZBFViws4xBmy36DgyZADuNJGGcuHuM` |

Observed stage timings after the keeper created the market: both swaps were
confirmed about 4.8 seconds after create+seed; the close print was published 13
seconds after round end and captured about 20 seconds after round end; resolution
confirmed about 3.8 seconds after close capture; LP residuals and winnings were
claimed about 5 seconds after resolution. The end-to-end wall time is dominated
by the intentionally live six-minute market.

Wallet balances around the run: 6.5744574 SOL / 960.290285 mUSDC before and
6.5466228 SOL / 960.270284 mUSDC after. Net observed cost was 0.0278350 SOL
and 0.020001 mUSDC. The SOL cost is dominated by non-recoverable devnet rent for
the newly created market account; token-account rent used during the flow is
closed back where pm-AMM exposes close instructions. These are devnet-only
costs.

## Verification

- `npm ci --ignore-scripts`: PASS.
- Root `npm run typecheck`: PASS across root and all workspaces.
- Root `npm run build`: PASS.
- Root `npm run test`: PASS, including `packages/round-engine` 63/63 tests.
- `packages/round-engine` unit/integration tests: PASS, 63/63, covering exact
  Pyth integer comparisons across exponents, PriceUpdateV2 discriminator
  validation (including the Full verification tag), tie-to-UP, evidence
  tolerance and voiding, atomic store writes, exact pre-submit transaction
  crash recovery (including `processed` fork-error safety, immutable seed
  recovery, request-id idempotent manual CLI trades with conflict retries,
  collision-free production and lab round IDs across grid changes, sealed
  legacy/new open-close price evidence, confirmed-slot retention for automatic
  and manual swaps before balance-dependent settlement, full-record manual
  reconciliation retries, single-attempt partitioning for newly voided rounds,
  slot-aware residual/void balance visibility, and verified external claim
  adoption only at or after the position floor), correct `winningSide` decoding,
  and the create → seed → two swaps → resolve → residuals → claim flow.
- Devnet runtime checks: the exact external-claim scanner rediscovered the
  known `claim_winnings` transaction at its confirmed slot and correctly refused
  adoption when the required balance floor was one slot later; CLI parsing was
  exercised for both `--state value` and `--state=value` forms.
- Local Prettier check of repository source is clean when ignoring untracked
  local `.mlai/` agent telemetry. Those telemetry files are not committed and
  do not exist in a clean CI checkout.

The correct post-resolution LP path and the `winning_side` encoding were checked
against the public pm-AMM program source on GitHub (outside the SIERA research
gateway) and then confirmed by real devnet transactions, including the e2e
signatures above.

Void rounds are now published as terminal for settlement before best-effort collateral recovery, and unfinished recovery is retried without reopening settlement. Void-market recovery was also validated on the orphaned unresolved lab market
`10000987169`. The best-effort path first withdrew the LP position and then
redeemed the balanced YES/NO pair, recovering 11.959999 mUSDC and leaving zero
YES/NO balance in the builder wallet:

- withdraw liquidity: `47dSN7AKe1tmEGHukJXayZFK6NoVtz6fX3pvm6zphaFbeyVSKEUhkKtAFwy8FtRc5rYKnmWA4vDRATbu2f2pURpv`
- redeem pair: `4dazf3Z8VxuexNbdffzRYNDbi3aBZEgCVDHcFnDX8mJPYDY1rwT8pXrRdR5vfyCjMydvVo9u2CrvPu2tX13KmoQW`

## Verdict

Confident. The module performed a complete real devnet round with two real
swaps, exact evidence-based resolution, and full recovery of the seed liquidity
through the protocol-supported post-resolution path. The stored evidence is
enough to recompute the winner independently.

## Risk

The settlement evidence committed here is the hash of the canonical Pyth Solana
Receiver price-account bytes and transaction/write evidence, not a detached Pyth
Pro signed price payload. Devnet receiver writes are also sparser than the
underlying Pyth publisher stream, so this module deliberately settles on the
defined receiver-write evidence rule rather than claiming to reconstruct every
off-chain publisher update. A production proof/audit package that needs the
stronger first-publisher-update rule must integrate a signed historical Pyth
source separately.
