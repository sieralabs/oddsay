# @oddsay/rpc-config

Centralized Solana devnet RPC configuration for ODDSAY. OrbitFlare devnet is the primary RPC when an API key is configured; the public Solana devnet RPC is the fallback when no key is available.

## Endpoints

- OrbitFlare devnet RPC: `https://devnet.rpc.orbitflare.com`
- Public Solana devnet RPC: `https://api.devnet.solana.com`
- OrbitFlare devnet WebSocket: `wss://devnet.rpc.orbitflare.com`

## API key

Set `ORBITFLARE_API_KEY` in the environment before starting the process:

```sh
export ORBITFLARE_API_KEY="<your-orbitflare-license-key>"
```

The key is read only from `ORBITFLARE_API_KEY`. It is sent to OrbitFlare in the `x-api-key` header and is never hardcoded, committed, or logged by this package. When the variable is unset or blank, `getRpcUrl()` falls back to the public devnet endpoint and `getOrbitflareHeaders()` returns an empty object.

## Usage

```ts
import {
  ORBITFLARE_DEVNET_RPC,
  PUBLIC_DEVNET_RPC,
  createRpcConnection,
  getOrbitflareHeaders,
  getRpcUrl,
} from "@oddsay/rpc-config";

const rpcUrl = getRpcUrl();
const headers = getOrbitflareHeaders();
const connection = createRpcConnection();
```

`createRpcConnection()` returns a `@solana/web3.js` `Connection` using the `confirmed` commitment by default. When an OrbitFlare key is configured, the WebSocket endpoint uses the secure OrbitFlare `wss` endpoint with the key supplied at runtime as an `api_key` URL parameter, because web3.js does not provide a way to send `x-api-key` headers on its separate WebSocket client. The HTTP RPC URL remains key-free.

RPC redirects are not followed; this fail-closed behavior prevents an OrbitFlare redirect from forwarding `x-api-key` to another origin. The default timeout is `DEFAULT_RPC_TIMEOUT_MS` (10,000 ms) per HTTP fetch attempt. web3.js may retry rate-limited calls, so a complete RPC call can take longer than 10 seconds. The value is also passed as `confirmTransactionInitialTimeout`, which web3.js uses only for legacy signature-only transaction confirmation. Object-based blockheight or durable-nonce confirmation strategies do not use that deadline; callers needing a wall-clock deadline there must pass an `abortSignal` to the confirmation call.

```ts
const connection = createRpcConnection({
  commitment: "processed",
  timeoutMs: 5_000,
});
```

## Tests

```sh
npm run test -w packages/rpc-config
```

The test suite always checks URL selection, auth header generation, connection construction, and a live `getHealth` call against the public devnet RPC. The live OrbitFlare `getHealth` check runs only when `ORBITFLARE_API_KEY` is present in the environment.
