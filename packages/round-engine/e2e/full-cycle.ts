/**
 * ODDSAY round-engine e2e: one full lab cycle on devnet with real transactions.
 *
 *   npm run e2e
 *
 * Waits for the next 5-minute boundary, then drives the SAME Keeper the
 * production loop uses through open + seed, one swap per leg, close, resolve
 * and claim, asserting each step on-chain. Writes e2e/last-run.json.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import assert from "node:assert/strict";
import { Connection, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { Keeper } from "../src/keeper";
import { MarketOps, decodeWinningSide } from "../src/market";
import { PythDevnetSource } from "../src/pyth";
import { RoundStore } from "../src/store";
import { RoundRecord } from "../src/rounds";
import { toLegacyPublicKey, toV3PublicKey } from "../src/web3-v3";
import {
  CLOSE_WINDOW_SECS,
  LAB_ALIGN_SECS,
  KEYPAIR_PATH,
  RPC_URL,
  SEED_RAW,
  STATE_DIR,
  loadKeypair,
  nextBoundary,
  sleep,
} from "../src/config";

const TRADE_MUSDC = 1;
const E2E_DIR = path.resolve(__dirname, "../../e2e");

function utc(ts: number): string {
  return new Date(ts * 1000).toISOString().replace(".000Z", "Z");
}

async function balances(ops: MarketOps) {
  const b = await ops.balances();
  return { sol: b.solLamports / LAMPORTS_PER_SOL, musdc: Number(b.musdcRaw) / 1e6 };
}

async function tokenBalanceRaw(
  connection: Connection,
  owner: PublicKey,
  mint: PublicKey,
): Promise<bigint> {
  const accounts = await connection.getTokenAccountsByOwner(owner, { mint });
  return accounts.value.reduce(
    (total, account) => total + Buffer.from(account.account.data).readBigUInt64LE(64),
    0n,
  );
}

function stageTimings(rec: RoundRecord) {
  const first = new Map<string, number>();
  for (const h of rec.history) if (!first.has(h.event)) first.set(h.event, h.ts);
  const created = first.get("created+seeded");
  const out: Record<string, { at: number; iso: string; deltaSec?: number }> = {};
  for (const [event, at] of first) {
    out[event] = {
      at,
      iso: new Date(at).toISOString(),
      deltaSec: created === undefined ? undefined : Math.round((at - created) / 100) / 10,
    };
  }
  return out;
}

async function main() {
  const startedAt = Date.now();
  const payer = await loadKeypair(KEYPAIR_PATH);
  const connection = new Connection(RPC_URL, "confirmed");
  const now = Math.floor(Date.now() / 1000);

  console.log(`[e2e] wallet    ${payer.publicKey.toBase58()}`);
  console.log(`[e2e] rpc       ${RPC_URL}`);
  const isolatedStateDir =
    process.env.ODDSAY_E2E_STATE_DIR ??
    fs.mkdtempSync(path.join(os.tmpdir(), "oddsay-round-engine-e2e-"));
  console.log(`[e2e] state     ${isolatedStateDir} (isolated)`);
  const store = new RoundStore(isolatedStateDir);
  const pyth = new PythDevnetSource(connection);
  const ops = new MarketOps(payer, connection);
  const keeper = new Keeper(ops, pyth, store, { tradeMusdc: TRADE_MUSDC });

  const before = await balances(ops);
  console.log(`[e2e] balance   ${before.sol.toFixed(6)} SOL, ${before.musdc} mUSDC`);

  const boundary = nextBoundary(now, LAB_ALIGN_SECS);
  const queued = keeper.queueLab(now);
  assert.ok(queued, "a lab round must be queued");
  const rec = store.get(queued.roundId);
  assert.ok(rec, "queued record must be persisted");
  console.log(
    `[e2e] round     lab ${rec.roundId} T=${utc(rec.T)} endTs=${utc(rec.endTs)} ` +
      `(open in ${rec.T - now}s, close in ${rec.endTs - now}s)`,
  );
  assert.equal(rec.T, boundary);

  const deadline = rec.endTs + CLOSE_WINDOW_SECS + 420;
  let lastStatus = "";
  let lastSignatureCount = 0;
  while (Math.floor(Date.now() / 1000) < deadline) {
    await keeper.pass();
    const cur = store.get(rec.roundId);
    if (!cur) throw new Error(`round ${rec.roundId} disappeared from the e2e store`);
    if (cur.status !== lastStatus) {
      console.log(`[e2e] status    ${cur.status}${cur.reason ? ` (${cur.reason})` : ""}`);
      lastStatus = cur.status;
    }
    const signatures =
      (cur.seedSignature ? 1 : 0) +
      cur.tradeSignatures.length +
      (cur.resolveSignature ? 1 : 0) +
      (cur.residualSignature ? 1 : 0) +
      (cur.claimSignature ? 1 : 0);
    if (signatures > lastSignatureCount) {
      lastSignatureCount = signatures;
      console.log(`[e2e] txs       ${signatures} confirmed so far`);
    }
    if (cur.status === "claimed" || cur.status === "void") break;
    await sleep(3000);
  }

  const final = store.get(rec.roundId);
  if (!final) throw new Error(`round ${rec.roundId} missing from the e2e store after the loop`);
  console.log(`[e2e] final     ${final.status} winner=${final.winner ?? "-"}`);

  assert.equal(final.status, "claimed", `round did not reach claimed (status=${final.status})`);
  assert.ok(final.open, "open Pyth evidence missing");
  assert.ok(final.close, "close Pyth evidence missing");
  assert.ok(final.seedSignature, "seed transaction signature missing");
  assert.ok(
    final.tradeSignatures.length >= 2,
    `expected 2 real swaps, got ${final.tradeSignatures.length}`,
  );
  assert.ok(final.resolveSignature, "resolve transaction signature missing");
  assert.ok(final.residualSignature, "LP residual transaction signature missing");
  assert.ok(final.claimSignature, "claim transaction signature missing");

  const market = new PublicKey(final.market);
  const onchain = await ops.fetchMarket(market);
  assert.ok(onchain, "market account missing on-chain");
  assert.equal(onchain.resolved, true, "market must be resolved on-chain");
  assert.equal(decodeWinningSide(onchain.winningSide), final.winner);

  assert.ok(final.open.publishTime >= final.T - 5, "open print older than the boundary");
  assert.ok(final.open.publishTime <= final.T + 60, "open print outside tolerance");
  assert.ok(final.close.publishTime >= final.endTs, "close print precedes endTs");
  assert.ok(
    final.close.publishTime <= final.endTs + CLOSE_WINDOW_SECS,
    "close print outside its window",
  );

  const [yesBalance, noBalance] = await Promise.all([
    tokenBalanceRaw(connection, payer.publicKey, toV3PublicKey(onchain.yesMint)),
    tokenBalanceRaw(connection, payer.publicKey, toV3PublicKey(onchain.noMint)),
  ]);
  assert.equal(yesBalance, 0n, "YES tokens must be burned/closed after claim");
  assert.equal(noBalance, 0n, "NO tokens must be burned/closed after claim");

  const lp = await ops
    .signing()
    .fetchLpPosition(toLegacyPublicKey(market), toLegacyPublicKey(payer.publicKey));
  assert.ok(lp, "LP position must exist after seeding");
  assert.equal(
    lp.yesPerShareCheckpoint.toString(),
    onchain.cumYesPerShare.toString(),
    "LP YES checkpoint must be caught up after residual claim",
  );
  assert.equal(
    lp.noPerShareCheckpoint.toString(),
    onchain.cumNoPerShare.toString(),
    "LP NO checkpoint must be caught up after residual claim",
  );

  const after = await balances(ops);
  if (path.resolve(isolatedStateDir) !== path.resolve(STATE_DIR)) {
    new RoundStore(STATE_DIR).save(final);
  }
  const summary = {
    ranAt: new Date(startedAt).toISOString(),
    finishedAt: new Date().toISOString(),
    durationSec: Math.round((Date.now() - startedAt) / 100) / 10,
    rpc: RPC_URL,
    wallet: payer.publicKey.toBase58(),
    round: {
      roundId: final.roundId,
      kind: final.kind,
      T: final.T,
      Tiso: utc(final.T),
      endTs: final.endTs,
      endTsIso: utc(final.endTs),
      market: final.market,
      status: final.status,
      winner: final.winner,
      open: final.open && {
        price: final.open.priceDecimal,
        publishTime: final.open.publishTime,
        publishTimeIso: utc(final.open.publishTime),
        accountSha256: final.open.accountSha256,
        slot: final.open.slot,
      },
      close: final.close && {
        price: final.close.priceDecimal,
        publishTime: final.close.publishTime,
        publishTimeIso: utc(final.close.publishTime),
        accountSha256: final.close.accountSha256,
        slot: final.close.slot,
      },
      signatures: {
        seed: final.seedSignature,
        trades: final.tradeSignatures,
        resolve: final.resolveSignature,
        lpResiduals: final.residualSignature,
        claim: final.claimSignature,
      },
      seedMusdc: Number(final.seedRaw ?? SEED_RAW) / 1e6,
      tradeMusdc: TRADE_MUSDC,
      stages: stageTimings(final),
      record: final,
    },
    balances: {
      before,
      after,
      solSpent: Math.round((before.sol - after.sol) * 1e6) / 1e6,
      musdcDelta: Math.round((after.musdc - before.musdc) * 1e6) / 1e6,
    },
    pass: true,
  };

  fs.mkdirSync(E2E_DIR, { recursive: true });
  const out = path.join(E2E_DIR, "last-run.json");
  fs.writeFileSync(out, JSON.stringify(summary, null, 2) + "\n");
  console.log(`[e2e] PASS      wrote ${path.relative(process.cwd(), out)}`);
  console.log(JSON.stringify(summary.round.signatures, null, 2));
}

main().catch((err) => {
  console.error(`[e2e] FAIL      ${err instanceof Error ? err.stack : String(err)}`);
  process.exit(1);
});
