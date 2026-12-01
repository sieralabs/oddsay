import { MEMO_PROGRAM_ID } from "./rule";

export interface GetTransactionResult {
  slot: number;
  blockTime: number | null;
  err: unknown;
  /** Text of SPL Memo instructions only; program logs are never included. */
  memoText: string | null;
}

export interface RpcTransport {
  getTransaction(signature: string): Promise<GetTransactionResult | null>;
}

/** Minimal JSON-RPC client for getTransaction over HTTP. */
export class HttpSolanaRpc implements RpcTransport {
  constructor(
    private readonly endpoint: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 10_000,
  ) {}

  async getTransaction(signature: string): Promise<GetTransactionResult | null> {
    // One signal bounds the request and the body read, so a stalled node
    // cannot hang verification forever.
    const response = await this.fetchImpl(this.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(this.timeoutMs),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "oddsay-decision-proof",
        method: "getTransaction",
        params: [
          signature,
          { encoding: "jsonParsed", commitment: "finalized", maxSupportedTransactionVersion: 0 },
        ],
      }),
    });
    if (!response.ok) {
      throw new Error(`rpc http ${response.status}`);
    }
    const body = (await response.json()) as { result?: unknown; error?: unknown };
    if (body.error !== undefined) {
      throw new Error(`rpc error ${JSON.stringify(body.error)}`);
    }
    if (body.result === null || body.result === undefined) {
      return null;
    }
    return collectTransactionResult(body.result);
  }
}

interface RawInstruction {
  program?: unknown;
  programId?: unknown;
  programIdIndex?: unknown;
  parsed?: unknown;
  data?: unknown;
}

interface RawMessage {
  accountKeys?: unknown;
  instructions?: RawInstruction[];
}

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Decode base58 (Bitcoin alphabet); returns null on any non-alphabet character. */
function decodeBase58(text: string): Uint8Array | null {
  let value = 0n;
  for (const char of text) {
    const digit = BASE58.indexOf(char);
    if (digit < 0) {
      return null;
    }
    value = value * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  while (value > 0n) {
    bytes.push(Number(value & 0xffn));
    value >>= 8n;
  }
  let ones = 0;
  while (ones < text.length && text[ones] === "1") {
    ones += 1;
  }
  const out = new Uint8Array(ones + bytes.length);
  out.set(bytes.reverse(), ones);
  return out;
}

/** Memo instructions carry UTF-8 text base58-encoded in raw instruction data. */
function decodeMemoData(data: unknown): string | null {
  if (typeof data !== "string" || data.length === 0) {
    return null;
  }
  const bytes = decodeBase58(data);
  if (bytes === null) {
    return null;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function accountKey(message: RawMessage, index: unknown): string | null {
  if (typeof index !== "number") {
    return null;
  }
  const entry = Array.isArray(message.accountKeys) ? message.accountKeys[index] : undefined;
  if (typeof entry === "string") {
    return entry;
  }
  if (entry !== null && typeof entry === "object" && "pubkey" in (entry as object)) {
    const pubkey = (entry as { pubkey?: unknown }).pubkey;
    if (typeof pubkey === "string") {
      return pubkey;
    }
  }
  return null;
}

function instructionProgramId(instruction: RawInstruction, message: RawMessage): string | null {
  if (typeof instruction.programId === "string") {
    return instruction.programId;
  }
  return accountKey(message, instruction.programIdIndex);
}

function instructionMemoText(instruction: RawInstruction, message: RawMessage): string | null {
  if (instructionProgramId(instruction, message) !== MEMO_PROGRAM_ID) {
    return null;
  }
  if (typeof instruction.parsed === "string") {
    return instruction.parsed;
  }
  return decodeMemoData(instruction.data);
}

export function collectTransactionResult(result: unknown): GetTransactionResult {
  const tx = result as {
    slot?: number;
    blockTime?: number | null;
    meta?: { err?: unknown } | null;
    transaction?: { message?: RawMessage } | null;
  };
  const message = tx.transaction?.message ?? {};
  const memos: string[] = [];
  for (const instruction of message.instructions ?? []) {
    const text = instructionMemoText(instruction, message);
    if (text !== null) {
      memos.push(text);
    }
  }
  const meta = tx.meta ?? null;
  let err: unknown;
  if (meta === null) {
    err = { error: "transaction metadata unavailable" };
  } else if (!("err" in meta)) {
    err = { error: "transaction metadata has no execution status" };
  } else {
    err = meta.err; // explicit null means the transaction succeeded
  }
  return {
    slot: tx.slot ?? 0,
    blockTime: tx.blockTime ?? null,
    err,
    memoText: memos.length > 0 ? memos.join("\n") : null,
  };
}

export interface ResolveMemoCheck {
  /** Finalized, successful transaction whose SPL Memo text contains the expected memo. */
  memoMatched: boolean;
  reason?: string;
  slot?: number;
  /**
   * The transaction signature this check was run against, and the expected
   * memo it matched. A verifier must confirm both belong to the record it
   * is checking: without them a memo result for transaction A could be
   * reused to vouch for record B.
   */
  signature?: string;
  memo?: string;
}

/**
 * Memo-only check: confirms a finalized, successful transaction carries the
 * expected evidence memo in an SPL Memo instruction. It does NOT prove that
 * the transaction invoked a settlement program or settled the round and
 * winner — no settlement instruction layout is defined in this repo, so no
 * such binding check can be added. Treat the result as memo evidence only.
 * verifyProofRecord consumes this result (options.resolveTxMemo) instead of
 * a bare boolean, so a live "verified-live" result always rests on a real
 * RPC memo check, never on a caller-attested flag.
 */
export async function checkResolveMemo(
  signature: string,
  options: { transport?: RpcTransport | null; expectedMemo?: string },
): Promise<ResolveMemoCheck> {
  const transport = options.transport;
  if (!transport) {
    return { memoMatched: false, reason: "no rpc transport configured" };
  }
  try {
    const tx = await transport.getTransaction(signature);
    if (tx === null) {
      return { memoMatched: false, reason: "transaction not found on devnet" };
    }
    if (tx.err !== null && tx.err !== undefined) {
      return { memoMatched: false, reason: "transaction failed on chain" };
    }
    const expectedMemo = options.expectedMemo;
    if (expectedMemo === undefined || expectedMemo === "") {
      return { memoMatched: false, reason: "no expected memo configured" };
    }
    if (!(tx.memoText ?? "").includes(expectedMemo)) {
      return { memoMatched: false, reason: `memo does not contain ${expectedMemo}` };
    }
    return { memoMatched: true, slot: tx.slot, signature, memo: expectedMemo };
  } catch (error) {
    return { memoMatched: false, reason: error instanceof Error ? error.message : "rpc error" };
  }
}
