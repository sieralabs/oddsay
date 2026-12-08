/**
 * ODDSAY trade UI — devnet end-to-end, the judge flow.
 *
 * One serial test that drives the BUILT app with a real browser and a real
 * faucet-funded burner wallet on Solana devnet:
 *
 *   open page → burner created + funded → exact quote shown (checked against
 *   the SDK's fee-aware quote) → Buy UP in one tap → tx visible on Solscan
 *   devnet → receipt from wallet deltas → round expires → authority resolves
 *   UP → claim path on the resolved round → claim tx on Solscan devnet.
 *
 * The market is a dedicated e2e market created by ODDSAY_E2E_AUTHORITY (never
 * the production 900 s rounds): a 420 s market reached through the ?market=
 * direct link, so nothing here touches the live round discovery.
 *
 * Skipped automatically when ODDSAY_E2E_AUTHORITY is not set (CI has no devnet
 * authority keypair; the faucet allows one claim per wallet per hour).
 */
import { test, expect } from "@playwright/test";
import { createRequire } from "node:module";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));

const {
  LegacyConnection: Connection,
  LegacyKeypair: Keypair,
  LegacyPublicKey: PublicKey,
  LegacySystemProgram: SystemProgram,
  LegacyTransaction: Transaction,
  legacySendAndConfirmTransaction: sendAndConfirmTransaction,
} = require("@oddsay/web3-legacy");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { PmAmmClient } = require("@pm-amm/sdk");
const { getAssociatedTokenAddressSync } = require("@solana/spl-token");

const RPC = process.env.ODDSAY_E2E_RPC ?? "https://api.devnet.solana.com";
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const AUTH_PATH = process.env.ODDSAY_E2E_AUTHORITY;

test.skip(!AUTH_PATH, "ODDSAY_E2E_AUTHORITY not set — no devnet authority wallet available");

const DURATION_SECS = 420; // >= pm-AMM minimum 300 s, off the 900 s grid on purpose
const SEED_USDC = 20;
const BUY_MUSDC = 5;

async function expectConfirmedTransaction(conn, signature, label) {
  const status = await conn.getSignatureStatus(signature);
  expect(status, `${label}: missing signature status`).not.toBeNull();
  expect(status?.value, `${label}: null transaction status`).not.toBeNull();
  expect(status?.value?.err, `${label}: transaction failed`).toBeNull();
  expect(["confirmed", "finalized"], `${label}: not confirmed`).toContain(
    status?.value?.confirmationStatus,
  );
}

let ctx;
let marketPda;
let endTs;

test.beforeAll(async () => {
  const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(AUTH_PATH, "utf8"))));
  const conn = new Connection(RPC, "confirmed");
  const provider = new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" });
  ctx = { conn, client: PmAmmClient.fromProvider(provider, PROGRAM_ID, USDC_MINT), wallet: kp };

  const sol = (await conn.getBalance(kp.publicKey)) / 1e9;
  console.log(`[e2e] authority ${kp.publicKey.toBase58()} (${sol.toFixed(3)} SOL)`);
  test.skip(sol < 0.04, "authority wallet has no devnet SOL for the e2e market");

  const name = `ODDSAY e2e market ${new Date().toISOString().slice(0, 16)}`;
  const created = await ctx.client.send.createMarket({
    name,
    durationSecs: DURATION_SECS,
    initialPriceBps: 5000,
    depositUsdc: SEED_USDC,
  });
  marketPda = created.marketPda;
  const account = await ctx.client.fetchMarket(new PublicKey(marketPda));
  endTs = account.endTs.toNumber();
  console.log(`[e2e] market ${marketPda} (id ${created.marketId}) endTs=${endTs}`);
  writeResult({ marketPda, marketId: created.marketId, endTs, createSig: created.signature, name });
});

