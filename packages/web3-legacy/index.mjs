import * as web3 from "@solana/web3.js";

export const LegacyConnection = web3.Connection;
export const LegacyKeypair = web3.Keypair;
export const LegacyPublicKey = web3.PublicKey;
export const LegacyTransaction = web3.Transaction;
export const LegacyVersionedTransaction = web3.VersionedTransaction;
export const LegacyTransactionInstruction = web3.TransactionInstruction;
export const LegacySystemProgram = web3.SystemProgram;
export const LegacyLAMPORTS_PER_SOL = web3.LAMPORTS_PER_SOL;
export const legacySendAndConfirmTransaction = web3.sendAndConfirmTransaction;

export function legacyPublicKey(value) {
  if (value instanceof web3.PublicKey) return value;
  if (typeof value === "string" || typeof value === "number" || typeof value === "bigint") {
    return new web3.PublicKey(value);
  }
  if (value instanceof Uint8Array || Array.isArray(value)) return new web3.PublicKey(value);
  if (value && typeof value.toBytes === "function") return new web3.PublicKey(value.toBytes());
  if (value && typeof value.toBuffer === "function") return new web3.PublicKey(value.toBuffer());
  throw new TypeError("unsupported public key value");
}

export function legacyKeypairFromSecretKey(secretKey) {
  return web3.Keypair.fromSecretKey(secretKey);
}

export function legacyKeypair(value) {
  if (value instanceof web3.Keypair) return value;
  if (value && value.secretKey instanceof Uint8Array)
    return web3.Keypair.fromSecretKey(value.secretKey);
  throw new TypeError("unsupported keypair value");
}

export function legacyConnection(endpoint, commitmentOrConfig) {
  return new web3.Connection(endpoint, commitmentOrConfig);
}

export function legacyTransactionInstruction(instruction) {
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
