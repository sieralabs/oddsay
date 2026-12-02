import { Connection, type Commitment, type ConnectionConfig } from "@solana/web3.js";

export const ORBITFLARE_DEVNET_RPC = "https://devnet.rpc.orbitflare.com";
export const ORBITFLARE_DEVNET_WS = "wss://devnet.rpc.orbitflare.com";
export const PUBLIC_DEVNET_RPC = "https://api.devnet.solana.com";
export const HELIUS_DEVNET_RPC = "https://devnet.helius-rpc.com";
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

function getOrbitflareWebSocketUrl(): string | undefined {
  const apiKey = getOrbitflareApiKey();
  if (!apiKey) return undefined;

  const url = new URL(ORBITFLARE_DEVNET_WS);
  url.searchParams.set("api_key", apiKey);
  return url.toString();
}

function getHeliusApiKey(): string | undefined {
  const apiKey = process.env.HELIUS_API_KEY?.trim();
  return apiKey ? apiKey : undefined;
}

/**
 * Devnet RPC URL for apps that read transaction history
 * (getSignaturesForAddress, getTransaction): the Helius devnet node serves
 * full history, while OrbitFlare's devnet node rejects those methods with
 * -32011. Returns the Helius endpoint with the API key in the query string
 * when HELIUS_API_KEY is set, and the public devnet RPC otherwise (keyless
 * environments such as CI).
 */
export function getHeliusRpcUrl(): string {
  const apiKey = getHeliusApiKey();
  if (!apiKey) return PUBLIC_DEVNET_RPC;

  const url = new URL(HELIUS_DEVNET_RPC);
  url.searchParams.set("api-key", apiKey);
  return url.toString();
}

/**
 * The exact form URLSearchParams serializes the Helius API key into in
 * getHeliusRpcUrl's query string ("+" for spaces, and !'()* percent-encoded,
 * which encodeURIComponent leaves bare).
 */
function formEncodedHeliusApiKey(apiKey: string): string {
  return new URLSearchParams({ "api-key": apiKey }).toString().slice("api-key=".length);
}

/**
 * Removes the Helius API key from arbitrary text. The key travels in the RPC
 * URL query string, so an upstream error echoing that URL can carry it raw,
 * in the application/x-www-form-urlencoded form the URL builder produces, or
 * in the encodeURIComponent form. All three are replaced with "[redacted]".
 */
export function redactHeliusApiKey(text: string): string {
  const apiKey = getHeliusApiKey();
  if (!apiKey) return text;

  const forms = new Set<string>([
    apiKey,
    formEncodedHeliusApiKey(apiKey),
    encodeURIComponent(apiKey),
  ]);
  let out = text;
  for (const form of [...forms].sort((a, b) => b.length - a.length)) {
    out = out.split(form).join("[redacted]");
  }
  return out;
}

function createTimeoutFetch(timeoutMs: number): typeof fetch {
  return async (input, init) => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signals = init?.signal ? [init.signal, timeoutSignal] : [timeoutSignal];
    const signal = AbortSignal.any(signals);
    return fetch(input, { ...init, signal, redirect: "manual" });
  };
}

/**
 * Creates a Solana Connection for the best available devnet RPC.
 *
 * RPC redirects are not followed, so OrbitFlare credentials cannot be
 * forwarded to a different origin by a redirect. The timeout applies to each
 * HTTP fetch attempt. web3.js may retry
 * rate-limited RPC calls, so the total elapsed time can exceed this value.
 * The timeout is also passed to web3.js as confirmTransactionInitialTimeout,
 * which only applies to legacy signature-only transaction confirmation. For
 * object-based blockheight or durable-nonce confirmation, callers needing a
 * wall-clock deadline must supply an abortSignal to the confirmation call.
 */
export function createRpcConnection(options: RpcConnectionOptions = {}): Connection {
  const timeoutMs = options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  const wsEndpoint = getOrbitflareWebSocketUrl();
  const config: ConnectionConfig = {
    commitment: options.commitment ?? "confirmed",
    confirmTransactionInitialTimeout: timeoutMs,
    fetch: createTimeoutFetch(timeoutMs),
    httpHeaders: getOrbitflareHeaders(),
    ...(wsEndpoint ? { wsEndpoint } : {}),
  };

  return new Connection(getRpcUrl(), config);
}
