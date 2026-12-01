# @oddsay/solflare-wallet

Standalone Solflare browser-extension connector for ODDSAY on Solana devnet. It is an additional wallet option: users can keep using the existing burner wallet when Solflare is not installed.

The package is intentionally small. It talks directly to Solflare's injected provider and does not store or transmit private keys; signing happens inside the wallet extension.

## API

```ts
import {
  connectSolflare,
  disconnectSolflare,
  getSolflarePublicKey,
  isSolflareAvailable,
  signTransactionWithSolflare,
} from "@oddsay/solflare-wallet";
```

- `isSolflareAvailable(): boolean` — detects `window.solflare`, or `window.solana` when it is the Solflare provider.
- `connectSolflare(): Promise<string>` — opens the wallet connection prompt and resolves to the connected base58 public key.
- `disconnectSolflare(): Promise<void>` — disconnects cleanly; repeated calls are safe.
- `getSolflarePublicKey(): string | null` — returns the current base58 public key, or `null` when unavailable/disconnected.
- `signTransactionWithSolflare(transaction): Promise<transaction>` — asks Solflare to sign a transaction object created by the caller, typically with `@solana/web3.js`, and returns the signed transaction.

Failures reject with `SolflareWalletError`. Its `code` distinguishes `NOT_INSTALLED`, `NOT_CONNECTED`, `USER_REJECTED`, `CONNECTION_FAILED`, `DISCONNECT_FAILED`, `SIGNING_FAILED`, `INVALID_TRANSACTION`, and `INVALID_PUBLIC_KEY`.

## React example for the trade UI

```tsx
import { useState } from "react";
import { connectSolflare, isSolflareAvailable, SolflareWalletError } from "@oddsay/solflare-wallet";

export function ConnectSolflareButton() {
  const [publicKey, setPublicKey] = useState<string | null>(null);

  if (!isSolflareAvailable()) {
    return null; // Keep the existing burner-wallet flow as the fallback.
  }

  async function connect() {
    try {
      setPublicKey(await connectSolflare());
    } catch (error) {
      if (error instanceof SolflareWalletError && error.code !== "USER_REJECTED") {
        console.error(error.message);
      }
    }
  }

  return (
    <button type="button" onClick={connect}>
      {publicKey ? `Solflare: ${publicKey.slice(0, 4)}…${publicKey.slice(-4)}` : "Connect Solflare"}
    </button>
  );
}
```

## Solflare provider surface used

The package uses the injected provider's `connect()`, `disconnect()`, `signTransaction(transaction)`, `publicKey`, `isConnected`, and `isSolflare` properties. Transactions are typed structurally, so the package does not need a runtime Solana dependency; pass the same transaction object type that the trade UI creates with its Solana library.

## Burner-wallet fallback

Solflare is optional. If `isSolflareAvailable()` is false, the trade UI should not show a Solflare control and should continue using the existing burner-wallet path unchanged. If the user declines the Solflare prompt, catch `USER_REJECTED` and leave the burner-wallet flow active.

## Development

```bash
npm run typecheck -w @oddsay/solflare-wallet
npm run lint -w @oddsay/solflare-wallet
npm run build -w @oddsay/solflare-wallet
npm run test -w @oddsay/solflare-wallet
```
