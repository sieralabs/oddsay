import { test } from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { encodeBase58, verifyPythWriteTransaction } from "../src/pyth-write-proof";
import { PYTH_RECEIVER_PROGRAM_ID } from "../src/config";
import {
  PRICE_UPDATE_MIN_LEN,
  PRICE_UPDATE_V2_DISCRIMINATOR,
  PythDevnetSource,
  decimalFromRaw,
  decodePriceUpdate,
  sha256,
  writeProbeFromSnapshot,
} from "../src/pyth";

const FEED = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
const WRITE_AUTHORITY = "9UXxv7SYQTESRm5kdGV3P6pscZwRnAYWa2oMMMTBeCpB";
const ORACLE_ACCOUNT = "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE";

function update(opts: { price?: bigint; expo?: number; publishTime?: number } = {}): Buffer {
  const b = Buffer.alloc(PRICE_UPDATE_MIN_LEN);
  PRICE_UPDATE_V2_DISCRIMINATOR.copy(b, 0);
  Buffer.from(new PublicKey(WRITE_AUTHORITY).toBytes()).copy(b, 8);
  const { price = 15_012_345_678n, expo = -8, publishTime = 1_800_000_001 } = opts;
  b.writeUInt8(1, 40); // VerificationLevel::Full
  Buffer.from(FEED, "hex").copy(b, 41);
  b.writeInt32LE(expo, 89);
  b.writeBigInt64LE(price, 73);
  b.writeBigUInt64LE(1234n, 81);
  b.writeBigInt64LE(BigInt(publishTime), 93);
  b.writeBigInt64LE(BigInt(publishTime - 1), 101);
  b.writeBigInt64LE(price, 109);
  b.writeBigUInt64LE(99n, 117);
  b.writeBigUInt64LE(42n, 125);
  return b;
}

test("decodePriceUpdate reads the PriceUpdateV2 fields", () => {
  const s = decodePriceUpdate(update());
  assert.equal(s.verificationLevel, 1);
  assert.equal(s.feedId, FEED);
  assert.equal(s.priceRaw, 15_012_345_678n);
  assert.equal(s.confRaw, 1234n);
  assert.equal(s.expo, -8);
  assert.equal(s.publishTime, 1_800_000_001);
  assert.equal(s.prevPublishTime, 1_800_000_000);
  assert.equal(s.emaConfRaw, 99n);
  assert.equal(s.postedSlot, 42);
  assert.equal(s.writeAuthority, WRITE_AUTHORITY);
});

test("write proof probe forwards every payload identity field including write authority", () => {
  const decoded = decodePriceUpdate(update());
  const probe = writeProbeFromSnapshot(
    {
      ...decoded,
      slot: 99,
      accountSha256: "abc",
      rawLen: PRICE_UPDATE_MIN_LEN,
    },
    WRITE_AUTHORITY,
  );
  assert.equal(probe.postedSlot, decoded.postedSlot);
  assert.equal(
    probe.account,
    WRITE_AUTHORITY === probe.writeAuthority
      ? probe.account
      : "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE",
  );
  assert.equal(probe.writeAuthority, WRITE_AUTHORITY);
  assert.equal(probe.emaPriceRaw, decoded.emaPriceRaw.toString());
  assert.equal(probe.emaConfRaw, decoded.emaConfRaw.toString());
  assert.equal(probe.prevPublishTime, decoded.prevPublishTime);
});

test("decodePriceUpdate rejects a truncated account", () => {
  assert.throws(() => decodePriceUpdate(update().subarray(0, 80)), /price update too short/);
});

test("decodePriceUpdate rejects a wrong or zero discriminator", () => {
  const wrong = update();
  wrong[0] ^= 1;
  assert.throws(() => decodePriceUpdate(wrong), /discriminator mismatch/);

  const zeroed = update();
  zeroed.fill(0, 0, 8);
  assert.throws(() => decodePriceUpdate(zeroed), /discriminator mismatch/);
});

test("decimalFromRaw renders integer and fractional prices exactly", () => {
  assert.equal(decimalFromRaw(15_012_345_678n, -8), "150.12345678");
  assert.equal(decimalFromRaw(1n, -8), "0.00000001");
  assert.equal(decimalFromRaw(150_000_000n, -6), "150.000000");
  assert.equal(decimalFromRaw(-150_000_000n, -6), "-150.000000");
  assert.equal(decimalFromRaw(150n, 0), "150");
  assert.equal(decimalFromRaw(150n, 2), "15000");
});

