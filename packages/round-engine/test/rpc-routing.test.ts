import assert from "node:assert/strict";
import test from "node:test";
import { bodyNeedsHistoryRpc, createConnection, createRoutedRpcFetch } from "../src/config";

const HELIUS = "https://devnet.helius-rpc.com/?api-key=secret-helius";
const ORBIT = "https://devnet.rpc.orbitflare.com";
const ORBIT_HEADERS = { "x-api-key": "secret-orbit" };

test("bodyNeedsHistoryRpc identifies archival methods and batches", () => {
  assert.equal(bodyNeedsHistoryRpc(JSON.stringify({ method: "getAccountInfo" })), false);
  assert.equal(bodyNeedsHistoryRpc(JSON.stringify({ method: "sendTransaction" })), false);
  assert.equal(bodyNeedsHistoryRpc(JSON.stringify({ method: "getSignaturesForAddress" })), true);
  assert.equal(bodyNeedsHistoryRpc(JSON.stringify({ method: "getBlock" })), true);
  assert.equal(
    bodyNeedsHistoryRpc(
      JSON.stringify([{ method: "getAccountInfo" }, { method: "getParsedTransaction" }]),
    ),
    true,
  );
  assert.equal(bodyNeedsHistoryRpc("not-json"), false);
});

test("createRoutedRpcFetch sends non-history calls to OrbitFlare first and strips Orbit key when falling back to Helius", async () => {
  const calls: Array<{ url: string; apiKey: string | null }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const h = new Headers(init?.headers);
    calls.push({ url: String(input), apiKey: h.get("x-api-key") });
    if (String(input) === ORBIT) {
      return new Response("rate limited", { status: 429 });
    }
    return Response.json({ jsonrpc: "2.0", result: "ok", id: 1 });
  };

  const routed = createRoutedRpcFetch({
    heliusUrl: HELIUS,
    orbitflareUrl: ORBIT,
    orbitflareHeaders: ORBIT_HEADERS,
    fetchImpl,
  });

  const res = await routed(HELIUS, {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo" }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(calls, [
    { url: ORBIT, apiKey: "secret-orbit" },
    { url: HELIUS, apiKey: null },
  ]);
});

test("createRoutedRpcFetch sends history/block calls to Helius first without fallback on 200", async () => {
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    calls.push(String(input));
    return Response.json({ jsonrpc: "2.0", result: [], id: 1 });
  };

  const routed = createRoutedRpcFetch({
    heliusUrl: HELIUS,
    orbitflareUrl: ORBIT,
    orbitflareHeaders: ORBIT_HEADERS,
    fetchImpl,
  });

  for (const method of [
    "getSignaturesForAddress",
    "getTransaction",
    "getBlock",
    "getBlocks",
    "getBlocksWithLimit",
  ]) {
    await routed(HELIUS, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
    });
  }
  assert.deepEqual(calls, [HELIUS, HELIUS, HELIUS, HELIUS, HELIUS]);
});

test("createRoutedRpcFetch does not retry simulation errors (-32002) on Helius, only -32011", async () => {
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push(String(input));
    const parsed = JSON.parse(String(init?.body));
    if (parsed.method === "sendTransaction") {
      return Response.json({
        jsonrpc: "2.0",
        error: { code: -32002, message: "sim failed" },
        id: 1,
      });
    }
    if (String(input) === ORBIT) {
      return Response.json({
        jsonrpc: "2.0",
        error: { code: -32011, message: "unsupported" },
        id: 1,
      });
    }
    return Response.json({ jsonrpc: "2.0", result: "ok", id: 1 });
  };

  const routed = createRoutedRpcFetch({
    heliusUrl: HELIUS,
    orbitflareUrl: ORBIT,
    orbitflareHeaders: ORBIT_HEADERS,
    fetchImpl,
  });

  await routed(HELIUS, {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sendTransaction" }),
  });
  assert.deepEqual(calls, [ORBIT]);

  calls.length = 0;
  await routed(HELIUS, {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "someFutureHistoryMethod" }),
  });
  assert.deepEqual(calls, [ORBIT, HELIUS]);
});

