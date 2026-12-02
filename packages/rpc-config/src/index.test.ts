import assert from "node:assert/strict";
import test from "node:test";
import { Connection } from "@solana/web3.js";
import {
  DEFAULT_RPC_TIMEOUT_MS,
  HELIUS_DEVNET_RPC,
  ORBITFLARE_DEVNET_RPC,
  ORBITFLARE_DEVNET_WS,
  PUBLIC_DEVNET_RPC,
  createRpcConnection,
  getHeliusRpcUrl,
  getOrbitflareHeaders,
  getRpcUrl,
  redactHeliusApiKey,
} from "./index.js";

const API_KEY_ENV = "ORBITFLARE_API_KEY";
const HELIUS_KEY_ENV = "HELIUS_API_KEY";

type ConnectionInternals = {
  _rpcWsEndpoint?: string;
};

function restoreEnv(name: string, originalValue: string | undefined): void {
  if (originalValue === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = originalValue;
  }
}

interface RpcHealthResponse {
  result?: string;
  error?: {
    message?: string;
  };
}

async function requestRpcHealth(
  rpcUrl: string,
  headers: Record<string, string> = {},
): Promise<string> {
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
    signal: AbortSignal.timeout(5_000),
  });
  const body = (await response.json()) as RpcHealthResponse;
  if (!response.ok) {
    throw new Error(`getHealth HTTP ${response.status}`);
  }
  if (body.error) {
    throw new Error(body.error.message ?? "getHealth RPC error");
  }
  return body.result ?? "missing result";
}

async function getHealthWithRetry(
  rpcUrl: string,
  headers: Record<string, string> = {},
  attempts = 3,
): Promise<string> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await requestRpcHealth(rpcUrl, headers);
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 500));
      }
    }
  }
  throw lastError instanceof Error
    ? // The keyed Helius URL carries the credential; upstream or transport
      // error text could echo it into test diagnostics, so redact at the
      // single sink where failures surface.
      new Error(redactHeliusApiKey(lastError.message))
    : new Error(redactHeliusApiKey(String(lastError)));
}

test("uses the public devnet RPC when ORBITFLARE_API_KEY is not set", () => {
  const originalValue = process.env[API_KEY_ENV];
  delete process.env[API_KEY_ENV];
  try {
    assert.equal(getRpcUrl(), PUBLIC_DEVNET_RPC);
    assert.deepEqual(getOrbitflareHeaders(), {});
  } finally {
    restoreEnv(API_KEY_ENV, originalValue);
  }
});

test("uses the Orbitflare devnet RPC and auth header when ORBITFLARE_API_KEY is set", () => {
  const originalValue = process.env[API_KEY_ENV];
  process.env[API_KEY_ENV] = "test-orbitflare-key";
  try {
    assert.equal(getRpcUrl(), ORBITFLARE_DEVNET_RPC);
    assert.deepEqual(getOrbitflareHeaders(), { "x-api-key": "test-orbitflare-key" });
  } finally {
    restoreEnv(API_KEY_ENV, originalValue);
  }
});

test("uses the public devnet RPC when HELIUS_API_KEY is not set", () => {
  const originalValue = process.env[HELIUS_KEY_ENV];
  delete process.env[HELIUS_KEY_ENV];
  try {
    assert.equal(getHeliusRpcUrl(), PUBLIC_DEVNET_RPC);
  } finally {
    restoreEnv(HELIUS_KEY_ENV, originalValue);
  }
});

test("uses the Helius devnet RPC when HELIUS_API_KEY is set", () => {
  const originalValue = process.env[HELIUS_KEY_ENV];
  process.env[HELIUS_KEY_ENV] = "test-helius-key";
  try {
    assert.equal(getHeliusRpcUrl(), `${HELIUS_DEVNET_RPC}/?api-key=test-helius-key`);
  } finally {
    restoreEnv(HELIUS_KEY_ENV, originalValue);
  }
});

test("encodes the Helius API key into the query string", () => {
  const originalValue = process.env[HELIUS_KEY_ENV];
  process.env[HELIUS_KEY_ENV] = "test key&?";
  try {
    assert.equal(getHeliusRpcUrl(), `${HELIUS_DEVNET_RPC}/?api-key=test+key%26%3F`);
  } finally {
    restoreEnv(HELIUS_KEY_ENV, originalValue);
  }
});

test("redacts the raw Helius API key", () => {
  const originalValue = process.env[HELIUS_KEY_ENV];
  process.env[HELIUS_KEY_ENV] = "test key&?";
  try {
    assert.equal(
      redactHeliusApiKey(`echoed url: ${HELIUS_DEVNET_RPC}/?api-key=test key&? failed`),
      "echoed url: https://devnet.helius-rpc.com/?api-key=[redacted] failed",
    );
  } finally {
    restoreEnv(HELIUS_KEY_ENV, originalValue);
  }
});

