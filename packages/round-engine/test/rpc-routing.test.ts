import assert from "node:assert/strict";
import test from "node:test";
import { bodyNeedsHistoryRpc, createRoutedRpcFetch } from "../src/config";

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

  for (const method of ["getSignaturesForAddress", "getTransaction", "getBlock"]) {
    await routed(HELIUS, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
    });
  }
  assert.deepEqual(calls, [HELIUS, HELIUS, HELIUS]);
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
