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
 * -32011. ODDSAY_RPC_URL wins when set: it carries the full endpoint plus
 * credentials. Otherwise the Helius endpoint is built from HELIUS_API_KEY.
 * When neither is set this throws: the public devnet RPC is never a silent
 * fallback, because keyless history reads against it are rate-limited into
 * uselessness and a silent endpoint swap masks the misconfiguration.
 */
export function getHeliusRpcUrl(): string {
  const override = process.env.ODDSAY_RPC_URL?.trim();
  if (override) return override;

  const apiKey = getHeliusApiKey();
  if (!apiKey) {
    throw new Error(
      "no devnet RPC configured: set ODDSAY_RPC_URL (full endpoint, key included) " +
        "or HELIUS_API_KEY; the public devnet RPC is not a fallback",
    );
  }

  const url = new URL(HELIUS_DEVNET_RPC);
  url.searchParams.set("api-key", apiKey);
  return url.toString();
}

/**
 * The API key whose serialized forms must never reach a log: HELIUS_API_KEY
 * when set, otherwise the api-key query parameter embedded in ODDSAY_RPC_URL.
 */
/**
 * Every API key whose serialized forms must never reach a log. Requests use
 * the ODDSAY_RPC_URL credential when both are set, but errors can echo either
 * configuration, so HELIUS_API_KEY and the override key are all redacted.
 * The raw api-key substring is collected as written in the override URL too:
 * it is the already-encoded form, which the decoded searchParams value and
 * its re-encoded forms do not necessarily reproduce.
 */
function getRedactedApiKeys(): string[] {
  const keys = new Set<string>();
  const direct = getHeliusApiKey();
  if (direct) keys.add(direct);
  const override = process.env.ODDSAY_RPC_URL?.trim();
  if (override) {
    // Everything here is best-effort: redaction is the last line of defense in
    // error handling, so it must never throw itself. Raw components are kept
    // alongside their decoded forms because a malformed percent-encoding must
    // not drop the exact form an echo would carry.
    try {
      const parsed = new URL(override);
      const embedded = parsed.searchParams.get("api-key");
      if (embedded) keys.add(embedded);
      for (const part of [parsed.username, parsed.password]) {
        if (part) keys.add(part);
        try {
          const decoded = decodeURIComponent(part);
          if (decoded) keys.add(decoded);
        } catch {
          // malformed percent-encoding: the raw form above still redacts
        }
      }
    } catch {
      // a malformed override still gets its raw query form redacted below
    }
    const raw = /[?&]api-key=([^&]+)/.exec(override)?.[1];
    if (raw) keys.add(raw);
  }
  return [...keys];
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
  const apiKeys = getRedactedApiKeys();
  if (!apiKeys.length) return text;

  const forms = new Set<string>();
  for (const apiKey of apiKeys) {
    forms.add(apiKey);
    forms.add(formEncodedHeliusApiKey(apiKey));
    forms.add(encodeURIComponent(apiKey));
  }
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
 * Fetch wrapper that falls back to a second RPC endpoint when the primary
 * answers 429 (rate-limited) or 5xx, or the request fails at the network
 * level. The fallback receives the identical JSON-RPC body; only the URL
 * and the auth headers differ (Helius carries its key in the URL query
 * string, OrbitFlare in the x-api-key header). Any other primary response
 * (including every 4xx except 429) is returned as-is, so a fallback never
 * masks a real client error.
 */
function createFallbackFetch(
  fallbackUrl: string,
  fallbackHeaders: Record<string, string>,
  timeoutMs: number,
): typeof fetch {
  const timeoutFetch = createTimeoutFetch(timeoutMs);
  return async (input, init) => {
    let primaryResponse: Response | null = null;
    try {
      primaryResponse = await timeoutFetch(input, init);
    } catch {
      // Network-level failure: go straight to the fallback.
    }
    if (primaryResponse && primaryResponse.status !== 429 && primaryResponse.status < 500) {
      return primaryResponse;
    }
    const headers: Record<string, string> = {};
    const incoming = init?.headers;
    if (incoming instanceof Headers) {
      incoming.forEach((value, key) => {
        headers[key] = value;
      });
    } else if (incoming) {
      Object.assign(headers, incoming);
    }
    Object.assign(headers, fallbackHeaders, { "content-type": "application/json" });
    return timeoutFetch(fallbackUrl, { ...init, headers, body: init?.body });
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

/**
 * Creates a Solana Connection for the keeper: Helius is the primary devnet
 * RPC (it serves the full transaction history the keeper's evidence
 * recovery needs), and OrbitFlare is the automatic fallback when Helius
 * answers 429/5xx or is unreachable. OrbitFlare rejects history methods
 * (getSignaturesForAddress, getTransaction) with -32011, but those call
 * sites already treat a failure as "no evidence found", so falling back
 * keeps the open/settle loop alive instead of stalling the keeper.
 * When ORBITFLARE_API_KEY is unset there is no fallback and this behaves
 * like a plain Helius connection.
 */
export function createKeeperConnection(options: RpcConnectionOptions = {}): Connection {
  const timeoutMs = options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  const primaryUrl = getHeliusRpcUrl();
  const fallbackApiKey = getOrbitflareApiKey();
  const config: ConnectionConfig = {
    commitment: options.commitment ?? "confirmed",
    confirmTransactionInitialTimeout: timeoutMs,
    httpHeaders: {},
    fetch: fallbackApiKey
      ? createFallbackFetch(ORBITFLARE_DEVNET_RPC, getOrbitflareHeaders(), timeoutMs)
      : createTimeoutFetch(timeoutMs),
  };

  return new Connection(primaryUrl, config);
}