test("redacts the form-encoded Helius API key the URL builder serializes", () => {
  const originalValue = process.env[HELIUS_KEY_ENV];
  process.env[HELIUS_KEY_ENV] = "test key&?";
  try {
    assert.equal(
      redactHeliusApiKey(`echoed url: ${getHeliusRpcUrl()} failed`),
      "echoed url: https://devnet.helius-rpc.com/?api-key=[redacted] failed",
    );
  } finally {
    restoreEnv(HELIUS_KEY_ENV, originalValue);
  }
});

test("redacts the encodeURIComponent form of the Helius API key", () => {
  const originalValue = process.env[HELIUS_KEY_ENV];
  process.env[HELIUS_KEY_ENV] = "test key&?";
  try {
    assert.equal(
      redactHeliusApiKey("echoed api-key=test%20key%26%3F failed"),
      "echoed api-key=[redacted] failed",
    );
  } finally {
    restoreEnv(HELIUS_KEY_ENV, originalValue);
  }
});

test("redacts keys with characters that encodeURIComponent leaves bare", () => {
  const originalValue = process.env[HELIUS_KEY_ENV];
  process.env[HELIUS_KEY_ENV] = "key!'()*~";
  try {
    assert.equal(
      redactHeliusApiKey(`echoed url: ${getHeliusRpcUrl()} failed`),
      "echoed url: https://devnet.helius-rpc.com/?api-key=[redacted] failed",
    );
  } finally {
    restoreEnv(HELIUS_KEY_ENV, originalValue);
  }
});

test("returns text unchanged when no Helius API key is set", () => {
  const originalValue = process.env[HELIUS_KEY_ENV];
  delete process.env[HELIUS_KEY_ENV];
  try {
    assert.equal(redactHeliusApiKey("nothing to redact"), "nothing to redact");
  } finally {
    restoreEnv(HELIUS_KEY_ENV, originalValue);
  }
});

test("creates a web3.js Connection with the documented default timeout", () => {
  const originalValue = process.env[API_KEY_ENV];
  delete process.env[API_KEY_ENV];
  try {
    const connection = createRpcConnection();
    assert.ok(connection instanceof Connection);
    assert.equal(
      (connection as unknown as ConnectionInternals)._rpcWsEndpoint,
      "wss://api.devnet.solana.com",
    );
    assert.equal(DEFAULT_RPC_TIMEOUT_MS, 10_000);
  } finally {
    restoreEnv(API_KEY_ENV, originalValue);
  }
});

test("configures an authenticated Orbitflare WebSocket endpoint when a key is set", () => {
  const originalValue = process.env[API_KEY_ENV];
  process.env[API_KEY_ENV] = "test-orbitflare-key";
  try {
    const connection = createRpcConnection();
    assert.equal(
      (connection as unknown as ConnectionInternals)._rpcWsEndpoint,
      `${ORBITFLARE_DEVNET_WS}/?api_key=test-orbitflare-key`,
    );
  } finally {
    restoreEnv(API_KEY_ENV, originalValue);
  }
});

test("does not follow RPC redirects that could forward credentials cross-origin", async () => {
  const originalFetch = globalThis.fetch;
  let observedRedirect: RequestRedirect | undefined;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    observedRedirect = init?.redirect;
    const request = JSON.parse(String(init?.body)) as { id?: number | string };
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: request.id,
        result: { "solana-core": "1.18.0" },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    assert.deepEqual(await createRpcConnection().getVersion(), { "solana-core": "1.18.0" });
    assert.equal(observedRedirect, "manual");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("public devnet RPC reports healthy", { timeout: 20_000 }, async () => {
  assert.equal(await getHealthWithRetry(PUBLIC_DEVNET_RPC), "ok");
});

const hasOrbitflareKey = Boolean(process.env[API_KEY_ENV]?.trim());

test(
  "Orbitflare devnet RPC reports healthy when ORBITFLARE_API_KEY is set",
  { skip: hasOrbitflareKey ? false : "ORBITFLARE_API_KEY is not set", timeout: 20_000 },
  async () => {
    assert.equal(await getHealthWithRetry(getRpcUrl(), getOrbitflareHeaders()), "ok");
  },
);

const hasHeliusKey = Boolean(process.env[HELIUS_KEY_ENV]?.trim());

test(
  "Helius devnet RPC reports healthy when HELIUS_API_KEY is set",
  { skip: hasHeliusKey ? false : "HELIUS_API_KEY is not set", timeout: 20_000 },
  async () => {
    assert.equal(await getHealthWithRetry(getHeliusRpcUrl()), "ok");
  },
);
