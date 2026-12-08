import { Connection, PublicKey, SYSVAR_CLOCK_PUBKEY, type Commitment } from "@solana/web3.js";
import {
  deserializeClockData,
  MarketState,
  PROGRAM_ADDRESS,
  PROGRAM_ID,
  type LadderLevel,
} from "@ellipsis-labs/phoenix-sdk";
import { legacyPublicKey } from "@oddsay/web3-legacy";

export const DEFAULT_DEVNET_RPC_URL = "https://api.devnet.solana.com";
export const PHOENIX_PROGRAM_ID = PROGRAM_ADDRESS;
export const PHOENIX_DEVNET_SOL_USDC_MARKET_ADDRESS =
  "CS2H8nbAVVEUHWPF5extCSymqheQdkd4d7thik6eet9N";
export const PHOENIX_DEVNET_SOL_MINT = "B1sL3zxwyVnDGzRWCAsBkjL23wyu8HgwQP4XxgnHiSrv";
export const PHOENIX_DEVNET_USDC_MINT = "DK1gsSV2EubSE5S5FdXHpGzw2cAJNVzxeXRmAfxAMpU5";
export const SOLANA_DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
export const DEFAULT_TIMEOUT_MS = 10_000;

export type IntegerLike = bigint | number | string | { toString(): string };

export type PhoenixPriceErrorCode =
  | "INVALID_RPC_URL"
  | "INVALID_OPTIONS"
  | "RPC_TIMEOUT"
  | "RPC_ERROR"
  | "WRONG_CLUSTER"
  | "MARKET_NOT_FOUND"
  | "WRONG_MARKET"
  | "MARKET_DESERIALIZATION_ERROR"
  | "CLOCK_NOT_FOUND"
  | "CLOCK_DESERIALIZATION_ERROR"
  | "PRICE_CONVERSION_ERROR"
  | "UNEXPECTED_ERROR";

export interface PhoenixPriceError {
  code: PhoenixPriceErrorCode;
  message: string;
  cause?: string;
}

export interface PhoenixSolUsdcPriceFailure {
  ok: false;
  marketAddress: string;
  programId: string;
  error: PhoenixPriceError;
}

export interface PhoenixMarketParameters {
  baseMint: string;
  quoteMint: string;
  baseDecimals: number;
  quoteDecimals: number;
  baseLotSize: string;
  quoteLotSize: string;
  tickSizeInQuoteAtomsPerBaseUnit: string;
  rawBaseUnitsPerBaseUnit: string;
  baseLotsPerBaseUnit: string;
  quoteLotsPerBaseUnitPerTick: string;
  priceDecimalPlaces: number;
}

export interface PhoenixBookLevelInput {
  priceInTicks: string;
  sizeInBaseLots: string;
}

export interface PhoenixPriceLevel {
  price: string;
  priceInTicks: string;
  sizeBase: string;
  sizeInBaseLots: string;
}

export type PhoenixBookStatus = "two-sided" | "one-sided" | "empty";

export interface PhoenixComputedPriceSnapshot {
  bestBid: PhoenixPriceLevel | null;
  bestAsk: PhoenixPriceLevel | null;
  midPrice: string | null;
  spread: string | null;
  bookStatus: PhoenixBookStatus;
  warnings: string[];
}

export interface PhoenixSolUsdcPriceSuccess extends PhoenixComputedPriceSnapshot {
  ok: true;
  cluster: "devnet";
  marketAddress: string;
  programId: string;
  slot: string;
  unixTimestamp: string;
  market: PhoenixMarketParameters;
}

export type PhoenixSolUsdcPriceResult = PhoenixSolUsdcPriceSuccess | PhoenixSolUsdcPriceFailure;

export interface FetchPhoenixSolUsdcPriceOptions {
  timeoutMs?: number;
  commitment?: Commitment;
  validateCluster?: boolean;
}

interface ParsedMarketParameters {
  baseLotSize: bigint;
  quoteLotSize: bigint;
  rawBaseUnitsPerBaseUnit: bigint;
  baseDecimals: number;
  quoteDecimals: number;
  quoteLotsPerBaseUnitPerTick: bigint;
}

const INTEGER_PATTERN = /^-?\d+$/;

function integerLikeToBigInt(value: IntegerLike, field: string): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new Error(`${field} must be a safe integer, got ${value}`);
    }
    return BigInt(value);
  }
  const text = typeof value === "string" ? value : String(value);
  if (!INTEGER_PATTERN.test(text)) {
    throw new Error(`${field} must be a base-10 integer, got ${text}`);
  }
  return BigInt(text);
}

