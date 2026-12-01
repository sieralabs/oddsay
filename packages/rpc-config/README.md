# @oddsay/rpc-config

Centralized Solana devnet RPC configuration for ODDSAY. OrbitFlare devnet is the primary RPC when an API key is configured; the public Solana devnet RPC is the fallback when no key is available.

## Endpoints

- OrbitFlare devnet RPC: `https://devnet.rpc.orbitflare.com`
- Public Solana devnet RPC: `https://api.devnet.solana.com`
- OrbitFlare devnet WebSocket: `ws://devnet.rpc.orbitflare.com`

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

`createRpcConnection()` returns a `@solana/web3.js` `Connection` using the `confirmed` commitment by default. The default timeout is `DEFAULT_RPC_TIMEOUT_MS` (10,000 ms). It is applied to individual HTTP RPC calls through an abortable fetch and to web3.js transaction confirmation through `confirmTransactionInitialTimeout`.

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
