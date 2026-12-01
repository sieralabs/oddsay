/**
 * Server-only factory for the pm-AMM client.
 *
 * The kit documents the pitfall: `@anchor-lang/core` is CommonJS and the
 * SDK's ESM build (`dist/index.js`) does a named `BN` import from it, which
 * Node 22 rejects ("Named export 'BN' not found"). The CJS build
 * (`dist/index.cjs`, what `require("@pm-amm/sdk")` resolves to) has no such
 * problem. This module therefore loads the SDK and web3.js through
 * `createRequire` so the production server (and `next build`'s page-data
 * collection) always use the CJS builds on every Node version.
 */
import { createRequire } from "node:module";
import type { PmAmmClient } from "@pm-amm/sdk";
import type { Connection, PublicKey } from "@solana/web3.js";

interface Loaded {
  createClient: (
    connection: Connection,
    programId: PublicKey,
    collateral: PublicKey,
  ) => PmAmmClient;
  connection: new (url: string, commitment: "confirmed") => Connection;
  publicKey: new (value: string) => PublicKey;
}

let loaded: Loaded | null = null;

function load(): Loaded {
  if (loaded) return loaded;
  const nodeRequire = createRequire(`${process.cwd()}/index.js`);
  // Resolves to dist/index.cjs (CJS build) per the package "exports" map.
  const sdk = nodeRequire("@pm-amm/sdk") as typeof import("@pm-amm/sdk");
  const web3 = nodeRequire("@solana/web3.js") as typeof import("@solana/web3.js");
  loaded = {
    createClient: (connection, programId, collateral) =>
      sdk.PmAmmClient.readOnly(connection, programId, collateral),
    connection: web3.Connection as unknown as new (
      url: string,
      commitment: "confirmed",
    ) => Connection,
    publicKey: web3.PublicKey as unknown as new (value: string) => PublicKey,
  };
  return loaded;
}

/** Read-only pm-AMM client bound to the given cluster constants. */
export function createPmAmmClient(
  rpcUrl: string,
  programId: string,
  collateralMint: string,
): PmAmmClient {
  const { createClient, connection, publicKey } = load();
  return createClient(
    new connection(rpcUrl, "confirmed"),
    new publicKey(programId),
    new publicKey(collateralMint),
  );
}
