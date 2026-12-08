import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import {
  legacyPublicKey,
  type LegacyPublicKey,
  type LegacyTransactionInstruction,
} from "@oddsay/web3-legacy";

export type PublicKeyLike = {
  toBytes(): Uint8Array;
  toBase58(): string;
};

export function toV3PublicKey(key: PublicKeyLike): PublicKey {
  return key instanceof PublicKey ? key : new PublicKey(key.toBytes());
}

export function toLegacyPublicKey(key: PublicKeyLike): LegacyPublicKey {
  return legacyPublicKey(key);
}

export function samePublicKey(a: PublicKeyLike, b: PublicKeyLike): boolean {
  return a.toBase58() === b.toBase58();
}

export function toV3Instruction(instruction: LegacyTransactionInstruction): TransactionInstruction {
  return new TransactionInstruction({
    programId: toV3PublicKey(instruction.programId),
    keys: instruction.keys.map((key) => ({
      pubkey: toV3PublicKey(key.pubkey),
      isSigner: key.isSigner,
      isWritable: key.isWritable,
    })),
    data: instruction.data,
  });
}
export function stringifyRpcValue(value: unknown): string {
  return (
    JSON.stringify(value, (_key, item) => {
      if (typeof item !== "bigint") return item;
      return item <= BigInt(Number.MAX_SAFE_INTEGER) && item >= BigInt(-Number.MAX_SAFE_INTEGER)
        ? Number(item)
        : item.toString();
    }) ?? "undefined"
  );
}
