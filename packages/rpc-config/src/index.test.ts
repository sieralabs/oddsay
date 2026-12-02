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

const RPC_URL_ENV = "ODDSAY_RPC_URL";

/**
 * Clears both RPC configuration variables for the duration of one test and
 * restores them afterwards, so no test outcome depends on the runner's env.
 */
function withRpcEnvCleared<T>(fn: () => T): T {
  const helius = process.env[HELIUS_KEY_ENV];
  const override = process.env[RPC_URL_ENV];
  delete process.env[HELIUS_KEY_ENV];
  delete process.env[RPC_URL_ENV];
  try {
    return fn();
  } finally {
    restoreEnv(HELIUS_KEY_ENV, helius);
    restoreEnv(RPC_URL_ENV, override);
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

test("throws loudly when neither ODDSAY_RPC_URL nor HELIUS_API_KEY is set", () => {
  withRpcEnvCleared(() => {
    assert.throws(() => getHeliusRpcUrl(), /ODDSAY_RPC_URL/);
    assert.throws(() => getHeliusRpcUrl(), /HELIUS_API_KEY/);
    assert.throws(() => getHeliusRpcUrl(), /not a fallback/);
  });
});

test("honors ODDSAY_RPC_URL when set", () => {
  withRpcEnvCleared(() => {
    process.env[RPC_URL_ENV] = "https://devnet.helius-rpc.com/?api-key=override-key";
    assert.equal(getHeliusRpcUrl(), "https://devnet.helius-rpc.com/?api-key=override-key");
  });
});

test("ODDSAY_RPC_URL takes precedence over HELIUS_API_KEY", () => {
  withRpcEnvCleared(() => {
    process.env[RPC_URL_ENV] = "https://example.test/rpc?api-key=override-key";
    process.env[HELIUS_KEY_ENV] = "test-helius-key";
    assert.equal(getHeliusRpcUrl(), "https://example.test/rpc?api-key=override-key");
  });
});

test("no configuration path can silently reach the public devnet RPC", () => {
  withRpcEnvCleared(() => {
    // keyless: throws rather than falling back
    assert.throws(() => getHeliusRpcUrl());
    // keyed: always the Helius endpoint, never the public one
    process.env[HELIUS_KEY_ENV] = "test-helius-key";
    assert.notEqual(getHeliusRpcUrl(), PUBLIC_DEVNET_RPC);
    assert.ok(getHeliusRpcUrl().startsWith(HELIUS_DEVNET_RPC));
    // override: exactly what the operator configured
    process.env[RPC_URL_ENV] = "https://example.test/custom";
    assert.equal(getHeliusRpcUrl(), "https://example.test/custom");
  });
});

test("redacts both keys when HELIUS_API_KEY and the override key differ", () => {
  withRpcEnvCleared(() => {
    process.env[HELIUS_KEY_ENV] = "helius-secret";
    process.env[RPC_URL_ENV] = "https://devnet.helius-rpc.com/?api-key=override-secret";
    assert.equal(
      redactHeliusApiKey("echo helius-secret then override-secret"),
      "echo [redacted] then [redacted]",
    );
  });
});

test("redacts encoded and decoded userinfo forms without throwing", () => {
  withRpcEnvCleared(() => {
    process.env[RPC_URL_ENV] = "https://user:pass%20word@example.test/rpc";
    assert.equal(
      redactHeliusApiKey("echo pass%20word and pass word"),
      "echo [redacted] and [redacted]",
    );
  });
});

test("redaction never throws on malformed percent-encoding in userinfo", () => {
  withRpcEnvCleared(() => {
    process.env[RPC_URL_ENV] = "https://user:bad%zz@example.test/rpc";
    assert.equal(redactHeliusApiKey("echo bad%zz here"), "echo [redacted] here");
  });
});

test("redacts userinfo credentials embedded in the override URL", () => {
  withRpcEnvCleared(() => {
    process.env[RPC_URL_ENV] = "https://user-secret:pass-secret@example.test/rpc";
    const out = redactHeliusApiKey("echo user-secret and pass-secret here");
    assert.equal(out, "echo [redacted] and [redacted] here");
  });
});

test("redacts the raw encoded api-key exactly as written in the override URL", () => {
  withRpcEnvCleared(() => {
    process.env[RPC_URL_ENV] = "https://devnet.helius-rpc.com/?api-key=ab%20cd";
    assert.equal(
      redactHeliusApiKey("echoed api-key=ab%20cd verbatim"),
      "echoed api-key=[redacted] verbatim",
    );
  });
});

test("redacts the api-key embedded in ODDSAY_RPC_URL when HELIUS_API_KEY is unset", () => {
  withRpcEnvCleared(() => {
    process.env[RPC_URL_ENV] = "https://devnet.helius-rpc.com/?api-key=override secret&x=1";
    assert.equal(
      redactHeliusApiKey("upstream echo: api-key=override secret failed"),
      "upstream echo: api-key=[redacted] failed",
    );
  });
});

test("uses the Helius devnet RPC when HELIUS_API_KEY is set", () => {
  withRpcEnvCleared(() => {
    process.env[HELIUS_KEY_ENV] = "test-helius-key";
    assert.equal(getHeliusRpcUrl(), `${HELIUS_DEVNET_RPC}/?api-key=test-helius-key`);
  });
});

test("encodes the Helius API key into the query string", () => {
  withRpcEnvCleared(() => {
    process.env[HELIUS_KEY_ENV] = "test key&?";
    assert.equal(getHeliusRpcUrl(), `${HELIUS_DEVNET_RPC}/?api-key=test+key%26%3F`);
  });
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
  const originalOverride = process.env[RPC_URL_ENV];
  delete process.env[RPC_URL_ENV];
  process.env[HELIUS_KEY_ENV] = "test key&?";
  try {
    assert.equal(
      redactHeliusApiKey(`echoed url: ${getHeliusRpcUrl()} failed`),
      "echoed url: https://devnet.helius-rpc.com/?api-key=[redacted] failed",
    );
  } finally {
    restoreEnv(HELIUS_KEY_ENV, originalValue);
    restoreEnv(RPC_URL_ENV, originalOverride);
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
  const originalOverride = process.env[RPC_URL_ENV];
  delete process.env[RPC_URL_ENV];
  process.env[HELIUS_KEY_ENV] = "key!'()*~";
  try {
    assert.equal(
      redactHeliusApiKey(`echoed url: ${getHeliusRpcUrl()} failed`),
      "echoed url: https://devnet.helius-rpc.com/?api-key=[redacted] failed",
    );
  } finally {
    restoreEnv(HELIUS_KEY_ENV, originalValue);
    restoreEnv(RPC_URL_ENV, originalOverride);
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
