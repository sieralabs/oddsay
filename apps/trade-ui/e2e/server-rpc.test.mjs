import assert from "node:assert/strict";
import test from "node:test";

import {
  HELIUS_DEVNET_RPC,
  ORBITFLARE_DEVNET_RPC,
  PUBLIC_DEVNET_RPC,
  redactSecrets,
  serverRpcChain,
} from "../src/lib/server-rpc.ts";

function withEnv(vars, fn) {
  const prev = {};
  for (const k of Object.keys(vars)) {
    prev[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("serverRpcChain puts OrbitFlare first for non-history when both keys are set", () => {
  withEnv(
    { ORBITFLARE_API_KEY: "orb-123", HELIUS_API_KEY: "hel 456", ODDSAY_DEVNET_RPC: undefined },
    () => {
      const chain = serverRpcChain({ needsHistory: false });
      assert.equal(chain.length, 3);
      assert.equal(chain[0].url, ORBITFLARE_DEVNET_RPC);
      assert.deepEqual(chain[0].headers, { "x-api-key": "orb-123" });
      assert.ok(chain[1].url.startsWith(HELIUS_DEVNET_RPC));
      assert.equal(chain[2].url, PUBLIC_DEVNET_RPC);
      assert.equal(
        redactSecrets("err orb-123 and hel+456 and hel%20456", chain[0].secrets),
        "err [redacted] and [redacted] and [redacted]",
      );
    },
  );
});

test("serverRpcChain skips OrbitFlare and puts Helius first for history queries", () => {
  withEnv(
    { ORBITFLARE_API_KEY: "orb-123", HELIUS_API_KEY: "hel-456", ODDSAY_DEVNET_RPC: undefined },
    () => {
      const chain = serverRpcChain({ needsHistory: true });
      assert.equal(chain.length, 2);
      assert.ok(chain[0].url.startsWith(HELIUS_DEVNET_RPC));
      assert.equal(chain[1].url, PUBLIC_DEVNET_RPC);
    },
  );
});

test("serverRpcChain places ODDSAY_DEVNET_RPC override first when set", () => {
  withEnv(
    {
      ORBITFLARE_API_KEY: "orb-123",
      HELIUS_API_KEY: "hel-456",
      ODDSAY_DEVNET_RPC: "https://custom.devnet.example/rpc",
    },
    () => {
      const chain = serverRpcChain({ needsHistory: false });
      assert.equal(chain[0].url, "https://custom.devnet.example/rpc");
      assert.equal(chain[1].url, ORBITFLARE_DEVNET_RPC);
    },
  );
});

test("redactSecrets scrubs URLSearchParams-encoded special characters from both chain and target", () => {
  withEnv(
    { ORBITFLARE_API_KEY: "orb-1", HELIUS_API_KEY: "a b!'()*~", ODDSAY_DEVNET_RPC: undefined },
    () => {
      const chain = serverRpcChain({ needsHistory: false });
      const formEncoded = new URLSearchParams({ "api-key": "a b!'()*~" })
        .toString()
        .slice("api-key=".length);
      assert.equal(
        redactSecrets(
          `failed at https://devnet.helius-rpc.com/?api-key=${formEncoded}`,
          chain[0].secrets,
        ),
        "failed at https://devnet.helius-rpc.com/?api-key=[redacted]",
      );
    },
  );
});
