/**
 * ODDSAY decision-proof replay: a self-checking end-to-end run over labelled
 * fixtures plus the fail-closed paths. Exits non-zero if any check fails.
 *
 * Every artifact here is signed with the committed ODDSAY fixture key and is
 * labelled 'labelled-replay'. This is NOT live oracle settlement: the Pyth Pro
 * and Hermes endpoints used at the bottom of this file require an API key that
 * this environment does not have.
 */
import { Buffer } from "node:buffer";
import { readFileSync, rmSync, statSync, unlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DecisionProofError,
  DecisionProofService,
  FIXTURE_NOTE,
  JsonFileProofStore,
  MEMO_PROGRAM_ID,
  MemoryProofStore,
  buildFeedEvidence,
  buildReceipt,
  computeProofHash,
  createReplayRound,
  decodeLazerPayload,
  decodeSolanaEnvelope,
  formatPrice,
  parseProofRecord,
  renderReceipt,
  roundIdFor,
  verifyEd25519,
  verifyProofRecord,
} from "../src/index";
import { checkResolveMemo, collectTransactionResult } from "../src/resolve-tx";
import type { ProofRecord, VerifyFail, VerifyOk } from "../src/types";

const OPEN_AT_US = 1_795_528_800_000_000n; // 2026-11-24T14:00:00Z, a 900s boundary

/** Real Pyth Pro wire vectors from pyth-network/pyth-lazer-public (test1.rs). */
const PYTH_TEST_BASIC =
  "b9011a82e5cddee2c1bd364c8c57e1c98a6a28d194afcad410ff412226c8b2ae931ff59a57147cb47c7307afc2a0a1abec4dd7e835a5b7113cf5aeac13a745c6bed6c60074313a6525edf99936aa1477e94c72bc5cc617b21745f5f03296f3154461f2141c0075d3c7931c9773f30a240600010102000000010000e1f50500000000";
const PYTH_TEST_ALIGNMENT =
  "b9011a82d100f6ce88ef26fd5a74312b4bb19e18e74162ffbfe66a7204c6f7ee9085ad6b670ec96d167cfefad437a1c79e67c75581c5cf99e64e680a1badeb3d88733d02f65210bee4fcf5b1cee1e537fabcfd95010297653b94af04d454fc473e94834f770075d3c79340d609f7652c06000303010000000400305680106309000002a023551b6309000001a62ab3056309000004f8ff02000000040021ae69754b00000002a04b8f764b0000000188b24b744b00000004f8ff060000000400377180d00500000002f2c19dd0050000000162c26ad00500000004f8ff";

let failures = 0;
function check(label: string, condition: boolean): void {
  if (condition) {
    console.log(`  ok   ${label}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${label}`);
  }
}

function section(title: string): void {
  console.log(`\n=== ${title} ===`);
}

function checkRealPythVectors(): void {
  section("Codec against real Pyth Pro publisher vectors");
  const basic = decodeSolanaEnvelope(new Uint8Array(Buffer.from(PYTH_TEST_BASIC, "hex")));
  const basicPayload = decodeLazerPayload(basic.message);
  check(
    "basic vector signature verifies",
    verifyEd25519(basic.publicKey, basic.message, basic.signature),
  );
  check("basic vector channel stamp", basicPayload.timestampUs === 1_728_479_312_975_644n);
  check("basic vector feed 2 price", basicPayload.feeds[0]?.price === 100_000_000n);

  const aligned = decodeSolanaEnvelope(new Uint8Array(Buffer.from(PYTH_TEST_ALIGNMENT, "hex")));
  const alignedPayload = decodeLazerPayload(aligned.message);
  const solFeed = alignedPayload.feeds.find((candidate) => candidate.feedId === 6);
  check(
    "alignment vector signature verifies",
    verifyEd25519(aligned.publicKey, aligned.message, aligned.signature),
  );
  check("alignment vector channel 3", alignedPayload.channelId === 3);
  check("alignment vector carries three feeds", alignedPayload.feeds.length === 3);
  check("alignment vector SOL price", solFeed?.price === 24_972_914_999n);
  check("alignment vector SOL exponent", solFeed?.exponent === -8);
  check("alignment vector SOL bid", solFeed?.bestBidPrice === 24_971_493_986n);
  check("alignment vector SOL ask", solFeed?.bestAskPrice === 24_974_836_210n);
}

