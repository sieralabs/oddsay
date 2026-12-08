/**
 * WebSocket-free transaction submission for the agent lane.
 *
 * `@solana/web3.js` `confirmTransaction` (and Anchor `provider.sendAndConfirm`)
 * lazily opens an internal rpc-websockets client with infinite reconnects and
 * never closes it — on a 30s daemon tick that leaks permanent reconnect loops.
 * Everything here signs locally, submits with sendRawTransaction and confirms
 * over plain HTTP polling, so the lane opens zero WebSockets.
 */
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import bs58 from "bs58";
import {
  createAssociatedTokenAccountInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { PmAmmClient, PROTOCOL_DAO, randomU48, type Side, type SwapDirection } from "@pm-amm/sdk";

import { sleep } from "./util";
import {
  samePublicKey,
  stringifyRpcValue,
  toLegacyPublicKey,
  toV3Instruction,
  toV3PublicKey,
} from "./web3-v3";

/** Compute budgets mirroring the sdk's send.* wrappers. */
export const CU = { DEFAULT: 400_000, HEAVY: 1_400_000 } as const;

export function computeBudgetIx(units: number): TransactionInstruction {
  return ComputeBudgetProgram.setComputeUnitLimit({ units });
}

/**
 * Confirm a signature with HTTP polling only: getSignatureStatuses plus a
 * block-height expiry check. Throws on transaction error, expiry, or timeout.
 */
export async function confirmHttp(
  conn: Connection,
  signature: string,
  lastValidBlockHeight?: number,
  timeoutMs = 180_000,
): Promise<void> {
  // When the blockhash expiry height is known it is the ONLY honest terminal
  // condition short of confirmation: before it passes the transaction may
  // still land, after it the transaction never can. Giving up earlier on a
  // wall-clock timeout (the previous behaviour) misclassified live swaps as
  // failed and orphaned real positions. The timeout survives purely as a
  // backstop for a stalled devnet and is far wider than blockhash validity.
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const statuses = await conn.getSignatureStatuses([signature]);
    const st = statuses.value[0];
    if (st?.err) throw new Error(`transaction failed: ${stringifyRpcValue(st.err)}`);
    if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") return;
    if (lastValidBlockHeight !== undefined) {
      const height = Number(await conn.getBlockHeight("confirmed").catch(() => 0));
      if (height > lastValidBlockHeight + 8) {
        // The height read and the status read are separate RPC calls: the
        // transaction may have landed between them. Expiry only proves no NEW
        // inclusion — a transaction already inside a block still finalizes.
        // Re-read once before deciding: confirmed/finalized is a success,
        // "processed" means it is inside a block so keep waiting, and only a
        // still-null status is genuinely never-landed.
        const recheck = await conn.getSignatureStatuses([signature]).catch(() => null);
        const st2 = recheck?.value[0];
        if (st2?.err) throw new Error(`transaction failed: ${stringifyRpcValue(st2.err)}`);
        if (st2?.confirmationStatus === "confirmed" || st2?.confirmationStatus === "finalized") {
          return;
        }
        if (st2?.confirmationStatus !== "processed") {
          throw new Error(`transaction expired before confirmation: ${signature}`);
        }
        // "processed" means the transaction is already inside a block and will
        // finalize — keep waiting, but fall through to the deadline check
        // below: an RPC stuck reporting processed must not loop forever and
        // stall every later daemon tick.
      }
    }
    if (Date.now() >= deadline) throw new Error(`confirmation timed out: ${signature}`);
    await sleep(700);
  }
}

/** Build, sign locally, submit and HTTP-confirm a transaction — zero WebSockets. */
export async function sendIxsHttp(
  conn: Connection,
  payer: Keypair,
  ixs: TransactionInstruction[],
  onSubmitted?: (signature: string) => void,
): Promise<string> {
  const tx = new Transaction().add(...ixs);
  tx.feePayer = payer.publicKey;
  const latest = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = latest.blockhash;
  await tx.sign(payer);
  // The signature is fixed the moment the transaction is signed — persist it
  // BEFORE broadcast, not after. A crash between broadcast and a post-hoc
  // callback would lose a live position with no recovery owner; a crash here
  // instead leaves a submitted record for a transaction that never went out,
  // which reconciliation harmlessly retires once the round settles.
  if (!tx.signature) throw new Error("transaction unsigned after sign()");
  const signature = bs58.encode(tx.signature);
  onSubmitted?.(signature);
  const returned = await conn.sendRawTransaction(await tx.serialize(), {
    preflightCommitment: "confirmed",
  });
  if (returned !== signature) throw new Error(`signature mismatch on broadcast: ${returned}`);
  await confirmHttp(conn, signature, Number(latest.lastValidBlockHeight));
  return signature;
}

/** ATA creation pre-instructions for mints whose accounts do not exist yet. */
async function ensureAtaIxs(
  conn: Connection,
  payer: PublicKey,
  owner: PublicKey,
  mints: PublicKey[],
  allowOwnerOffCurve = false,
): Promise<TransactionInstruction[]> {
  const out: TransactionInstruction[] = [];
  for (const mint of mints) {
    const ata = toV3PublicKey(
      getAssociatedTokenAddressSync(
        toLegacyPublicKey(mint),
        toLegacyPublicKey(owner),
        allowOwnerOffCurve,
      ),
    );
    const existing = await conn.getAccountInfo(ata);
    if (!existing) {
      out.push(
        toV3Instruction(
          createAssociatedTokenAccountInstruction(
            toLegacyPublicKey(payer),
            toLegacyPublicKey(ata),
            toLegacyPublicKey(owner),
            toLegacyPublicKey(mint),
          ),
        ),
      );
    }
  }
  return out;
}

