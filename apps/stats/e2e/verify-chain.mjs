#!/usr/bin/env node
/**
 * Independent devnet verification for the ODDSAY stats page.
 *
 * Reads the same devnet RPC the page reads (Helius when HELIUS_API_KEY is
 * set, the public devnet RPC otherwise), with its own decoding path
 * (raw JSON-RPC for signatures/transactions, the @pm-amm/sdk IDL coder
 * for instruction decode, and aggregation logic written separately from the
 * app's collector). Prints a JSON summary on stdout; run-e2e.mjs compares it
 * with what the page shows.
 *
 * Metrics (ODDSAY markets only):
 *   - swap count (successful swap instructions)
 *   - mUSDC volume = USDC leg of every swap (buy: gross amountIn; sell: net
 *     out + fee; YES<->NO: 0)
 *   - fees = 2% of the USDC leg, as actually transferred to the dao/creator
 *     fee token accounts
 *   - unique participating wallets (swap signers + liquidity depositors)
 *   - rounds and resolved rounds
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getHeliusRpcUrl, redactHeliusApiKey } from "@oddsay/rpc-config";

const require = createRequire(import.meta.url);
const { LegacyConnection: Connection, LegacyPublicKey: PublicKey } = require("@oddsay/web3-legacy");
const { PmAmmClient } = require("@pm-amm/sdk");
// bs58 v6 is ESM-only: require() returns a namespace object, so the API lives on .default.
const base58 = require("bs58").default ?? require("bs58");

const PROG = "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y";
const USDC = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const here = path.dirname(fileURLToPath(import.meta.url));

// `next start` (the server run-e2e.mjs compares this script against) loads
// apps/stats/.env.local through @next/env; do exactly the same here, in the
// same production mode, so both processes select the same RPC. Real
// environment variables keep priority, exactly like the server.
require("@next/env").loadEnvConfig(path.join(here, ".."), false);

const RPC_URL = getHeliusRpcUrl();
// No auth headers: the Helius key travels in the URL query string.
const RPC_HEADERS = {};
const cohorts = JSON.parse(readFileSync(path.join(here, "..", "config", "cohorts.json"), "utf8"));
const BUILDER_WALLETS = cohorts.builderWallets ?? [];
const CREATOR_WALLETS = cohorts.creatorWallets ?? [];

const ASSET_PAIRS = ["SOL/USD", "BTC/USD", "ETH/USD", "XAU/USD", "EUR/USD"];
const PAIR_BY_BASE = {
  SOL: "SOL/USD",
  BTC: "BTC/USD",
  ETH: "ETH/USD",
  XAU: "XAU/USD",
  EUR: "EUR/USD",
};

function normalizeAssetPair(value) {
  if (typeof value !== "string") return undefined;
  const compact = value
    .trim()
    .toUpperCase()
    .replace(/^(?:CRYPTO|FX|METAL)\./u, "")
    .replace(/[\s_\-/]+/gu, "");
  return compact.endsWith("USD") ? PAIR_BY_BASE[compact.slice(0, -3)] : undefined;
}

function hasExplicitPairQuestion(name) {
  return /^ODDSAY\s+[A-Z0-9]+\/[A-Z0-9]+\b/iu.test(name.trim());
}

function hasUnsupportedPairQuestion(name) {
  const match = name.trim().match(/^ODDSAY\s+([A-Z0-9]+)\/([A-Z0-9]+)\b/iu);
  return match ? normalizeAssetPair(`${match[1]}/${match[2]}`) === undefined : false;
}

function pairFromQuestion(name) {
  const match = name.trim().match(/^ODDSAY\s+([A-Z0-9]+)\/USD\s+15m\b/iu);
  return match ? normalizeAssetPair(`${match[1]}/USD`) : undefined;
}

function pairFromMarketId(marketId) {
  const text = String(marketId);
  if (!/^\d+$/u.test(text)) return undefined;
  const slot = Number(BigInt(text) / 100_000_000n);
  return slot >= 0 && slot < ASSET_PAIRS.length ? ASSET_PAIRS[slot] : undefined;
}

function pairForMarket(name, marketId) {
  return pairFromQuestion(name) ?? pairFromMarketId(marketId) ?? "SOL/USD";
}

function pairContractConflict(name, marketId) {
  const questionPair = pairFromQuestion(name);
  const slotPair = pairFromMarketId(marketId);
  return questionPair !== undefined && slotPair !== undefined && questionPair !== slotPair;
}

// Mirror StatsCollector's publication decision exactly. The independent
// verifier does not need to scan hidden markets: they are omitted from every
// public total but retained by the collector only for rollback-safe caching.
function visibleOddsayMarket(authority, name, marketId) {
  const creator = CREATOR_WALLETS.includes(authority);
  if (!creator && !/^oddsay/iu.test(name)) return false;
  const pair = pairForMarket(name, marketId);
  const excludedPair =
    pairContractConflict(name, marketId) ||
    hasUnsupportedPairQuestion(name) ||
    (!creator && (hasExplicitPairQuestion(name) || pair !== "SOL/USD"));
  return !excludedPair;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Upstream error text can echo the RPC URL, which carries the Helius key:
// strip it (raw and URL-encoded forms) before anything reaches stdout/stderr
// or a runner's error message.
function redact(text) {
  return redactHeliusApiKey(text.split(RPC_URL).join("[redacted]"));
}

async function rpc(method, params, tries = 8) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await fetch(RPC_URL, {
        method: "POST",
        headers: { "content-type": "application/json", ...RPC_HEADERS },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      if (response.status === 429 || response.status === 503) throw new Error("rate limited");
      const body = await response.json();
      if (body.error) throw new Error(redact(JSON.stringify(body.error)));
      return body.result;
    } catch (error) {
      if (attempt >= tries - 1) throw error;
      await sleep(Math.min(15_000, 1000 * 2 ** attempt));
    }
  }
}

async function allSignatures(pda) {
  const signatures = [];
  for (;;) {
    const before = signatures.length > 0 ? signatures[signatures.length - 1].signature : undefined;
    const batch = await rpc("getSignaturesForAddress", [
      pda,
      { limit: 1000, commitment: "confirmed", ...(before ? { before } : {}) },
    ]);
    if (!batch || batch.length === 0) break;
    signatures.push(...batch);
    if (batch.length < 1000) break;
  }
  return signatures;
}

function splTransferAmount(info) {
  const raw = info.amount ?? info.tokenAmount?.amount;
  if (typeof raw === "string" || typeof raw === "number") return BigInt(raw);
  return null;
}

async function main() {
  const connection = new Connection(RPC_URL, { commitment: "confirmed", httpHeaders: RPC_HEADERS });
  const client = PmAmmClient.readOnly(connection, new PublicKey(PROG), new PublicKey(USDC));
  const program = client.program;
  const swapDef = program.idl.instructions.find((ix) => ix.name === "swap");
  const swapAccountNames = swapDef.accounts.map((a) => a.name);
  const depositDef = program.idl.instructions.find((ix) => ix.name === "depositLiquidity");
  const depositSignerIndex = depositDef.accounts.findIndex((a) => a.name === "signer");
  const depositMarketIndex = depositDef.accounts.findIndex((a) => a.name === "market");

  const all = await client.fetchAllMarkets(443);
  const oddsayMarkets = all.filter(({ account }) => {
    const authority = account.authority.toBase58();
    const name = Buffer.from(account.name).toString("utf8").replace(/\0+$/u, "");
    return visibleOddsayMarket(authority, name, account.marketId.toString());
  });

  let swaps = 0;
  let volumeRaw = 0n;
  let feeRaw = 0n;
  let protocolFeeRaw = 0n;
  let creatorFeeRaw = 0n;
  const wallets = new Set();
  const cohortsSeen = { builder: new Set(), agent: new Set(), external: new Set() };
  let roundWithSwaps = [];

  for (const { publicKey, account } of oddsayMarkets) {
    const pda = publicKey.toBase58();
    const sigs = await allSignatures(pda);
    let marketSwaps = 0;
    for (const { signature } of sigs) {
      const tx = await rpc("getTransaction", [
        signature,
        { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" },
      ]);
      if (!tx || tx.meta?.err) continue;
      const keys = tx.transaction.message.accountKeys.map((k) =>
        typeof k === "string" ? k : k.pubkey,
      );
      const pidOf = (inst) =>
        typeof inst.programId === "number" ? keys[inst.programId] : inst.programId;

      const swapInstructions = [];
      for (const [index, inst] of tx.transaction.message.instructions.entries()) {
        if (pidOf(inst) === PROG) swapInstructions.push({ inst, index });
      }
      for (const group of tx.meta.innerInstructions ?? []) {
        for (const inst of group.instructions) {
          if (pidOf(inst) === PROG) swapInstructions.push({ inst, index: group.index });
        }
      }
      for (const { inst, index } of swapInstructions) {
        const decoded = program.coder.instruction.decode(Buffer.from(base58.decode(inst.data)));
        if (!decoded) continue;
        const accounts = inst.accounts.map((a) => (typeof a === "number" ? keys[a] : a));
        // Liquidity depositors count as participating wallets (no swap metrics).
        if (decoded.name === "depositLiquidity") {
          if (accounts[depositMarketIndex] !== pda) continue;
          const depositor = accounts[depositSignerIndex];
          if (depositor) {
            wallets.add(depositor);
            const cohort = BUILDER_WALLETS.includes(depositor)
              ? "builder"
              : (cohorts.agentWallets ?? []).includes(depositor)
                ? "agent"
                : "external";
            cohortsSeen[cohort].add(depositor);
          }
          continue;
        }
        if (decoded.name !== "swap") continue;
        const named = {};
        accounts.forEach((account, i) => {
          if (swapAccountNames[i]) named[swapAccountNames[i]] = account;
        });
        if (named.market !== pda) continue; // a shared tx may carry swaps on other markets
        const direction =
          typeof decoded.data.direction === "string"
            ? decoded.data.direction
            : Object.keys(decoded.data.direction ?? {})[0];
        const amountIn = BigInt(decoded.data.amountIn.toString());
        const dao = named.daoUsdc;
        const creator = named.creatorUsdc;

        // Fees and USDC leg from the SPL transfers of this transaction.
        let toDao = 0n;
        let toCreator = 0n;
        let netToUser = 0n;
        const transferGroup = (tx.meta.innerInstructions ?? []).find(
          (group) => group.index === index,
        );
        for (const t of transferGroup?.instructions ?? []) {
          if (pidOf(t) !== TOKEN_PROGRAM) continue;
          if (t.parsed?.type !== "transfer" && t.parsed?.type !== "transferChecked") continue;
          const info = t.parsed.info ?? {};
          const amount = splTransferAmount(info);
          if (amount === null) continue;
          if (dao && info.destination === dao) toDao += amount;
          if (creator && info.destination === creator) toCreator += amount;
          if (
            named.vault &&
            named.userCollateral &&
            info.source === named.vault &&
            info.destination === named.userCollateral
          ) {
            netToUser += amount;
          }
        }
        const fee = toDao + toCreator;
        let leg = 0n;
        if (direction === "usdcToYes" || direction === "usdcToNo") leg = amountIn;
        else if (direction === "yesToUsdc" || direction === "noToUsdc") leg = netToUser + fee;
        swaps += 1;
        marketSwaps += 1;
        volumeRaw += leg;
        feeRaw += fee;
        protocolFeeRaw += toDao;
        creatorFeeRaw += toCreator;
        const wallet = named.signer;
        if (wallet) {
          wallets.add(wallet);
          const cohort = BUILDER_WALLETS.includes(wallet)
            ? "builder"
            : (cohorts.agentWallets ?? []).includes(wallet)
              ? "agent"
              : "external";
          cohortsSeen[cohort].add(wallet);
        }
      }
    }
    if (marketSwaps > 0) roundWithSwaps.push({ marketPda: pda, swaps: marketSwaps });
  }

  const summary = {
    marketsTracked: oddsayMarkets.length,
    roundsResolved: oddsayMarkets.filter(({ account }) => Boolean(account.resolved)).length,
    swaps,
    wallets: wallets.size,
    volumeRaw: volumeRaw.toString(),
    feeRaw: feeRaw.toString(),
    protocolFeeRaw: protocolFeeRaw.toString(),
    creatorFeeRaw: creatorFeeRaw.toString(),
    cohorts: {
      builder: cohortsSeen.builder.size,
      agent: cohortsSeen.agent.size,
      external: cohortsSeen.external.size,
    },
    sampleMarketPda: oddsayMarkets.length
      ? oddsayMarkets[oddsayMarkets.length - 1].publicKey.toBase58()
      : null,
    verifiedAt: new Date().toISOString(),
  };
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((error) => {
  // The final error sink: transport errors reach stderr unredacted otherwise.
  console.error(
    redact(error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error)),
  );
  process.exit(1);
});
