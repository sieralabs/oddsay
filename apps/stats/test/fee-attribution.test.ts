import assert from "node:assert/strict";
import test from "node:test";

import type { DecodedInstruction, TokenTransfer } from "../src/lib/decode";

const ACCOUNT_NAMES = [
  "signer",
  "market",
  "collateralMint",
  "yesMint",
  "noMint",
  "vault",
  "userCollateral",
  "userYes",
  "userNo",
  "daoUsdc",
  "creatorUsdc",
  "tokenProgram",
];

const WALLET = "4P27XqtyExampleWallet";
const MARKET = "MarketPda";
const VAULT = "9ScyCu7jeTTyXa3Gj3snjrxzYigeiRKWBT5qe3SFKV63";
const USER_COLLATERAL = "5BWbcAYQAsoyTHTsLVNrpDvPBZRC9SDTqnB6SH7n7RhX";
const DAO_USDC = "8b3zL2mXyVC33xuobCRcDhSGxzFHm61HJvZWDEyYm7Dp";
const CREATOR_USDC = "CreatorUsdcAta";
const PM_AMM_PROGRAM = "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y";

function swapInstruction(creatorUsdc: string): DecodedInstruction {
  return {
    name: "swap",
    data: { direction: "usdcToYes", amountIn: "1000000" },
    accounts: [
      WALLET,
      MARKET,
      "CollateralMint",
      "YesMint",
      "NoMint",
      VAULT,
      USER_COLLATERAL,
      "UserYes",
      "UserNo",
      DAO_USDC,
      creatorUsdc,
      "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    ],
    outerIndex: 0,
  };
}

function transfer(destination: string, amount: bigint): TokenTransfer {
  return {
    type: "transfer",
    source: USER_COLLATERAL,
    destination,
    authority: WALLET,
    amount,
  };
}

test("external swap attributes protocol and creator halves to their distinct fee accounts", async () => {
  process.env.ODDSAY_RPC_URL ||= "https://api.devnet.solana.com";
  const { swapMetricsFrom } = await import("../src/lib/decode");
  const metrics = swapMetricsFrom(
    swapInstruction(CREATOR_USDC),
    [transfer(VAULT, 980_000n), transfer(DAO_USDC, 10_000n), transfer(CREATOR_USDC, 10_000n)],
    ACCOUNT_NAMES,
  );
  assert.ok(metrics);
  assert.equal(metrics.volumeRaw, "1000000");
  assert.equal(metrics.protocolFeeRaw, "10000");
  assert.equal(metrics.creatorFeeRaw, "10000");
  assert.equal(metrics.feeRaw, "20000");
});

test("creator self-swap omits the creator fee transfer and therefore reports only the protocol half", async () => {
  process.env.ODDSAY_RPC_URL ||= "https://api.devnet.solana.com";
  const { swapMetricsFrom } = await import("../src/lib/decode");
  // The pm-AMM SDK passes None for creatorUsdc when signer == creator. Anchor
  // represents that optional account with the program id sentinel; crucially,
  // no SPL transfer to a creator ATA exists in the transaction.
  const metrics = swapMetricsFrom(
    swapInstruction(PM_AMM_PROGRAM),
    [transfer(VAULT, 990_000n), transfer(DAO_USDC, 10_000n)],
    ACCOUNT_NAMES,
  );
  assert.ok(metrics);
  assert.equal(metrics.volumeRaw, "1000000");
  assert.equal(metrics.protocolFeeRaw, "10000");
  assert.equal(metrics.creatorFeeRaw, "0");
  assert.equal(metrics.feeRaw, "10000");
});
