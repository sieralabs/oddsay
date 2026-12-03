/**
 * ODDSAY shared configuration.
 *
 * Everything is overridable by env; the defaults are the devnet deployment
 * this repo ships against. No secret ever lives here — the builder keypair
 * path is a path, the key never leaves disk.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { labRoundIdFor } from "./rounds";

function envNumber(name: string, fallback: number, min = 0, integer = false): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || (integer && !Number.isSafeInteger(value))) {
    throw new Error(`invalid ${name}: ${raw}`);
  }
  return value;
}

function validateRpcUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("invalid ODDSAY_RPC_URL: expected an absolute URL");
  }
  const local = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname);
  const credentialLike =
    url.username !== "" || url.password !== "" || url.search !== "" || url.pathname !== "/";
  if (url.protocol === "https:") return url.href;
  if (url.protocol === "http:" && local && !credentialLike) return url.href;
  if (url.protocol === "http:") {
    throw new Error(
      "invalid ODDSAY_RPC_URL: remote or credential-bearing HTTP endpoints are not allowed; use HTTPS",
    );
  }
  throw new Error(`invalid ODDSAY_RPC_URL: unsupported protocol ${url.protocol}`);
}

export const RPC_URL = validateRpcUrl(
  process.env.ODDSAY_RPC_URL ?? "https://api.devnet.solana.com",
);

const HELIUS_DEVNET_RPC = "https://devnet.helius-rpc.com";
const ORBITFLARE_DEVNET_RPC = "https://devnet.rpc.orbitflare.com";
const RPC_TIMEOUT_MS = 10_000;

function heliusRpcUrl(): string {
  const override = process.env.ODDSAY_RPC_URL?.trim();
  if (override) return override;
  const key = process.env.HELIUS_API_KEY?.trim();
  if (!key) return "https://api.devnet.solana.com";
  const url = new URL(HELIUS_DEVNET_RPC);
  url.searchParams.set("api-key", key);
  return url.toString();
}

function orbitflareApiKey(): string | undefined {
  const key = process.env.ORBITFLARE_API_KEY?.trim();
  return key ? key : undefined;
}

function timeoutFetch(timeoutMs: number): typeof fetch {
  return async (input, init) => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signals = init?.signal ? [init.signal, timeoutSignal] : [timeoutSignal];
    const signal = AbortSignal.any(signals);
    return fetch(input, { ...init, signal, redirect: "manual" });
  };
}

/**
 * Fetch wrapper that falls back to OrbitFlare when the primary RPC answers
 * 429 (rate-limited) or 5xx, or the request fails at the network level.
 * The fallback receives the identical JSON-RPC body; only the URL and the
 * auth header differ (Helius carries its key in the URL query string,
 * OrbitFlare in the x-api-key header). Any other primary response is
 * returned as-is, so a fallback never masks a real client error.
 */
function fallbackFetch(fallbackUrl: string, fallbackHeaders: Record<string, string>): typeof fetch {
  const fetchWithTimeout = timeoutFetch(RPC_TIMEOUT_MS);
  return async (input, init) => {
    let primaryResponse: Response | null = null;
    try {
      primaryResponse = await fetchWithTimeout(input, init);
    } catch {
      // Network-level failure: go straight to the fallback.
    }
    if (primaryResponse && primaryResponse.status !== 429 && primaryResponse.status < 500) {
      return primaryResponse;
    }
    const headers: Record<string, string> = {};
    const incoming = init?.headers;
    if (incoming instanceof Headers) {
      incoming.forEach((value, key) => {
        headers[key] = value;
      });
    } else if (incoming) {
      Object.assign(headers, incoming);
    }
    Object.assign(headers, fallbackHeaders, { "content-type": "application/json" });
    return fetchWithTimeout(fallbackUrl, { ...init, headers, body: init?.body });
  };
}

