import type { Commitment, ConnectionConfig } from "@solana/web3.js";
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  VersionedTransaction,
  SystemProgram,
  LAMPORTS_PER_SOL,
  sendAndConfirmTransaction,
} from "@solana/web3.js";

export {
  Connection as LegacyConnection,
  Keypair as LegacyKeypair,
  PublicKey as LegacyPublicKey,
  Transaction as LegacyTransaction,
  VersionedTransaction as LegacyVersionedTransaction,
  TransactionInstruction as LegacyTransactionInstruction,
  SystemProgram as LegacySystemProgram,
  LAMPORTS_PER_SOL as LegacyLAMPORTS_PER_SOL,
  sendAndConfirmTransaction as legacySendAndConfirmTransaction,
};

export declare function legacyPublicKey(value: unknown): PublicKey;
export declare function legacyKeypairFromSecretKey(secretKey: Uint8Array): Keypair;
export declare function legacyKeypair(value: unknown): Keypair;
export declare function legacyConnection(
  endpoint: string,
  commitmentOrConfig?: Commitment | ConnectionConfig,
): Connection;
export declare function legacyTransactionInstruction(instruction: {
  programId: unknown;
  keys: Array<{ pubkey: unknown; isSigner: boolean; isWritable: boolean }>;
  data: Uint8Array;
}): TransactionInstruction;
