# @oddsay/decision-proof

Per-round evidence and receipts for ODDSAY. The package answers one question
with proof, not trust: **what did the signed Pyth Pro payloads say at T and
T+900, and does the keeper's resolution match them?**

It is a library plus a self-checking replay. It does not write to chain.

## Status

- Rule, schema, verifier, receipts: **built and exercised**.
- Live Pyth Pro settlement: **not available in this environment** (no Pyth
  credential; every signed-price endpoint answers 401). See `REPORT.md`.
- The replay runs on **labelled fixtures** signed with a committed test key.
  `verifyProof(..., { mode: 'live' })` refuses them with `FIXTURE_NOT_LIVE`.

## Quick start

```bash
npm install                      # at the repo root (workspaces)
npm run typecheck -w @oddsay/decision-proof
npm test         -w @oddsay/decision-proof   # the end-to-end check: 70 self-checks, exits non-zero on failure
```

`npm test` (also `npm run demo`) is the committed end-to-end check: real Pyth
publisher vectors, a full round on fixtures, the resolved winner, receipts, the
service lifecycle, and every fail-closed path — tampered bytes and fields, a
forged keeper claim, an unanchored resolve tx, stale or wide feeds, an extreme
open stamp that must not crash the verifier, and a failed proof that must never
be scored.

## Data model — `oddsay.proof.v1`

One record per 900 s round and asset pair. Legacy SOL rounds keep the timestamp-only
`roundId` (for example `2026-11-24T14:00:00Z`); non-SOL rounds are pair-qualified
(for example `BTC/USD:2026-11-24T14:00:00Z`) so simultaneous pair proofs cannot
overwrite one another in a roundId-keyed store:

```ts
{
  schemaVersion: 'oddsay.proof.v1',
  roundId,
  market: { venue, pmAmmProgram, usdcMint },
  rule: { version, feedId, channelId, openAtUs, closeAtUs, tieBreak: 'UP' },
  status: 'closed' | 'evidence_verified' | 'authority_resolved' | 'claimed',
  evidence: { open: FeedEvidence | null, close: FeedEvidence | null },
  resolution: { keeperWinner, resolveTx, claimTx, resolvedAt },
  provenance: { kind: 'live' | 'labelled-replay', note, retrieval, fixtureSigner },
  createdAt, updatedAt,
  proofHash: string | null
}
```

`FeedEvidence` stores the **full signed envelope** (`payloadHex`), its sha256
(`payloadHash`), and the parsed values. Verification re-parses the signed bytes
and compares them with the record: editing a stored number is caught as
`EVIDENCE_TAMPERED`; editing the bytes breaks the signature.

Two hashes matter:

- `evidenceHash` = sha256 of `{roundId, rule, evidence}` — stable once both
  payloads are attached. The resolve transaction's SPL memo carries
  `oddsay:evidence:<evidenceHash>` (`service.memoFor(roundId)`).
- `proofHash` = sha256 of the canonical record without `proofHash` — the
  fingerprint of the record at its current status.

## Settlement rule — `oddsay.settle.v1`

| Item                | Value                                                               |
| ------------------- | ------------------------------------------------------------------- |
| Feed                | Pyth Pro pair feed: SOL `6`, BTC `1`, ETH `2`, XAU `346`, EUR `327` |
| Channel             | `3` (200 ms)                                                        |
| Open / close stamps | `T` and `T + 900 s`, exact channel timestamps                       |
| Winner              | `UP` if close >= open, else `DOWN`; tie resolves `UP`               |
| Freshness           | `feedUpdateTimestamp` within 2 s of the channel stamp               |
| Confidence          | band at most 50 bps of price                                        |

Prices are `{ mantissa, exponent }` decimal strings; comparisons are exact
bigint arithmetic, never floats.

## Verification

```ts
import { createReplayRound, verifyProofRecord } from "@oddsay/decision-proof";

const round = createReplayRound();
const result = verifyProofRecord(round.record, { mode: "replay" });
// { ok: true, winner: 'UP', status: 'labelled-replay', evidenceTrust: 'fixture', ... }
```

`verifyProofRecord` re-decodes both envelopes, checks the ed25519 signature,
the channel timestamps, feed id, freshness, confidence band, stored-vs-signed
values, the status chain, the resolve memo and the keeper's winner.

Trust:

