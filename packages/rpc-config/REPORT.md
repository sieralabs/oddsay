# @oddsay/rpc-config report

## Built

- Added a standalone TypeScript ESM workspace package at `packages/rpc-config`.
- Exported `ORBITFLARE_DEVNET_RPC`, `PUBLIC_DEVNET_RPC`, `DEFAULT_RPC_TIMEOUT_MS`, `getRpcUrl()`, `getOrbitflareHeaders()`, and `createRpcConnection()`.
- OrbitFlare is selected only when `ORBITFLARE_API_KEY` is present; otherwise the package falls back to the public Solana devnet RPC.
- OrbitFlare authentication uses the `x-api-key` header. The API key is environment-only and is not stored in this repository.
- `createRpcConnection()` returns a `@solana/web3.js` `Connection` with a documented 10,000 ms default timeout per HTTP fetch attempt. web3.js retries can make a complete RPC call take longer. RPC redirects are not followed, so credentials cannot be forwarded cross-origin by a redirect. The value is also used for `confirmTransactionInitialTimeout`, which applies only to legacy signature-only transaction confirmation; object-based confirmation callers must use an `abortSignal` for a wall-clock deadline. When keyed, the separate WebSocket client uses the secure OrbitFlare `wss` endpoint with the key supplied only at runtime as an `api_key` URL parameter.
- Added package documentation in `README.md` and tests in `src/index.test.ts`.

## Test evidence

Local verification was run on the VPS in `/root/solana-nonstop/worktrees/agent2-rpc`; every command passed:

- PASS `npm run typecheck`
- PASS `npm run lint`
- PASS `npm run build`
- PASS `npm run test` with `ORBITFLARE_API_KEY` provided from the VPS-only license file at runtime: 7 tests passed, 0 failed, 0 skipped
- PASS `npm run format`
- PASS `npm ci` followed by the compiled package test suite on Node 22: 7 tests passed, 0 failed, 0 skipped
- PASS live OrbitFlare WebSocket handshake check over `wss` using the VPS-only license key supplied at runtime

The test suite covers public fallback selection, OrbitFlare URL and header selection when a key is present, connection construction, a live public devnet `getHealth` check, and a live OrbitFlare `getHealth` check when the environment key is available. A no-key run also passed with 6 tests passed and the OrbitFlare live check skipped. No license key value is included in this report.
