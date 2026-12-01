import { DecisionProofError } from "../errors";

export const SOLANA_FORMAT_MAGIC = 2_182_742_457;
export const PAYLOAD_FORMAT_MAGIC = 2_479_346_549;

export const PROPERTY = {
  Price: 0,
  BestBidPrice: 1,
  BestAskPrice: 2,
  PublisherCount: 3,
  Exponent: 4,
  Confidence: 5,
  FundingRate: 6,
  FundingTimestamp: 7,
  FundingRateInterval: 8,
  MarketSession: 9,
  EmaPrice: 10,
  EmaConfidence: 11,
  FeedUpdateTimestamp: 12,
  UpdateMarketSession: 13,
} as const;

const PROPERTY_NAMES: Record<number, string> = Object.fromEntries(
  Object.entries(PROPERTY).map(([name, id]) => [id, name]),
);

export type PropertyId = (typeof PROPERTY)[keyof typeof PROPERTY];

export interface LazerFeedPayload {
  feedId: number;
  price: bigint | null;
  bestBidPrice: bigint | null;
  bestAskPrice: bigint | null;
  publisherCount: number | null;
  exponent: number | null;
  confidence: bigint | null;
  fundingRate: bigint | null;
  fundingTimestampUs: bigint | null;
  fundingRateIntervalUs: bigint | null;
  marketSession: number | null;
  emaPrice: bigint | null;
  emaConfidence: bigint | null;
  feedUpdateTimestampUs: bigint | null;
  updateMarketSession: number | null;
}

export interface LazerPayload {
  timestampUs: bigint;
  channelId: number;
  feeds: LazerFeedPayload[];
}

export interface SolanaEnvelope {
  signature: Uint8Array;
  publicKey: Uint8Array;
  /** Bytes covered by the signature (the Lazer payload). */
  message: Uint8Array;
}

class Reader {
  private readonly buf: Uint8Array;
  pos = 0;

  constructor(buf: Uint8Array) {
    this.buf = buf;
  }

  get remaining(): number {
    return this.buf.length - this.pos;
  }

  private need(n: number): void {
    if (this.remaining < n) {
      throw new DecisionProofError(
        "PAYLOAD_TOO_SHORT",
        `need ${n} bytes at offset ${this.pos}, have ${this.remaining}`,
      );
    }
  }

  u8(): number {
    this.need(1);
    return this.buf[this.pos++]!;
  }

  u16le(): number {
    this.need(2);
    const v = this.buf[this.pos]! | (this.buf[this.pos + 1]! << 8);
    this.pos += 2;
    return v;
  }

  u32le(): number {
    this.need(4);
    const v =
      (this.buf[this.pos]! |
        (this.buf[this.pos + 1]! << 8) |
        (this.buf[this.pos + 2]! << 16) |
        (this.buf[this.pos + 3]! << 24)) >>>
      0;
    this.pos += 4;
    return v;
  }

  i16le(): number {
    this.need(2);
    const v = this.u16le();
    return v >= 0x8000 ? v - 0x10000 : v;
  }

  private bigIntLE(n: number): bigint {
    this.need(n);
    let v = 0n;
    for (let i = n - 1; i >= 0; i--) {
      v = (v << 8n) | BigInt(this.buf[this.pos + i]!);
    }
    this.pos += n;
    return v;
  }

  u64le(): bigint {
    return this.bigIntLE(8);
  }

  i64le(): bigint {
    const v = this.bigIntLE(8);
    return v >= 1n << 63n ? v - (1n << 64n) : v;
  }

