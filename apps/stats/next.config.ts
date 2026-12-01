import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Keep the Solana/Anchor stack out of the bundler - these are server-only,
  // CJS-heavy packages loaded by the stats collector at runtime.
  serverExternalPackages: [
    "@pm-amm/sdk",
    "@solana/web3.js",
    "@anchor-lang/core",
    "@solana/spl-token",
  ],
  // Server code must import the CJS builds of externals: @pm-amm/sdk's ESM
  // build does a named `BN` import from CommonJS @anchor-lang/core, which
  // Node 22 rejects during build's page-data collection. With this flag,
  // server imports compile to require() and resolve to dist/index.cjs.
  experimental: {
    esmExternals: false,
  },
  reactStrictMode: true,
};

export default nextConfig;