/**
 * Shared devnet Connection for the keeper: Helius is the primary RPC (it
 * serves the full transaction history the keeper's evidence recovery
 * needs), and OrbitFlare is the automatic fallback when Helius answers
 * 429/5xx or is unreachable. OrbitFlare rejects history methods
 * (getSignaturesForAddress, getTransaction) with -32011, but those call
 * sites already treat a failure as "no evidence found", so falling back
 * keeps the open/settle loop alive instead of stalling the keeper.
 * When ORBITFLARE_API_KEY is unset there is no fallback. Every keeper
 * Connection must come from here.
 */
export function createConnection(): Connection {
  const primaryUrl = heliusRpcUrl();
  const fallbackKey = orbitflareApiKey();
  return new Connection(primaryUrl, {
    commitment: "confirmed",
    confirmTransactionInitialTimeout: RPC_TIMEOUT_MS,
    httpHeaders: {},
    fetch: fallbackKey
      ? fallbackFetch(ORBITFLARE_DEVNET_RPC, { "x-api-key": fallbackKey })
      : timeoutFetch(RPC_TIMEOUT_MS),
  });
}
export const PROGRAM_ID = new PublicKey(
  process.env.ODDSAY_PROGRAM_ID ?? "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y",
);
export const COLLATERAL_MINT = new PublicKey(
  process.env.ODDSAY_MUSDC_MINT ?? "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ",
);

/** Pyth Solana Receiver price-update account for SOL/USD on devnet. */
export const PYTH_SOL_USD_ACCOUNT = new PublicKey(
  process.env.ODDSAY_PYTH_SOL_USD_ACCOUNT ?? "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE",
);
/** Canonical Pyth SOL/USD price feed id (hex, 32 bytes). */
export const PYTH_RECEIVER_PROGRAM_ID = new PublicKey(
  process.env.ODDSAY_PYTH_RECEIVER_PROGRAM_ID ?? "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ",
);
export const PYTH_SOL_USD_FEED_ID =
  process.env.ODDSAY_PYTH_FEED_ID ??
  "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";

export const KEYPAIR_PATH =
  process.env.ODDSAY_KEYPAIR_PATH ?? path.join(os.homedir(), "solana-nonstop/builder-wallet.json");

const MAX_U64 = (1n << 64n) - 1n;

export function parseSeedRaw(input: string, name = "ODDSAY_SEED_MUSDC"): bigint {
  const raw = input.trim();
  if (!/^\d+(?:\.\d{1,6})?$/.test(raw)) {
    throw new Error(`invalid ${name}: expected a non-negative decimal with at most 6 places`);
  }
  const [whole, frac = ""] = raw.split(".");
  const value = BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, "0") || "0");
  if (value <= 0n) throw new Error(`invalid ${name}: must be positive`);
  if (value < 1_000n) {
    throw new Error(`invalid ${name}: below the pm-AMM minimum deposit of 1000 raw units`);
  }
  if (value > MAX_U64) {
    throw new Error(`invalid ${name}: exceeds the pm-AMM u64 raw-unit maximum`);
  }
  return value;
}

/** Seed liquidity per round, raw 6dp micro-USDC. */
export const SEED_RAW = parseSeedRaw(process.env.ODDSAY_SEED_MUSDC ?? "10", "ODDSAY_SEED_MUSDC");
/** Swap size used by the e2e trade leg, human mUSDC. */
export const TRADE_MUSDC = envNumber("ODDSAY_TRADE_MUSDC", 1);
/** Extra blocks after blockhash expiry during which a missing signature is still uncertain. */
export const TX_EXPIRY_GRACE_BLOCKS = envNumber("ODDSAY_TX_EXPIRY_GRACE_BLOCKS", 64, 0, true);
export const KEEPER_LAB = ["1", "true", "yes"].includes(
  (process.env.ODDSAY_KEEPER_LAB ?? "").toLowerCase(),
);
if (
  TRADE_MUSDC !== 0 &&
  (!Number.isFinite(TRADE_MUSDC) ||
    TRADE_MUSDC < 0 ||
    TRADE_MUSDC > 1_000_000 ||
    BigInt(Math.round(TRADE_MUSDC * 1_000_000)) < 1n)
) {
  throw new Error(
    "invalid ODDSAY_TRADE_MUSDC: enabled amount cannot be submitted as token raw units",
  );
}