async function checkResolveTxMemo(): Promise<void> {
  section("Resolve transaction memo");
  const round = createReplayRound({ openAtUs: OPEN_AT_US });
  const memo = round.service.memoFor(round.roundId);
  check("memo anchors the evidence hash", /^oddsay:evidence:[0-9a-f]{64}$/.test(memo));
  const good = await checkResolveMemo(round.record.resolution.resolveTx!.signature, {
    transport: {
      async getTransaction() {
        return { slot: 7, blockTime: 0, err: null, memoText: memo };
      },
    },
    expectedMemo: memo,
  });
  check("matching memo verifies", good.memoMatched);
  const mismatch = await checkResolveMemo(round.record.resolution.resolveTx!.signature, {
    transport: {
      async getTransaction() {
        return { slot: 7, blockTime: 0, err: null, memoText: "oddsay:evidence:" + "0".repeat(64) };
      },
    },
    expectedMemo: memo,
  });
  check("wrong memo is refused", !mismatch.memoMatched);
  const missing = await checkResolveMemo(round.record.resolution.resolveTx!.signature, {
    transport: {
      async getTransaction() {
        return null;
      },
    },
  });
  check("missing transaction is refused", !missing.memoMatched);
  const noExpected = await checkResolveMemo(round.record.resolution.resolveTx!.signature, {
    transport: {
      async getTransaction() {
        return { slot: 7, blockTime: 0, err: null, memoText: memo };
      },
    },
  });
  check("a memo match without an expected memo is refused", !noExpected.memoMatched);
  const failedTx = await checkResolveMemo(round.record.resolution.resolveTx!.signature, {
    transport: {
      async getTransaction() {
        return { slot: 7, blockTime: 0, err: { InstructionError: [0, "Custom"] }, memoText: memo };
      },
    },
    expectedMemo: memo,
  });
  check("a failed transaction is refused even with the memo", !failedTx.memoMatched);

  section("Memo evidence comes only from SPL Memo instructions");
  const spoofMemo = "oddsay:evidence:" + "1".repeat(64); // hidden inside a NON-memo program's data
  const wrongMemo = "oddsay:evidence:" + "0".repeat(64);
  const toBase58 = (text: string): string => {
    const bytes = Buffer.from(text, "utf8");
    let value = 0n;
    for (const byte of bytes) {
      value = (value << 8n) + BigInt(byte);
    }
    const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    let out = "";
    while (value > 0n) {
      out = alphabet[Number(value % 58n)] + out;
      value /= 58n;
    }
    let leadingZeros = 0;
    while (leadingZeros < bytes.length && bytes[leadingZeros] === 0) {
      leadingZeros += 1;
    }
    return "1".repeat(leadingZeros) + out;
  };
  const raw = collectTransactionResult({
    slot: 7,
    blockTime: 0,
    meta: { err: null },
    transaction: {
      message: {
        accountKeys: [MEMO_PROGRAM_ID, "TokenProgram11111111111111111111111111111111"],
        instructions: [
          // correct memo, raw base58 data resolved through programIdIndex
          { programIdIndex: 0, data: toBase58(memo) },
          // a different memo inside a spl-token instruction: spoofed, must be ignored
          { programIdIndex: 1, data: toBase58(spoofMemo) },
          // a jsonParsed memo with a different (wrong) memo: parsed text is used
          { programIdIndex: 0, parsed: wrongMemo },
        ],
      },
    },
  });
  check("memo from raw base58 instruction data is extracted", (raw.memoText ?? "").includes(memo));
  check(
    "the same text inside a non-memo program is ignored",
    !(raw.memoText ?? "").split("\n").includes(spoofMemo),
  );
  check("jsonParsed memo text is extracted", (raw.memoText ?? "").includes(wrongMemo));
  check(
    "program logs are never part of memo evidence",
    raw.memoText === [memo, wrongMemo].join("\n"),
  );

  const spoofOnly = collectTransactionResult({
    slot: 7,
    blockTime: 0,
    meta: { err: null },
    transaction: {
      message: {
        accountKeys: ["TokenProgram11111111111111111111111111111111"],
        instructions: [{ programIdIndex: 0, data: toBase58(memo) }],
      },
    },
  });
  check(
    "a transaction with only non-memo data yields no memo evidence",
    spoofOnly.memoText === null,
  );
  const spoofCheck = await checkResolveMemo(round.record.resolution.resolveTx!.signature, {
    transport: {
      async getTransaction() {
        return { slot: 7, blockTime: 0, err: null, memoText: spoofOnly.memoText };
      },
    },
    expectedMemo: memo,
  });
  check("spoofed-only transaction is refused", !spoofCheck.memoMatched);

  const metaless = collectTransactionResult({
    slot: 7,
    blockTime: 0,
    meta: null,
    transaction: { message: { instructions: [] } },
  });
  check(
    "missing transaction metadata is treated as failure, not success",
    metaless.err !== null && metaless.err !== undefined,
  );
}

function serviceRound(
  options: { openUpdateAgo?: bigint; openConfidence?: bigint } = {},
): ProofRecord {
  const openAtUs = OPEN_AT_US + 3_600_000_000_000n; // one hour later, still on the 900s grid
  const service = new DecisionProofService({ store: new MemoryProofStore() });
  service.createRound({
    openAtUs,
    provenance: {
      kind: "labelled-replay",
      note: FIXTURE_NOTE,
      retrieval: null,
      fixtureSigner: createReplayRound().fixtureSigner,
    },
  });
  const roundId = roundIdFor(openAtUs);
  service.attachEvidence(roundId, {
    open: buildFeedEvidence({
      channelTimestampUs: openAtUs,
      priceMantissa: 14_231_000_000n,
      feedUpdateTimestampUs: openAtUs - (options.openUpdateAgo ?? 300_000n),
      confidenceMantissa: options.openConfidence,
    }),
    close: buildFeedEvidence({
      channelTimestampUs: openAtUs + 900_000_000n,
      priceMantissa: 14_502_600_000n,
      feedUpdateTimestampUs: openAtUs + 900_000_000n - 300_000n,
    }),
  });
  return service.resolve(roundId, {
    keeperWinner: "UP",
    resolveTx: {
      signature: "1".repeat(64),
      network: "solana-devnet",
      proofMemo: service.memoFor(roundId),
      synthetic: true,
    },
  });
}

