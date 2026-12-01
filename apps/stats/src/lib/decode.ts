/**
 * Decodes pm-AMM instructions and their SPL token transfers out of
 * `getTransaction` (jsonParsed) responses. Uses the Anchor coder that ships
 * inside the @pm-amm/sdk client (the same IDL the program was built from),
 * with account names taken from the IDL so account order never has to be
 * guessed.
 */
import base58 from "bs58";
import type { PmAmmClient } from "@pm-amm/sdk";
import { PM_AMM_PROGRAM_ID, SPL_TOKEN_PROGRAM_ID } from "./config";
import type { SwapRecord } from "./types";

interface RawInstruction {
  programId: number | string;
  accounts: Array<number | string>;
  data?: string;
  parsed?: { type: string; info: Record<string, unknown> };
}

interface RawParsedTx {
  blockTime: number | null;
  meta: {
    err: unknown;
    innerInstructions: Array<{ index: number; instructions: RawInstruction[] }> | null;
  } | null;
  transaction: {
    message: {
      accountKeys: Array<{ pubkey: string } | string>;
      instructions: RawInstruction[];
    };
  };
}

export interface DecodedInstruction {
  name: string;
  data: Record<string, unknown>;
  /** Accounts resolved to base58 pubkeys, in instruction order. */
  accounts: string[];
  /** Index of the outer instruction this instruction (or its parent) belongs to. */
  outerIndex: number;
}

export interface DecodedTransaction {
  signature: string;
  blockTime: number | null;
  failed: boolean;
  instructions: DecodedInstruction[];
  /** SPL token transfers grouped by the outer instruction they belong to. */
  transfersByGroup: Map<number, TokenTransfer[]>;
}

export interface TokenTransfer {
  type: "transfer" | "transferChecked" | "mintTo" | "burn";
  source: string | null;
  destination: string | null;
  authority: string | null;
  amount: bigint;
}

export interface SwapInstructionContext {
  name: string;
  data: Record<string, unknown>;
  accounts: Map<string, string>;
  transfers: TokenTransfer[];
}

function resolveKeys(tx: RawParsedTx): string[] {
  return tx.transaction.message.accountKeys.map((key) =>
    typeof key === "string" ? key : key.pubkey,
  );
}

function programIdOf(instruction: RawInstruction, keys: string[]): string {
  return typeof instruction.programId === "number"
    ? (keys[instruction.programId] ?? "")
    : instruction.programId;
}

function accountsOf(instruction: RawInstruction, keys: string[]): string[] {
  return (instruction.accounts ?? []).map((a) => (typeof a === "number" ? (keys[a] ?? "") : a));
}

function transferOf(instruction: RawInstruction): TokenTransfer | null {
  const parsed = instruction.parsed;
  if (!parsed) return null;
  const info = parsed.info as Record<string, unknown>;
  const tokenAmount = info.tokenAmount;
  const checkedAmount =
    tokenAmount && typeof tokenAmount === "object"
      ? (tokenAmount as Record<string, unknown>).amount
      : undefined;
  const rawAmount = parsed.type === "transferChecked" ? checkedAmount : info.amount;
  const amount =
    typeof rawAmount === "string"
      ? BigInt(rawAmount)
      : typeof rawAmount === "number"
        ? BigInt(rawAmount)
        : null;
  switch (parsed.type) {
    case "transfer":
      return amount === null
        ? null
        : {
            type: "transfer",
            source: String(info.source),
            destination: String(info.destination),
            authority: null,
            amount,
          };
    case "transferChecked":
      return amount === null
        ? null
        : {
            type: "transferChecked",
            source: String(info.source),
            destination: String(info.destination),
            authority: info.authority ? String(info.authority) : null,
            amount,
          };
    default:
      return null;
  }
}

/** Decode every pm-AMM instruction and SPL transfer of a parsed transaction. */
export function decodeTransaction(signature: string, parsed: unknown): DecodedTransaction | null {
  const tx = parsed as RawParsedTx | null;
  if (!tx || typeof tx !== "object" || !tx.meta || !tx.transaction) return null;
  const keys = resolveKeys(tx);
  const instructions: DecodedInstruction[] = [];
  const transfersByGroup = new Map<number, TokenTransfer[]>();

  const pushTransfer = (group: number, transfer: TokenTransfer | null) => {
    if (!transfer) return;
    const list = transfersByGroup.get(group);
    if (list) list.push(transfer);
    else transfersByGroup.set(group, [transfer]);
  };

  // Anchor coder is available on the SDK's program object.
  const coder = getCoder();

  tx.transaction.message.instructions.forEach((instruction, index) => {
    const programId = programIdOf(instruction, keys);
    if (programId === PM_AMM_PROGRAM_ID && instruction.data) {
      const decoded = coder(Buffer.from(base58.decode(instruction.data)));
      if (decoded) {
        instructions.push({
          name: decoded.name,
          data: (decoded.data ?? {}) as Record<string, unknown>,
          accounts: accountsOf(instruction, keys),
          outerIndex: index,
        });
      }
    }
    const transfer = transferOf(instruction);
    if (programId === SPL_TOKEN_PROGRAM_ID) pushTransfer(index, transfer);
  });

  for (const group of tx.meta.innerInstructions ?? []) {
    for (const instruction of group.instructions) {
      const programId = programIdOf(instruction, keys);
      if (programId === PM_AMM_PROGRAM_ID && instruction.data) {
        const decoded = coder(Buffer.from(base58.decode(instruction.data)));
        if (decoded) {
          instructions.push({
            name: decoded.name,
            data: (decoded.data ?? {}) as Record<string, unknown>,
            accounts: accountsOf(instruction, keys),
            outerIndex: group.index,
          });
        }
      }
      const transfer = transferOf(instruction);
      if (transfer) pushTransfer(group.index, transfer);
    }
  }

  return {
    signature,
    blockTime: tx.blockTime ?? null,
    failed: Boolean(tx.meta.err),
    instructions,
    transfersByGroup,
  };
}

