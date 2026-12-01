import assert from "node:assert/strict";
import test from "node:test";
import { Connection } from "@solana/web3.js";
import {
  DEFAULT_RPC_TIMEOUT_MS,
  ORBITFLARE_DEVNET_RPC,
  ORBITFLARE_DEVNET_WS,
  PUBLIC_DEVNET_RPC,
  createRpcConnection,
  getOrbitflareHeaders,
  getRpcUrl,
} from "./index.js";

const API_KEY_ENV = "ORBITFLARE_API_KEY";

type ConnectionInternals = {
  _rpcWsEndpoint?: string;
};

function restoreApiKey(originalValue: string | undefined): void {
  if (originalValue === undefined) {
    delete process.env[API_KEY_ENV];
  } else {
    process.env[API_KEY_ENV] = originalValue;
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
  throw lastError;
}

test("uses the public devnet RPC when ORBITFLARE_API_KEY is not set", () => {
  const originalValue = process.env[API_KEY_ENV];
  delete process.env[API_KEY_ENV];
  try {
    assert.equal(getRpcUrl(), PUBLIC_DEVNET_RPC);
    assert.deepEqual(getOrbitflareHeaders(), {});
  } finally {
    restoreApiKey(originalValue);
  }
});

test("uses the Orbitflare devnet RPC and auth header when ORBITFLARE_API_KEY is set", () => {
  const originalValue = process.env[API_KEY_ENV];
  process.env[API_KEY_ENV] = "test-orbitflare-key";
  try {
    assert.equal(getRpcUrl(), ORBITFLARE_DEVNET_RPC);
    assert.deepEqual(getOrbitflareHeaders(), { "x-api-key": "test-orbitflare-key" });
  } finally {
    restoreApiKey(originalValue);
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
    restoreApiKey(originalValue);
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
    restoreApiKey(originalValue);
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