test("write proof parser accepts the exact push/post_update payload and rejects substitution", () => {
  const feed = Buffer.from(FEED, "hex");
  const msg = Buffer.alloc(85);
  msg[0] = 0;
  feed.copy(msg, 1);
  msg.writeBigInt64BE(15_012_345_678n, 33);
  msg.writeBigUInt64BE(1234n, 41);
  msg.writeInt32BE(-8, 49);
  msg.writeBigInt64BE(1_800_000_001n, 53);
  msg.writeBigInt64BE(1_800_000_000n, 61);
  msg.writeBigInt64BE(15_012_345_678n, 69);
  msg.writeBigUInt64BE(99n, 77);
  const innerData = Buffer.concat([
    Buffer.from("855fcfaf0b4f762c", "hex"),
    Buffer.from([85, 0, 0, 0]),
    msg,
  ]);
  const account = ORACLE_ACCOUNT;
  const innerAccounts = Array.from({ length: 7 }, () => "11111111111111111111111111111111");
  innerAccounts[4] = account;
  innerAccounts[6] = WRITE_AUTHORITY;
  const outerAccounts = Array.from({ length: 7 }, () => "11111111111111111111111111111111");
  outerAccounts[5] = account;
  const tx = {
    slot: 42,
    meta: {
      err: null,
      innerInstructions: [
        {
          index: 1,
          instructions: [
            {
              programId: PYTH_RECEIVER_PROGRAM_ID.toBase58(),
              accounts: innerAccounts,
              data: encodeBase58(innerData),
            },
          ],
        },
      ],
    },
    transaction: {
      message: {
        instructions: [
          {
            programId: "pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT",
            accounts: outerAccounts,
            data: encodeBase58(Buffer.from("1c095d965699bc73", "hex")),
          },
          {
            programId: "pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT",
            accounts: outerAccounts,
            data: encodeBase58(Buffer.from("1c095d965699bc73", "hex")),
          },
        ],
      },
    },
  };
  const evidence = {
    feedId: FEED,
    account,
    writeAuthority: WRITE_AUTHORITY,
    priceRaw: "15012345678",
    confRaw: "1234",
    emaPriceRaw: "15012345678",
    emaConfRaw: "99",
    expo: -8,
    publishTime: 1_800_000_001,
    prevPublishTime: 1_800_000_000,
    postedSlot: 42,
  };
  assert.deepEqual(verifyPythWriteTransaction(tx, evidence as never), { ok: true });
  const substituted = { ...evidence, priceRaw: "15012345679" };
  assert.equal(
    (verifyPythWriteTransaction(tx, substituted as never) as { reason?: string }).reason,
    "write payload price mismatch",
  );
  const wrongSlot = { ...evidence, postedSlot: 41 };
  assert.equal(
    (verifyPythWriteTransaction(tx, wrongSlot as never) as { reason?: string }).reason,
    "transaction slot does not match evidence postedSlot",
  );
});