let coderFn: ((data: Buffer) => { name: string; data: unknown } | null) | null = null;
let clientRef: PmAmmClient | null = null;

/** Bind the Anchor instruction coder of a client (call once at collector init). */
export function bindCoder(client: PmAmmClient): void {
  clientRef = client;
  coderFn = null;
}

function getCoder(): (data: Buffer) => { name: string; data: unknown } | null {
  if (coderFn) return coderFn;
  if (!clientRef) throw new Error("bindCoder must be called before decoding transactions");
  // Public Anchor program object on the SDK client; instruction.decode(data) maps
  // the 8-byte anchor discriminator to the IDL instruction name + typed args.
  const program = clientRef.program as unknown as {
    coder: { instruction: { decode: (data: Buffer) => { name: string; data: unknown } | null } };
  };
  coderFn = (data: Buffer) => program.coder.instruction.decode(data);
  return coderFn;
}

const BUY_DIRECTIONS = new Set(["usdcToYes", "usdcToNo"]);
const SELL_DIRECTIONS = new Set(["yesToUsdc", "noToUsdc"]);

function bigish(value: unknown): bigint {
  if (value === null || value === undefined) return 0n;
  if (typeof value === "bigint") return value;
  const proto = Object.prototype.toString.call(value);
  if (
    proto === "[object Object]" &&
    typeof (value as { toString?: unknown }).toString === "function"
  ) {
    const text = String(value); // BN serializes to a decimal string
    if (/^-?\d+$/.test(text)) return BigInt(text);
  }
  if (typeof value === "number") return BigInt(Math.trunc(value));
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  return 0n;
}

/** Swap direction as a plain string, e.g. "usdcToYes" (handles enum-style objects). */
export function directionOf(data: Record<string, unknown>): string | null {
  const direction = data.direction ?? data.swapDirection;
  if (typeof direction === "string") return direction;
  if (direction && typeof direction === "object") {
    const keys = Object.keys(direction as Record<string, unknown>);
    if (keys.length === 1) return keys[0];
  }
  return null;
}

/**
 * Build the metrics of one swap from its decoded instruction, the IDL account
 * names, and the SPL transfers of its outer instruction group.
 */
export function swapMetricsFrom(
  swap: DecodedInstruction,
  transfers: TokenTransfer[],
  accountNames: string[],
): SwapRecord | null {
  const direction = directionOf(swap.data);
  if (!direction) return null;
  const named = new Map<string, string>();
  swap.accounts.forEach((account, index) => {
    const name = accountNames[index];
    if (name) named.set(name, account);
  });
  const wallet = named.get("signer");
  const market = named.get("market");
  const vault = named.get("vault");
  const userCollateral = named.get("userCollateral");
  const daoUsdc = named.get("daoUsdc");
  const creatorUsdc = named.get("creatorUsdc");
  if (!wallet || !market) return null;

  let protocolFee = 0n;
  let creatorFee = 0n;
  let netToUser = 0n;
  let netToVault = 0n;
  for (const transfer of transfers) {
    if (transfer.destination && daoUsdc && transfer.destination === daoUsdc)
      protocolFee += transfer.amount;
    if (transfer.destination && creatorUsdc && transfer.destination === creatorUsdc)
      creatorFee += transfer.amount;
    if (
      transfer.source &&
      transfer.destination &&
      vault &&
      userCollateral &&
      transfer.source === vault &&
      transfer.destination === userCollateral
    ) {
      netToUser += transfer.amount;
    }
    if (
      transfer.source &&
      transfer.destination &&
      vault &&
      userCollateral &&
      transfer.source === userCollateral &&
      transfer.destination === vault
    ) {
      netToVault += transfer.amount;
    }
  }
  const fee = protocolFee + creatorFee;

  const amountIn = bigish(swap.data.amountIn);
  let volume = 0n;
  if (BUY_DIRECTIONS.has(direction)) {
    // Buys: the USDC leg is the gross input (fee is taken off the input).
    volume = amountIn;
  } else if (SELL_DIRECTIONS.has(direction)) {
    // Sells: the USDC leg is the gross curve output = net to the trader + fee.
    volume = netToUser + fee;
  } // yesToNo / noToYes carry no USDC leg.

  return {
    signature: "",
    blockTime: null,
    wallet,
    marketPda: market,
    direction,
    amountInRaw: amountIn.toString(),
    volumeRaw: volume.toString(),
    feeRaw: fee.toString(),
    protocolFeeRaw: protocolFee.toString(),
    creatorFeeRaw: creatorFee.toString(),
  };
}

/** Winner label for a resolved market: winningSide 1 = YES = UP, 2 = NO = DOWN. */
export function winnerOfSide(side: 0 | 1 | 2): "UP" | "DOWN" | null {
  if (side === 1) return "UP";
  if (side === 2) return "DOWN";
  return null;
}
