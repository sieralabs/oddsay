import { Connection, type Commitment, type ConnectionConfig } from "@solana/web3.js";

export const ORBITFLARE_DEVNET_RPC = "https://devnet.rpc.orbitflare.com";
export const PUBLIC_DEVNET_RPC = "https://api.devnet.solana.com";
export const DEFAULT_RPC_TIMEOUT_MS = 10_000;

export interface RpcConnectionOptions {
  commitment?: Commitment;
  timeoutMs?: number;
}

function getOrbitflareApiKey(): string | undefined {
  const apiKey = process.env.ORBITFLARE_API_KEY?.trim();
  return apiKey ? apiKey : undefined;
}

export function getRpcUrl(): string {
  return getOrbitflareApiKey() ? ORBITFLARE_DEVNET_RPC : PUBLIC_DEVNET_RPC;
}

export function getOrbitflareHeaders(): Record<string, string> {
  const apiKey = getOrbitflareApiKey();
  return apiKey ? { "x-api-key": apiKey } : {};
}

function createTimeoutFetch(timeoutMs: number): typeof fetch {
  return async (input, init) => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signals = init?.signal ? [init.signal, timeoutSignal] : [timeoutSignal];
    const signal = AbortSignal.any(signals);
    return fetch(input, { ...init, signal });
  };
}

/**
 * Creates a Solana Connection for the best available devnet RPC.
 *
 * The timeout applies both to individual HTTP RPC calls through the fetch
 * signal and to the initial transaction confirmation window used by web3.js.
 */
export function createRpcConnection(options: RpcConnectionOptions = {}): Connection {
  const timeoutMs = options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  const config: ConnectionConfig = {
    commitment: options.commitment ?? "confirmed",
    confirmTransactionInitialTimeout: timeoutMs,
    fetch: createTimeoutFetch(timeoutMs),
    httpHeaders: getOrbitflareHeaders(),
  };

  return new Connection(getRpcUrl(), config);
}
