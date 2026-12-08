/**
 * pm-AMM market operations for ODDSAY rounds.
 *
 * The engine drives the deployed devnet program (see config) through the
 * official @pm-amm/sdk. One market per round; the on-chain marketId is the
 * round id. Transactions are composed explicitly (compute budget + optional
 * ATA creation + program instruction) so round boundaries are exact.
 *
 * @solana/spl-token ships ESM-only typings; under this CommonJS build it is
 * loaded once through a dynamic import so the runtime uses its CJS bundle.
 */
import { AnchorProvider } from "@anchor-lang/core";
import { PmAmmClient, CU, PROTOCOL_DAO } from "@pm-amm/sdk";
import { capitalPhi, estimateSwapOutput, i80f48ToNumber, phi } from "@pm-amm/sdk/math";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  COLLATERAL_MINT,
  PROGRAM_ID,
  createConnection,
  createLegacyConnection,
  sleep,
  TX_EXPIRY_GRACE_BLOCKS,
} from "./config";
import { Side } from "./rounds";
import {
  legacyConnection as createRawLegacyConnection,
  legacyKeypair,
  type LegacyConnection,
  type LegacyKeypair,
  LegacyVersionedTransaction,
  type LegacyTransaction,
} from "@oddsay/web3-legacy";
import {
  samePublicKey,
  stringifyRpcValue,
  toLegacyPublicKey,
  toV3Instruction,
  toV3PublicKey,
} from "./web3-v3";

type SplToken = typeof import("@solana/spl-token", { with: { "resolution-mode": "import" } });
let splTokenModule: SplToken | null = null;
async function splToken(): Promise<SplToken> {
  if (!splTokenModule) splTokenModule = await import("@solana/spl-token");
  return splTokenModule;
}

type FixedInteger = { toString(): string } | bigint;

const Q64_SCALE = 1n << 48n;

function rawBigInt(value: FixedInteger): bigint {
  return typeof value === "bigint" ? value : BigInt(value.toString());
}

const LP_POSITION_DISCRIMINATOR = Buffer.from([105, 241, 37, 200, 224, 2, 252, 90]);
const LP_POSITION_LEN = 145;

function readU128LE(data: Buffer, offset: number): bigint {
  return data.readBigUInt64LE(offset) + (data.readBigUInt64LE(offset + 8) << 64n);
}

/** Decode the pm-AMM LP position layout without depending on Anchor internals. */
function decodeLpPositionAccount(
  raw: Uint8Array,
  expectedOwner: PublicKey,
  expectedMarket: PublicKey,
): {
  shares: bigint;
  yesPerShareCheckpoint: bigint;
  noPerShareCheckpoint: bigint;
  excessYes: bigint;
  excessNo: bigint;
} {
  const data = Buffer.from(raw);
  if (data.length < LP_POSITION_LEN) {
    throw new Error(`LP position account too short: ${data.length}`);
  }
  if (!data.subarray(0, 8).equals(LP_POSITION_DISCRIMINATOR)) {
    throw new Error("LP position discriminator mismatch");
  }
  const owner = new PublicKey(data.subarray(8, 40));
  const market = new PublicKey(data.subarray(40, 72));
  if (!owner.equals(expectedOwner) || !market.equals(expectedMarket)) {
    throw new Error("LP position owner/market binding mismatch");
  }
  return {
    shares: readU128LE(data, 72),
    yesPerShareCheckpoint: readU128LE(data, 96),
    noPerShareCheckpoint: readU128LE(data, 112),
    excessYes: data.readBigUInt64LE(129),
    excessNo: data.readBigUInt64LE(137),
  };
}

function isMissingTokenAccountError(err: unknown): boolean {
  const name = err instanceof Error ? err.name : "";
  const msg = err instanceof Error ? err.message : String(err);
  return (
    name === "TokenAccountNotFoundError" ||
    name === "TokenInvalidAccountOwnerError" ||
    msg.includes("could not find account") ||
    msg.includes("Account does not exist") ||
    msg.includes("Failed to find account")
  );
}

/**
 * Decode Market.winning_side. The program stores 0 = unresolved, 1 = YES,
 * 2 = NO (not the enum's borsh index), so treating 0 as YES reverses claims.
 */
export function decodeWinningSide(winningSide: number | FixedInteger): Side | undefined {
  const n = typeof winningSide === "number" ? winningSide : Number(rawBigInt(winningSide));
  if (n === 1) return "yes";
  if (n === 2) return "no";
  return undefined;
}

/** Exact integer preview of the u64 token amounts claim_lp_residuals will mint. */
function pendingLpResiduals(
  market: {
    cumYesPerShare: FixedInteger;
    cumNoPerShare: FixedInteger;
  },
  lp: {
    shares: FixedInteger;
    yesPerShareCheckpoint: FixedInteger;
    noPerShareCheckpoint: FixedInteger;
    excessYes: FixedInteger;
    excessNo: FixedInteger;
  },
): { yesRaw: bigint; noRaw: bigint } {
  const shares = rawBigInt(lp.shares);
  const deltaYes = rawBigInt(market.cumYesPerShare) - rawBigInt(lp.yesPerShareCheckpoint);
  const deltaNo = rawBigInt(market.cumNoPerShare) - rawBigInt(lp.noPerShareCheckpoint);
  const scaleSquared = Q64_SCALE * Q64_SCALE;
  const pendingYes = deltaYes > 0n ? (deltaYes * shares) / scaleSquared : 0n;
  const pendingNo = deltaNo > 0n ? (deltaNo * shares) / scaleSquared : 0n;
  return {
    yesRaw: pendingYes + rawBigInt(lp.excessYes),
    noRaw: pendingNo + rawBigInt(lp.excessNo),
  };
}