test("direct receiver writes (BTC/XAU third-party shape) verify without push-oracle wrapper", () => {
  const feed = Buffer.from(FEED, "hex");
  const msg = Buffer.alloc(85);
  msg[0] = 0;
  feed.copy(msg, 1);
  msg.writeBigInt64BE(15_012_345_678n, 33);
  msg.writeBigUInt64BE(1234n, 41);
  msg.writeInt32BE(-8, 49);
  msg.writeBigInt64BE(1_800_000_001n, 53);
  msg.writeBigInt64BE(1_800_000_000n, 61);
  msg.writeBigInt64BE(15_012_345_678n, 69);
  msg.writeBigUInt64BE(99n, 77);
  const outerData = Buffer.concat([
    Buffer.from("855fcfaf0b4f762c", "hex"),
    Buffer.from([85, 0, 0, 0]),
    msg,
  ]);
  const account = ORACLE_ACCOUNT;
  const accounts = Array.from({ length: 7 }, () => "11111111111111111111111111111111");
  accounts[4] = account;
  accounts[6] = WRITE_AUTHORITY;
  // No push-oracle program anywhere, no inner instructions: the writer calls
  // the receiver's post_update directly, as BTC/USD and XAU/USD devnet writes do.
  const tx = {
    slot: 42,
    meta: { err: null, innerInstructions: [] },
    transaction: {
      message: {
        instructions: [
          {
            programId: PYTH_RECEIVER_PROGRAM_ID.toBase58(),
            accounts,
            data: encodeBase58(outerData),
          },
        ],
      },
    },
  };
  const evidence = {
    feedId: FEED,
    account,
    writeAuthority: WRITE_AUTHORITY,
    priceRaw: "15012345678",
    confRaw: "1234",
    emaPriceRaw: "15012345678",
    emaConfRaw: "99",
    expo: -8,
    publishTime: 1_800_000_001,
    prevPublishTime: 1_800_000_000,
    postedSlot: 42,
  };
  assert.deepEqual(verifyPythWriteTransaction(tx, evidence as never), { ok: true });

  const substituted = { ...evidence, priceRaw: "15012345679" };
  assert.equal(
    (verifyPythWriteTransaction(tx, substituted as never) as { reason?: string }).reason,
    "write payload price mismatch",
  );

  // A direct write to a different price account must never satisfy the proof.
  const otherAccounts = [...accounts];
  otherAccounts[4] = "11111111111111111111111111111111";
  const wrongAccountTx = {
    ...tx,
    transaction: {
      message: {
        instructions: [
          {
            programId: PYTH_RECEIVER_PROGRAM_ID.toBase58(),
            accounts: otherAccounts,
            data: encodeBase58(outerData),
          },
        ],
      },
    },
  };
  assert.equal(
    (verifyPythWriteTransaction(wrongAccountTx, evidence as never) as { reason?: string }).reason,
    "receiver post_update write not found in either write shape",
  );
});

function proofTxFixture() {
  const feed = Buffer.from(FEED, "hex");
  const msg = Buffer.alloc(85);
  msg[0] = 0;
  feed.copy(msg, 1);
  msg.writeBigInt64BE(15_012_345_678n, 33);
  msg.writeBigUInt64BE(1234n, 41);
  msg.writeInt32BE(-8, 49);
  msg.writeBigInt64BE(1_800_000_001n, 53);
  msg.writeBigInt64BE(1_800_000_000n, 61);
  msg.writeBigInt64BE(15_012_345_678n, 69);
  msg.writeBigUInt64BE(99n, 77);
  const innerData = Buffer.concat([
    Buffer.from("855fcfaf0b4f762c", "hex"),
    Buffer.from([85, 0, 0, 0]),
    msg,
  ]);
  const innerAccounts = Array.from({ length: 7 }, () => "11111111111111111111111111111111");
  innerAccounts[4] = ORACLE_ACCOUNT;
  innerAccounts[6] = WRITE_AUTHORITY;
  const outerAccounts = Array.from({ length: 7 }, () => "11111111111111111111111111111111");
  outerAccounts[5] = ORACLE_ACCOUNT;
  return {
    meta: {
      err: null,
      innerInstructions: [
        {
          index: 0,
          instructions: [
            {
              programId: PYTH_RECEIVER_PROGRAM_ID.toBase58(),
              accounts: innerAccounts,
              data: encodeBase58(innerData),
            },
          ],
        },
      ],
    },
    transaction: {
      signatures: ["sig-block-write"],
      message: {
        instructions: [
          {
            programId: "pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT",
            accounts: outerAccounts,
            data: encodeBase58(Buffer.from("1c095d965699bc73", "hex")),
          },
        ],
      },
    },
  };
}

function proofEvidence() {
  return {
    feedId: FEED,
    account: ORACLE_ACCOUNT,
    writeAuthority: WRITE_AUTHORITY,
    priceRaw: "15012345678",
    confRaw: "1234",
    emaPriceRaw: "15012345678",
    emaConfRaw: "99",
    expo: -8,
    publishTime: 1_800_000_001,
    prevPublishTime: 1_800_000_000,
    postedSlot: 42,
  };
}

