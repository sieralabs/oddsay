# @oddsay/round-engine

The keeper that turns ODDSAY from a market into a market **series**: every
15 minutes it opens a fresh SOL/USD protection round on the pm-AMM devnet
program, seeds it, records a verified Pyth receiver open print, and at the
boundary records a verified Pyth receiver close print, resolves to the
deterministic winner, and claims the settlement.

One round ID names everything:

```
900s grid:  roundId = floor(T / 900)    T = round open, unix seconds
            T       = roundId * 900     endTs = T + 900
            marketId = roundId          market PDA = derive(marketId)
other grid: roundId = ROUND_SECS * 1e9 + floor(T / ROUND_SECS)

Changing `ODDSAY_ROUND_SECS` moves new rounds into a disjoint id namespace;
existing 900s ids and their market PDAs are never reused or remapped.
```

so the on-chain market, the UI URL, the JSON record and the stats all share a
single number.

## Settlement rule (published, deterministic)

```
close >= open  ->  YES (UP)      tie goes UP
close <  open  ->  NO  (DOWN)
```

Prices are exact integer comparisons on the Pyth `(price, expo)` pair, never
floats. A round with missing or out-of-window oracle data is **never** resolved
from a substituted price: it stays `pending` and retries the **same** boundary,
or is published `void`. See “Data integrity” below.

## Round lifecycle

```
queued -> open -> (traded) -> closed -> resolved -> claimed
```

| state      | meaning                                                               | on-chain                                  |
| ---------- | --------------------------------------------------------------------- | ----------------------------------------- |
| `open`     | market created + seeded with the round's open print on file           | `initialize_market` + `deposit_liquidity` |
| `closed`   | endTs passed, first Pyth print at/after endTs captured                | —                                         |
| `resolved` | winner computed and submitted, or an already-resolved outcome adopted | `resolve_market`                          |
| `claimed`  | LP residuals minted, then all builder YES/NO positions burned         | `claim_lp_residuals` + `claim_winnings`   |
| `pending`  | waiting for the exact boundary print; retried, never substituted      | —                                         |
| `void`     | no valid print inside the window; round published void                | no resolve                                |

`withdraw_liquidity` is deliberately **not** used after resolution: the pm-AMM program rejects it there. `resolve_market` performs the final accrual; the keeper then calls `claim_lp_residuals` and `claim_winnings`, which is the program's documented post-resolution LP recovery path. On-chain `winningSide` is decoded as `1 = YES`, `2 = NO`, `0 = unresolved`.

## Commands

```bash
npm run build          # tsc -> dist/
npm test               # unit tests: rounds math, Pyth decode, store, keeper FSM
npm run e2e            # full devnet cycle with real txs (~11 min, isolated temp state, writes e2e/last-run.json)
node dist/src/cli.js price             # current Pyth SOL/USD print + age
node dist/src/cli.js balances          # builder SOL + mUSDC
node dist/src/cli.js status            # last 20 rounds + on-chain state
node dist/src/cli.js recompute <id>    # deterministic settlement JSON
node dist/src/cli.js lab               # run one lab round on the 5-minute grid (6-minute duration)
node dist/src/cli.js round             # run one full 15-minute round now
node dist/src/cli.js trade <id> <yes|no> [musdc] --request-id <id>   # idempotent
node dist/src/cli.js advance <id>
node dist/src/cli.js keeper            # long-running production loop
```

`lab` rounds live in their own market-id namespace (`marketId = 10_000_000_000 + floor(T / 300)`); a non-default `ODDSAY_LAB_ALIGN_SECS` shifts new lab rounds into a disjoint high namespace, so a demo round can never collide with a production round's market PDA.

## Data integrity (why a round can be void)

The devnet Pyth SOL/USD value is read from the Pyth Solana Receiver
price-update account (default `7UVimf…pjLiE`). Pyth's push oracle verifies the
signed Pyth message on-chain before writing it; the account refreshes every
~30 s on devnet. Every capture stores the exact `publish_time`, raw price and
exponent, EMA fields, receiver `postedSlot`, write authority, account bytes
hash, read slot, and capture timestamp. The keeper also looks for the exact
write transaction at that `postedSlot` and verifies all of the following before
treating the evidence as authenticated:

- the transaction succeeded at the same slot as the receiver `postedSlot`;
- it contains the push-oracle `update_price_feed` instruction targeting the
  receiver account;
- that instruction CPIs the receiver program's `post_update` instruction for
  the same price-update account and write authority;
- the payload feed, price, confidence, exponent, publish times, and EMA fields
  match the stored evidence exactly.