function nonNegativeIntegerLikeToBigInt(value: IntegerLike, field: string): bigint {
  const integer = integerLikeToBigInt(value, field);
  if (integer < 0n) throw new Error(`${field} must be non-negative, got ${integer}`);
  return integer;
}

function positiveIntegerLikeToBigInt(value: IntegerLike, field: string): bigint {
  const integer = integerLikeToBigInt(value, field);
  if (integer <= 0n) throw new Error(`${field} must be positive, got ${integer}`);
  return integer;
}

function decimalPlaces(value: number, field: string): number {
  if (!Number.isInteger(value) || value < 0 || value > 36) {
    throw new Error(`${field} must be an integer from 0 through 36, got ${value}`);
  }
  return value;
}

function pow10(decimals: number): bigint {
  return 10n ** BigInt(decimals);
}

function joinDecimal(whole: bigint, fraction: string, negative: boolean): string {
  const trimmedFraction = fraction.replace(/0+$/, "");
  const sign = negative ? "-" : "";
  if (trimmedFraction.length === 0) return `${sign}${whole.toString()}`;
  return `${sign}${whole.toString()}.${trimmedFraction}`;
}

function rationalToDecimalString(
  numeratorInput: IntegerLike,
  denominatorInput: IntegerLike,
  maxFractionDigits = 64,
): string {
  const numerator = integerLikeToBigInt(numeratorInput, "numerator");
  const denominator = positiveIntegerLikeToBigInt(denominatorInput, "denominator");
  if (!Number.isInteger(maxFractionDigits) || maxFractionDigits <= 0) {
    throw new Error(`maxFractionDigits must be a positive integer, got ${maxFractionDigits}`);
  }
  if (numerator === 0n) return "0";

  const negative = numerator < 0n;
  const absoluteNumerator = negative ? -numerator : numerator;
  const whole = absoluteNumerator / denominator;
  let remainder = absoluteNumerator % denominator;
  let fraction = "";

  while (remainder !== 0n) {
    if (fraction.length >= maxFractionDigits) {
      throw new Error(
        `decimal expansion does not terminate within ${maxFractionDigits} fraction digits`,
      );
    }
    remainder *= 10n;
    fraction += (remainder / denominator).toString();
    remainder %= denominator;
  }

  return joinDecimal(whole, fraction, negative);
}

export function atomsToDecimalString(atoms: IntegerLike, decimals: number): string {
  const atomCount = nonNegativeIntegerLikeToBigInt(atoms, "atoms");
  const places = decimalPlaces(decimals, "decimals");
  const scale = pow10(places);
  const whole = atomCount / scale;
  const fraction = places === 0 ? "" : (atomCount % scale).toString().padStart(places, "0");
  return joinDecimal(whole, fraction, false);
}

export interface PhoenixTickPriceConversion {
  priceInTicks: IntegerLike;
  quoteLotsPerBaseUnitPerTick: IntegerLike;
  quoteLotSize: IntegerLike;
  quoteDecimals: number;
  rawBaseUnitsPerBaseUnit: IntegerLike;
}

export function phoenixTicksToDecimalPrice(conversion: PhoenixTickPriceConversion): string {
  const ticks = nonNegativeIntegerLikeToBigInt(conversion.priceInTicks, "priceInTicks");
  const quoteLotsPerBaseUnitPerTick = positiveIntegerLikeToBigInt(
    conversion.quoteLotsPerBaseUnitPerTick,
    "quoteLotsPerBaseUnitPerTick",
  );
  const quoteLotSize = positiveIntegerLikeToBigInt(conversion.quoteLotSize, "quoteLotSize");
  const quoteDecimals = decimalPlaces(conversion.quoteDecimals, "quoteDecimals");
  const rawBaseUnitsPerBaseUnit = positiveIntegerLikeToBigInt(
    conversion.rawBaseUnitsPerBaseUnit,
    "rawBaseUnitsPerBaseUnit",
  );

  return rationalToDecimalString(
    ticks * quoteLotsPerBaseUnitPerTick * quoteLotSize,
    pow10(quoteDecimals) * rawBaseUnitsPerBaseUnit,
  );
}