function checkHardening(): void {
  section("Hardening: verifier never crashes and never scores an unverifiable proof");
  const base = createReplayRound({ openAtUs: OPEN_AT_US });
  const baseMemo = base.service.memoFor(base.roundId);
  const cloneRecord = (): typeof base.record =>
    JSON.parse(JSON.stringify(base.record)) as typeof base.record;

  const huge = (10n ** 24n / 900_000_000n) * 900_000_000n;
  const extreme = cloneRecord();
  extreme.rule.openAtUs = huge.toString();
  extreme.rule.closeAtUs = (huge + 900_000_000n).toString();
  extreme.roundId = "2027-01-01T00:00:00Z";
  const extremeResult = verifyProofRecord(extreme, { mode: "replay" }) as VerifyFail;
  check(
    "an extreme open stamp fails closed instead of throwing",
    extremeResult.ok === false &&
      extremeResult.reasons.some((reason) => reason.code === "RULE_INVALID"),
  );

  const hashTamper = cloneRecord();
  hashTamper.proofHash = "f".repeat(64);
  const hashResult = verifyProofRecord(hashTamper, { mode: "replay" }) as VerifyFail;
  check(
    "a stored proof hash that no longer matches is refused",
    hashResult.reasons.some((reason) => reason.code === "EVIDENCE_TAMPERED"),
  );

  const confidenceTamper = cloneRecord();
  confidenceTamper.evidence.open!.confidence.exponent = -6;
  confidenceTamper.proofHash = computeProofHash(confidenceTamper);
  const confidenceResult = verifyProofRecord(confidenceTamper, { mode: "replay" }) as VerifyFail;
  check(
    "a tampered confidence exponent is refused",
    confidenceResult.reasons.some((reason) => reason.code === "EVIDENCE_TAMPERED"),
  );

  const feedTamper = cloneRecord();
  feedTamper.evidence.open!.feedId = 1;
  feedTamper.proofHash = computeProofHash(feedTamper);
  const feedResult = verifyProofRecord(feedTamper, { mode: "replay" }) as VerifyFail;
  check(
    "a tampered feed id is refused",
    feedResult.reasons.some((reason) => reason.code === "EVIDENCE_TAMPERED"),
  );

  const countTamper = cloneRecord();
  countTamper.evidence.open!.publisherCount = null;
  countTamper.proofHash = computeProofHash(countTamper);
  const countResult = verifyProofRecord(countTamper, { mode: "replay" }) as VerifyFail;
  check(
    "a null publisherCount cannot slip past the signed count",
    countResult.reasons.some(
      (reason) => reason.code === "EVIDENCE_TAMPERED" && reason.field.includes("publisherCount"),
    ),
  );

  const closedWithOpen = cloneRecord();
  closedWithOpen.status = "closed";
  closedWithOpen.evidence.close = null;
  closedWithOpen.resolution = {
    keeperWinner: null,
    resolveTx: null,
    claimTx: null,
    resolvedAt: null,
  };
  closedWithOpen.proofHash = computeProofHash(closedWithOpen);
  const closedOpenResult = verifyProofRecord(closedWithOpen, { mode: "replay" }) as VerifyFail;
  check(
    "a closed record rejects open-side evidence",
    closedOpenResult.reasons.some((reason) => reason.code === "STATUS_CHAIN_INVALID"),
  );

  const closedWithClose = JSON.parse(JSON.stringify(closedWithOpen)) as typeof closedWithOpen;
  closedWithClose.evidence.open = null;
  closedWithClose.evidence.close = cloneRecord().evidence.close;
  closedWithClose.proofHash = computeProofHash(closedWithClose);
  const closedCloseResult = verifyProofRecord(closedWithClose, { mode: "replay" }) as VerifyFail;
  check(
    "a closed record rejects close-side evidence",
    closedCloseResult.reasons.some((reason) => reason.code === "STATUS_CHAIN_INVALID"),
  );

  const liveShaped = cloneRecord();
  liveShaped.provenance = {
    kind: "live",
    note: "test-only live-shaped record signed with the fixture test key",
    retrieval: {
      endpoint: "https://pyth-pro.invalid/v1/updates",
      authenticated: true,
      httpStatus: 200,
      fetchedAt: "2026-11-24T14:15:00.000Z",
    },
    fixtureSigner: null,
  };
  liveShaped.resolution.resolveTx = {
    signature: "1".repeat(64),
    network: "solana-devnet",
    proofMemo: baseMemo,
    synthetic: false,
  };
  liveShaped.proofHash = computeProofHash(liveShaped);
  const liveOk = verifyProofRecord(liveShaped, {
    mode: "live",
    trustedPublisherKeys: [base.fixtureSigner],
    resolveTxMemo: { memoMatched: true, slot: 7, signature: "1".repeat(64), memo: baseMemo },
  });
  check(
    "a live-shaped record verifies with a trusted key and an anchored memo",
    liveOk.ok === true && liveOk.status === "verified-live",
  );

  const untrusted = verifyProofRecord(liveShaped, {
    mode: "live",
    trustedPublisherKeys: [],
    resolveTxMemo: { memoMatched: true, slot: 7, signature: "1".repeat(64), memo: baseMemo },
  }) as VerifyFail;
  check(
    "the same record is refused without the publisher key",
    untrusted.reasons.some((reason) => reason.code === "SIGNER_UNTRUSTED"),
  );

  const wrongSig = verifyProofRecord(liveShaped, {
    mode: "live",
    trustedPublisherKeys: [base.fixtureSigner],
    resolveTxMemo: { memoMatched: true, slot: 7, signature: "2".repeat(64), memo: baseMemo },
  }) as VerifyFail;
  check(
    "a memo result for a different transaction cannot vouch for this record",
    wrongSig.reasons.some((reason) => reason.code === "RESOLVE_TX_UNVERIFIED"),
  );
  const wrongMemo = verifyProofRecord(liveShaped, {
    mode: "live",
    trustedPublisherKeys: [base.fixtureSigner],
    resolveTxMemo: {
      memoMatched: true,
      slot: 7,
      signature: "1".repeat(64),
      memo: "oddsay:evidence:deadbeef",
    },
  }) as VerifyFail;
  check(
    "a memo result for a different round cannot vouch for this record",
    wrongMemo.reasons.some((reason) => reason.code === "RESOLVE_TX_UNVERIFIED"),
  );

  const noEvidence = verifyProofRecord(liveShaped, {
    mode: "live",
    trustedPublisherKeys: [base.fixtureSigner],
    resolveTxMemo: { memoMatched: false, reason: "no rpc transport configured" },
  }) as VerifyFail;
  check(
    "a live record is refused when the resolve memo was not confirmed on devnet",
    noEvidence.reasons.some((reason) => reason.code === "RESOLVE_TX_UNVERIFIED"),
  );

  const noMemo = JSON.parse(JSON.stringify(liveShaped)) as typeof liveShaped;
  noMemo.resolution.resolveTx!.proofMemo = null;
  noMemo.proofHash = computeProofHash(noMemo);
  const noMemoResult = verifyProofRecord(noMemo, {
    mode: "live",
    trustedPublisherKeys: [base.fixtureSigner],
    resolveTxMemo: { memoMatched: true, slot: 7, signature: "1".repeat(64), memo: baseMemo },
  }) as VerifyFail;
  check(
    "a live resolve without an evidence memo is refused",
    noMemoResult.reasons.some((reason) => reason.code === "RESOLVE_TX_UNVERIFIED"),
  );

  const failedReceipt = buildReceipt(base.record, extremeResult, {
    probabilityUp: "0.70",
    modelId: "oddsay-model-2026-11-24",
    forecastAt: "2026-11-24T13:59:50Z",
    trade: { side: "UP", fillPrice: "0.55", sizeUsdc: "100" },
  });
  check(
    "an unverifiable proof yields no score, no PnL and no winner",
    failedReceipt.scoring === null &&
      failedReceipt.pnl === null &&
      failedReceipt.outcome.winner === null,
  );

  const stale = serviceRound({ openUpdateAgo: 5_000_000n });
  const staleResult = verifyProofRecord(stale, { mode: "replay" }) as VerifyFail;
  check(
    "a feed update older than 2s is refused",
    staleResult.reasons.some((reason) => reason.code === "STALE_EVIDENCE"),
  );

  // 50.9 bps: the old floor-based gate reported 50 and passed it.
  const wide = serviceRound({ openConfidence: 72_435_790n });
  const wideResult = verifyProofRecord(wide, { mode: "replay" }) as VerifyFail;
  check(
    "confidence of 50.9 bps is refused (exact, not floored)",
    wideResult.reasons.some((reason) => reason.code === "CONFIDENCE_TOO_WIDE"),
  );

  const offBoundary = cloneRecord();
  offBoundary.rule.openAtUs = (OPEN_AT_US + 1n).toString();
  offBoundary.rule.closeAtUs = (OPEN_AT_US + 900_000_001n).toString();
  offBoundary.proofHash = computeProofHash(offBoundary);
  const offBoundaryResult = verifyProofRecord(offBoundary, { mode: "replay" }) as VerifyFail;
  check(
    "a stamp that is not on the 900s grid is refused",
    offBoundaryResult.reasons.some((reason) => reason.code === "RULE_INVALID"),
  );

  const early = serviceRound({});
  let earlyRefused = false;
  try {
    const service = new DecisionProofService({ store: new MemoryProofStore() });
    const created = service.createRound({
      openAtUs: OPEN_AT_US + 7_200_000_000_000n,
      provenance: {
        kind: "labelled-replay",
        note: FIXTURE_NOTE,
        retrieval: null,
        fixtureSigner: createReplayRound().fixtureSigner,
      },
    });
    service.attachEvidence(created.roundId, {
      open: buildFeedEvidence({
        channelTimestampUs: OPEN_AT_US + 7_200_000_000_000n,
        priceMantissa: 14_231_000_000n,
      }),
      close: buildFeedEvidence({
        channelTimestampUs: OPEN_AT_US + 7_200_900_000_000n,
        priceMantissa: 14_502_600_000n,
      }),
    });
    service.attachEvidence(created.roundId, {
      open: buildFeedEvidence({
        channelTimestampUs: OPEN_AT_US + 7_200_000_000_000n,
        priceMantissa: 14_231_000_000n,
      }),
      close: buildFeedEvidence({
        channelTimestampUs: OPEN_AT_US + 7_200_900_000_000n,
        priceMantissa: 14_502_600_000n,
      }),
    });
  } catch {
    earlyRefused = true;
  }
  check("evidence attached a second time is refused", earlyRefused);
  check("an early record still verifies", verifyProofRecord(early, { mode: "replay" }).ok === true);

  let zeroSizeRefused = false;
  try {
    buildReceipt(base.record, verifyProofRecord(base.record, { mode: "replay" }) as VerifyOk, {
      probabilityUp: "0.70",
      modelId: "oddsay-model-2026-11-24",
      forecastAt: "2026-11-24T13:59:50Z",
      trade: { side: "UP", fillPrice: "0.55", sizeUsdc: "0" },
    });
  } catch {
    zeroSizeRefused = true;
  }
  check("a zero-size trade is refused instead of dividing by zero", zeroSizeRefused);

  const other = createReplayRound({
    openAtUs: OPEN_AT_US + 86_400_000_000n,
    closePriceMantissa: 14_000_000_000n,
  });
  const otherVerify = verifyProofRecord(other.record, { mode: "replay" }) as VerifyOk;
  let mismatchRefused = false;
  try {
    buildReceipt(base.record, otherVerify, {
      probabilityUp: "0.70",
      modelId: "oddsay-model-2026-11-24",
      forecastAt: "2026-11-24T13:59:50Z",
      trade: { side: "UP", fillPrice: "0.55", sizeUsdc: "100" },
    });
  } catch {
    mismatchRefused = true;
  }
  check("a verification result from another record is refused", mismatchRefused);

  const storeFile = join(tmpdir(), `oddsay-proof-store-${process.pid}.json`);
  const storeA = new JsonFileProofStore(storeFile);
  check("the store holds a lockfile while open", existsSync(`${storeFile}.lock`));
  storeA.put(base.record);
  let secondWriterRefused = false;
  try {
    new JsonFileProofStore(storeFile);
  } catch {
    secondWriterRefused = true;
  }
  check("a second writer for the same store file is refused", secondWriterRefused);
  storeA.close();
  let closedGetThrows = false;
  try {
    storeA.get(base.roundId);
  } catch {
    closedGetThrows = true;
  }
  check("a closed store rejects get()", closedGetThrows);
  let closedPutThrows = false;
  try {
    storeA.put(base.record);
  } catch {
    closedPutThrows = true;
  }
  check("a closed store rejects put()", closedPutThrows);
  let closedListThrows = false;
  try {
    storeA.list();
  } catch {
    closedListThrows = true;
  }
  check("a closed store rejects list()", closedListThrows);
  const reopened = new JsonFileProofStore(storeFile);
  check(
    "a reopened store sees the accepted round",
    reopened.list().length === 1 && reopened.get(base.roundId) !== null,
  );
  let repeatCloseOk = true;
  try {
    storeA.close();
  } catch {
    repeatCloseOk = false;
  }
  check("a repeated close() is a no-op", repeatCloseOk);
  let thirdWriterRefused = false;
  try {
    new JsonFileProofStore(storeFile);
  } catch {
    thirdWriterRefused = true;
  }
  check("a repeated close() cannot release the new writer's claim", thirdWriterRefused);
  reopened.close();
  check("the lockfile is removed after close", !existsSync(`${storeFile}.lock`));
  // An empty lockfile has unknown ownership: it must be treated as held,
  // never deleted as stale.
  const unknownFile = join(tmpdir(), `oddsay-proof-store-unknown-${process.pid}.json`);
  writeFileSync(`${unknownFile}.lock`, "", { flag: "wx" });
  let unknownRefused = false;
  try {
    new JsonFileProofStore(unknownFile);
  } catch {
    unknownRefused = true;
  }
  check(
    "a lockfile with unknown ownership is refused, never deleted as stale",
    unknownRefused && existsSync(`${unknownFile}.lock`),
  );
  rmSync(`${unknownFile}.lock`, { force: true });
  // A lock owned by this live process must not be moved even for inspection:
  // renaming it before the owner check would briefly make the path vacant.
  const liveFile = join(tmpdir(), `oddsay-proof-store-live-${process.pid}.json`);
  writeFileSync(`${liveFile}.lock`, `${process.pid}\n`, { flag: "wx" });
  const liveLockInode = statSync(`${liveFile}.lock`).ino;
  let liveRefused = false;
  try {
    new JsonFileProofStore(liveFile);
  } catch {
    liveRefused = true;
  }
  check(
    "a live owner's lock stays in place when acquisition is refused",
    liveRefused &&
      existsSync(`${liveFile}.lock`) &&
      statSync(`${liveFile}.lock`).ino === liveLockInode &&
      readFileSync(`${liveFile}.lock`, "utf8") === `${process.pid}\n`,
  );
  rmSync(`${liveFile}.lock`, { force: true });
  // If the lock path was replaced while a store was open, close() must not
  // delete the replacement owner's claim.
  const replacedFile = join(tmpdir(), `oddsay-proof-store-replaced-${process.pid}.json`);
  const replacedStore = new JsonFileProofStore(replacedFile);
  writeFileSync(`${replacedFile}.lock`, "99999999\n");
  replacedStore.close();
  check(
    "close() leaves a replacement owner's lockfile in place",
    existsSync(`${replacedFile}.lock`) &&
      readFileSync(`${replacedFile}.lock`, "utf8") === "99999999\n",
  );
  rmSync(`${replacedFile}.lock`, { force: true });
  rmSync(replacedFile, { force: true });
  // An active reclaim guard blocks acquisition fail-closed, even when the
  // lock owner looks dead; only the single guard holder may confirm/reclaim it.
  const guardedFile = join(tmpdir(), `oddsay-proof-store-guarded-${process.pid}.json`);
  writeFileSync(`${guardedFile}.lock`, "99999999\n", { flag: "wx" });
  writeFileSync(`${guardedFile}.lock.reclaim`, "99999999\n", { flag: "wx" });
  let guardedRefused = false;
  try {
    new JsonFileProofStore(guardedFile);
  } catch {
    guardedRefused = true;
  }
  check(
    "an active reclaim guard blocks acquisition without touching either file",
    guardedRefused &&
      readFileSync(`${guardedFile}.lock`, "utf8") === "99999999\n" &&
      readFileSync(`${guardedFile}.lock.reclaim`, "utf8") === "99999999\n",
  );
  rmSync(`${guardedFile}.lock`, { force: true });
  rmSync(`${guardedFile}.lock.reclaim`, { force: true });
  // A lock whose owner pid is dead is stale and is reclaimed.
  const staleFile = join(tmpdir(), `oddsay-proof-store-stale-${process.pid}.json`);
  writeFileSync(`${staleFile}.lock`, "99999999\n", { flag: "wx" });
  const staleStore = new JsonFileProofStore(staleFile);
  staleStore.put(base.record);
  check(
    "a stale lock (dead owner pid) is reclaimed and its guard released",
    staleStore.get(base.record.roundId) !== null && !existsSync(`${staleFile}.lock.reclaim`),
  );
  staleStore.close();
  writeFileSync(storeFile, "{not json");
  let corruptRefused = false;
  const corruptStore = new JsonFileProofStore(storeFile);
  try {
    corruptStore.get(base.roundId);
  } catch {
    corruptRefused = true;
  } finally {
    corruptStore.close();
  }
  check("a corrupt store file throws instead of reading as empty", corruptRefused);
  writeFileSync(storeFile, "[{}]");
  let malformedRefused = false;
  const malformedStore = new JsonFileProofStore(storeFile);
  try {
    malformedStore.get(base.roundId);
  } catch {
    malformedRefused = true;
  } finally {
    malformedStore.close();
  }
  check("a malformed entry throws instead of loading as empty", malformedRefused);
  unlinkSync(storeFile);
}

