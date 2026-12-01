# @oddsay/phoenix-price

Standalone TypeScript/ESM package that reads the official Phoenix Legacy SOL/USDC market on
Solana devnet and returns best bid, best ask, spread, and mid price as exact decimal strings.
It is a second price reference beside Pyth; it does not trade and does not modify chain state.

## On-chain source

| Item                     | Value                                               |
| ------------------------ | --------------------------------------------------- |
| Cluster                  | Solana devnet                                       |
| Phoenix program          | `PhoeNiXZ8ByJGLkxNfZRnkUfjvmuYqLR89jjFHGqdXY`       |
| SOL/USDC market          | `CS2H8nbAVVEUHWPF5extCSymqheQdkd4d7thik6eet9N`      |
| Base mint (devnet SOL)   | `B1sL3zxwyVnDGzRWCAsBkjL23wyu8HgwQP4XxgnHiSrv`      |
| Quote mint (devnet USDC) | `DK1gsSV2EubSE5S5FdXHpGzw2cAJNVzxeXRmAfxAMpU5`      |
| Base decimals            | 9                                                   |
| Quote decimals           | 6                                                   |
| Base lot size            | `1000000` base atoms                                |
| Quote lot size           | `1` quote atom                                      |
| Tick size                | `5000` quote atoms per base unit = `0.005` USDC/SOL |

The market address is the devnet `SOL/USDC` entry in the official Phoenix Legacy SDK market
configuration. It is intentionally not the mainnet SOL/USDC market address. The module also
checks the devnet genesis hash by default before accepting the account.

## Usage

```ts
import { fetchPhoenixSolUsdcPrice } from "@oddsay/phoenix-price";

const result = await fetchPhoenixSolUsdcPrice();

if (!result.ok) {
  console.error(result.error.code, result.error.message);
} else {
  console.log("best bid", result.bestBid?.price);
  console.log("best ask", result.bestAsk?.price);
  console.log("mid", result.midPrice);
}
```

The first argument defaults to `https://api.devnet.solana.com`. Another devnet RPC URL can be
passed when needed:

```ts
const result = await fetchPhoenixSolUsdcPrice("https://example-devnet-rpc.invalid", {
  timeoutMs: 10_000,
  validateCluster: true,
});
```

Options:

- `timeoutMs` — per-request timeout in milliseconds, default `10000`, allowed range 1-120000.
- `commitment` — Solana commitment for account reads, default `confirmed`.
- `validateCluster` — verify the RPC genesis hash is Solana devnet, default `true`.

The result never echoes the RPC URL. This avoids accidentally copying an RPC endpoint credential
or query token into callers' logs.

## Price semantics

All returned prices are decimal strings representing USDC per 1 SOL. They are not JavaScript
floating-point numbers. Sizes are decimal strings representing SOL.

A successful result contains:

- `bestBid` — highest unexpired bid, or `null` when no bid side exists.
- `bestAsk` — lowest unexpired ask, or `null` when no ask side exists.
- `midPrice` — exact midpoint of best bid and best ask, or `null` when either side is missing.
- `spread` — exact `bestAsk - bestBid`, or `null` when either side is missing.
- `bookStatus` — `two-sided`, `one-sided`, or `empty`.
- `slot` and `unixTimestamp` — decimal strings from the Solana clock sysvar used to filter
  expired orders.
- `market` — mints, decimals, lot sizes, tick parameters, and Phoenix price precision.

Devnet liquidity is not guaranteed. In particular, the official devnet market can be one-sided
or empty. That is represented as a successful snapshot with `midPrice: null` and an explanatory
entry in `warnings`; the module does not invent a midpoint from a single side.

## Exact decimal math

The conversion follows the Phoenix SDK price formula:

```text
price = priceInTicks
      * quoteLotsPerBaseUnitPerTick
      * quoteLotSize
      / (10^quoteDecimals * rawBaseUnitsPerBaseUnit)
```

For this devnet market, `quoteLotsPerBaseUnitPerTick = 5000`, `quoteLotSize = 1`,
`quoteDecimals = 6`, and `rawBaseUnitsPerBaseUnit = 1`, so one tick is exactly `0.005` USDC/SOL.
Because a midpoint can fall halfway between two ticks, it can require one more decimal digit than
the market's displayed tick precision; for example, the midpoint of `175.700` and `175.705` is
returned as exactly `175.7025`.

Displayed base size uses:

```text
sizeBase = sizeInBaseLots * baseLotSize / 10^baseDecimals
```

The implementation uses integer arithmetic and rejects a non-terminating decimal expansion rather
than silently rounding it.

## Error behavior

`fetchPhoenixSolUsdcPrice` returns a discriminated union. RPC and parsing failures are returned
as `{ ok: false, error }`; the function does not throw for expected operational failures. Error
codes include `INVALID_RPC_URL`, `INVALID_OPTIONS`, `RPC_TIMEOUT`, `RPC_ERROR`, `WRONG_CLUSTER`,
`MARKET_NOT_FOUND`, `WRONG_MARKET`, `MARKET_DESERIALIZATION_ERROR`, `CLOCK_NOT_FOUND`,
`CLOCK_DESERIALIZATION_ERROR`, `PRICE_CONVERSION_ERROR`, and `UNEXPECTED_ERROR`.

The exported pure conversion helpers are synchronous input-validation utilities and may throw when
given malformed market parameters. Network callers should use `fetchPhoenixSolUsdcPrice` rather
than invoking those helpers with untrusted on-chain data directly.

## Tests

The test suite contains deterministic fixtures for exact conversion, midpoint, spread, size, and
one-sided-book behavior. It also probes the real public devnet RPC when reachable; network failure
is tolerated so CI remains deterministic, while non-network parsing or conversion failures still
fail the test.

Useful commands from the repository root:

```sh
npm run typecheck -w packages/phoenix-price
npm run lint -w packages/phoenix-price
npm run build -w packages/phoenix-price
npm run test -w packages/phoenix-price
```