Immediately before signing a new `resolve_market`, the keeper re-fetches and
re-verifies that write transaction. Missing or mismatched proof is fail-closed:
the round is not resolved from unauthenticated local JSON. If that proof remains
unavailable because the configured RPC cannot serve the relevant history or the
transaction layout is unrecognized, the round remains closed rather than
transitioning to an automatic collateral-loss path; that is an explicit operator
recovery boundary. This is strong transaction evidence, but it is still Solana
JSON-RPC evidence rather than an independent light-client proof; operators that
need that stronger model must use an independent signed historical oracle source.
A separate transaction signature stored in older records is only an audit
reference, never write proof by itself.

After capture, the builder key also signs an `ed25519-evidence-v1` attestation
over the exact evidence payload and round identity. Before resolution the
keeper verifies that attestation. This prevents a writer who can edit
`rounds.json` but cannot use the builder key from substituting another
authentic in-window price after capture. It does **not** prove canonical oracle
selection, does not protect a whole-file rollback made before capture, and does
not help if the builder key or host is fully compromised. Records captured
before write-proof verification or attestation are legacy unauthenticated
evidence: the keeper does not silently treat them as verified or sign a new
resolution from them; they require explicit operator repair/manual resolution.

- **open**: first receiver-write snapshot observed with `publish_time` in
  `[T-5, T+60]`.
- **close**: first receiver-write snapshot observed with `publish_time >= endTs`,
  accepted only while `publish_time <= endTs + 60`. The devnet receiver writes
  are sparser than the underlying Pyth publisher stream; ODDSAY is explicit that
  this devnet rule settles on receiver-write evidence, not on reconstructing
  every off-chain publisher update.
- Open and close evidence windows are persisted with each round when it is
  queued, so a restart with different operator configuration cannot redefine
  that round's evidence policy. Records created before this policy was
  persisted fall back to the currently configured windows for compatibility.
- If the close print does not arrive inside that window, the keeper marks the
  round `void`; it never falls through to a later price. That `void` status is
  the terminal settlement decision, not proof that collateral recovery has
  completed or that only unbalanced inventory remains. After publishing it, the
  keeper performs best-effort collateral recovery on the unresolved market:
  `withdraw_liquidity` burns the keeper's LP shares into YES/NO inventory and
  `redeem_pair` burns the balanced part of that inventory back to mUSDC. Either
  leg can fail, in which case recovery stays pending and can be retried with
  `node dist/src/cli.js recover-void <id>`. Any unbalanced remainder is the cost
  of the oracle failure; the round is excluded from stats and is never claimed
  as live settlement. If the market nevertheless becomes resolved on-chain
  later while that void record is still being retried, the keeper adopts that
  real market outcome for collateral recovery and marks explicitly that the
  missing oracle evidence is not verified settlement. Once unresolved-market
  recovery has completed and the round is no longer being retried, a still
  later external resolution is an operator repair case rather than an automatic
  daemon path.

Broader deployments that need the stronger "first publisher update" rule
should use the Pyth Pro signed-price endpoint (key required) or another signed
historical source while keeping the same window and fail-closed semantics.

## Runbook (devnet droplet)

- **Seed amount**: each round is seeded with 10 mUSDC (`SEED_RAW`, env
  `ODDSAY_SEED_MUSDC`). Gross seed deposits before swaps are up to 40
  mUSDC/hour for production-only rounds (four 15-minute rounds) and up to 160
  mUSDC/hour when lab rounds are also enabled (four production plus twelve lab
  rounds). Those are gross deposit rates, not peak collateral locked or net
  cost: resolved rounds recover the LP share through the residual + winnings
  claim path, while void rounds first recover the balanced YES/NO part through
  `withdraw_liquidity` + `redeem_pair`. After both recovery legs succeed, only
  an unbalanced oracle-failure remainder can remain stranded; if either leg is
  still pending, balanced collateral may also remain in token form and the
  operator should retry `recover-void` before treating that estimate as final.
- **Start**: `npm run keeper` (from `packages/round-engine`). Set
  `ODDSAY_KEEPER_LAB=1` to opt into continuous lab-grid scheduling in the same
  daemon; without it the standalone `lab` command queues only one round. Successful
  open/trade/resolve/claim transitions are recorded with Unix-millisecond
  timestamps in the configured `state/rounds.json` history rather than printed
  as a complete service-log stream. The keeper can be stopped at any moment: the next pass re-reads
  on-chain state before sending anything, so a restart mid-round resumes
  open/resolve/claim instead of double-spending them. Maintenance passes may
  overlap so a slow claim or recovery in one market cannot starve another
  market's close-evidence window. A per-round in-flight guard prevents duplicate
  general mutation of the same round; close capture has a narrow atomic lane so
  even that round's own slow swap cannot hide the boundary print. Pending swap
  reconciliation remains separate and never submits a replacement after expiry.