/** pm-AMM rejects initializeMarket below this duration (InvalidDuration 6012). */
export const PM_AMM_MIN_DURATION_SECS = 300;
const MIN_CREATABLE_ROUND_SECS = PM_AMM_MIN_DURATION_SECS + 5;
/** Engine policy cap on round duration. pm-AMM v0.2.0 initialize_market allows up to about 50 years. */
export const ENGINE_MAX_ROUND_DURATION_SECS = 30 * 24 * 60 * 60;

/** Round open boundary alignment (unix seconds). */
export const ROUND_SECS = envNumber("ODDSAY_ROUND_SECS", 900, MIN_CREATABLE_ROUND_SECS, true);
/** Lab rounds run at this alignment in their own market-id namespace. */
export const LAB_ROUND_SECS = envNumber(
  "ODDSAY_LAB_ROUND_SECS",
  360,
  MIN_CREATABLE_ROUND_SECS,
  true,
);
/** Lab rounds align to 5-minute boundaries but live 6 minutes, so a late
 *  open print never pushes the duration below the program minimum (300 s). */
export const LAB_ALIGN_SECS = envNumber("ODDSAY_LAB_ALIGN_SECS", 300, 1, true);

/** Validate that a non-default lab alignment fits the fixed-width custom-ID slot namespace. */
export function assertCompatibleLabAlignment(labAlignSecs: number): void {
  if (!Number.isSafeInteger(labAlignSecs) || labAlignSecs < 1) {
    throw new Error("invalid ODDSAY_LAB_ALIGN_SECS: expected a positive integer number of seconds");
  }
  // Non-default IDs reserve 1e9 values for the boundary slot. Validate the
  // largest unix timestamp in the u32-supported range through the same encoder
  // used by queueLab, so both too-small and too-large alignments fail startup
  // instead of failing only when a round is queued.
  const MAX_U32_UNIX_TS = 4_294_967_295;
  try {
    labRoundIdFor(MAX_U32_UNIX_TS, labAlignSecs);
  } catch {
    throw new Error(
      "invalid ODDSAY_LAB_ALIGN_SECS: alignment cannot represent supported boundaries in the lab id namespace; use at least 5 seconds and keep the encoded id within the safe integer range",
    );
  }
}
assertCompatibleLabAlignment(LAB_ALIGN_SECS);
if (
  ROUND_SECS > ENGINE_MAX_ROUND_DURATION_SECS ||
  LAB_ROUND_SECS > ENGINE_MAX_ROUND_DURATION_SECS
) {
  throw new Error("round durations must not exceed the engine maximum of 30 days");
}

/** publish_time must fall inside [T - OPEN_SKEW, T + OPEN_TOLERANCE] to open a round. */
export const OPEN_SKEW_SECS = envNumber("ODDSAY_OPEN_SKEW_SECS", 5);
export const OPEN_TOLERANCE_SECS = envNumber("ODDSAY_OPEN_TOLERANCE_SECS", 60);
/**
 * The close is the first Pyth publish at or after endTs; anything later than
 * endTs + CLOSE_WINDOW is a different price and is refused (round stays
 * pending until the deadline and is then voided, never resolved from a
 * substituted timestamp). This is the first eligible receiver snapshot the
 * keeper observes, not a canonical first publisher update.
 */
export const CLOSE_WINDOW_SECS = envNumber("ODDSAY_CLOSE_WINDOW_SECS", 60);

export const STATE_DIR = process.env.ODDSAY_STATE_DIR ?? path.join(__dirname, "..", "..", "state");

/** Load a Solana keypair from a JSON file (solana-cli format). */
export function loadKeypair(p = KEYPAIR_PATH): Keypair {
  const raw = fs.readFileSync(p, "utf8");
  const bytes = Uint8Array.from(JSON.parse(raw) as number[]);
  return Keypair.fromSecretKey(bytes);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Next boundary of `period` at or after `now` (never in the past). */
export function nextBoundary(now: number, period: number): number {
  return Math.ceil(now / period) * period;
}