function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void> | void) {
  const prev: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) {
    prev[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  return Promise.resolve(fn()).finally(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

test("createConnection sends both live and history calls to explicit ODDSAY_RPC_URL even when ORBITFLARE_API_KEY is set", async () => {
  await withEnv(
    {
      ODDSAY_RPC_URL: "http://127.0.0.1:8899/",
      ORBITFLARE_API_KEY: "secret-orbit",
      HELIUS_API_KEY: "secret-helius",
    },
    async () => {
      const seenUrls: string[] = [];
      const fetchImpl: typeof fetch = async (input) => {
        seenUrls.push(String(input));
        return Response.json({ jsonrpc: "2.0", result: null, id: 1 });
      };
      const conn = createConnection({ fetchImpl });
      assert.equal(conn.rpcEndpoint, "http://127.0.0.1:8899/");
      // Call through the connection custom fetch directly for both live and history methods.
      const rpcFetch = conn as unknown as {
        _rpcRequest: (m: string, args: unknown[]) => Promise<unknown>;
      };
      await rpcFetch._rpcRequest("getAccountInfo", ["11111111111111111111111111111111"]);
      await rpcFetch._rpcRequest("getSignaturesForAddress", ["11111111111111111111111111111111"]);
      assert.ok(seenUrls.length >= 2);
      assert.ok(seenUrls.every((u) => u === "http://127.0.0.1:8899/"));
    },
  );
});

test("createConnection routes live calls to OrbitFlare and history calls to Helius when ODDSAY_RPC_URL is unset", async () => {
  await withEnv(
    {
      ODDSAY_RPC_URL: undefined,
      ORBITFLARE_API_KEY: "secret-orbit",
      HELIUS_API_KEY: "secret-helius",
    },
    async () => {
      const seenUrls: string[] = [];
      const fetchImpl: typeof fetch = async (input) => {
        seenUrls.push(String(input));
        return Response.json({ jsonrpc: "2.0", result: null, id: 1 });
      };
      const conn = createConnection({ fetchImpl });
      const rpcFetch = conn as unknown as {
        _rpcRequest: (m: string, args: unknown[]) => Promise<unknown>;
      };
      await rpcFetch._rpcRequest("getAccountInfo", ["11111111111111111111111111111111"]);
      await rpcFetch._rpcRequest("getSignaturesForAddress", ["11111111111111111111111111111111"]);
      assert.deepEqual(seenUrls, [
        "https://devnet.rpc.orbitflare.com",
        "https://devnet.helius-rpc.com/?api-key=secret-helius",
      ]);
    },
  );
});

test("createRoutedRpcFetch rethrows timeout/abort errors without hitting fallback", async () => {
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    calls.push(String(input));
    const err = new Error("timed out");
    err.name = "TimeoutError";
    throw err;
  };
  const routed = createRoutedRpcFetch({
    heliusUrl: HELIUS,
    orbitflareUrl: ORBIT,
    orbitflareHeaders: ORBIT_HEADERS,
    fetchImpl,
  });
  await assert.rejects(
    routed(HELIUS, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo" }),
    }),
    { name: "TimeoutError" },
  );
  assert.deepEqual(calls, [ORBIT]);
});

test("createRoutedRpcFetch falls back on OrbitFlare body-read failure but not invalid JSON", async () => {
  const calls: string[] = [];
  let mode: "stream-fail" | "bad-json" = "stream-fail";
  const fetchImpl: typeof fetch = async (input) => {
    calls.push(String(input));
    if (String(input) === ORBIT) {
      if (mode === "stream-fail") {
        return {
          ok: true,
          status: 200,
          clone: () => ({
            text: async () => {
              throw new Error("socket reset during body read");
            },
          }),
        } as unknown as Response;
      }
      return new Response("not-json", { status: 200 });
    }
    return Response.json({ jsonrpc: "2.0", result: "helius-ok", id: 1 });
  };
  const routed = createRoutedRpcFetch({
    heliusUrl: HELIUS,
    orbitflareUrl: ORBIT,
    orbitflareHeaders: ORBIT_HEADERS,
    fetchImpl,
  });

  const r1 = await routed(HELIUS, {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo" }),
  });
  assert.equal(r1.status, 200);
  assert.deepEqual(calls, [ORBIT, HELIUS]);

  calls.length = 0;
  mode = "bad-json";
  const r2 = await routed(HELIUS, {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "getAccountInfo" }),
  });
  assert.equal(await r2.text(), "not-json");
  assert.deepEqual(calls, [ORBIT]);
});
