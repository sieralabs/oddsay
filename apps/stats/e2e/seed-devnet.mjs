#!/usr/bin/env node
/**
 * Optional devnet seeding for the ODDSAY stats page (droplet-only).
 *
 * Creates one real ODDSAY SOL/USD round on the pm-AMM devnet program, seeds
 * liquidity from the builder wallet, and trades on it with a fresh
 * faucet-funded burner wallet (reported in the external-tester cohort),
 * so the stats page shows real on-chain activity end to end.
 *
 * Requirements:
 *   - ODDSAY_SEED_KEYPAIR: path to the builder keypair JSON (NEVER committed;
 *     the repo contains no keys). If unset, the script exits 0 (no-op).
 *   - HELIUS_API_KEY (optional; switches the RPC from the public devnet
 *     endpoint to the Helius devnet endpoint, with the key in the URL query
 *     string)
 *
 * The script does NOT resolve the market: resolution is authority-only and
 * ODDSAY only resolves from verified Pyth evidence (no key in this
 * environment), so the round stays pending - which is exactly the published
 * VOID rule, shown honestly on the stats page.
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { getHeliusRpcUrl, redactHeliusApiKey } from "@oddsay/rpc-config";

const require = createRequire(import.meta.url);
const {
  LegacyConnection: Connection,
  LegacyKeypair: Keypair,
  LegacyPublicKey: PublicKey,
  LegacyTransaction: Transaction,
  LegacySystemProgram: SystemProgram,
  LegacyLAMPORTS_PER_SOL: LAMPORTS_PER_SOL,
  legacySendAndConfirmTransaction: sendAndConfirmTransaction,
} = require("@oddsay/web3-legacy");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { PmAmmClient } = require("@pm-amm/sdk");
const { getAssociatedTokenAddress, getAccount, TOKEN_PROGRAM_ID } = require("@solana/spl-token");

const PROG = "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y";
const USDC = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const FAUCET = "https://pm-amm-devnet.vercel.app/api/faucet";
// No auth headers: the Helius key travels in the URL query string.
const RPC_HEADERS = {};
const KEYPATH = process.env.ODDSAY_SEED_KEYPAIR || "";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fundFromFaucet(address) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const response = await fetch(FAUCET, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ wallet: address }),
      });
      if (response.ok) return (await response.json()) ?? {};
      const text = await response.text();
      if (response.status === 429) {
        console.log(`[seed] faucet rate-limited (${text}); retrying in 30 s`);
        await sleep(30_000);
        continue;
      }
      throw new Error(`faucet HTTP ${response.status}: ${text}`);
    } catch (error) {
      if (attempt >= 4) throw error;
      await sleep(5000);
    }
  }
  throw new Error("faucet retries exhausted");
}

async function musdcBalance(connection, owner) {
  try {
    const ata = await getAssociatedTokenAddress(USDC, owner, true, TOKEN_PROGRAM_ID);
    const account = await getAccount(connection, ata, "confirmed", TOKEN_PROGRAM_ID);
    return Number(account.amount.toString()) / 1_000_000;
  } catch {
    return 0; // no token account yet
  }
}

async function main() {
  if (!KEYPATH) {
    console.log("[seed] ODDSAY_SEED_KEYPAIR not set - nothing to do (skipped)");
    return;
  }
  const builder = Keypair.fromSecretKey(Buffer.from(JSON.parse(readFileSync(KEYPATH, "utf8"))));
  console.log(`[seed] builder wallet: ${builder.publicKey.toBase58()}`);

  // Resolved here, not at module scope: a skipped seed (no keypair) must not
  // require RPC configuration, but a requested seed must fail loudly without it.
  const RPC_URL = getHeliusRpcUrl();
  const connection = new Connection(RPC_URL, { commitment: "confirmed", httpHeaders: RPC_HEADERS });
  const provider = new AnchorProvider(connection, new Wallet(builder), {
    commitment: "confirmed",
  });
  const client = PmAmmClient.fromProvider(provider, new PublicKey(PROG), USDC);

  // Builder needs a little mUSDC for the LP seed.
  let builderMusdc = await musdcBalance(connection, builder.publicKey);
  if (builderMusdc < 20) {
    console.log(`[seed] builder mUSDC balance ${builderMusdc}; requesting faucet...`);
    await fundFromFaucet(builder.publicKey.toBase58());
    builderMusdc = await musdcBalance(connection, builder.publicKey);
  }
  console.log(`[seed] builder mUSDC balance: ${builderMusdc}`);

  // One real ODDSAY round, aligned to the next 900 s UTC boundary.
  const roundSeconds = 900;
  let roundId = "";
  if (!process.env.ODDSAY_SEED_MARKET) {
    const nowSec = Math.floor(Date.now() / 1000);
    let openTs = Math.ceil(nowSec / roundSeconds) * roundSeconds;
    if (openTs - nowSec < 120) openTs += roundSeconds; // never a sub-2-minute round
    const waitMs = (openTs - nowSec) * 1000;
    roundId = new Date(openTs * 1000).toISOString().replace(".000Z", "Z");
    console.log(`[seed] round ${roundId} opens in ${Math.round(waitMs / 1000)} s - waiting...`);
    await sleep(waitMs + 2000);
  }

  const SEED_MARKET = process.env.ODDSAY_SEED_MARKET || "";
  let market;
  if (SEED_MARKET) {
    // Trade on an existing live market (no create, no LP deposit).
    market = new PublicKey(SEED_MARKET);
    console.log(`[seed] trading on existing market ${SEED_MARKET}`);
  } else {
    const name = `ODDSAY SOL/USD 15m ${roundId}`;
    const created = await client.send.createMarket({ name, durationSecs: roundSeconds });
    console.log(
      `[seed] market created: ${created.marketPda} (id ${created.marketId}), tx ${created.signature}`,
    );

    const deposit = await client.send.depositLiquidity(new PublicKey(created.marketPda), 20);
    console.log(`[seed] builder LP deposit 20 mUSDC: ${deposit}`);
    market = new PublicKey(created.marketPda);
  }

  // Fresh burner wallet as the external tester.
  const burner = Keypair.generate();
  console.log(`[seed] burner wallet: ${burner.publicKey.toBase58()}`);
  await fundFromFaucet(burner.publicKey.toBase58());
  // The faucet drips mUSDC reliably but devnet SOL only to low-balance
  // wallets during events; make sure the burner can actually pay fees.
  let burnerSol = await connection.getBalance(burner.publicKey, "confirmed");
  if (burnerSol < 5_000_000) {
    console.log(`[seed] burner SOL ${burnerSol / LAMPORTS_PER_SOL}; requesting devnet SOL...`);
    const airdrop = await connection.requestAirdrop(burner.publicKey, 20_000_000).catch(() => null);
    if (airdrop) {
      await connection.confirmTransaction(airdrop, "confirmed").catch(() => null);
    }
    burnerSol = await connection.getBalance(burner.publicKey, "confirmed");
    if (burnerSol < 5_000_000) {
      // Public airdrop is rate-limited; the builder wallet (devnet-only,
      // faucet-funded) funds the burner instead.
      const transfer = new Transaction().add(
        SystemProgram.transfer({
          fromPubkey: builder.publicKey,
          toPubkey: burner.publicKey,
          lamports: 20_000_000,
        }),
      );
      await sendAndConfirmTransaction(connection, transfer, [builder]);
      burnerSol = await connection.getBalance(burner.publicKey, "confirmed");
    }
  }
  console.log(`[seed] burner SOL: ${burnerSol / LAMPORTS_PER_SOL}`);
  const burnerProvider = new AnchorProvider(connection, new Wallet(burner), {
    commitment: "confirmed",
  });
  const burnerClient = PmAmmClient.fromProvider(burnerProvider, new PublicKey(PROG), USDC);

  const buyYes = await burnerClient.send.swap(market, "usdcToYes", 10_000_000, 0);
  console.log(`[seed] burner bought UP (YES) for 10 mUSDC: ${buyYes}`);
  const buyNo = await burnerClient.send.swap(market, "usdcToNo", 5_000_000, 0);
  console.log(`[seed] burner bought DOWN (NO) for 5 mUSDC: ${buyNo}`);

  // Sell half the YES position back: exercises the sell path (USDC out + fee).
  const yesMint = client.yesMint(market);
  const yesAta = await getAssociatedTokenAddress(yesMint, burner.publicKey, true, TOKEN_PROGRAM_ID);
  const yesAccount = await getAccount(connection, yesAta, "confirmed", TOKEN_PROGRAM_ID);
  const yesBalance = BigInt(yesAccount.amount.toString());
  const sellAmount = yesBalance / 2n;
  if (sellAmount > 0n) {
    const sell = await burnerClient.send.swap(market, "yesToUsdc", sellAmount, 0);
    console.log(`[seed] burner sold ${sellAmount} YES back to USDC: ${sell}`);
  }

  console.log(
    "[seed] done - real devnet activity is on chain; the stats page indexes it within 60 s",
  );
  console.log(
    "[seed] note: the round is NOT resolved here; without verified Pyth evidence it stays pending (VOID rule)",
  );
}

main().catch((error) => {
  // The connection URL carries the Helius key; upstream/SDK error text can
  // echo it, so nothing reaches stderr unredacted.
  console.error(
    redactHeliusApiKey(
      error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error),
    ),
  );
  process.exit(1);
});