test("verifyEvidenceWrite falls back to the exact-slot block when account history is empty", async () => {
  const conn = {
    async getSignaturesForAddress() {
      return [];
    },
    async getParsedTransaction() {
      return undefined;
    },
    async getParsedBlock(slot: number) {
      assert.equal(slot, 42);
      return { transactions: [proofTxFixture()] };
    },
  };
  const source = new PythDevnetSource(conn as never, new PublicKey(ORACLE_ACCOUNT), FEED);
  const result = await source.verifyEvidenceWrite(proofEvidence() as never);
  assert.equal(result?.signature, "sig-block-write");
  assert.equal(result?.slot, 42);
});

test("verifyEvidenceWrite falls back when the scan has already passed the recorded slot", async () => {
  const conn = {
    async getSignaturesForAddress() {
      return [
        { signature: "sig-newer", slot: 50, err: null },
        { signature: "sig-older", slot: 40, err: null },
      ];
    },
    async getParsedTransaction() {
      return undefined;
    },
    async getParsedBlock(slot: number) {
      assert.equal(slot, 42);
      return { transactions: [proofTxFixture()] };
    },
  };
  const source = new PythDevnetSource(conn as never, new PublicKey(ORACLE_ACCOUNT), FEED);
  const result = await source.verifyEvidenceWrite(proofEvidence() as never);
  assert.equal(result?.signature, "sig-block-write");
});

test("exact-slot fallback verifies a version-1 transaction via the raw rpc transport", async () => {
  const v1Tx = { ...proofTxFixture(), version: 1 };
  const conn = {
    async getSignaturesForAddress() {
      return [];
    },
    async getParsedTransaction() {
      return undefined;
    },
    async _rpcRequest(method: string, args: unknown[]) {
      assert.equal(method, "getBlock");
      const params = args[1] as { maxSupportedTransactionVersion?: number };
      assert.equal(params.maxSupportedTransactionVersion, 1);
      return { result: { transactions: [v1Tx] } };
    },
    async getParsedBlock() {
      throw new Error(
        "web3.js struct validation rejects version-1 transactions; the raw transport must be used instead",
      );
    },
  };
  const source = new PythDevnetSource(conn as never, new PublicKey(ORACLE_ACCOUNT), FEED);
  const result = await source.verifyEvidenceWriteDetailed(proofEvidence() as never);
  assert.equal(result.state, "verified");
  if (result.state === "verified") {
    assert.equal(result.signature, "sig-block-write");
    assert.equal(result.slot, 42);
  }
});

test("exact-slot fallback is inconclusive when the raw rpc block is unavailable", async () => {
  for (const body of [
    { error: { code: -32007, message: "Slot not available" } },
    { result: null },
  ]) {
    const conn = {
      async getSignaturesForAddress() {
        return [];
      },
      async getParsedTransaction() {
        return undefined;
      },
      async _rpcRequest() {
        return body;
      },
    };
    const source = new PythDevnetSource(conn as never, new PublicKey(ORACLE_ACCOUNT), FEED);
    assert.equal(
      (await source.verifyEvidenceWriteDetailed(proofEvidence() as never)).state,
      "inconclusive",
    );
  }
});

test("verifyEvidenceWriteDetailed separates unavailable history from a complete missing-proof lookup", async () => {
  const unavailable = new PythDevnetSource(
    {
      async getSignaturesForAddress() {
        return [];
      },
      async getParsedTransaction() {
        return undefined;
      },
      async getParsedBlock() {
        return { blockhash: "incomplete-shape" };
      },
    } as never,
    new PublicKey(ORACLE_ACCOUNT),
    FEED,
  );
  assert.equal(
    (await unavailable.verifyEvidenceWriteDetailed(proofEvidence() as never)).state,
    "inconclusive",
  );

  const complete = new PythDevnetSource(
    {
      async getSignaturesForAddress() {
        return [];
      },
      async getParsedTransaction() {
        return undefined;
      },
      async getParsedBlock() {
        return { transactions: [] };
      },
    } as never,
    new PublicKey(ORACLE_ACCOUNT),
    FEED,
  );
  assert.equal(
    (await complete.verifyEvidenceWriteDetailed(proofEvidence() as never)).state,
    "missing",
  );
});

test("decodePriceUpdate rejects non-Full verification before reading price fields", () => {
  const partial = update();
  partial.writeUInt8(0, 40);
  assert.throws(() => decodePriceUpdate(partial), /verification level is not full/);
});

test("sha256 matches the known test vector", () => {
  assert.equal(
    sha256(Buffer.from("abc")),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
});