function checkLifecycle(): void {
  section("Lifecycle: closed -> evidence_verified -> authority_resolved -> claimed");
  const service = new DecisionProofService({ store: new MemoryProofStore() });
  const created = service.createRound({
    openAtUs: OPEN_AT_US,
    provenance: {
      kind: "labelled-replay",
      note: FIXTURE_NOTE,
      retrieval: null,
      fixtureSigner: createReplayRound().fixtureSigner,
    },
  });
  const roundId = created.roundId;
  const withEvidence = service.attachEvidence(roundId, {
    open: buildFeedEvidence({ channelTimestampUs: OPEN_AT_US, priceMantissa: 14_231_000_000n }),
    close: buildFeedEvidence({
      channelTimestampUs: OPEN_AT_US + 900_000_000n,
      priceMantissa: 14_502_600_000n,
    }),
  });
  const resolved = service.resolve(roundId, {
    keeperWinner: "UP",
    resolveTx: {
      signature: "1".repeat(64),
      network: "solana-devnet",
      proofMemo: service.memoFor(roundId),
      synthetic: true,
    },
  });
  const claimed = service.claim(roundId, "2".repeat(64));
  check(
    "status chain advances in order",
    created.status === "closed" &&
      withEvidence.status === "evidence_verified" &&
      resolved.status === "authority_resolved" &&
      claimed.status === "claimed",
  );
  let duplicate = false;
  try {
    service.createRound({
      openAtUs: OPEN_AT_US,
      provenance: {
        kind: "labelled-replay",
        note: FIXTURE_NOTE,
        retrieval: null,
        fixtureSigner: createReplayRound().fixtureSigner,
      },
    });
  } catch {
    duplicate = true;
  }
  check("a duplicate round is refused", duplicate);

  const earlyService = new DecisionProofService({ store: new MemoryProofStore() });
  const earlyOpenAtUs = OPEN_AT_US + 1_800_000_000_000n;
  const earlyCreated = earlyService.createRound({
    openAtUs: earlyOpenAtUs,
    provenance: {
      kind: "labelled-replay",
      note: FIXTURE_NOTE,
      retrieval: null,
      fixtureSigner: createReplayRound().fixtureSigner,
    },
  });
  let earlyResolveRefused = false;
  try {
    earlyService.resolve(earlyCreated.roundId, {
      keeperWinner: "UP",
      resolveTx: {
        signature: "3".repeat(64),
        network: "solana-devnet",
        proofMemo: `oddsay:evidence:${"0".repeat(64)}`,
        synthetic: true,
      },
    });
  } catch (error) {
    earlyResolveRefused =
      error instanceof DecisionProofError && error.code === "STATUS_CHAIN_INVALID";
  }
  check("resolving before evidence is refused", earlyResolveRefused);

  earlyService.attachEvidence(earlyCreated.roundId, {
    open: buildFeedEvidence({ channelTimestampUs: earlyOpenAtUs, priceMantissa: 14_231_000_000n }),
    close: buildFeedEvidence({
      channelTimestampUs: earlyOpenAtUs + 900_000_000n,
      priceMantissa: 14_502_600_000n,
    }),
  });
  let earlyClaimRefused = false;
  try {
    earlyService.claim(earlyCreated.roundId, "4".repeat(64));
  } catch (error) {
    earlyClaimRefused =
      error instanceof DecisionProofError && error.code === "STATUS_CHAIN_INVALID";
  }
  check("claiming before resolution is refused", earlyClaimRefused);
}