  bytes(n: number): Uint8Array {
    this.need(n);
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
}

function fail(code: ConstructorParameters<typeof DecisionProofError>[0], detail: string): never {
  throw new DecisionProofError(code, detail);
}

/**
 * Decode the Pyth Pro "solana" envelope:
 * u32le magic | 64B signature | 32B publisher key | u16le message length | message.
 * Mirrors contracts/solana/programs/pyth-lazer-solana-contract/src/signature.rs.
 */
export function decodeSolanaEnvelope(bytes: Uint8Array): SolanaEnvelope {
  if (bytes.length < 102) {
    fail("PAYLOAD_TOO_SHORT", `solana envelope is ${bytes.length} bytes, need at least 102`);
  }
  const reader = new Reader(bytes);
  const magic = reader.u32le();
  if (magic !== SOLANA_FORMAT_MAGIC) {
    fail(
      "PAYLOAD_MAGIC_MISMATCH",
      `envelope magic 0x${magic.toString(16)}, expected 0x${SOLANA_FORMAT_MAGIC.toString(16)}`,
    );
  }
  const signature = reader.bytes(64);
  const publicKey = reader.bytes(32);
  const messageLength = reader.u16le();
  const message = reader.bytes(messageLength);
  if (reader.remaining !== 0) {
    fail("PAYLOAD_TRAILING_BYTES", `${reader.remaining} bytes after the signed message`);
  }
  return { signature, publicKey, message };
}

function readOptionPrice(reader: Reader): bigint | null {
  const mantissa = reader.i64le();
  if (mantissa === 0n) {
    return null;
  }
  if (mantissa < 0n) {
    fail("PAYLOAD_VALUE_ZERO", `negative price mantissa ${mantissa}`);
  }
  return mantissa;
}

function readOptionTimestamp(reader: Reader): bigint | null {
  return reader.u8() !== 0 ? reader.u64le() : null;
}

function readOptionRate(reader: Reader): bigint | null {
  return reader.u8() !== 0 ? reader.i64le() : null;
}

/**
 * Decode the Lazer price payload signed inside the envelope.
 * Mirrors sdk/rust/protocol/src/payload/standard.rs (little-endian layout).
 */
export function decodeLazerPayload(bytes: Uint8Array): LazerPayload {
  const reader = new Reader(bytes);
  if (bytes.length < 4) {
    fail("PAYLOAD_TOO_SHORT", `payload is ${bytes.length} bytes`);
  }
  const magic = reader.u32le();
  if (magic !== PAYLOAD_FORMAT_MAGIC) {
    fail(
      "PAYLOAD_MAGIC_MISMATCH",
      `payload magic 0x${magic.toString(16)}, expected 0x${PAYLOAD_FORMAT_MAGIC.toString(16)}`,
    );
  }
  const timestampUs = reader.u64le();
  const channelId = reader.u8();
  const feedCount = reader.u8();
  const feeds: LazerFeedPayload[] = [];

  for (let f = 0; f < feedCount; f++) {
    const feed: LazerFeedPayload = {
      feedId: reader.u32le(),
      price: null,
      bestBidPrice: null,
      bestAskPrice: null,
      publisherCount: null,
      exponent: null,
      confidence: null,
      fundingRate: null,
      fundingTimestampUs: null,
      fundingRateIntervalUs: null,
      marketSession: null,
      emaPrice: null,
      emaConfidence: null,
      feedUpdateTimestampUs: null,
      updateMarketSession: null,
    };
    const propertyCount = reader.u8();
    for (let p = 0; p < propertyCount; p++) {
      const id = reader.u8();
      switch (id) {
        case PROPERTY.Price:
          feed.price = readOptionPrice(reader);
          break;
        case PROPERTY.BestBidPrice:
          feed.bestBidPrice = readOptionPrice(reader);
          break;
        case PROPERTY.BestAskPrice:
          feed.bestAskPrice = readOptionPrice(reader);
          break;
        case PROPERTY.PublisherCount:
          feed.publisherCount = reader.u16le();
          break;
        case PROPERTY.Exponent:
          feed.exponent = reader.i16le();
          break;
        case PROPERTY.Confidence:
          feed.confidence = readOptionPrice(reader);
          break;
        case PROPERTY.FundingRate:
          feed.fundingRate = readOptionRate(reader);
          break;
        case PROPERTY.FundingTimestamp:
          feed.fundingTimestampUs = readOptionTimestamp(reader);
          break;
        case PROPERTY.FundingRateInterval:
          feed.fundingRateIntervalUs = readOptionTimestamp(reader);
          break;
        case PROPERTY.MarketSession:
          feed.marketSession = reader.i16le();
          break;
        case PROPERTY.EmaPrice:
          feed.emaPrice = readOptionPrice(reader);
          break;
        case PROPERTY.EmaConfidence:
          feed.emaConfidence = readOptionPrice(reader);
          break;
        case PROPERTY.FeedUpdateTimestamp:
          feed.feedUpdateTimestampUs = readOptionTimestamp(reader);
          break;
        case PROPERTY.UpdateMarketSession: {
          const present = reader.u8() !== 0;
          feed.updateMarketSession = present ? reader.i16le() : null;
          break;
        }
        default:
          fail(
            "PAYLOAD_PROPERTY_UNKNOWN",
            `property id ${id} (${PROPERTY_NAMES[id] ?? "unknown"})`,
          );
      }
    }
    feeds.push(feed);
  }

  if (reader.remaining !== 0) {
    fail("PAYLOAD_TRAILING_BYTES", `${reader.remaining} bytes after the last feed`);
  }
  return { timestampUs, channelId, feeds };
}

export function findFeed(payload: LazerPayload, feedId: number): LazerFeedPayload {
  const feed = payload.feeds.find((candidate) => candidate.feedId === feedId);
  if (feed === undefined) {
    throw new DecisionProofError("PAYLOAD_FEED_MISSING", `feed ${feedId} is not in the payload`);
  }
  return feed;
}

// --- Encoder (test fixtures only, mirrors the Rust serializer exactly) ---

export interface EncodeFeedInput {
  feedId: number;
  priceMantissa?: bigint;
  confidenceMantissa?: bigint;
  exponent?: number;
  publisherCount?: number;
  feedUpdateTimestampUs?: bigint;
}

function writeU32le(out: number[], value: number): void {
  out.push(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
}

function writeU16le(out: number[], value: number): void {
  out.push(value & 0xff, (value >>> 8) & 0xff);
}

function writeI16le(out: number[], value: number): void {
  if (value < 0) {
    writeU16le(out, value + 0x10000);
  } else {
    writeU16le(out, value);
  }
}

function writeU64le(out: number[], value: bigint): void {
  let v = value;
  for (let i = 0; i < 8; i++) {
    out.push(Number(v & 0xffn));
    v >>= 8n;
  }
}

function writeI64le(out: number[], value: bigint): void {
  writeU64le(out, value < 0n ? value + (1n << 64n) : value);
}

export function encodeLazerPayload(input: {
  timestampUs: bigint;
  channelId: number;
  feeds: EncodeFeedInput[];
}): Uint8Array {
  const out: number[] = [];
  writeU32le(out, PAYLOAD_FORMAT_MAGIC);
  writeU64le(out, input.timestampUs);
  out.push(input.channelId);
  out.push(input.feeds.length);
  for (const feed of input.feeds) {
    writeU32le(out, feed.feedId);
    const properties = out.length;
    out.push(0); // property count placeholder
    let count = 0;
    if (feed.priceMantissa !== undefined) {
      out.push(PROPERTY.Price);
      writeI64le(out, feed.priceMantissa);
      count += 1;
    }
    if (feed.publisherCount !== undefined) {
      out.push(PROPERTY.PublisherCount);
      writeU16le(out, feed.publisherCount);
      count += 1;
    }
    if (feed.exponent !== undefined) {
      out.push(PROPERTY.Exponent);
      writeI16le(out, feed.exponent);
      count += 1;
    }
    if (feed.confidenceMantissa !== undefined) {
      out.push(PROPERTY.Confidence);
      writeI64le(out, feed.confidenceMantissa);
      count += 1;
    }
    if (feed.feedUpdateTimestampUs !== undefined) {
      out.push(PROPERTY.FeedUpdateTimestamp);
      out.push(1);
      writeU64le(out, feed.feedUpdateTimestampUs);
      count += 1;
    }
    out[properties] = count;
  }
  return Uint8Array.from(out);
}
