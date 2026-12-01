import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import {
  atomsToDecimalString,
  computePhoenixPriceSnapshot,
  DEFAULT_DEVNET_RPC_URL,
  fetchPhoenixSolUsdcPrice,
  PHOENIX_DEVNET_SOL_MINT,
  PHOENIX_DEVNET_SOL_USDC_MARKET_ADDRESS,
  PHOENIX_DEVNET_USDC_MINT,
  PHOENIX_PROGRAM_ID,
  phoenixTicksToDecimalPrice,
  type PhoenixMarketParameters,
} from "./index.js";

const devnetMarketFixture: PhoenixMarketParameters = {
  baseMint: PHOENIX_DEVNET_SOL_MINT,
  quoteMint: PHOENIX_DEVNET_USDC_MINT,
  baseDecimals: 9,
  quoteDecimals: 6,
  baseLotSize: "1000000",
  quoteLotSize: "1",
  tickSizeInQuoteAtomsPerBaseUnit: "5000",
  rawBaseUnitsPerBaseUnit: "1",
  baseLotsPerBaseUnit: "1000",
  quoteLotsPerBaseUnitPerTick: "5000",
  priceDecimalPlaces: 3,
};

test("converts Phoenix ticks and token atoms to exact decimal strings", () => {
  assert.equal(
    phoenixTicksToDecimalPrice({
      priceInTicks: "35141",
      quoteLotsPerBaseUnitPerTick: "5000",
      quoteLotSize: "1",
      quoteDecimals: 6,
      rawBaseUnitsPerBaseUnit: "1",
    }),
    "175.705",
  );
  assert.equal(
    phoenixTicksToDecimalPrice({
      priceInTicks: "35142",
      quoteLotsPerBaseUnitPerTick: "5000",
      quoteLotSize: "1",
      quoteDecimals: 6,
      rawBaseUnitsPerBaseUnit: "1",
    }),
    "175.71",
  );
  assert.equal(atomsToDecimalString("10000000", 9), "0.01");
  assert.equal(atomsToDecimalString("1500000", 6), "1.5");
  assert.equal(atomsToDecimalString("1", 6), "0.000001");
});

test("computes bid, ask, spread, size, and half-tick mid from a deterministic fixture", () => {
  const snapshot = computePhoenixPriceSnapshot({
    market: devnetMarketFixture,
    bestBid: { priceInTicks: "35140", sizeInBaseLots: "10" },
    bestAsk: { priceInTicks: "35141", sizeInBaseLots: "20" },
  });

  assert.equal(snapshot.bookStatus, "two-sided");
  assert.deepEqual(snapshot.warnings, []);
  assert.equal(snapshot.bestBid?.price, "175.7");
  assert.equal(snapshot.bestBid?.sizeBase, "0.01");
  assert.equal(snapshot.bestAsk?.price, "175.705");
  assert.equal(snapshot.bestAsk?.sizeBase, "0.02");
  assert.equal(snapshot.midPrice, "175.7025");
  assert.equal(snapshot.spread, "0.005");
});

test("represents a one-sided deterministic fixture without inventing a mid price", () => {
  const snapshot = computePhoenixPriceSnapshot({
    market: devnetMarketFixture,
    bestBid: null,
    bestAsk: { priceInTicks: "35141", sizeInBaseLots: "10" },
  });

  assert.equal(snapshot.bookStatus, "one-sided");
  assert.equal(snapshot.bestBid, null);
  assert.equal(snapshot.bestAsk?.price, "175.705");
  assert.equal(snapshot.midPrice, null);
  assert.equal(snapshot.spread, null);
  assert.deepEqual(snapshot.warnings, ["best bid is unavailable; mid price cannot be computed"]);
});

test("rejects a non-terminating price representation instead of rounding silently", () => {
  assert.throws(
    () =>
      phoenixTicksToDecimalPrice({
        priceInTicks: "1",
        quoteLotsPerBaseUnitPerTick: "1",
        quoteLotSize: "1",
        quoteDecimals: 6,
        rawBaseUnitsPerBaseUnit: "3",
      }),
    /does not terminate/,
  );
});

