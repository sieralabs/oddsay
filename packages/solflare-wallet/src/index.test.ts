import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import {
  connectSolflare,
  disconnectSolflare,
  getSolflarePublicKey,
  isSolflareAvailable,
  signTransactionWithSolflare,
  SolflareWalletError,
} from "./index.js";

const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";

type TestTransaction = {
  recentBlockhash: string;
  signatures: string[];
};

function installProvider(provider: unknown, useSolanaFallback = false): void {
  const win: Record<string, unknown> = {};
  win[useSolanaFallback ? "solana" : "solflare"] = provider;
  (globalThis as { window?: unknown }).window = win;
}

function uninstallWindow(): void {
  delete (globalThis as { window?: unknown }).window;
}

function baseProvider() {
  const key = { toBase58: () => SYSTEM_PROGRAM_ID };
  const provider: Record<string, unknown> = {
    isSolflare: true,
    isConnected: false,
    publicKey: null,
    connect: async () => {
      provider.isConnected = true;
      provider.publicKey = key;
    },
    disconnect: async () => {
      provider.isConnected = false;
      provider.publicKey = null;
    },
    signTransaction: async (transaction: unknown) => {
      const unsigned = transaction as TestTransaction;
      return { ...unsigned, signatures: ["signed-by-solflare"] };
    },
  };
  return provider;
}

afterEach(() => {
  uninstallWindow();
});

test("reports unavailable and null when no browser provider exists", () => {
  uninstallWindow();

  assert.equal(isSolflareAvailable(), false);
  assert.equal(getSolflarePublicKey(), null);
});

test("detects window.solflare and the window.solana Solflare fallback", () => {
  installProvider(baseProvider());
  assert.equal(isSolflareAvailable(), true);

  installProvider(baseProvider(), true);
  assert.equal(isSolflareAvailable(), true);
});

test("connects successfully and exposes the connected base58 public key", async () => {
  installProvider(baseProvider());

  const publicKey = await connectSolflare();

  assert.equal(publicKey, SYSTEM_PROGRAM_ID);
  assert.equal(getSolflarePublicKey(), SYSTEM_PROGRAM_ID);
});

test("rejects with USER_REJECTED when the user declines connection", async () => {
  const provider = baseProvider();
  provider.connect = async () => {
    const error = new Error("User rejected the request") as Error & { code: number };
    error.code = 4001;
    throw error;
  };
  installProvider(provider);

  await assert.rejects(connectSolflare(), (error: unknown) => {
    assert.ok(error instanceof SolflareWalletError);
    assert.equal(error.code, "USER_REJECTED");
    return true;
  });
});

test("rejects clearly when connecting without Solflare installed", async () => {
  uninstallWindow();

  await assert.rejects(connectSolflare(), (error: unknown) => {
    assert.ok(error instanceof SolflareWalletError);
    assert.equal(error.code, "NOT_INSTALLED");
    return true;
  });
});

test("rejects a base58-looking key that does not decode to 32 bytes", async () => {
  const provider = baseProvider();
  provider.connect = async () => {
    provider.isConnected = true;
    provider.publicKey = "1".repeat(33);
  };
  installProvider(provider);

  await assert.rejects(connectSolflare(), (error: unknown) => {
    assert.ok(error instanceof SolflareWalletError);
    assert.equal(error.code, "INVALID_PUBLIC_KEY");
    return true;
  });
});

test("disconnects an explicitly connected provider even when its key is invalid", async () => {
  const provider = baseProvider();
  let disconnectCalls = 0;
  provider.connect = async () => {
    provider.isConnected = true;
    provider.publicKey = "bad";
  };
  provider.disconnect = async () => {
    disconnectCalls += 1;
    provider.isConnected = false;
    provider.publicKey = null;
  };
  installProvider(provider);

  await assert.rejects(connectSolflare(), (error: unknown) => {
    assert.ok(error instanceof SolflareWalletError);
    assert.equal(error.code, "INVALID_PUBLIC_KEY");
    return true;
  });
  await disconnectSolflare();

  assert.equal(disconnectCalls, 1);
  assert.equal(getSolflarePublicKey(), null);
});

test("disconnects cleanly and clears the exposed public key", async () => {
  installProvider(baseProvider());
  await connectSolflare();

  await disconnectSolflare();

  assert.equal(getSolflarePublicKey(), null);
});

test("signs a transaction through the connected provider", async () => {
  installProvider(baseProvider());
  await connectSolflare();
  const transaction: TestTransaction = {
    recentBlockhash: "devnet-blockhash",
    signatures: [],
  };

  const signed = await signTransactionWithSolflare(transaction);

  assert.deepEqual(signed, {
    recentBlockhash: "devnet-blockhash",
    signatures: ["signed-by-solflare"],
  });
});

test("rejects signing when Solflare is not connected", async () => {
  installProvider(baseProvider());

  await assert.rejects(signTransactionWithSolflare({}), (error: unknown) => {
    assert.ok(error instanceof SolflareWalletError);
    assert.equal(error.code, "NOT_CONNECTED");
    return true;
  });
});

test("rejects signing when Solflare is not installed", async () => {
  uninstallWindow();

  await assert.rejects(signTransactionWithSolflare({}), (error: unknown) => {
    assert.ok(error instanceof SolflareWalletError);
    assert.equal(error.code, "NOT_INSTALLED");
    return true;
  });
});
