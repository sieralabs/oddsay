/**
 * Minimal JSON-RPC client for the configured devnet RPC with polite backoff.
 * Rate-limited endpoints answer HTTP 429; every call retries with exponential
 * backoff so a burst of 429s does not break a sync cycle.
 */
import { redactHeliusApiKey } from "@oddsay/rpc-config";
import { RPC_HEADERS, RPC_URL } from "./config";

export interface RpcStats {
  calls: number;
  retries: number;
  errors: number;
}

export const rpcStats: RpcStats = { calls: 0, retries: 0, errors: 0 };

const ATTEMPT_TIMEOUT_MS = 20_000;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class RpcError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

/**
 * Removes the Helius API key from upstream error text. The key travels in
 * the RPC URL, so an upstream error echoing the URL (transport failures,
 * JSON-RPC error messages) would otherwise leak the credential into
 * syncError, which the unauthenticated snapshot publishes. The shared
 * helper covers the raw key and both URL-encoded forms (the exact
 * serialization the URL builder produces, and encodeURIComponent).
 */
export const redactRpcSecrets = redactHeliusApiKey;

let idCounter = 0;

export async function rpc<T = unknown>(method: string, params: unknown[], tries = 7): Promise<T> {
  rpcStats.calls += 1;
  let lastError: unknown = null;
  for (let attempt = 0; attempt < tries; attempt += 1) {
    if (attempt > 0) {
      rpcStats.retries += 1;
      await sleep(Math.min(15_000, 1_000 * 2 ** attempt));
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort(new Error(`${method}: RPC attempt timed out after ${ATTEMPT_TIMEOUT_MS}ms`));
    }, ATTEMPT_TIMEOUT_MS);
    try {
      const response = await fetch(RPC_URL, {
        method: "POST",
        headers: { "content-type": "application/json", ...RPC_HEADERS },
        body: JSON.stringify({ jsonrpc: "2.0", id: (idCounter += 1), method, params }),
        cache: "no-store",
        signal: controller.signal,
      });
      if (response.status === 429 || response.status === 503) {
        lastError = new RpcError(`${method}: HTTP ${response.status}`, response.status, true);
        continue;
      }
      if (response.status >= 500) {
        lastError = new RpcError(`${method}: HTTP ${response.status}`, response.status, true);
        continue;
      }
      if (!response.ok) {
        throw new RpcError(`${method}: HTTP ${response.status}`, response.status, false);
      }
      const body = (await response.json()) as { result?: T; error?: { message: string } };
      if (body.error) {
        throw new RpcError(`${method}: ${body.error.message}`, undefined, false);
      }
      return body.result as T;
    } catch (error) {
      lastError = error;
      rpcStats.errors += 1;
      // Network failures, timeouts and retryable HTTP responses use backoff;
      // permanent client/JSON-RPC errors do not.
      if (error instanceof RpcError && !error.retryable) throw error;
    } finally {
      clearTimeout(timeout);
      controller.abort();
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