function parseMarketParameters(market: PhoenixMarketParameters): ParsedMarketParameters {
  if (market.baseMint.length === 0) throw new Error("baseMint must not be empty");
  if (market.quoteMint.length === 0) throw new Error("quoteMint must not be empty");
  positiveIntegerLikeToBigInt(
    market.tickSizeInQuoteAtomsPerBaseUnit,
    "tickSizeInQuoteAtomsPerBaseUnit",
  );
  positiveIntegerLikeToBigInt(market.baseLotsPerBaseUnit, "baseLotsPerBaseUnit");
  decimalPlaces(market.priceDecimalPlaces, "priceDecimalPlaces");

  return {
    baseLotSize: positiveIntegerLikeToBigInt(market.baseLotSize, "baseLotSize"),
    quoteLotSize: positiveIntegerLikeToBigInt(market.quoteLotSize, "quoteLotSize"),
    rawBaseUnitsPerBaseUnit: positiveIntegerLikeToBigInt(
      market.rawBaseUnitsPerBaseUnit,
      "rawBaseUnitsPerBaseUnit",
    ),
    baseDecimals: decimalPlaces(market.baseDecimals, "baseDecimals"),
    quoteDecimals: decimalPlaces(market.quoteDecimals, "quoteDecimals"),
    quoteLotsPerBaseUnitPerTick: positiveIntegerLikeToBigInt(
      market.quoteLotsPerBaseUnitPerTick,
      "quoteLotsPerBaseUnitPerTick",
    ),
  };
}

function makeLevel(
  level: PhoenixBookLevelInput,
  market: ParsedMarketParameters,
): PhoenixPriceLevel {
  const ticks = nonNegativeIntegerLikeToBigInt(level.priceInTicks, "priceInTicks");
  const sizeInBaseLots = positiveIntegerLikeToBigInt(level.sizeInBaseLots, "sizeInBaseLots");
  return {
    price: phoenixTicksToDecimalPrice({
      priceInTicks: ticks,
      quoteLotsPerBaseUnitPerTick: market.quoteLotsPerBaseUnitPerTick,
      quoteLotSize: market.quoteLotSize,
      quoteDecimals: market.quoteDecimals,
      rawBaseUnitsPerBaseUnit: market.rawBaseUnitsPerBaseUnit,
    }),
    priceInTicks: ticks.toString(),
    sizeBase: atomsToDecimalString(sizeInBaseLots * market.baseLotSize, market.baseDecimals),
    sizeInBaseLots: sizeInBaseLots.toString(),
  };
}

export function computePhoenixPriceSnapshot(input: {
  market: PhoenixMarketParameters;
  bestBid: PhoenixBookLevelInput | null;
  bestAsk: PhoenixBookLevelInput | null;
}): PhoenixComputedPriceSnapshot {
  const market = parseMarketParameters(input.market);
  const bestBid = input.bestBid === null ? null : makeLevel(input.bestBid, market);
  const bestAsk = input.bestAsk === null ? null : makeLevel(input.bestAsk, market);
  const warnings: string[] = [];

  let midPrice: string | null = null;
  let spread: string | null = null;
  let bookStatus: PhoenixBookStatus;

  if (bestBid !== null && bestAsk !== null) {
    bookStatus = "two-sided";
    const bidTicks = BigInt(bestBid.priceInTicks);
    const askTicks = BigInt(bestAsk.priceInTicks);
    const priceNumeratorScale = market.quoteLotsPerBaseUnitPerTick * market.quoteLotSize;
    const priceDenominator = pow10(market.quoteDecimals) * market.rawBaseUnitsPerBaseUnit;
    midPrice = rationalToDecimalString(
      (bidTicks + askTicks) * priceNumeratorScale,
      2n * priceDenominator,
    );
    spread = rationalToDecimalString((askTicks - bidTicks) * priceNumeratorScale, priceDenominator);
    if (askTicks <= bidTicks) {
      warnings.push("best ask is at or below best bid; spread is not positive");
    }
  } else if (bestBid === null && bestAsk === null) {
    bookStatus = "empty";
    warnings.push("order book is empty; mid price cannot be computed");
  } else {
    bookStatus = "one-sided";
    warnings.push(
      bestBid === null
        ? "best bid is unavailable; mid price cannot be computed"
        : "best ask is unavailable; mid price cannot be computed",
    );
  }

  return { bestBid, bestAsk, midPrice, spread, bookStatus, warnings };
}

