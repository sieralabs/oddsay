/**
 * Minimal JSON-RPC client for the public devnet RPC with polite backoff.
 * The public endpoint rate-limits (HTTP 429); every call retries with
 * exponential backoff so a burst of 429s does not break a sync cycle.
 */
import { RPC_URL } from "./config";

export interface RpcStats {
  calls: number;
  retries: number;
  errors: number;
}

export const rpcStats: RpcStats = { calls: 0, retries: 0, errors: 0 };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class RpcError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

let idCounter = 0;

export async function rpc<T = unknown>(method: string, params: unknown[], tries = 7): Promise<T> {
  rpcStats.calls += 1;
  let lastError: unknown = null;
  for (let attempt = 0; attempt < tries; attempt += 1) {
    if (attempt > 0) {
      rpcStats.retries += 1;
      await sleep(Math.min(15_000, 1_000 * 2 ** attempt));
    }
    try {
      const response = await fetch(RPC_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: (idCounter += 1), method, params }),
        cache: "no-store",
      });
      if (response.status === 429 || response.status === 503) {
        lastError = new RpcError(`${method}: HTTP ${response.status}`, response.status);
        continue;
      }
      if (!response.ok) {
        throw new RpcError(`${method}: HTTP ${response.status}`, response.status);
      }
      const body = (await response.json()) as { result?: T; error?: { message: string } };
      if (body.error) {
        throw new RpcError(`${method}: ${body.error.message}`);
      }
      return body.result as T;
    } catch (error) {
      lastError = error;
      rpcStats.errors += 1;
      // Network-level failures are retried; JSON-RPC errors are not.
      if (
        error instanceof RpcError &&
        error.status !== undefined &&
        error.status !== 429 &&
        error.status !== 503
      ) {
        throw error;
      }
    }
  }
  throw lastError instanceof Error ? lastError : new RpcError(`${method}: exhausted retries`);
}

/** Run promise-producing tasks with bounded concurrency. */
export async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await task(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}
