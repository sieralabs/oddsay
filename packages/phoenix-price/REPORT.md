# Phoenix Price Report

Branch: `agent1/phoenix-price`. Scope: new standalone `packages/phoenix-price` workspace plus the
root workspace/lockfile registration. No existing application or package source was modified.

## What was built

`@oddsay/phoenix-price` is a TypeScript ESM package that reads the official Phoenix Legacy
SOL/USDC market on Solana devnet through `@solana/web3.js` and the Phoenix SDK/program parser:

- Program: `PhoeNiXZ8ByJGLkxNfZRnkUfjvmuYqLR89jjFHGqdXY`
- Devnet market: `CS2H8nbAVVEUHWPF5extCSymqheQdkd4d7thik6eet9N`
- Devnet base mint: `B1sL3zxwyVnDGzRWCAsBkjL23wyu8HgwQP4XxgnHiSrv`
- Devnet quote mint: `DK1gsSV2EubSE5S5FdXHpGzw2cAJNVzxeXRmAfxAMpU5`
- Default RPC: `https://api.devnet.solana.com`

The package exports `fetchPhoenixSolUsdcPrice`, exact integer-based conversion helpers, and a
pure snapshot computation helper. The network function:

- validates the URL, timeout, and devnet genesis hash;
- fetches the Phoenix market account and clock sysvar with per-request timeouts;
- verifies the Phoenix program owner and the expected devnet SOL/USDC mints;
- filters expired orders using the clock sysvar through the Phoenix SDK ladder semantics;
- returns best bid, best ask, spread, mid price, size, market parameters, slot, timestamp,
  book status, and warnings;
- returns prices and sizes as decimal strings rather than floats;
- returns `{ ok: false, error }` for operational failures rather than throwing or crashing;
- does not echo the RPC URL, so endpoint credentials are not copied into result objects.

The exact Phoenix price conversion implemented is:

```text
price = priceInTicks
      * quoteLotsPerBaseUnitPerTick
      * quoteLotSize
      / (10^quoteDecimals * rawBaseUnitsPerBaseUnit)
```

For this market one tick is exactly `0.005` USDC/SOL. A midpoint can land on a half tick, so it
is represented exactly as well; the fixture verifies `175.7025` rather than a rounded float.

## Devnet liquidity finding

A live devnet probe on 2026-12-01 returned a valid market snapshot but the book was one-sided:
there was no unexpired bid, while the best ask was `175.705` USDC/SOL for `0.01` SOL. The module
correctly returned `bookStatus: "one-sided"`, `midPrice: null`, `spread: null`, and the warning
`best bid is unavailable; mid price cannot be computed`. This is honest market state, not a parsing
or RPC failure.

Representative live result fields:

```json
{
  "ok": true,
  "cluster": "devnet",
  "marketAddress": "CS2H8nbAVVEUHWPF5extCSymqheQdkd4d7thik6eet9N",
  "programId": "PhoeNiXZ8ByJGLkxNfZRnkUfjvmuYqLR89jjFHGqdXY",
  "slot": "528374399",
  "unixTimestamp": "1796144701",
  "bestBid": null,
  "bestAsk": {
    "price": "175.705",
    "priceInTicks": "35141",
    "sizeBase": "0.01",
    "sizeInBaseLots": "10"
  },
  "midPrice": null,
  "spread": null,
  "bookStatus": "one-sided"
}
```

## Test evidence

The package test suite passed locally after a clean `npm ci`:

```text
✔ converts Phoenix ticks and token atoms to exact decimal strings
✔ computes bid, ask, spread, size, and half-tick mid from a deterministic fixture
✔ represents a one-sided deterministic fixture without inventing a mid price
✔ rejects a non-terminating price representation instead of rounding silently
✔ returns an error result for a malformed RPC URL
✔ returns an error result instead of throwing for an unreachable RPC
✔ returns RPC_TIMEOUT when the RPC accepts a connection but never responds
✔ returns RPC_TIMEOUT when the RPC sends headers then stalls the body
✔ fetches the official devnet market when the network is available
tests 9
pass 9
fail 0
```

The deterministic fixture uses the real devnet market parameters and proves bid `175.7`, ask
`175.705`, midpoint `175.7025`, spread `0.005`, and exact base sizes `0.01`/`0.02` SOL. The live
devnet test is network-tolerant for CI, but fails on non-network parsing/conversion errors.

## Verification commands

All commands were run from the repository root in `/root/solana-nonstop/worktrees/agent1-phoenix`
after `npm ci --no-audit --no-fund`:

| Command                       | Result       |
| ----------------------------- | ------------ |
| `npm ci --no-audit --no-fund` | PASS, exit 0 |
| `npm run typecheck`           | PASS, exit 0 |
| `npm run lint`                | PASS, exit 0 |
| `npm run build`               | PASS, exit 0 |
| `npm run test`                | PASS, exit 0 |
| `npm run format`              | PASS, exit 0 |

`npm ci` emitted the existing dependency warnings for old transitive `uuid` and optional native
install scripts (`bigint-buffer`, `bufferutil`, `utf-8-validate`), but installation and all checks
completed successfully. The package does not require those optional native bindings for the test
path.

## Files added or changed

- Added `packages/phoenix-price/package.json`
- Added `packages/phoenix-price/tsconfig.json`
- Added `packages/phoenix-price/src/index.ts`
- Added `packages/phoenix-price/src/index.test.ts`
- Added `packages/phoenix-price/README.md`
- Added `packages/phoenix-price/REPORT.md`
- Updated root `package.json` workspaces with the explicit `packages/phoenix-price` entry
- Updated `package-lock.json` through `npm install`/`npm ci`
