/** @type {import('next').NextConfig} */
const nextConfig = {
  // @oddsay/perp-shield ships raw TypeScript (src/index.ts) — transpile it in.
  transpilePackages: ["@oddsay/perp-shield"],
  reactStrictMode: true,
  webpack: (config) => {
    // @anchor-lang/core's browser build still references Node builtins; they
    // are unused in the browser bundle, so stub them out.
    config.resolve.fallback = {
      ...config.resolve.fallback,
      fs: false,
      net: false,
      tls: false,
      dns: false,
      child_process: false,
      "node:fs": false,
      "node:net": false,
      "node:tls": false,
    };
    return config;
  },
};

export default nextConfig;