/** Recover the pool's current effective liquidity from its two reserves.
 *
 * The pm-AMM curve keeps, in 6dp collateral units,
 *   y = L·(u·Φ(u) + φ(u))  and  x = L·(u·Φ(u) + φ(u) − u),
 * so y − x = L·u and the reserve ratio pins u directly. Bisection on the
 * monotone ratio recovers u, then L — giving the same L_eff the program is
 * using right now, whatever its internal decay has done to L0.
 */
export function lEffFromReserves(reserveYes: number, reserveNo: number): number {
  if (!(reserveYes > 0) || !(reserveNo > 0)) return 0;
  const ratio = reserveNo / reserveYes; // = num / den, both > 0
  let lo = -6;
  let hi = 6;
  for (let i = 0; i < 80; i++) {
    const u = (lo + hi) / 2;
    const num = u * capitalPhi(u) + phi(u);
    const den = num - u;
    // den > 0 always (Φ(u)·u + φ(u) > u for all real u), so ratio is safe.
    if (num / den < ratio) lo = u;
    else hi = u;
  }
  const u = (lo + hi) / 2;
  const den = u * capitalPhi(u) + phi(u) - u;
  return reserveYes / den;
}

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58Encode(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let value = 0n;
  for (const byte of bytes) value = value * 256n + BigInt(byte);
  let encoded = "";
  while (value > 0n) {
    const digit = Number(value % 58n);
    encoded = BASE58_ALPHABET[digit] + encoded;
    value /= 58n;
  }
  return "1".repeat(zeros) + encoded;
}

