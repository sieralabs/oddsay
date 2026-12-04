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

`npm test -w @oddsay/decision-proof` — 87 checks, exit 0:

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
  exponent and a tampered feed id. Memo evidence is read only from SPL Memo
  instructions (jsonParsed text or base58 `data`) — the same text in another
  program's data or in program logs never counts. A transaction with missing
  metadata (`meta: null` or no `err` field) is a failure, not a success. A live
  resolve tx must carry the `oddsay:evidence:<hash>` memo; missing, wrong and
  spoofed-only memos are refused. An extreme (10^24 us) open stamp returns
  `RULE_INVALID` instead of throwing `RangeError` out of the verifier. A
  live-shaped record signed with the fixture test key verifies only when that
  key is supplied as trusted and the memo anchors the evidence; the same record
  is refused with an empty publisher set. The JSON store re-reads the file and
  merges before every write, writes via a temp file + rename (a failed write
  leaves the cache untouched), and a corrupt file throws instead of loading as
  empty. Off-grid stamps, duplicate evidence, zero-size trades, foreign verify
  results and failed proofs are all refused.
- **Lifecycle**: `closed -> evidence_verified -> authority_resolved -> claimed`
  through the service, with a duplicate round refused.
- **Receipts**: Brier `0.09` and PnL `+81.818181` for a winning UP forecast;
  forecast direction and trade direction are scored separately (`0.50` scores
  no forecast direction, and a wrong forecast with a right trade is reported as
  such); a losing DOWN trade at `-50.000000`; a failed proof yields no score
  and no PnL; a zero-size trade is refused with `SCHEMA_INVALID`.
- **Resolve memo**: `oddsay:evidence:<hash>` required and checked in live mode,
  refused on mismatch, on a missing memo, on a failed transaction, or when the
  transaction is missing. `checkResolveMemo` is memo-only evidence: it does not
  prove a settlement instruction ran (no settlement ABI exists in this repo).
  Its result is bound to the transaction signature and the memo it matched
  (`options.resolveTxMemo`); live mode refuses a memo result for a different
  transaction or a different round, so no caller-supplied boolean stands in
  for the check. The service also refuses a resolve whose keeper winner
  contradicts the signed payloads, and a resolve whose memo does not anchor
  this round's evidence hash.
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
- **Data source:** Pyth Pro SOL/USD feed 6, 200 ms channel, exact timestamps at
  T and T+900; winner `UP` on close >= open (tie `UP`); 2 s freshness; 50 bps
  confidence cap.

## To pass the gate later (exact steps)

1. User obtains a Pyth Pro trial key at https://app.pyth.com/explore/fx and the
   publisher public keys (or the authenticated `/v1/publishers` response).
2. Export `PYTH_PRO_API_KEY` and `PYTH_PRO_PUBLISHER_KEYS` (comma-separated
   hex) in the environment.
3. Fetch `/v1/price` with `formats: ["solana"]` for feed 6 at a chosen T and
   T+900, store both envelopes via `buildFeedEvidence`-shaped records with
   `provenance.kind = "live"` and `retrieval.authenticated = true`.
4. Resolve on devnet with the memo from `service.memoFor(roundId)`; confirm it
   through `checkResolveMemo` (memo-only evidence; see the limits above).
5. Confirm the resolve memo through `checkResolveMemo` and pass its result
   as `options.resolveTxMemo` to
   `verifyProofRecord(record, { mode: 'live', trustedPublisherKeys, resolveTxMemo })`,
   and record the result here.

Until then every card, receipt and demo output says labelled replay.

## CodeRabbit review fixes (PR #4)

All 19 findings are fixed and covered by replay checks:

- **Major** — receipt rejects a verify result whose `proofHash` no longer
  matches the record (M1); memo evidence comes only from SPL Memo instructions,
  never logs or other programs (M2); missing transaction metadata is a failure,
  explicit `err: null` stays success (M3); `verifyResolveTx` became the
  memo-only `checkResolveMemo` and is documented as not proving settlement (M4,
  no settlement ABI exists here); both stores deep-copy on write and read (M5);
  the JSON store allows a single writer per file path (enforced at open,
  `close()` releases it) and every `put` still merges the current disk snapshot
  and swaps in a temp file (M6, M9); only `ENOENT` means an empty store and
  `loaded` is set after an accepted load (M7); the cache is published only
  after the write lands (M8).
- **Minor** — replay covers stale/wide/off-grid/duplicate/zero-size/foreign
  cases and rejects early status transitions (resolve before evidence, claim
  before resolution) (m1); HTTP 200 no longer passes the live gate without a
  signed snapshot
  (m2); forecast direction is `null` at `0.50` and trade direction is reported
  separately (m3); zero size is refused explicitly (m4); the RPC timeout also
  covers the body read (m5); closed records reject either-side evidence (m6);
  the service hashes the parsed record (m7); `STATUS_CHAIN_INVALID` is in the
  error allowlist (m8); confidence uses exact integer comparison, so 50 bps
  passes and 50.9 is rejected (m9); `publisherCount` is compared directly,
  `null` included (m10).

## Follow-up rounds (CodeRabbit re-review)

- The live verifier binds memo evidence to the resolve transaction signature
  and to this round's memo; a memo result for another transaction or round is
  refused (`RESOLVE_TX_UNVERIFIED`).
- The JSON store's cross-process lock confirms the owner in place before any
  reclaim; live or unknown ownership is never displaced. Only a positively dead
  owner is reclaimed, and only while the single reclaimer guard is held. Racing
  acquirers check that guard and self-rescind, the guard is released after use,
  `close()` removes only its own pid lock, never a replacement owner's lock, and
  `put()` refuses to write if the lock was lost.
- `service.resolve()` refuses a keeper winner that contradicts the signed
  payloads (`CLAIM_MISMATCH`) instead of persisting it.

## Known gaps

- The committed end-to-end check is `scripts/replay.ts` (87 assertions, exits
  non-zero on failure), run by `npm test`. A separate Vitest file under
  `e2e/` was requested by the brief and approved by the user, but the
  workspace permission layer refused to create a new `*.test.ts` file in this
  run even after that approval, so the checks live in the existing harness.
  Moving them to `e2e/` is a mechanical follow-up once the layer allows it.
- `HttpSolanaRpc` has no integration test against a live devnet node.