function marketParametersFromState(marketState: MarketState): PhoenixMarketParameters {
  const { data } = marketState;
  const { header } = data;
  return {
    baseMint: header.baseParams.mintKey.toBase58(),
    quoteMint: header.quoteParams.mintKey.toBase58(),
    baseDecimals: header.baseParams.decimals,
    quoteDecimals: header.quoteParams.decimals,
    baseLotSize: positiveIntegerLikeToBigInt(header.baseLotSize, "baseLotSize").toString(),
    quoteLotSize: positiveIntegerLikeToBigInt(header.quoteLotSize, "quoteLotSize").toString(),
    tickSizeInQuoteAtomsPerBaseUnit: positiveIntegerLikeToBigInt(
      header.tickSizeInQuoteAtomsPerBaseUnit,
      "tickSizeInQuoteAtomsPerBaseUnit",
    ).toString(),
    rawBaseUnitsPerBaseUnit: positiveIntegerLikeToBigInt(
      header.rawBaseUnitsPerBaseUnit,
      "rawBaseUnitsPerBaseUnit",
    ).toString(),
    baseLotsPerBaseUnit: positiveIntegerLikeToBigInt(
      data.baseLotsPerBaseUnit,
      "baseLotsPerBaseUnit",
    ).toString(),
    quoteLotsPerBaseUnitPerTick: positiveIntegerLikeToBigInt(
      data.quoteLotsPerBaseUnitPerTick,
      "quoteLotsPerBaseUnitPerTick",
    ).toString(),
    priceDecimalPlaces: marketState.getPriceDecimalPlaces(),
  };
}

function ladderLevelInput(level: LadderLevel | undefined): PhoenixBookLevelInput | null {
  if (level === undefined) return null;
  return {
    priceInTicks: nonNegativeIntegerLikeToBigInt(level.priceInTicks, "priceInTicks").toString(),
    sizeInBaseLots: positiveIntegerLikeToBigInt(level.sizeInBaseLots, "sizeInBaseLots").toString(),
  };
}

function describeError(error: unknown, depth = 0): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    const suffix =
      cause !== undefined && depth < 3 ? `; cause: ${describeError(cause, depth + 1)}` : "";
    return `${error.name}: ${error.message}${suffix}`;
  }
  return String(error);
}

function isTimeoutError(error: unknown, depth = 0): boolean {
  if (!(error instanceof Error) || depth > 3) return false;
  if (
    error.name === "AbortError" ||
    error.name === "TimeoutError" ||
    error.message.includes("RPC request timed out after")
  ) {
    return true;
  }
  const cause = (error as { cause?: unknown }).cause;
  return cause === undefined ? false : isTimeoutError(cause, depth + 1);
}

function sanitizeCause(cause: string, rpcUrl: string): string {
  if (rpcUrl.length === 0) return cause;
  return cause.split(rpcUrl).join("[redacted-rpc-url]");
}

function failure(
  code: PhoenixPriceErrorCode,
  message: string,
  cause?: string,
  rpcUrl?: string,
): PhoenixSolUsdcPriceFailure {
  const sanitizedCause = cause === undefined ? undefined : sanitizeCause(cause, rpcUrl ?? "");
  return {
    ok: false,
    marketAddress: PHOENIX_DEVNET_SOL_USDC_MARKET_ADDRESS,
    programId: PHOENIX_PROGRAM_ID,
    error:
      sanitizedCause === undefined ? { code, message } : { code, message, cause: sanitizedCause },
  };
}