function base58Decode(text: string): Uint8Array {
  let zeros = 0;
  while (zeros < text.length && text[zeros] === "1") zeros++;
  let value = 0n;
  for (const char of text) {
    const digit = BASE58_ALPHABET.indexOf(char);
    if (digit < 0) throw new Error(`invalid base58 character ${char}`);
    value = value * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  while (value > 0n) {
    bytes.unshift(Number(value & 0xffn));
    value >>= 8n;
  }
  return Uint8Array.from([...Array(zeros).fill(0), ...bytes]);
}

// sha256("global:claim_winnings")[0..8], the Anchor instruction discriminator.
const CLAIM_WINNINGS_DISCRIMINATOR = Uint8Array.from([
  0xa1, 0xd7, 0x18, 0x3b, 0x0e, 0xec, 0xf2, 0xdd,
]);
const INITIALIZE_MARKET_DISCRIMINATOR = Uint8Array.from([35, 35, 189, 193, 155, 48, 170, 203]);
const DEPOSIT_LIQUIDITY_DISCRIMINATOR = Uint8Array.from([245, 99, 59, 25, 151, 71, 233, 249]);

function hasInstructionPrefix(data: Uint8Array, prefix: Uint8Array): boolean {
  return data.length >= prefix.length && prefix.every((byte, index) => data[index] === byte);
}

function transactionAccountKeys(tx: {
  transaction: { message: unknown };
  meta?: { loadedAddresses?: { writable?: unknown[]; readonly?: unknown[] } } | null;
}): PublicKey[] {
  const message = tx.transaction.message as {
    accountKeys?: PublicKey[];
    staticAccountKeys?: PublicKey[];
  };
  if (Array.isArray(message.accountKeys)) return message.accountKeys;
  const staticKeys = Array.isArray(message.staticAccountKeys) ? message.staticAccountKeys : [];
  const loaded = tx.meta?.loadedAddresses;
  return [
    ...staticKeys,
    ...((loaded?.writable ?? []) as PublicKey[]),
    ...((loaded?.readonly ?? []) as PublicKey[]),
  ];
}

function transactionInstructions(message: unknown): Array<{
  programIdIndex: number;
  accountIndexes: number[];
  data: Uint8Array;
}> {
  const shaped = message as {
    compiledInstructions?: Array<{
      programIdIndex: number;
      accountKeyIndexes: number[];
      data: Uint8Array;
    }>;
    instructions?: Array<{ programIdIndex: number; accounts: number[]; data: string }>;
  };
  if (Array.isArray(shaped.compiledInstructions)) {
    return shaped.compiledInstructions.map((ix) => ({
      programIdIndex: ix.programIdIndex,
      accountIndexes: ix.accountKeyIndexes,
      data: ix.data,
    }));
  }
  return (shaped.instructions ?? []).map((ix) => ({
    programIdIndex: ix.programIdIndex,
    accountIndexes: ix.accounts,
    data: base58Decode(ix.data),
  }));
}

export type SignatureStatusLike = {
  err?: unknown;
  confirmationStatus?: string;
  slot?: number;
} | null;

export type TrackedTransactionClassification = {
  state: "confirmed" | "failed" | "pending" | "expired";
  slot?: number;
  err?: unknown;
  afterExpiry?: boolean;
};

/** Classify one signature status; processed/non-settled statuses remain pending. */
export function classifySignatureStatus(
  status: SignatureStatusLike,
): Omit<TrackedTransactionClassification, "afterExpiry"> | undefined {
  if (!status) return undefined;
  const settled =
    status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized";
  if (status.confirmationStatus === "processed" || !settled) return { state: "pending" };
  if (status.err) return { state: "failed", slot: status.slot, err: status.err };
  return { state: "confirmed", slot: status.slot };
}

/**
 * Shared fail-closed transaction classification. A missing signature is not
 * called expired until a configurable grace period after blockhash expiry and
 * a second status lookup, because the first post-expiry RPC read can race the
 * transaction landing on the surviving fork.
 */
export async function classifyTrackedTransactionStatus(
  ops: Pick<MarketOps, "signatureStatus" | "blockHeight">,
  signature: string,
  lastValidBlockHeight: number,
  graceBlocks = TX_EXPIRY_GRACE_BLOCKS,
): Promise<TrackedTransactionClassification> {
  const first = classifySignatureStatus(await ops.signatureStatus(signature));
  if (first) return first;
  if ((await ops.blockHeight()) <= lastValidBlockHeight + graceBlocks) {
    return { state: "pending" };
  }
  const late = classifySignatureStatus(await ops.signatureStatus(signature));
  if (late) return { ...late, afterExpiry: true };
  return { state: "expired", afterExpiry: true };
}

export class MarketOps {
  readonly connection: Connection;
  readonly payer: Keypair;
  private signClient: PmAmmClient | null = null;
  private roClient: PmAmmClient | null = null;
  private provider: AnchorProvider | null = null;
  private collateralDecimalsChecked = false;
  private readonly defaultConnection: boolean;
  private legacyRpc: LegacyConnection | null = null;
  private legacyPayer: LegacyKeypair | null = null;

  /**
   * A caller that injects a custom v3 Connection should also inject its paired
   * v1 connection. web3.js v3 does not expose custom fetch/middleware after
   * construction, so the legacy boundary cannot reconstruct that transport
   * from the v3 object alone.
   */
  constructor(payer: Keypair, connection?: Connection, legacyRpc?: LegacyConnection) {
    this.payer = payer;
    this.connection = connection ?? createConnection();
    this.defaultConnection = connection === undefined;
    this.legacyRpc = legacyRpc ?? null;
  }

  private legacyConnection(): LegacyConnection {
    if (!this.legacyRpc) {
      this.legacyRpc =
        this.defaultConnection || !/^https?:\/\//u.test(this.connection.rpcEndpoint)
          ? createLegacyConnection()
          : createRawLegacyConnection(this.connection.rpcEndpoint, { commitment: "confirmed" });
    }
    return this.legacyRpc;
  }

  private legacySigner(): LegacyKeypair {
    if (!this.legacyPayer) this.legacyPayer = legacyKeypair(this.payer);
    return this.legacyPayer;
  }

  get payerPubkey(): PublicKey {
    return this.payer.publicKey;
  }

  /** This engine's fixed 6-decimal amounts are valid only for a 6dp collateral mint. */
  async assertSixDecimalCollateral(): Promise<void> {
    if (this.collateralDecimalsChecked) return;
    const token = await splToken();
    const mint = await token.getMint(this.legacyConnection(), toLegacyPublicKey(COLLATERAL_MINT));
    if (mint.decimals !== 6) {
      throw new Error(
        `collateral mint ${COLLATERAL_MINT.toBase58()} has ${mint.decimals} decimals; round-engine fixed amounts require 6`,
      );
    }
    this.collateralDecimalsChecked = true;
  }

  /** Signing client (built once). */
  signing(): PmAmmClient {
    if (!this.signClient) {
      const payer = this.legacySigner();
      const wallet = {
        publicKey: payer.publicKey,
        signTransaction: async (tx: LegacyTransaction | LegacyVersionedTransaction) => {
          if (tx instanceof LegacyVersionedTransaction) tx.sign([payer]);
          else tx.sign(payer);
          return tx;
        },
        signAllTransactions: async (txs: (LegacyTransaction | LegacyVersionedTransaction)[]) => {
          txs.forEach((tx) => {
            if (tx instanceof LegacyVersionedTransaction) tx.sign([payer]);
            else tx.sign(payer);
          });
          return txs;
        },
      };
      this.provider = new AnchorProvider(this.legacyConnection(), wallet as never, {
        commitment: "confirmed",
      });
      this.signClient = PmAmmClient.fromProvider(
        this.provider,
        toLegacyPublicKey(PROGRAM_ID),
        toLegacyPublicKey(COLLATERAL_MINT),
        {
          commitment: "confirmed",
        },
      );
    }
    return this.signClient;
  }

  readOnlyClient(): PmAmmClient {
    if (!this.signClient) {
      if (!this.roClient) {
        this.roClient = PmAmmClient.readOnly(
          this.legacyConnection(),
          toLegacyPublicKey(PROGRAM_ID),
          toLegacyPublicKey(COLLATERAL_MINT),
        );
      }
      return this.roClient;
    }
    return this.signClient;
  }

  marketPda(marketId: number | bigint): PublicKey {
    return toV3PublicKey(this.readOnlyClient().marketPda(marketId));
  }

  async ataExists(owner: PublicKey, mint: PublicKey): Promise<boolean> {
    const { getAccount } = await splToken();
    try {
      await getAccount(
        this.legacyConnection(),
        toLegacyPublicKey(await this.ataAddress(owner, mint)),
        "confirmed",
      );
      return true;
    } catch (err) {
      if (isMissingTokenAccountError(err)) return false;
      throw err;
    }
  }

  /** Associated token account address for owner+mint (may not exist yet). */
  private async ataAddress(
    owner: PublicKey,
    mint: PublicKey,
    allowOffCurve = false,
  ): Promise<PublicKey> {
    const { getAssociatedTokenAddress } = await splToken();
    return toV3PublicKey(
      await getAssociatedTokenAddress(
        toLegacyPublicKey(mint),
        toLegacyPublicKey(owner),
        allowOffCurve,
      ),
    );
  }

  /** ATA-creation instruction when the account is missing. */
  private async ensureAtaIx(
    owner: PublicKey,
    mint: PublicKey,
    allowOffCurve = false,
  ): Promise<TransactionInstruction | undefined> {
    const { createAssociatedTokenAccountIdempotentInstruction, getAccount } = await splToken();
    const ata = await this.ataAddress(owner, mint, allowOffCurve);
    try {
      await getAccount(this.legacyConnection(), toLegacyPublicKey(ata), "confirmed");
      return undefined;
    } catch (err) {
      if (isMissingTokenAccountError(err)) {
        return toV3Instruction(
          createAssociatedTokenAccountIdempotentInstruction(
            toLegacyPublicKey(this.payer.publicKey),
            toLegacyPublicKey(ata),
            toLegacyPublicKey(owner),
            toLegacyPublicKey(mint),
          ),
        );
      }
      throw err;
    }
  }

  async balances(): Promise<{ solLamports: number; musdcRaw: bigint }> {
    await this.assertSixDecimalCollateral();
    const sol = await this.connection.getBalance(this.payer.publicKey, "confirmed");
    return { solLamports: Number(sol), musdcRaw: await this.tokenBalance(COLLATERAL_MINT) };
  }

  /**
   * Create the round market and seed liquidity in one transaction.
   * `marketId` is the round id; `endTs` is absolute so rounds align exactly.
   */
  async createRound(
    input: {
      marketId: number;
      endTs: number;
      name: string;
      seedRaw: bigint;
    },
    onSignature?: (signature: string, lastValidBlockHeight: number) => void,
  ): Promise<{ market: PublicKey; signature: string }> {
    await this.assertSixDecimalCollateral();
    const client = this.signing();
    const authority = this.payer.publicKey;
    const authorityLegacy = toLegacyPublicKey(authority);
    const marketLegacy = client.marketPda(input.marketId);
    const market = toV3PublicKey(marketLegacy);
    const ixs: TransactionInstruction[] = [computeBudget()];

    if (!(await this.ataExists(authority, COLLATERAL_MINT))) {
      const { createAssociatedTokenAccountIdempotentInstruction } = await splToken();
      ixs.push(
        toV3Instruction(
          createAssociatedTokenAccountIdempotentInstruction(
            authorityLegacy,
            toLegacyPublicKey(await this.ataAddress(authority, COLLATERAL_MINT)),
            authorityLegacy,
            toLegacyPublicKey(COLLATERAL_MINT),
          ),
        ),
      );
    }

    ixs.push(
      toV3Instruction(
        await client.ix.initializeMarket({
          authority: authorityLegacy,
          marketId: input.marketId,
          endTs: input.endTs,
          name: input.name,
          initialPriceBps: 5000,
        }),
      ),
    );
    ixs.push(
      toV3Instruction(
        await client.ix.depositLiquidity({
          signer: authorityLegacy,
          market: marketLegacy,
          amount: input.seedRaw,
        }),
      ),
    );

    const signature = await this.sendTracked(ixs, onSignature);
    return { market, signature };
  }

  /** Exact-input swap of mUSDC into YES or NO, with a quoted minimum output. */
  async trade(
    input: {
      market: PublicKey;
      side: Side;
      musdc: number;
      slippageBps?: number;
    },
    onSignature?: (signature: string, lastValidBlockHeight: number) => void,
  ): Promise<{ signature: string; minOutputRaw: bigint; expected: number }> {
    await this.assertSixDecimalCollateral();
    const client = this.signing();
    const signer = this.payer.publicKey;
    const signerLegacy = toLegacyPublicKey(signer);
    const marketLegacy = toLegacyPublicKey(input.market);
    let m = await client.fetchMarket(marketLegacy);
    if (!m) throw new Error("trade: market not found");
    const now = Math.floor(Date.now() / 1000);
    if (now >= Number(m.endTs)) throw new Error("trade: market already ended");
    // swap accrues before pricing. If the cached reserves are stale, first submit
    // the protocol accrual and re-read them so minOutput is quoted against the
    // same market state the swap is about to execute over.
    if (!Number.isFinite(input.musdc) || input.musdc <= 0 || input.musdc > 1_000_000) {
      throw new Error(`trade: invalid mUSDC amount ${input.musdc}`);
    }
    const amountInRaw = BigInt(Math.round(input.musdc * 1_000_000));
    if (amountInRaw < 1n) throw new Error("trade: amount rounds below one raw unit");
    const accrualSignature = await client.send.accrue(marketLegacy);
    // The accrual is confirmed and paid for the moment send returns. If the RPC
    // view is still catching up, throwing here would make the caller retry the
    // whole trade and pay for another accrual on every pass; absorb the lag by
    // polling the post-accrual state inside this one call instead.
    m = await this.readPostAccrualMarket(client, input.market, accrualSignature);

    // Reserves are i80f48 fixed-point. Recover the pool's *current* effective
    // liquidity from the live reserves (the SDK invariant is
    //   y = L·(uΦ(u)+φ(u)),  x = L·(uΦ(u)+φ(u)−u)),
    // so y−x = L·u pins u, then L) instead of re-modelling the time decay —
    // the program decays L0 itself, and lZero on-chain already reflects that.
    const lEff = lEffFromReserves(i80f48ToNumber(m.reserveYes), i80f48ToNumber(m.reserveNo));
    // The program floors a 2% fee off the gross USDC input and trades only the
    // net amount through the curve, so quote the net input directly. Scaling a
    // gross-input quote by 0.98 is not the same curve and can overestimate output.
    const feeRaw = (amountInRaw * 200n) / 10_000n;
    const netInputRaw = amountInRaw - feeRaw;
    const quote = estimateSwapOutput(
      i80f48ToNumber(m.reserveYes),
      i80f48ToNumber(m.reserveNo),
      lEff,
      Number(netInputRaw),
      input.side,
    );
    const slip = (input.slippageBps ?? 500) / 10_000;
    const netQuote = quote.output;
    const minOutputRaw = BigInt(Math.floor(netQuote * (1 - slip)));

    const ixs: TransactionInstruction[] = [computeBudget()];
    for (const pre of [
      await this.ensureAtaIx(this.payer.publicKey, toV3PublicKey(m.collateralMint)),
      await this.ensureAtaIx(this.payer.publicKey, toV3PublicKey(m.yesMint)),
      await this.ensureAtaIx(this.payer.publicKey, toV3PublicKey(m.noMint)),
      await this.ensureAtaIx(toV3PublicKey(PROTOCOL_DAO), toV3PublicKey(m.collateralMint), true),
    ]) {
      if (pre) ixs.push(pre);
    }
    ixs.push(
      toV3Instruction(
        await client.ix.swap({
          signer: signerLegacy,
          market: marketLegacy,
          direction: input.side === "yes" ? "usdcToYes" : "usdcToNo",
          amountIn: amountInRaw,
          minOutput: minOutputRaw,
        }),
      ),
    );
    // The accrual round-trip and ATA lookups above can take many seconds; the
    // initial expiry check at entry no longer proves the swap can still land.
    if (Math.floor(Date.now() / 1000) >= Number(m.endTs)) {
      throw new Error("trade: market ended while quoting; swap not submitted");
    }
    const signature = await this.sendTracked(ixs, onSignature);
    return { signature, minOutputRaw, expected: netQuote };
  }

  /**
   * Read the market strictly after a confirmed accrual, retrying in place while
   * the RPC view catches up. Throwing here abandons an already-paid accrual, so
   * transient lag is retried inside one trade call instead of being re-paid on
   * the caller's next pass.
   */
  private async readPostAccrualMarket(
    client: PmAmmClient,
    market: PublicKey,
    accrualSignature: string,
  ): Promise<NonNullable<Awaited<ReturnType<PmAmmClient["fetchMarket"]>>>> {
    let lastError: string | undefined;
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        const accrualSlot = await this.signatureSlot(accrualSignature);
        if (accrualSlot !== undefined) {
          const m = await this.fetchMarketAt(client, market, accrualSlot);
          if (m) return m;
          lastError = "market not found after accrual";
        } else {
          lastError = "accrual slot not yet visible";
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      await sleep(1_200);
    }
    throw new Error(
      `trade: post-accrual market state unavailable for confirmed accrual ${accrualSignature}${lastError ? ` (${lastError})` : ""}`,
    );
  }

  /** Fetch and decode a market with an optional minimum RPC context slot. */
  private async fetchMarketAt(
    client: PmAmmClient,
    market: PublicKey,
    minSlot?: number,
  ): Promise<NonNullable<Awaited<ReturnType<PmAmmClient["fetchMarket"]>>> | null> {
    const { context, value } = await this.connection.getAccountInfoAndContext(
      market,
      minSlot !== undefined ? { commitment: "confirmed", minContextSlot: minSlot } : "confirmed",
    );
    if (minSlot !== undefined && Number(context.slot) < minSlot) {
      throw new Error(
        `RPC view slot ${context.slot} is behind required transaction slot ${minSlot}`,
      );
    }
    if (!value) return null;
    const accountClient = client.accounts.market as unknown as {
      coder: { accounts: { decode(name: string, data: Buffer): unknown } };
    };
    return accountClient.coder.accounts.decode("market", Buffer.from(value.data)) as NonNullable<
      Awaited<ReturnType<PmAmmClient["fetchMarket"]>>
    >;
  }

  /** Fetch the builder LP position with an optional minimum RPC context slot. */
  private async fetchLpPositionAt(
    client: PmAmmClient,
    market: PublicKey,
    minSlot?: number,
    observedSlot?: { slot?: number },
  ): Promise<ReturnType<typeof decodeLpPositionAccount> | null> {
    const pda = toV3PublicKey(
      client.lpPosition(toLegacyPublicKey(market), toLegacyPublicKey(this.payer.publicKey)),
    );
    const { context, value } = await this.connection.getAccountInfoAndContext(
      pda,
      minSlot !== undefined ? { commitment: "confirmed", minContextSlot: minSlot } : "confirmed",
    );
    if (observedSlot) observedSlot.slot = Number(context.slot);
    if (minSlot !== undefined && Number(context.slot) < minSlot) {
      throw new Error(
        `RPC view slot ${context.slot} is behind required transaction slot ${minSlot}`,
      );
    }
    if (!value) return null;
    return decodeLpPositionAccount(value.data, this.payer.publicKey, market);
  }

  /**
   * Mint the LP's accrued YES/NO residuals. This is the post-resolution LP
   * recovery leg: resolve_market performs the final accrual, then this mints
   * the LP's share; claim_winnings burns the winning tokens for collateral.
   * Returns undefined when there is nothing to claim (crash-safe retry).
   */
  async claimLpResiduals(
    market: PublicKey,
    onSignature?: (signature: string, lastValidBlockHeight: number) => void,
    minLpSlot?: number,
    lpObservation?: { slot?: number },
  ): Promise<{ signature: string; yesRaw: bigint; noRaw: bigint } | undefined> {
    await this.assertSixDecimalCollateral();
    const client = this.signing();
    const [m, lp] = await Promise.all([
      client.fetchMarket(toLegacyPublicKey(market)),
      this.fetchLpPositionAt(client, market, minLpSlot, lpObservation),
    ]);
    if (!m) throw new Error("claimLpResiduals: market not found");
    if (!m.resolved) throw new Error("claimLpResiduals: market not resolved");
    if (!lp) {
      if (minLpSlot !== undefined) {
        throw new Error(
          `claimLpResiduals: LP position missing at required seed slot ${minLpSlot}; retrying instead of treating it as claimed`,
        );
      }
      return undefined;
    }
    // A zero-share account can be a legitimate fully withdrawn position; only a
    // missing account contradicts a confirmed create+seed transaction.
    if (lp.shares === 0n) return undefined;

    const { yesRaw, noRaw } = pendingLpResiduals(m, lp);
    if (yesRaw === 0n && noRaw === 0n) return undefined;

    const pre = [
      await this.ensureAtaIx(this.payer.publicKey, toV3PublicKey(m.yesMint)),
      await this.ensureAtaIx(this.payer.publicKey, toV3PublicKey(m.noMint)),
    ].filter((ix): ix is TransactionInstruction => !!ix);
    const signature = await this.sendTracked(
      [
        computeBudget(),
        ...pre,
        toV3Instruction(
          await client.ix.claimLpResiduals({
            signer: toLegacyPublicKey(this.payer.publicKey),
            market: toLegacyPublicKey(market),
          }),
        ),
      ],
      onSignature,
    );
    return { signature, yesRaw, noRaw };
  }

  /** Resolve a market to a side. Only the authority may call it. */
  async resolve(
    market: PublicKey,
    side: Side,
    onSignature?: (signature: string, lastValidBlockHeight: number) => void,
  ): Promise<string> {
    await this.assertSixDecimalCollateral();
    const client = this.signing();
    const ixs = [
      computeBudget(),
      toV3Instruction(
        await client.ix.resolveMarket({
          signer: toLegacyPublicKey(this.payer.publicKey),
          market: toLegacyPublicKey(market),
          side,
        }),
      ),
    ];
    return this.sendTracked(ixs, onSignature);
  }

  /**
   * Settle the wallet's YES/NO position. claim_winnings burns both legs, pays
   * the winning one at 1 collateral each, and closes empty token accounts.
   * Returns without a signature when both token balances are already zero
   * (crash-safe retry).
   */
  async claim(
    market: PublicKey,
    onSignature?: (signature: string, lastValidBlockHeight: number) => void,
    minBalanceSlot?: number,
  ): Promise<{ signature?: string; winningRaw: bigint; losingRaw: bigint } | undefined> {
    await this.assertSixDecimalCollateral();
    const client = this.signing();
    const m = await client.fetchMarket(toLegacyPublicKey(market));
    if (!m) throw new Error("claim: market not found");
    if (!m.resolved) throw new Error("claim: market not resolved");
    const winner = decodeWinningSide(m.winningSide);
    if (!winner) throw new Error("claim: market has no valid winning side");
    const winnerMint = toV3PublicKey(winner === "yes" ? m.yesMint : m.noMint);
    const loserMint = toV3PublicKey(winner === "yes" ? m.noMint : m.yesMint);
    const winningRaw = await this.tokenBalanceAt(winnerMint, minBalanceSlot);
    const losingRaw = await this.tokenBalanceAt(loserMint, minBalanceSlot);
    if (winningRaw === 0n && losingRaw === 0n) return { winningRaw, losingRaw };
    const pre = [
      await this.ensureAtaIx(this.payer.publicKey, toV3PublicKey(m.collateralMint)),
      await this.ensureAtaIx(this.payer.publicKey, toV3PublicKey(m.yesMint)),
      await this.ensureAtaIx(this.payer.publicKey, toV3PublicKey(m.noMint)),
    ].filter((ix): ix is TransactionInstruction => !!ix);
    const signature = await this.sendTracked(
      [
        computeBudget(),
        ...pre,
        toV3Instruction(
          await client.ix.claimWinnings({
            signer: toLegacyPublicKey(this.payer.publicKey),
            market: toLegacyPublicKey(market),
          }),
        ),
      ],
      onSignature,
    );
    return { signature, winningRaw, losingRaw };
  }

  /**
   * Best-effort recovery for an unresolved void market. withdraw_liquidity
   * burns the wallet's LP shares into YES/NO inventory, then redeem_pair burns
   * the balanced part of that inventory for collateral. Both legs are safe to
   * retry: after a crash the burned shares or redeemed pair are simply zero.
   */
  async recoverVoid(
    market: PublicKey,
    onWithdraw?: (result: {
      signature: string;
      lastValidBlockHeight: number;
      sharesRaw: bigint;
    }) => void,
    onRedeem?: (result: {
      signature: string;
      lastValidBlockHeight: number;
      pairRaw: bigint;
    }) => void,
    minWithdrawalSlot?: number,
    options?: { skipWithdraw?: boolean; skipRedeem?: boolean; minLpSlot?: number },
  ): Promise<{
    withdrawSignature?: string;
    withdrawSlot?: number;
    redeemSignature?: string;
    sharesRaw: bigint;
    pairRaw: bigint;
    yesRaw: bigint;
    noRaw: bigint;
  }> {
    await this.assertSixDecimalCollateral();
    const client = this.signing();
    const m = await client.fetchMarket(toLegacyPublicKey(market));
    if (!m) throw new Error("recoverVoid: market not found");
    if (m.resolved) throw new Error("recoverVoid: market is already resolved");

    const skipWithdraw = options?.skipWithdraw ?? minWithdrawalSlot !== undefined;
    const skipRedeem = options?.skipRedeem ?? false;
    const lp = skipWithdraw
      ? null
      : await this.fetchLpPositionAt(client, market, options?.minLpSlot);
    if (!lp && !skipWithdraw && options?.minLpSlot !== undefined) {
      throw new Error(
        `recoverVoid: LP position missing at required seed slot ${options.minLpSlot}; retrying instead of skipping withdrawal`,
      );
    }
    const sharesRaw = lp ? lp.shares : 0n;
    let withdrawSignature: string | undefined;
    if (!skipWithdraw && sharesRaw > 0n && lp) {
      const pre = [
        await this.ensureAtaIx(this.payer.publicKey, toV3PublicKey(m.yesMint)),
        await this.ensureAtaIx(this.payer.publicKey, toV3PublicKey(m.noMint)),
      ].filter((ix): ix is TransactionInstruction => !!ix);
      withdrawSignature = await this.sendTracked(
        [
          computeBudget(),
          ...pre,
          toV3Instruction(
            await client.ix.withdrawLiquidity({
              signer: toLegacyPublicKey(this.payer.publicKey),
              market: toLegacyPublicKey(market),
              sharesToBurn: lp.shares,
              collateralMint: toLegacyPublicKey(m.collateralMint),
            }),
          ),
        ],
        (signature, lastValidBlockHeight) =>
          onWithdraw?.({ signature, lastValidBlockHeight, sharesRaw }),
      );
    }

    let withdrawSlot = minWithdrawalSlot;
    if (withdrawSignature) {
      const txSlot = await this.signatureSlot(withdrawSignature);
      if (txSlot === undefined) {
        throw new Error(`recoverVoid: slot unavailable for withdrawal ${withdrawSignature}`);
      }
      withdrawSlot = withdrawSlot !== undefined ? Math.max(withdrawSlot, txSlot) : txSlot;
    }
    if (skipRedeem) {
      return {
        withdrawSignature,
        withdrawSlot,
        redeemSignature: undefined,
        sharesRaw,
        pairRaw: 0n,
        yesRaw: 0n,
        noRaw: 0n,
      };
    }
    const yesRaw = await this.tokenBalanceAt(toV3PublicKey(m.yesMint), withdrawSlot);
    const noRaw = await this.tokenBalanceAt(toV3PublicKey(m.noMint), withdrawSlot);
    const pairRaw = yesRaw < noRaw ? yesRaw : noRaw;
    let redeemSignature: string | undefined;
    if (pairRaw > 0n) {
      const pre = [
        await this.ensureAtaIx(this.payer.publicKey, toV3PublicKey(m.collateralMint)),
        await this.ensureAtaIx(this.payer.publicKey, toV3PublicKey(m.yesMint)),
        await this.ensureAtaIx(this.payer.publicKey, toV3PublicKey(m.noMint)),
      ].filter((ix): ix is TransactionInstruction => !!ix);
      redeemSignature = await this.sendTracked(
        [
          computeBudget(),
          ...pre,
          toV3Instruction(
            await client.ix.redeemPair({
              signer: toLegacyPublicKey(this.payer.publicKey),
              market: toLegacyPublicKey(market),
              amount: pairRaw,
              collateralMint: toLegacyPublicKey(m.collateralMint),
            }),
          ),
        ],
        (signature, lastValidBlockHeight) =>
          onRedeem?.({ signature, lastValidBlockHeight, pairRaw }),
      );
    }
    return { withdrawSignature, withdrawSlot, redeemSignature, sharesRaw, pairRaw, yesRaw, noRaw };
  }

  /** Send a locally signed transaction, exposing its signature before network submission. */
  private async sendTracked(
    ixs: TransactionInstruction[],
    onSignature?: (signature: string, lastValidBlockHeight: number) => void,
  ): Promise<string> {
    const tx = new Transaction().add(...ixs);
    tx.feePayer = this.payer.publicKey;
    const latest = await this.connection.getLatestBlockhash("confirmed");
    tx.recentBlockhash = latest.blockhash;
    await tx.sign(this.payer);
    if (!tx.signature) throw new Error("tracked transaction was not signed");
    const signature = base58Encode(tx.signature);
    const lastValidBlockHeight = Number(latest.lastValidBlockHeight);
    onSignature?.(signature, lastValidBlockHeight);
    const wire = await tx.serialize();
    await this.connection.sendRawTransaction(wire);
    // Confirm over plain HTTP polling: web3.js confirmTransaction lazily opens
    // an internal rpc-websockets client with infinite reconnects and never
    // closes it, which leaks a permanent reconnect loop into the long-lived
    // keeper process (and 401s on authenticated endpoints anyway).
    const deadline = Date.now() + 90_000;
    for (;;) {
      const statuses = await this.connection.getSignatureStatuses([signature]);
      const st = statuses.value[0];
      if (st?.err) {
        throw new Error(`tracked transaction failed: ${stringifyRpcValue(st.err)}`);
      }
      if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") {
        return signature;
      }
      const height = Number(await this.connection.getBlockHeight("confirmed").catch(() => 0));
      if (height > lastValidBlockHeight + 8) {
        throw new Error(`tracked transaction expired before confirmation: ${signature}`);
      }
      if (Date.now() >= deadline) {
        throw new Error(`tracked transaction confirmation timed out: ${signature}`);
      }
      await sleep(700);
    }
  }

  async signatureStatus(signature: string) {
    const status = await this.connection.getSignatureStatus(signature, {
      searchTransactionHistory: true,
    });
    if (!status.value) return null;
    return {
      ...status.value,
      slot: Number(status.value.slot),
      confirmationStatus: status.value.confirmationStatus ?? undefined,
    };
  }

  async signatureSlot(signature: string): Promise<number | undefined> {
    const status = await this.signatureStatus(signature);
    if (
      !status ||
      status.err ||
      (status.confirmationStatus !== "confirmed" && status.confirmationStatus !== "finalized")
    ) {
      return undefined;
    }
    return status.slot;
  }

  /**
   * Recover exact create+seed evidence for a market adopted after a crash.
   * The transaction must contain both initialize_market and deposit_liquidity
   * for this builder/market; account-reference or balance heuristics are not proof.
   */
  async recoverCreateSeedEvidence(
    market: PublicKey,
    marketId: number,
    endTs: number,
  ): Promise<{ signature: string; slot: number; seedRaw: string } | undefined> {
    const expectedLp = toV3PublicKey(
      this.signing().lpPosition(toLegacyPublicKey(market), toLegacyPublicKey(this.payer.publicKey)),
    );
    let before: string | undefined;
    for (let batch = 0; batch < 20; batch++) {
      const signatures = await this.connection.getSignaturesForAddress(
        market,
        { limit: 100, before },
        "confirmed",
      );
      if (!signatures.length) return undefined;
      for (const info of signatures) {
        if (info.err) continue;
        const tx = await this.connection.getTransaction(info.signature, {
          commitment: "confirmed",
          maxSupportedTransactionVersion: 0,
        });
        if (!tx || tx.meta?.err) continue;
        const keys = transactionAccountKeys(tx);
        const ixs = transactionInstructions(tx.transaction.message);
        const init = ixs.find((ix) => {
          const programId = keys[ix.programIdIndex];
          if (!programId?.equals(PROGRAM_ID)) return false;
          if (!hasInstructionPrefix(ix.data, INITIALIZE_MARKET_DISCRIMINATOR)) return false;
          return (
            keys[ix.accountIndexes[0]]?.equals(this.payer.publicKey) &&
            keys[ix.accountIndexes[1]]?.equals(market) &&
            keys[ix.accountIndexes[2]]?.equals(COLLATERAL_MINT)
          );
        });
        const deposit = ixs.find((ix) => {
          const programId = keys[ix.programIdIndex];
          if (!programId?.equals(PROGRAM_ID)) return false;
          if (!hasInstructionPrefix(ix.data, DEPOSIT_LIQUIDITY_DISCRIMINATOR)) return false;
          return (
            keys[ix.accountIndexes[0]]?.equals(this.payer.publicKey) &&
            keys[ix.accountIndexes[1]]?.equals(market) &&
            keys[ix.accountIndexes[5]]?.equals(expectedLp)
          );
        });
        if (!init || !deposit || init.data.length < 24 || deposit.data.length < 16) continue;
        const initData = Buffer.from(init.data);
        const depositData = Buffer.from(deposit.data);
        if (Number(initData.readBigUInt64LE(8)) !== marketId) continue;
        if (Number(initData.readBigInt64LE(16)) !== endTs) continue;
        return {
          signature: info.signature,
          slot: Number(tx.slot ?? info.slot),
          seedRaw: depositData.readBigUInt64LE(8).toString(),
        };
      }
      if (signatures.length < 100) return undefined;
      before = signatures[signatures.length - 1].signature;
    }
    return undefined;
  }

  /**
   * Find a successful claim_winnings transaction for this exact market and signer.
   * This scans market account history and verifies the program instruction,
   * Anchor discriminator, signer account and market account; token-account or
   * balance heuristics are never treated as proof.
   */
  async findClaimWinningsSignature(
    market: PublicKey,
    minSlot?: number,
  ): Promise<{ signature: string; slot: number } | undefined> {
    let before: string | undefined;
    while (true) {
      const signatures = await this.connection.getSignaturesForAddress(
        market,
        { limit: 100, before },
        "confirmed",
      );
      if (!signatures.length) return undefined;
      let reachedFloor = false;
      for (const info of signatures) {
        if (minSlot !== undefined && Number(info.slot) < minSlot) {
          reachedFloor = true;
          break;
        }
        if (info.err) continue;
        const tx = await this.connection.getTransaction(info.signature, {
          commitment: "confirmed",
          maxSupportedTransactionVersion: 0,
        });
        if (!tx || tx.meta?.err) continue;
        const keys = transactionAccountKeys(tx);
        const matched = transactionInstructions(tx.transaction.message).some((ix) => {
          const programId = keys[ix.programIdIndex];
          if (!programId?.equals(PROGRAM_ID)) return false;
          if (!hasInstructionPrefix(ix.data, CLAIM_WINNINGS_DISCRIMINATOR)) return false;
          const signer = keys[ix.accountIndexes[0]];
          const instructionMarket = keys[ix.accountIndexes[1]];
          return signer?.equals(this.payer.publicKey) && instructionMarket?.equals(market);
        });
        if (matched) return { signature: info.signature, slot: Number(tx.slot ?? info.slot) };
      }
      if (reachedFloor || signatures.length < 100) return undefined;
      before = signatures[signatures.length - 1].signature;
    }
  }

  async blockHeight(): Promise<number> {
    return Number(await this.connection.getBlockHeight("confirmed"));
  }

  /** On-chain market state for status output. */
  async fetchMarket(market: PublicKey) {
    return this.readOnlyClient().fetchMarket(toLegacyPublicKey(market));
  }

  /** LP shares held for a market (shares remain open after post-resolution residual claims). */
  async fetchLpShares(market: PublicKey): Promise<bigint> {
    const lp = await this.readOnlyClient().fetchLpPosition(
      toLegacyPublicKey(market),
      toLegacyPublicKey(this.payer.publicKey),
    );
    return lp ? BigInt(lp.shares.toString()) : 0n;
  }

  /** Raw token balance, optionally requiring the RPC view to include a transaction slot. */
  async tokenBalanceAt(mint: PublicKey, minSlot?: number): Promise<bigint> {
    const ata = await this.ataAddress(this.payer.publicKey, mint);
    const { context, value } = await this.connection.getAccountInfoAndContext(
      ata,
      minSlot !== undefined ? { commitment: "confirmed", minContextSlot: minSlot } : "confirmed",
    );
    if (minSlot !== undefined && Number(context.slot) < minSlot) {
      throw new Error(
        `RPC view slot ${context.slot} is behind required transaction slot ${minSlot}`,
      );
    }
    if (!value) return 0n;
    const { unpackAccount } = await splToken();
    const legacyInfo = {
      ...value,
      data: Buffer.from(value.data),
      lamports: Number(value.lamports),
      owner: toLegacyPublicKey(value.owner),
      rentEpoch: Number(value.rentEpoch),
    };
    const account = unpackAccount(toLegacyPublicKey(ata), legacyInfo);
    if (!samePublicKey(account.mint, mint) || !samePublicKey(account.owner, this.payer.publicKey)) {
      throw new Error(`unexpected token account binding for ${ata.toBase58()}`);
    }
    return account.amount;
  }

  async tokenBalance(mint: PublicKey): Promise<bigint> {
    return this.tokenBalanceAt(mint);
  }
}

function computeBudget(): TransactionInstruction {
  return ComputeBudgetProgram.setComputeUnitLimit({ units: CU.HEAVY });
}

export { CU };