function checkMultiAssetRounds(): void {
  section("Multi-asset rounds share one close window without overwriting each other");
  const signerHex = createReplayRound().fixtureSigner;
  const provenance = {
    kind: "labelled-replay" as const,
    note: FIXTURE_NOTE,
    retrieval: null,
    fixtureSigner: signerHex,
  };
  const service = new DecisionProofService({ store: new MemoryProofStore() });
  const sol = service.createRound({ openAtUs: OPEN_AT_US, provenance, pair: "SOL/USD" });
  const btc = service.createRound({ openAtUs: OPEN_AT_US, provenance, pair: "BTC/USD" });
  check(
    "SOL keeps the legacy timestamp id and BTC is pair-qualified",
    sol.roundId === roundIdFor(OPEN_AT_US) && btc.roundId.startsWith("BTC/USD:"),
  );
  check("the same timestamp produces distinct proof identities", sol.roundId !== btc.roundId);

  service.attachEvidence(sol.roundId, {
    open: buildFeedEvidence({
      channelTimestampUs: OPEN_AT_US,
      priceMantissa: 14_231_000_000n,
    }),
    close: buildFeedEvidence({
      channelTimestampUs: OPEN_AT_US + 900_000_000n,
      priceMantissa: 14_502_600_000n,
    }),
  });
  service.attachEvidence(btc.roundId, {
    open: buildFeedEvidence({
      channelTimestampUs: OPEN_AT_US,
      priceMantissa: 5_142_570_000_000n,
      feedId: 1,
    }),
    close: buildFeedEvidence({
      channelTimestampUs: OPEN_AT_US + 900_000_000n,
      priceMantissa: 5_150_000_000_000n,
      feedId: 1,
    }),
  });
  const solResolved = service.resolve(sol.roundId, {
    keeperWinner: "UP",
    resolveTx: {
      signature: "5".repeat(64),
      network: "solana-devnet",
      proofMemo: service.memoFor(sol.roundId),
      synthetic: true,
    },
  });
  const btcResolved = service.resolve(btc.roundId, {
    keeperWinner: "UP",
    resolveTx: {
      signature: "6".repeat(64),
      network: "solana-devnet",
      proofMemo: service.memoFor(btc.roundId),
      synthetic: true,
    },
  });
  check(
    "simultaneous SOL and BTC proofs both remain retrievable",
    service.list().length === 2 &&
      service.get(sol.roundId)?.proofHash === solResolved.proofHash &&
      service.get(btc.roundId)?.proofHash === btcResolved.proofHash,
  );
  check(
    "both simultaneous pair proofs verify independently",
    verifyProofRecord(solResolved, { mode: "replay" }).ok &&
      verifyProofRecord(btcResolved, { mode: "replay" }).ok,
  );

  const mismatched = JSON.parse(JSON.stringify(btcResolved)) as typeof btcResolved;
  mismatched.roundId = sol.roundId;
  mismatched.proofHash = computeProofHash(mismatched);
  const mismatchResult = verifyProofRecord(mismatched, { mode: "replay" }) as VerifyFail;
  check(
    "a BTC proof cannot reuse the SOL round identity",
    mismatchResult.ok === false &&
      mismatchResult.reasons.some(
        (reason) => reason.code === "RULE_INVALID" && reason.field === "roundId",
      ),
  );

  const wrongSolFeed = JSON.parse(JSON.stringify(solResolved)) as typeof solResolved;
  wrongSolFeed.rule.feedId = 5; // Pyth Pro feed 5 is NEIRO/USD, not SOL/USD.
  wrongSolFeed.proofHash = computeProofHash(wrongSolFeed);
  const wrongSolFeedResult = verifyProofRecord(wrongSolFeed, { mode: "replay" }) as VerifyFail;
  check(
    "legacy feed 5 is not accepted as SOL/USD evidence",
    wrongSolFeedResult.ok === false &&
      wrongSolFeedResult.reasons.some(
        (reason) => reason.code === "RULE_INVALID" && reason.field === "rule.feedId",
      ),
  );

  const file = join(
    tmpdir(),
    `oddsay-proof-multi-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`,
  );
  const jsonStore = new JsonFileProofStore(file);
  try {
    jsonStore.put(solResolved);
    jsonStore.put(btcResolved);
    check(
      "the JSON proof store retains both simultaneous pair records",
      jsonStore.list().length === 2 &&
        jsonStore.get(sol.roundId)?.proofHash === solResolved.proofHash &&
        jsonStore.get(btc.roundId)?.proofHash === btcResolved.proofHash,
    );
  } finally {
    jsonStore.close();
    if (existsSync(file)) {
      unlinkSync(file);
    }
  }
}

