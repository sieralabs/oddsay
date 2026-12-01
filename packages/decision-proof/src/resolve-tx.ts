import { MEMO_PROGRAM_ID } from "./rule";

export interface GetTransactionResult {
  slot: number;
  blockTime: number | null;
  err: unknown;
  /** Memo program text plus program logs, joined by newlines. */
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
  ) {}

  async getTransaction(signature: string): Promise<GetTransactionResult | null> {
    const response = await this.fetchImpl(this.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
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

export function collectTransactionResult(result: unknown): GetTransactionResult {
  const tx = result as {
    slot?: number;
    blockTime?: number | null;
    meta?: { err?: unknown; logMessages?: string[] } | null;
    transaction?: { message?: { instructions?: Array<Record<string, unknown>> } } | null;
  };
  const parts: string[] = [];
  for (const instruction of tx.transaction?.message?.instructions ?? []) {
    if (instruction["program"] === "spl-memo" || instruction["programId"] === MEMO_PROGRAM_ID) {
      parts.push(
        typeof instruction["parsed"] === "string"
          ? instruction["parsed"]
          : JSON.stringify(instruction["parsed"] ?? ""),
      );
    }
    if (typeof instruction["data"] === "string") {
      parts.push(instruction["data"]);
    }
  }
  for (const log of tx.meta?.logMessages ?? []) {
    parts.push(log);
  }
  return {
    slot: tx.slot ?? 0,
    blockTime: tx.blockTime ?? null,
    err: tx.meta?.err ?? null,
    memoText: parts.length > 0 ? parts.join("\n") : null,
  };
}

export interface ResolveTxCheck {
  verified: boolean;
  reason?: string;
  slot?: number;
}

/** Confirm a resolve transaction is finalized on chain and carries the expected memo. */
export async function verifyResolveTx(
  signature: string,
  options: { transport?: RpcTransport | null; expectedMemo?: string },
): Promise<ResolveTxCheck> {
  const transport = options.transport;
  if (!transport) {
    return { verified: false, reason: "no rpc transport configured" };
  }
  try {
    const tx = await transport.getTransaction(signature);
    if (tx === null) {
      return { verified: false, reason: "transaction not found on devnet" };
    }
    if (tx.err !== null && tx.err !== undefined) {
      return { verified: false, reason: "transaction failed on chain" };
    }
    if (options.expectedMemo !== undefined && !(tx.memoText ?? "").includes(options.expectedMemo)) {
      return { verified: false, reason: `memo does not contain ${options.expectedMemo}` };
    }
    return { verified: true, slot: tx.slot };
  } catch (error) {
    return { verified: false, reason: error instanceof Error ? error.message : "rpc error" };
  }
}
