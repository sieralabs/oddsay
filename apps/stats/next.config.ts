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
  reactStrictMode: true,
};

export default nextConfig;