async function main(): Promise<void> {
  checkRealPythVectors();

  section("Round 1 — clear UP win, winning model forecast");
  const up = createReplayRound({
    openAtUs: OPEN_AT_US,
    openPriceMantissa: 14_231_000_000n, // $142.31
    closePriceMantissa: 14_502_600_000n, // $145.026 -> UP
  });
  const upVerify = verifyProofRecord(up.record, { mode: "replay" }) as VerifyOk;
  const upReceipt = buildReceipt(up.record, upVerify, {
    probabilityUp: "0.70",
    modelId: "oddsay-model-2026-11-24",
    forecastAt: "2026-11-24T13:59:50Z",
    trade: { side: "UP", fillPrice: "0.55", sizeUsdc: "100" },
  });
  console.log(renderReceipt(upReceipt));
  check(
    "round 1 verifies as labelled replay",
    upVerify.ok && upVerify.status === "labelled-replay",
  );
  check("round 1 winner UP", upVerify.winner === "UP");
  check("round 1 Brier 0.090000000000", upReceipt.scoring?.brierScore === "0.090000000000");
  check("round 1 P&L 81.818181", upReceipt.pnl?.usdc === "81.818181");
  check(
    "round 1 forecast and trade directions scored separately and both correct",
    upReceipt.scoring?.directionCorrect === true && upReceipt.pnl?.directionCorrect === true,
  );

  section("Coin-flip forecast — no direction to score");
  const coinFlipReceipt = buildReceipt(up.record, upVerify, {
    probabilityUp: "0.50",
    modelId: "oddsay-model-2026-11-24",
    forecastAt: "2026-11-24T13:59:50Z",
    trade: { side: "UP", fillPrice: "0.55", sizeUsdc: "100" },
  });
  check(
    "a 0.50 forecast scores with no forecast direction",
    coinFlipReceipt.scoring?.directionCorrect === null &&
      coinFlipReceipt.scoring.brierScore === "0.250000000000",
  );
  check(
    "the coin-flip trade direction is still scored on its own",
    coinFlipReceipt.pnl?.directionCorrect === true && coinFlipReceipt.pnl.usdc === "81.818181",
  );
  check(
    "record re-parses from JSON",
    parseProofRecord(JSON.parse(JSON.stringify(up.record))).proofHash === up.record.proofHash,
  );

  section("Round 2 — narrow DOWN loss, rule-bot forecast");
  const down = createReplayRound({
    openAtUs: OPEN_AT_US + 900_000_000n,
    openPriceMantissa: 14_502_600_000n,
    closePriceMantissa: 14_499_900_000n, // $144.999 -> DOWN by 0.0027
  });
  const downVerify = verifyProofRecord(down.record, { mode: "replay" }) as VerifyOk;
  const downReceipt = buildReceipt(down.record, downVerify, {
    probabilityUp: "0.65",
    modelId: "rule-bot-ema9",
    forecastAt: "2026-11-24T14:14:50Z",
    trade: { side: "UP", fillPrice: "0.60", sizeUsdc: "50" },
  });
  console.log(renderReceipt(downReceipt));
  check("round 2 winner DOWN", downVerify.winner === "DOWN");
  check("round 2 forecast scored wrong", downReceipt.scoring?.directionCorrect === false);
  check("round 2 Brier 0.422500000000", downReceipt.scoring?.brierScore === "0.422500000000");
  check("round 2 P&L -50", downReceipt.pnl?.usdc === "-50.000000");
  check(
    "round 2 trade direction is scored independently of the forecast",
    downReceipt.pnl?.directionCorrect === false,
  );
  const downHedge = buildReceipt(down.record, downVerify, {
    probabilityUp: "0.65",
    modelId: "rule-bot-ema9",
    forecastAt: "2026-11-24T14:14:50Z",
    trade: { side: "DOWN", fillPrice: "0.60", sizeUsdc: "50" },
  });
  check(
    "forecast wrong but trade right: the two directions diverge",
    downHedge.scoring?.directionCorrect === false &&
      downHedge.pnl?.directionCorrect === true &&
      downHedge.pnl.usdc === "33.333333",
  );

  section("Round 3 — exact tie resolves UP (documented tie-break)");
  const tie = createReplayRound({
    openAtUs: OPEN_AT_US + 1_800_000_000n,
    openPriceMantissa: 142_310_000_00n,
    closePriceMantissa: 142_310_000_00n,
  });
  const tieVerify = verifyProofRecord(tie.record, { mode: "replay" }) as VerifyOk;
  console.log(
    `recomputed winner: ${tieVerify.winner} (open ${formatPrice(tieVerify.open.price)} == close ${formatPrice(tieVerify.close.price)})`,
  );
  check("tie resolves UP", tieVerify.winner === "UP");

  section("Fail-closed: the same fixture refused in live mode");
  const liveAttempt = verifyProofRecord(up.record, { mode: "live" }) as VerifyFail;
  console.log(`ok=${liveAttempt.ok} status=${liveAttempt.status}`);
  for (const reason of liveAttempt.reasons) {
    console.log(`  ${reason.code} @ ${reason.field}: ${reason.detail}`);
  }
  check("live mode refuses the fixture", liveAttempt.ok === false);
  check(
    "refusal names FIXTURE_NOT_LIVE",
    liveAttempt.reasons.some((r) => r.code === "FIXTURE_NOT_LIVE"),
  );
  check("live mode still reports a proof hash", liveAttempt.proofHash !== null);

  section("Fail-closed: one flipped payload byte is rejected");
  const tampered = JSON.parse(JSON.stringify(up.record)) as typeof up.record;
  const bytes = Buffer.from(tampered.evidence.close!.payloadHex, "hex");
  bytes[bytes.length - 1] ^= 0x01;
  tampered.evidence.close!.payloadHex = bytes.toString("hex");
  const tamperedResult = verifyProofRecord(tampered, { mode: "replay" }) as VerifyFail;
  console.log(`ok=${tamperedResult.ok}`);
  for (const reason of tamperedResult.reasons) {
    console.log(`  ${reason.code} @ ${reason.field}: ${reason.detail}`);
  }
  check("tampering is detected", tamperedResult.ok === false);
  check(
    "tampering breaks the signature",
    tamperedResult.reasons.some((r) => r.code === "SIGNATURE_INVALID"),
  );

  section("Fail-closed: keeper claim that contradicts the payloads");
  const lying = JSON.parse(JSON.stringify(up.record)) as typeof up.record;
  lying.resolution.keeperWinner = "DOWN";
  lying.proofHash = computeProofHash(lying);
  const lieResult = verifyProofRecord(lying, { mode: "replay" }) as VerifyFail;
  check(
    "wrong keeper winner is refused",
    lieResult.ok === false && lieResult.reasons.some((r) => r.code === "CLAIM_MISMATCH"),
  );
  check("recomputed winner still reported", lieResult.recomputedWinner === "UP");

  await checkResolveTxMemo();
  checkHardening();
  checkLifecycle();
  checkMultiAssetRounds();

  section("Live oracle gate (Pyth Pro / Hermes signed prices)");
  console.log("attempting https://hermes.pyth.network/v2/updates/price/latest ...");
  try {
    const response = await fetch(
      "https://hermes.pyth.network/v2/updates/price/latest?ids%5B%5D=0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
      { signal: AbortSignal.timeout(15_000) },
    );
    // A reachable endpoint is not a passed gate: the gate needs one signed
    // snapshot verified end to end, which this script does not perform.
    console.log(
      `endpoint answered HTTP ${response.status}; gate still FAILED: no signed snapshot verified`,
    );
    check(
      "gate is recorded honestly (no verified live snapshot, fixtures stay labelled-replay)",
      true,
    );
  } catch (error) {
    console.log(`network error: ${error instanceof Error ? error.message : String(error)}`);
    console.log("-> live settlement is NOT available, fixtures stay labelled-replay");
    check("gate outcome is recorded honestly (live unavailable)", true);
  }

  console.log(`\nprovenance: ${FIXTURE_NOTE}`);
  if (failures > 0) {
    console.log(`\n${failures} check(s) FAILED`);
    process.exitCode = 1;
  } else {
    console.log("\nall replay checks passed (labelled fixtures, not live settlement)");
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