- **Funding**: `node dist/src/cli.js balances` shows SOL (rent + fees, a few
  cents per round) and mUSDC. Top up the devSOL/mUSDC faucet before a long
  unattended run.
- **Recovery**: `node dist/src/cli.js status` lists only the latest 20 rounds
  with their on-chain state. For older round IDs, inspect the configured
  `state/rounds.json` first, then use `node dist/src/cli.js advance <id>` to
  push one round through its next step manually or
  `node dist/src/cli.js recover-void <id>` to retry the best-effort
  unresolved-market collateral recovery for a void round;
  `node dist/src/cli.js recompute <id>` re-derives the winner from the stored
  prints (pass `--verify-onchain` to also read the market back from the RPC).

## Configuration (env, all optional)

| env                             | default                                | purpose                              |
| ------------------------------- | -------------------------------------- | ------------------------------------ |
| `ODDSAY_RPC_URL`                | `https://api.devnet.solana.com`        | RPC                                  |
| `ODDSAY_KEYPAIR_PATH`           | `~/solana-nonstop/builder-wallet.json` | authority/creator key (never logged) |
| `ODDSAY_PROGRAM_ID`             | pm-AMM devnet program                  | program                              |
| `ODDSAY_MUSDC_MINT`             | devnet mUSDC                           | collateral                           |
| `ODDSAY_PYTH_SOL_USD_ACCOUNT`   | `7UVimf…pjLiE`                         | Pyth receiver account                |
| `ODDSAY_SEED_MUSDC`             | `10`                                   | liquidity seeded per round           |
| `ODDSAY_TRADE_MUSDC`            | `1`                                    | builder proof-of-life trade          |
| `ODDSAY_STATE_DIR`              | `packages/round-engine/state`          | JSON store                           |
| `ODDSAY_TX_EXPIRY_GRACE_BLOCKS` | `64`                                   | post-expiry uncertainty grace        |
| `ODDSAY_KEEPER_LAB`             | disabled                               | continuous lab rounds when `1`       |

## Devnet operating limits

- The JSON history chain is an operator tamper-evidence mechanism, not a trust
  root. Oracle authentication comes from the verified receiver write transaction
  plus the builder-key evidence attestation described above, within the stated
  JSON-RPC and host-compromise limits.
- A local `void` decision is not an on-chain settlement instruction. It stops
  ODDSAY resolution and retries recovery only for the keeper wallet's own LP
  shares and YES/NO inventory; it cannot recover positions owned by other wallets.
- The close rule selects the first receiver-write snapshot observed by this
  keeper inside the published window. It is deterministic once recorded, but it
  is not a canonical cross-run reconstruction of every off-chain Pyth publisher
  update. Run exactly one keeper process for a state directory; the file lock
  serializes writes but does not coordinate which oracle snapshot independent
  processes observe first.
- Manual CLI swaps and automatic keeper swaps share the builder wallet but use
  separate pending-intent records. The two lanes mutually exclude new
  submissions while either lane is unresolved, and their confirmed slots are
  merged as balance-read floors for later claim/recovery steps.

## Trust model

- The builder wallet is the market **authority** (it can resolve) and the
  market **creator** (it earns the 50% creator share of the 2% USDC leg fee,
  the other 50% goes to the pm-AMM DAO).
- The winner is a pure function of the two recorded Pyth prints when those
  prints are present and valid; `recompute` recomputes it offline from the JSON
  with no network access. Anyone can re-run it and compare with the on-chain
  `resolve_market` side. If a restored record is missing close evidence but the
  market is already resolved, the keeper may adopt that on-chain outcome only
  to avoid double-resolving and to claim the actual market result. In that
  recovery path `resolved`/`claimed` do **not** prove that the stored oracle
  evidence was valid; the record's reason says so explicitly.
- `state/rounds.json` is the operator record, not the source of truth: entries are hash-chained and write-conflict checked, but the
  market PDA, the resolve transaction and the Pyth account are. Before signing
  resolution the keeper rebinds the stored record to the derived market PDA,
  on-chain market id/end timestamp, authority, configured Pyth receiver
  account, feed id, evidence windows, exact oracle write transactions, and
  builder-key evidence attestations. The store is also bound to its first
  signing wallet and rejects later use by a different signer; operators must
  still enforce one active state directory per signer because a file-local lock
  cannot coordinate independent machines or independent state directories. The
  signing key defaults only to the dedicated builder-wallet path or an explicit
  `ODDSAY_KEYPAIR_PATH`; there is no implicit fallback to a general Solana CLI
  wallet.