const toRaw = (human: number, decimals: number) => Math.floor(human * 10 ** decimals);

/** Mirror of the sdk's send.swap, minus provider.sendAndConfirm (WebSocket). */
export async function swapHttp(
  client: PmAmmClient,
  conn: Connection,
  payer: Keypair,
  market: PublicKey,
  direction: SwapDirection,
  amountInMicro: number,
  minOutputMicro: number,
  onSubmitted?: (signature: string) => void,
): Promise<string> {
  const signer = payer.publicKey;
  const marketLegacy = toLegacyPublicKey(market);
  const m = await client.fetchMarket(marketLegacy);
  if (!m) throw new Error("swap: market not found");
  const authority = toV3PublicKey(m.authority);
  const collateralMint = toV3PublicKey(m.collateralMint);
  const pre = await ensureAtaIxs(conn, signer, signer, [
    toV3PublicKey(client.yesMint(marketLegacy)),
    toV3PublicKey(client.noMint(marketLegacy)),
    collateralMint,
  ]);
  pre.push(
    ...(await ensureAtaIxs(conn, signer, toV3PublicKey(PROTOCOL_DAO), [collateralMint], true)),
  );
  if (!samePublicKey(authority, signer)) {
    pre.push(...(await ensureAtaIxs(conn, signer, authority, [collateralMint], true)));
  }
  const ix = toV3Instruction(
    await client.ix.swap({
      signer: toLegacyPublicKey(signer),
      market: marketLegacy,
      direction,
      amountIn: amountInMicro,
      minOutput: minOutputMicro,
    }),
  );
  return sendIxsHttp(conn, payer, [computeBudgetIx(CU.HEAVY), ...pre, ix], onSubmitted);
}

/** Mirror of the sdk's send.claimWinnings, minus the WebSocket confirmation. */
export async function claimWinningsHttp(
  client: PmAmmClient,
  conn: Connection,
  payer: Keypair,
  market: PublicKey,
): Promise<string> {
  const signer = payer.publicKey;
  const marketLegacy = toLegacyPublicKey(market);
  const m = await client.fetchMarket(marketLegacy);
  if (!m) throw new Error("claimWinnings: market not found");
  const mint = toV3PublicKey(m.collateralMint);
  const pre = await ensureAtaIxs(conn, signer, signer, [
    toV3PublicKey(client.yesMint(marketLegacy)),
    toV3PublicKey(client.noMint(marketLegacy)),
    mint,
  ]);
  const ix = toV3Instruction(
    await client.ix.claimWinnings({
      signer: toLegacyPublicKey(signer),
      market: marketLegacy,
      collateralMint: toLegacyPublicKey(mint),
    }),
  );
  return sendIxsHttp(conn, payer, [computeBudgetIx(CU.HEAVY), ...pre, ix]);
}

/** Mirror of the sdk's send.resolveMarket, minus the WebSocket confirmation. */
export async function resolveMarketHttp(
  client: PmAmmClient,
  conn: Connection,
  payer: Keypair,
  market: PublicKey,
  side: Side,
): Promise<string> {
  const ix = toV3Instruction(
    await client.ix.resolveMarket({
      signer: toLegacyPublicKey(payer.publicKey),
      market: toLegacyPublicKey(market),
      side,
    }),
  );
  return sendIxsHttp(conn, payer, [computeBudgetIx(CU.DEFAULT), ix]);
}

/** Mirror of the sdk's send.createMarket, minus the WebSocket confirmation. */
export async function createMarketHttp(
  client: PmAmmClient,
  conn: Connection,
  payer: Keypair,
  input: { name: string; durationSecs: number; initialPriceBps?: number; depositUsdc?: number },
): Promise<{ marketId: number; marketPda: string; signature: string }> {
  const authority = payer.publicKey;
  const marketId = randomU48();
  const market = toV3PublicKey(client.marketPda(marketId));
  const endTs = Math.floor(Date.now() / 1000) + input.durationSecs;
  const collateralMint = toV3PublicKey(client.collateralMint);
  const ixs: TransactionInstruction[] = [computeBudgetIx(CU.HEAVY)];
  ixs.push(
    toV3Instruction(
      await client.ix.initializeMarket({
        authority: toLegacyPublicKey(authority),
        marketId,
        endTs,
        name: input.name,
        initialPriceBps: input.initialPriceBps ?? 0,
        collateralMint: toLegacyPublicKey(collateralMint),
      }),
    ),
  );
  if (input.depositUsdc && input.depositUsdc > 0) {
    const mintInfo = await conn.getAccountInfo(collateralMint);
    if (!mintInfo) throw new Error("createMarket: collateral mint missing");
    // pm-AMM devnet collateral is 6dp mUSDC; the sdk reads decimals from the mint.
    const decimals = 6;
    ixs.push(...(await ensureAtaIxs(conn, authority, authority, [collateralMint])));
    ixs.push(
      toV3Instruction(
        await client.ix.depositLiquidity({
          signer: toLegacyPublicKey(authority),
          market: toLegacyPublicKey(market),
          amount: toRaw(input.depositUsdc, decimals),
          collateralMint: toLegacyPublicKey(collateralMint),
        }),
      ),
    );
  }
  const signature = await sendIxsHttp(conn, payer, ixs);
  return { marketId, marketPda: market.toBase58(), signature };
}