test("returns an error result for a malformed RPC URL", async () => {
  const result = await fetchPhoenixSolUsdcPrice("not a url");
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, "INVALID_RPC_URL");
});

test("returns an error result instead of throwing for an unreachable RPC", async () => {
  const result = await fetchPhoenixSolUsdcPrice("http://127.0.0.1:9", {
    timeoutMs: 500,
    validateCluster: false,
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.ok(
      result.error.code === "RPC_ERROR" || result.error.code === "RPC_TIMEOUT",
      `unexpected error code ${result.error.code}`,
    );
  }
});

test("returns RPC_TIMEOUT when the RPC accepts a connection but never responds", async () => {
  const server = createServer((request) => {
    request.resume();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  try {
    const address = server.address() as AddressInfo | null;
    assert.ok(address !== null);
    const result = await fetchPhoenixSolUsdcPrice(`http://127.0.0.1:${address.port}`, {
      timeoutMs: 100,
      validateCluster: false,
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, "RPC_TIMEOUT");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error === undefined ? resolve() : reject(error)));
    });
  }
});

test("returns RPC_TIMEOUT when the RPC sends headers then stalls the body", async () => {
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { "content-type": "application/json" });
    response.write("{");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  try {
    const address = server.address() as AddressInfo | null;
    assert.ok(address !== null);
    const result = await fetchPhoenixSolUsdcPrice(`http://127.0.0.1:${address.port}`, {
      timeoutMs: 100,
      validateCluster: false,
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, "RPC_TIMEOUT");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error === undefined ? resolve() : reject(error)));
    });
  }
});

test(
  "fetches the official devnet market when the network is available",
  { timeout: 20_000 },
  async () => {
    const result = await fetchPhoenixSolUsdcPrice(DEFAULT_DEVNET_RPC_URL, { timeoutMs: 5_000 });

    if (!result.ok) {
      assert.ok(
        result.error.code === "RPC_ERROR" || result.error.code === "RPC_TIMEOUT",
        `unexpected non-network failure ${result.error.code}: ${result.error.message}`,
      );
      return;
    }

    assert.equal(result.cluster, "devnet");
    assert.equal(result.marketAddress, PHOENIX_DEVNET_SOL_USDC_MARKET_ADDRESS);
    assert.equal(result.programId, PHOENIX_PROGRAM_ID);
    assert.match(result.slot, /^\d+$/);
    assert.match(result.unixTimestamp, /^\d+$/);
    assert.equal(result.market.baseMint, PHOENIX_DEVNET_SOL_MINT);
    assert.equal(result.market.quoteMint, PHOENIX_DEVNET_USDC_MINT);
    assert.equal(result.market.baseDecimals, 9);
    assert.equal(result.market.quoteDecimals, 6);
    assert.equal(result.market.baseLotSize, "1000000");
    assert.equal(result.market.quoteLotSize, "1");
    assert.equal(result.market.tickSizeInQuoteAtomsPerBaseUnit, "5000");
    assert.equal(result.market.quoteLotsPerBaseUnitPerTick, "5000");
    assert.equal(result.market.priceDecimalPlaces, 3);

    const decimalPattern = /^(0|[1-9]\d*)(\.\d+)?$/;
    if (result.bestBid !== null) {
      assert.match(result.bestBid.price, decimalPattern);
      assert.match(result.bestBid.sizeBase, decimalPattern);
    }
    if (result.bestAsk !== null) {
      assert.match(result.bestAsk.price, decimalPattern);
      assert.match(result.bestAsk.sizeBase, decimalPattern);
    }
    if (result.bestBid !== null && result.bestAsk !== null) {
      assert.equal(result.bookStatus, "two-sided");
      assert.match(result.midPrice ?? "", decimalPattern);
      assert.notEqual(result.spread, null);
    } else {
      assert.equal(result.midPrice, null);
      assert.equal(result.spread, null);
      assert.ok(result.bookStatus === "one-sided" || result.bookStatus === "empty");
      assert.ok(result.warnings.length > 0);
    }
  },
);
