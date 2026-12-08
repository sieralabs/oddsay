"use strict";

const web3 = require("@solana/web3.js");

function legacyPublicKey(value) {
  if (value instanceof web3.PublicKey) return value;
  if (typeof value === "string" || typeof value === "number" || typeof value === "bigint") {
    return new web3.PublicKey(value);
  }
  if (value instanceof Uint8Array || Array.isArray(value)) return new web3.PublicKey(value);
  if (value && typeof value.toBytes === "function") return new web3.PublicKey(value.toBytes());
  if (value && typeof value.toBuffer === "function") return new web3.PublicKey(value.toBuffer());
  throw new TypeError("unsupported public key value");
}

function legacyKeypairFromSecretKey(secretKey) {
  return web3.Keypair.fromSecretKey(secretKey);
}

function legacyKeypair(value) {
  if (value instanceof web3.Keypair) return value;
  if (value && value.secretKey instanceof Uint8Array)
    return web3.Keypair.fromSecretKey(value.secretKey);
  throw new TypeError("unsupported keypair value");
}

function legacyConnection(endpoint, commitmentOrConfig) {
  return new web3.Connection(endpoint, commitmentOrConfig);
}

function legacyTransactionInstruction(instruction) {
  return new web3.TransactionInstruction({
    programId: legacyPublicKey(instruction.programId),
    keys: instruction.keys.map((key) => ({
      pubkey: legacyPublicKey(key.pubkey),
      isSigner: key.isSigner,
      isWritable: key.isWritable,
    })),
    data: instruction.data,
  });
}

module.exports = {
  LegacyConnection: web3.Connection,
  LegacyKeypair: web3.Keypair,
  LegacyPublicKey: web3.PublicKey,
  LegacyTransaction: web3.Transaction,
  LegacyVersionedTransaction: web3.VersionedTransaction,
  LegacyTransactionInstruction: web3.TransactionInstruction,
  LegacySystemProgram: web3.SystemProgram,
  LegacyLAMPORTS_PER_SOL: web3.LAMPORTS_PER_SOL,
  legacySendAndConfirmTransaction: web3.sendAndConfirmTransaction,
  legacyConnection,
  legacyKeypair,
  legacyKeypairFromSecretKey,
  legacyPublicKey,
  legacyTransactionInstruction,
};