function createTimeoutFetch(timeoutMs: number): typeof fetch {
  return async (input, init) => {
    const controller = new AbortController();
    const outerSignal = init?.signal;
    const forwardAbort = () => controller.abort(outerSignal?.reason);
    if (outerSignal !== null && outerSignal !== undefined) {
      if (outerSignal.aborted) forwardAbort();
      else outerSignal.addEventListener("abort", forwardAbort, { once: true });
    }
    const timeout = setTimeout(() => {
      controller.abort(new Error(`RPC request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timeout.unref();
    try {
      return await fetch(input, { ...init, signal: controller.signal });
    } catch (error) {
      clearTimeout(timeout);
      outerSignal?.removeEventListener("abort", forwardAbort);
      throw error;
    }
  };
}

export async function fetchPhoenixSolUsdcPrice(
  rpcUrl: string = DEFAULT_DEVNET_RPC_URL,
  options: FetchPhoenixSolUsdcPriceOptions = {},
): Promise<PhoenixSolUsdcPriceResult> {
  try {
    if (options === null || typeof options !== "object") {
      return failure("INVALID_OPTIONS", "options must be an object when provided");
    }
    if (typeof rpcUrl !== "string" || rpcUrl.trim().length === 0) {
      return failure("INVALID_RPC_URL", "rpcUrl must be a non-empty string");
    }

    const endpoint = rpcUrl.trim();
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(endpoint);
    } catch (error) {
      return failure(
        "INVALID_RPC_URL",
        "rpcUrl must be a valid URL",
        describeError(error),
        endpoint,
      );
    }
    if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
      return failure("INVALID_RPC_URL", "rpcUrl must use the http or https protocol");
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
      return failure(
        "INVALID_OPTIONS",
        "timeoutMs must be an integer from 1 through 120000 milliseconds",
      );
    }
    if (options.validateCluster !== undefined && typeof options.validateCluster !== "boolean") {
      return failure("INVALID_OPTIONS", "validateCluster must be a boolean when provided");
    }

    const commitment = options.commitment ?? "confirmed";
    const validateCluster = options.validateCluster ?? true;
    const connection = new Connection(endpoint, {
      commitment,
      disableRetryOnRateLimit: true,
      fetch: createTimeoutFetch(timeoutMs),
    });
    const marketKey = new PublicKey(PHOENIX_DEVNET_SOL_USDC_MARKET_ADDRESS);

    let genesisHash: string | null;
    let marketAccount: Awaited<ReturnType<Connection["getAccountInfo"]>>;
    let clockAccount: Awaited<ReturnType<Connection["getAccountInfo"]>>;
    try {
      [genesisHash, marketAccount, clockAccount] = await Promise.all([
        validateCluster ? connection.getGenesisHash() : Promise.resolve(null),
        connection.getAccountInfo(marketKey, commitment),
        connection.getAccountInfo(SYSVAR_CLOCK_PUBKEY, commitment),
      ]);
    } catch (error) {
      return failure(
        isTimeoutError(error) ? "RPC_TIMEOUT" : "RPC_ERROR",
        "failed to fetch Phoenix market and clock data from the Solana RPC",
        describeError(error),
        endpoint,
      );
    }

    if (validateCluster && genesisHash !== SOLANA_DEVNET_GENESIS_HASH) {
      return failure(
        "WRONG_CLUSTER",
        "rpcUrl does not belong to Solana devnet; use a devnet RPC endpoint",
      );
    }
    if (marketAccount === null) {
      return failure(
        "MARKET_NOT_FOUND",
        "the official Phoenix SOL/USDC devnet market account was not found",
      );
    }
    if (clockAccount === null) {
      return failure("CLOCK_NOT_FOUND", "the Solana clock sysvar account was not found");
    }
    if (marketAccount.owner.toBase58() !== PROGRAM_ID.toBase58()) {
      return failure(
        "WRONG_MARKET",
        "the Phoenix SOL/USDC market account is not owned by the Phoenix program",
      );
    }

    let marketState: MarketState;
    try {
      marketState = MarketState.load({
        address: legacyPublicKey(marketKey),
        buffer: Buffer.from(marketAccount.data),
      });
    } catch (error) {
      return failure(
        "MARKET_DESERIALIZATION_ERROR",
        "failed to deserialize the Phoenix market account",
        describeError(error),
        endpoint,
      );
    }

    let clock: ReturnType<typeof deserializeClockData>;
    try {
      clock = deserializeClockData(Buffer.from(clockAccount.data));
    } catch (error) {
      return failure(
        "CLOCK_DESERIALIZATION_ERROR",
        "failed to deserialize the Solana clock sysvar",
        describeError(error),
        endpoint,
      );
    }

    const { header } = marketState.data;
    const baseMint = header.baseParams.mintKey.toBase58();
    const quoteMint = header.quoteParams.mintKey.toBase58();
    if (baseMint !== PHOENIX_DEVNET_SOL_MINT || quoteMint !== PHOENIX_DEVNET_USDC_MINT) {
      return failure(
        "WRONG_MARKET",
        "the Phoenix market mints do not match the official devnet SOL/USDC market",
      );
    }

    try {
      const market = marketParametersFromState(marketState);
      const ladder = marketState.getLadder(clock.slot, clock.unixTimestamp, 1);
      const snapshot = computePhoenixPriceSnapshot({
        market,
        bestBid: ladderLevelInput(ladder.bids[0]),
        bestAsk: ladderLevelInput(ladder.asks[0]),
      });
      const slot = nonNegativeIntegerLikeToBigInt(clock.slot, "clock.slot");
      const unixTimestamp = integerLikeToBigInt(clock.unixTimestamp, "clock.unixTimestamp");

      return {
        ok: true,
        cluster: "devnet",
        marketAddress: PHOENIX_DEVNET_SOL_USDC_MARKET_ADDRESS,
        programId: PHOENIX_PROGRAM_ID,
        slot: slot.toString(),
        unixTimestamp: unixTimestamp.toString(),
        market,
        ...snapshot,
      };
    } catch (error) {
      return failure(
        "PRICE_CONVERSION_ERROR",
        "failed to convert the Phoenix order book into exact decimal prices",
        describeError(error),
        endpoint,
      );
    }
  } catch (error) {
    return failure(
      "UNEXPECTED_ERROR",
      "an unexpected error occurred while fetching the Phoenix SOL/USDC price",
      describeError(error),
      typeof rpcUrl === "string" ? rpcUrl : undefined,
    );
  }
}