- `mode: 'live'` requires `trustedPublisherKeys` (the Pyth Pro publisher set),
  a non-synthetic resolve tx whose evidence memo was confirmed on devnet
  (pass the result of `checkResolveMemo` as `options.resolveTxMemo`), a
  matching memo, and live provenance. Any gap returns `ok: false`. There is
  no caller-supplied boolean: a bare `true` cannot stand in for the memo
  check. The result reports `resolveTx.memoConfirmed` (memo evidence only),
  never settlement proof.
- `mode: 'replay'` accepts the declared `fixtureSigner` only, and the result is
  capped at `labelled-replay`. It never reads as live settlement.

On failure it returns `ok: false, status: 'unverifiable'` with every reason
(`SCHEMA_INVALID`, `EVIDENCE_MISSING`, `SIGNATURE_INVALID`, `SIGNER_UNTRUSTED`,
`STALE_EVIDENCE`, `CONFIDENCE_TOO_WIDE`, `CLAIM_MISMATCH`, `FIXTURE_NOT_LIVE`,
`RESOLVE_TX_UNVERIFIED`, …). A computed winner is reported only when the sole
failure is a contradictory keeper claim — never for doubtful bytes.

## Resolve transactions

`checkResolveMemo(signature, { transport, expectedMemo })` fetches
`getTransaction` (jsonParsed, finalised) and requires a successful transaction
whose SPL Memo instruction contains `oddsay:evidence:<hash>`. Memo text is read
only from instructions of the SPL Memo program — jsonParsed text or base58
`data` decoded — never from program logs. It answers "did this transaction
carry the evidence memo"; it does not verify a settlement instruction, because
no settlement program ABI is defined in this repo. Pass its result to
`verifyProofRecord` as `options.resolveTxMemo`; live mode requires
`memoMatched` and reports `resolveTx.memoConfirmed`. Memo confirmation is
not settlement proof: it does not establish the settlement program, the
authorized signer, the round account, or the settled winner.
`HttpSolanaRpc` is a minimal JSON-RPC client with a request timeout covering
the body read; pass any `RpcTransport` (including a stub) for tests.

## Receipts

```ts
import { buildReceipt, renderReceipt } from "@oddsay/decision-proof";

const receipt = buildReceipt(record, result, {
  probabilityUp: "0.70",
  modelId: "oddsay-model-2026-11-24",
  forecastAt: "2026-11-24T13:59:50Z",
  trade: { side: "UP", fillPrice: "0.55", sizeUsdc: "100" },
});
```

Forecast quality (`scoring.brierScore`, coin-flip reference `0.25`) and money
(`pnl.usdc`, `pnl.roiPct`) are separate fields. `scoring.directionCorrect` is
the forecast direction (`null` at `0.50`); `pnl.directionCorrect` is the trade's
own direction, so a right forecast with a wrong trade is reported as such. When
the proof does not verify, the receipt says so and scores neither the forecast
nor the trade. `renderReceipt` produces the text block shown by the trade UI.

## Stores

`MemoryProofStore` and `JsonFileProofStore` deep-copy on write and read, so a
caller cannot mutate a stored record. The JSON store allows one writer per file
path, in this process and across processes: a second `new JsonFileProofStore(path)`
throws until the first calls `close()`. The cross-process claim is a lockfile
(`<file>.lock`) holding the owner's pid. The owner is checked in place first:
live or unknown ownership is left untouched. Only a positively dead owner's lock
is reclaimed, and only while a single short-lived reclaimer guard is held; racing
acquirers check that guard and self-rescind rather than overlapping a reclaim.
A closed store rejects `get`/`put`/`list`. A repeated `close()` is a no-op that
cannot release a newer writer's claim, and the first close removes only a
lockfile still owned by its own pid. Only a missing file means an empty store
(any other read or parse error throws, including a malformed entry); every `put`
merges the current disk snapshot and replaces the file via a temp file + rename,
so a failed write leaves the previous file and the published cache intact.

## Layout

```
src/types.ts          record + result types
src/rule.ts           oddsay.settle.v1 constants and exact decimal math
src/schema.ts         validation, status chain, evidence/proof hashes
src/pyth/envelope.ts  Pyth Pro "solana" envelope + Lazer payload codec
src/pyth/verify.ts    ed25519 verification, publisher-set trust
src/verify.ts         verifyProofRecord (fail-closed)
src/service.ts        record lifecycle (closed -> claimed)
src/store.ts          in-memory and JSON-file stores
src/resolve-tx.ts     getTransaction + SPL memo check
src/receipt.ts        Brier / PnL / rendered receipt
src/fixtures.ts       labelled replay round builder (test key)
scripts/replay.ts     self-checking e2e replay
```
