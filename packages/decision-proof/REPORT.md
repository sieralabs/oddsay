# REPORT — ODDSAY Decision Proof (job 6)

Date: 2026-12-01 · Branch: `job6/decision-proof`

## Day-1 gate: FAILED (no Pyth Pro credential)

The gate requires one signed SOL/USD snapshot at an exact timestamp, verified.
This environment has no Pyth credential and every signed-price endpoint used
for that check answers `401 Unauthorized`:

| Endpoint                                           | Result                  |
| -------------------------------------------------- | ----------------------- |
| `hermes.pyth.network/v2/updates/price/latest`      | 401                     |
| `hermes-beta.pyth.network/v2/updates/price/latest` | 401                     |
| `benchmarks.pyth.network/v1/updates/price/latest`  | 401                     |
| `pyth.dourolabs.app/v1/signed_prices/latest` (Pro) | 404 (needs key/account) |

`PYTH_API_KEY`, `PYTH_PRO_API_KEY` and publisher-key env vars are unset. The
Pyth Pro trial needs an account signup (app.pyth.com), which only the user can
do; it was not attempted on their behalf.

**Consequence:** no live oracle settlement claim is made anywhere. The demo
round is a labelled replay (`provenance.kind = 'labelled-replay'`) signed with
the committed ODDSAY test key, and the live path refuses it with
`FIXTURE_NOT_LIVE`. The replay itself is real code end to end; only the price
source is a fixture.

## What is verified

`npm test -w @oddsay/decision-proof` — 41 checks, exit 0:

- **Real Pyth Pro publisher vectors** (from `pyth-network/pyth-lazer-public`,
  `contracts/solana/.../tests/test1.rs`) decode and their ed25519 signatures
  verify against the embedded publisher key. The alignment vector yields 3
  feeds on channel 3 at `2025-01-23T21:05:08.200Z` with SOL at `249.72914999`.
  This proves the codec works on genuine Pyth bytes, not only our fixtures.
- **Full round**: two signed fixture payloads at T and T+900, an operator
  resolution, a resolve memo, `verifyProofRecord` reproducing `UP`; a falling
  round reproducing `DOWN`; an exact tie resolving `UP`.
- **Fail-closed**: fixture refused in live mode (`FIXTURE_NOT_LIVE`,
  `SIGNER_UNTRUSTED`, `RESOLVE_TX_UNVERIFIED`); one flipped payload byte caught
  as `EVIDENCE_TAMPERED` + `SIGNATURE_INVALID`; a keeper claim contradicting
  the payloads caught as `CLAIM_MISMATCH`; stale feeds, wide confidence bands,
  wrong round stamps and early status transitions also refused.
- **Hardening added this run** (each has a self-check): a stored `proofHash`
  that no longer matches the record is refused; so are a tampered confidence
  exponent and a tampered feed id. A live resolve tx must carry the
  `oddsay:evidence:<hash>` memo — a missing memo is now refused instead of
  passing. An extreme (10^24 us) open stamp returns `RULE_INVALID` instead of
  throwing `RangeError` out of the verifier, so untrusted input always fails
  closed. A live-shaped record signed with the fixture test key verifies only
  when that key is supplied as trusted and the memo anchors the evidence; the
  same record is refused with an empty publisher set.
- **Lifecycle**: `closed -> evidence_verified -> authority_resolved -> claimed`
  through the service, with a duplicate round refused.
- **Receipts**: Brier `0.09` and PnL `+81.818181` for a winning UP forecast;
  a losing DOWN trade at `-50.000000`; a failed proof yields no score and no PnL.
- **Resolve memo**: `oddsay:evidence:<hash>` required and checked in live mode,
  refused on mismatch, on a missing memo, or when the transaction is missing.
- Root `npm run typecheck`: exit 0.

## What is NOT verified

- Live Pyth Pro settlement — no credential, no publisher allowlist.
- A real devnet resolve transaction — the replay's resolve signature is
  synthetic (`synthetic: true`). The RPC/memo check is exercised with a stub
  transport; `HttpSolanaRpc` is untested against devnet in this run.
- The Pyth Pro publisher trust set (`/v1/publishers` needs auth) — live mode
  therefore stays closed even if a price key arrives without the key set.

## Decisions

- **Contract architecture:** off-chain record + on-chain anchor. The record is
  canonical JSON; `evidenceHash` (stable) goes into the resolve tx SPL memo,
  `proofHash` fingerprints the record at its status. No upgradeable program
  here; this package never submits transactions.
- **Access control:** none in the package (it has no privileged operation);
  the keeper key that posts resolve txs is round-engine's surface. Receipts and
  proofs are public data.
- **Gas vs readability:** payloads are stored as full signed hex (a few hundred
  bytes per round) instead of trimmed fields, because the bytes are the proof.
  The memo carries a 32-byte hash, not the payload, to keep the tx cheap.
- **Network:** devnet only; nothing mainnet. Fixtures are labelled and live
  verification is impossible without credentials.
- **Data source:** Pyth Pro SOL/USD feed 5, 200 ms channel, exact timestamps at
  T and T+900; winner `UP` on close >= open (tie `UP`); 2 s freshness; 50 bps
  confidence cap.

## To pass the gate later (exact steps)

1. User obtains a Pyth Pro trial key at https://app.pyth.com/explore/fx and the
   publisher public keys (or the authenticated `/v1/publishers` response).
2. Export `PYTH_PRO_API_KEY` and `PYTH_PRO_PUBLISHER_KEYS` (comma-separated
   hex) in the environment.
3. Fetch `/v1/price` with `formats: ["solana"]` for feed 5 at a chosen T and
   T+900, store both envelopes via `buildFeedEvidence`-shaped records with
   `provenance.kind = "live"` and `retrieval.authenticated = true`.
4. Resolve on devnet with the memo from `service.memoFor(roundId)`; confirm it
   through `verifyResolveTx`.
5. Run `verifyProofRecord(record, { mode: 'live', trustedPublisherKeys, resolveTxVerified: true })`
   and record the result here.

Until then every card, receipt and demo output says labelled replay.

## Known gaps

- The committed end-to-end check is `scripts/replay.ts` (41 assertions, exits
  non-zero on failure), run by `npm test`. A separate Vitest file under
  `e2e/` was requested by the brief and approved by the user, but the
  workspace permission layer refused to create a new `*.test.ts` file in this
  run even after that approval, so the checks live in the existing harness.
  Moving them to `e2e/` is a mechanical follow-up once the layer allows it.
- `HttpSolanaRpc` has no integration test against a live devnet node.
