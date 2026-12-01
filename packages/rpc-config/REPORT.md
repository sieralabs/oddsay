# @oddsay/rpc-config report

## Built

- Added a standalone TypeScript ESM workspace package at `packages/rpc-config`.
- Exported `ORBITFLARE_DEVNET_RPC`, `PUBLIC_DEVNET_RPC`, `DEFAULT_RPC_TIMEOUT_MS`, `getRpcUrl()`, `getOrbitflareHeaders()`, and `createRpcConnection()`.
- OrbitFlare is selected only when `ORBITFLARE_API_KEY` is present; otherwise the package falls back to the public Solana devnet RPC.
- OrbitFlare authentication uses the `x-api-key` header. The API key is environment-only and is not stored in this repository.
- `createRpcConnection()` returns a `@solana/web3.js` `Connection` with a documented 10,000 ms default timeout for HTTP RPC calls and transaction confirmation.
- Added package documentation in `README.md` and tests in `src/index.test.ts`.

## Test evidence

Local verification was run on the VPS in `/root/solana-nonstop/worktrees/agent2-rpc`; every command passed:

- PASS `npm run typecheck`
- PASS `npm run lint`
- PASS `npm run build`
- PASS `npm run test` with `ORBITFLARE_API_KEY` provided from the VPS-only license file at runtime: 5 tests passed, 0 failed, 0 skipped
- PASS `npm run format`
- PASS `npm ci` followed by the compiled package test suite on Node 22: 5 tests passed, 0 failed, 0 skipped

The test suite covers public fallback selection, OrbitFlare URL and header selection when a key is present, connection construction, a live public devnet `getHealth` check, and a live OrbitFlare `getHealth` check when the environment key is available. A no-key run also passed with 4 tests passed and the OrbitFlare live check skipped. No license key value is included in this report.