test("judge flow: burner → quote → buy UP → Solscan → resolve → claim", async ({ page }) => {
  test.setTimeout(15 * 60_000);

  // 1. Open the built app on the e2e market's direct link.
  await page.goto(`/?market=${marketPda}`);
  await expect(page.getByRole("heading", { name: /ODDSAY/ }).first()).toBeVisible();

  // 2. A burner wallet is created and funded by the faucet (no wallet install).
  const walletLine = page.locator(".wallet-status .mono").first();
  await expect(walletLine).toBeVisible({ timeout: 180_000 });
  const burnerAddress = (await walletLine.textContent()).trim();
  expect(burnerAddress).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  // funded: balances appear next to the address once status is ready
  await expect(page.locator(".wallet-status .muted")).toContainText(/mUSDC/, {
    timeout: 180_000,
  });
  const fundedUsdc = Number(
    (await page.locator(".wallet-status .muted").textContent()).match(/([\d.]+) mUSDC/)?.[1] ?? "0",
  );
  console.log(`[e2e] burner ${burnerAddress} funded with ${fundedUsdc} mUSDC`);
  expect(fundedUsdc).toBeGreaterThan(0);

  // The faucet's devnet-SOL reserve can be empty (solSkipped:"reserve"); a
  // trade needs SOL for fees + token accounts. Top the burner up from the e2e
  // authority when the faucet sent none.
  const burnerPk = new PublicKey(burnerAddress);
  const burnerUsdcAta = getAssociatedTokenAddressSync(USDC_MINT, burnerPk);
  if ((await ctx.conn.getBalance(burnerPk)) < 0.01 * 1e9) {
    const topUp = new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: ctx.wallet.publicKey,
        toPubkey: burnerPk,
        lamports: Math.round(0.007 * 1e9),
      }),
    );
    const topUpSig = await sendAndConfirmTransaction(ctx.conn, topUp, [ctx.wallet]);
    console.log(`[e2e] burner SOL top-up from the authority: ${topUpSig}`);
    await page.reload();
    await expect(page.getByRole("heading", { name: /ODDSAY/ }).first()).toBeVisible();
    await expect(walletLine).toBeVisible({ timeout: 60_000 });
    await expect(page.locator(".wallet-status .muted")).toContainText(/SOL/, {
      timeout: 60_000,
    });
  }

  // 3. The live round view shows the e2e market with an exact quote.
  const directBadge = page.getByText("Direct market view", { exact: false });
  await expect(directBadge).toBeVisible();
  await expect(page.locator("#amount")).toBeVisible();
  // default amount is 5 mUSDC; the quote table appears once the market is read
  const quoteRow = page.locator(".quote-row").nth(1); // "Expected tokens"
  await expect(quoteRow).toBeVisible({ timeout: 60_000 });
  const pageExpectedUp = Number(
    (await quoteRow.locator("span").nth(1).textContent()).replace(/,/g, ""),
  );
  expect(pageExpectedUp).toBeGreaterThan(0);

  // Cross-check against the SDK's fee-aware quote on the same market.
  const m = await ctx.client.fetchMarket(new PublicKey(marketPda));
  const { quoteSwap, minOutput } = await import(join(here, "..", "src/lib/kit/pm-amm-helpers.ts"));
  const q = quoteSwap(m, "usdcToYes", BUY_MUSDC * 1_000_000);
  const drift = Math.abs(pageExpectedUp - q.out / 1e6) / (q.out / 1e6);
  console.log(
    `[e2e] quote page=${pageExpectedUp} sdk=${(q.out / 1e6).toFixed(6)} drift=${(drift * 100).toFixed(3)}% fee=${q.fee}`,
  );
  expect(drift).toBeLessThan(0.03);
  expect(q.fee).toBe(Math.floor((BUY_MUSDC * 1_000_000 * 200) / 10_000));

  // 4. Buy UP in one tap after explicitly acknowledging the custom e2e market.
  await page.getByLabel(/unverified custom devnet market/).check();
  await page.getByRole("button", { name: "Buy UP" }).click();
  const receipt = page.locator(".receipt");
  await expect(receipt).toBeVisible({ timeout: 180_000 });
  await expect(receipt.locator(".badge.ok")).toHaveText("CONFIRMED");
  const solscanHref = await receipt.locator("a.solscan").getAttribute("href");
  expect(solscanHref).toMatch(
    new RegExp(`^https://solscan\\.io/tx/[A-Za-z0-9]{64,}\\?cluster=devnet$`),
  );
  const swapSig = solscanHref.split("/tx/")[1].split("?")[0];
  // receipt values in DOM order: expected, minimum accepted, received, debit, fee
  // ("Tokens received" may carry a "(below expectation)" suffix — take the number)
  const received = Number(
    ((await receipt.locator(".value").nth(2).textContent()) ?? "0").match(/[\d.]+/)?.[0] ?? "0",
  );
  console.log(`[e2e] swap ${swapSig} received ${received} UP tokens`);
  expect(received).toBeGreaterThan(0);
  expect(received).toBeGreaterThanOrEqual(Number((minOutput(q, 100) / 1e6).toFixed(6)) * 0.999);

  // 5. The swap is confirmed on devnet (the Solscan link target exists).
  await expectConfirmedTransaction(ctx.conn, swapSig, "swap");

  // 6. Replay panel labels are explicit, including the missing-data example.
  await expect(page.locator(".badge.replay").first()).toBeVisible();
  await expect(page.getByText(/PENDING —/)).toBeVisible();

  // 7. Wait for the round to expire, then the authority resolves UP.
  const waitMs = Math.max(0, endTs * 1000 - Date.now() + 8_000);
  console.log(`[e2e] waiting ${(waitMs / 1000).toFixed(0)}s for market expiry…`);
  await page.waitForTimeout(waitMs);
  const resolveSig = await ctx.client.send.resolveMarket(new PublicKey(marketPda), "yes");
  await ctx.conn.confirmTransaction(resolveSig, "confirmed");
  console.log(`[e2e] resolved UP: ${resolveSig}`);

  // 8. The claim path works on the resolved round.
  await page.reload();
  await expect(page.locator(".wallet-status .mono").first()).toBeVisible();
  const claimButton = page.getByRole("button", { name: /^Claim$/ });
  await expect(claimButton).toBeVisible({ timeout: 90_000 });
  await expect(page.locator(".claim-row .value")).toContainText(/UP .*won/);
  const claimRowPayout = Number(
    (await page.locator(".claim-row .muted").textContent()).match(/payout ([\d.]+) mUSDC/)?.[1] ??
      "0",
  );
  const usdcBefore = Number(
    (await page.locator(".wallet-status .muted").textContent()).match(/([\d.]+) mUSDC/)?.[1] ?? "0",
  );

  const usdcRawBefore = BigInt((await ctx.conn.getTokenAccountBalance(burnerUsdcAta)).value.amount);
  await claimButton.click();
  const claimReceipt = page.locator(".receipt", { hasText: "Claim receipt" });
  await expect(claimReceipt).toBeVisible({ timeout: 180_000 });
  const claimHref = await claimReceipt.locator("a.solscan").getAttribute("href");
  expect(claimHref).toMatch(/cluster=devnet$/);
  const claimSig = claimHref.split("/tx/")[1].split("?")[0];
  await expectConfirmedTransaction(ctx.conn, claimSig, "claim");
  await page.waitForTimeout(3_000);
  const usdcAfter = Number(
    (await page.locator(".wallet-status .muted").textContent()).match(/([\d.]+) mUSDC/)?.[1] ?? "0",
  );
  const usdcRawAfter = BigInt((await ctx.conn.getTokenAccountBalance(burnerUsdcAta)).value.amount);
  const rawDelta = usdcRawAfter - usdcRawBefore;
  const expectedMicro = BigInt(Math.round(received * 1_000_000));
  console.log(
    `[e2e] claim ${claimSig}: expected ${claimRowPayout} mUSDC, balance ${usdcBefore} → ${usdcAfter}, raw delta ${rawDelta}`,
  );
  expect(rawDelta).toBe(expectedMicro);
  expect(Math.abs(usdcAfter - usdcBefore - received)).toBeLessThanOrEqual(0.011);

  writeResult({
    burnerAddress,
    quote: { pageExpectedUp, sdkOut: q.out / 1e6, feeMicro: q.fee },
    swapSig,
    received,
    resolveSig,
    claimSig,
    claimRowPayout,
    usdcBefore,
    usdcAfter,
  });
});

function writeResult(extra) {
  try {
    const dir = join(here, ".results");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "devnet-flow.json");
    let prev = {};
    try {
      prev = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      // first write
    }
    writeFileSync(
      file,
      JSON.stringify({ ...prev, ...extra, at: new Date().toISOString() }, null, 2),
    );
  } catch {
    // results file is best-effort only
  }
}
