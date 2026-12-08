/**
 * One lane round, phase by phase, each phase persisted to state/<market>.json
 * so a 15-minute round survives a process restart and never double-trades.
 *
 * Separation of duties (brief rule: "the model never signs a transaction"):
 *  - A's probability comes from the pure model module; it holds no key.
 *  - The A-executor wallet signs only the precommitted plan from commitments.json.
 *  - B's rule is resolved before its fill; B signs its own fill.
 *  - The operator (market authority) resolves the market from one price snapshot.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { Connection, Keypair, PublicKey, SystemProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PmAmmClient, type MarketAccount } from "@pm-amm/sdk";

import { canonicalJson, readCanonicalHash, sha256Hex, writeCanonical } from "../canonical";
import { inputsHash, type AgentPlan, type RoundInputs } from "../commit";
import { loadDataset } from "../data/history";
import { Ledger } from "../ledger";
import {
  buildSamples,
  featuresAt,
  lastClosedIndex,
  FEATURE_SPEC,
  MIN_CANDLES,
} from "../model/features";
import { evaluate, modelVersion, predict, train, type LogisticModel } from "../model/logistic";
import { fetchCoinbaseCandles, spotEvidence } from "../prices";
import {
  minOutput,
  poolStateFromRaw,
  quoteSwap,
  rawFromMarket,
  type RawPool,
} from "../pmamm/quote";
import { DEFAULT_RULES, ruleDecide } from "../rules/bot";
import { brier, shieldBreakEvenDown, shieldPremium, shieldTable } from "../score";
import { AGENT_BANKROLL, KELLY_FRACTION, kellySize } from "../sizing";
import type { Candle, Outcome, Side } from "../types";
import { iso, nowSec, round6, sleep } from "../util";
import { balances, faucetFund, loadWallet, makeClient, RPC_URL, USDC_MINT } from "../wallet";
import {
  claimWinningsHttp,
  sendIxsHttp,
  createMarketHttp,
  resolveMarketHttp,
  swapHttp,
} from "../send";
import { buildReceipt } from "./receipt";
import { toLegacyPublicKey, toV3PublicKey } from "../web3-v3";
import type {
  ClaimRecord,
  DecisionRecord,
  FillRecord,
  ModelCard,
  PendingSwapRecord,
  RoundState,
  SettlementRecord,
} from "./state";

const ROUND_SECS = 900;
const SEED_USDC = 50;
const B_DECLARED_USDC = 10;

export class FundingRequiredError extends Error {
  constructor(
    readonly address: string,
    readonly reason: string,
  ) {
    super(reason);
    this.name = "FundingRequiredError";
  }
}

export interface RunOptions {
  keysDir?: string;
  dataFile?: string;
  outDir?: string;
  stateDir?: string;
  log?: (message: string) => void;
  resume?: string;
}

const logLine = (msg: string) => console.log(`[${new Date().toISOString()}] ${msg}`);

function saveState(file: string, state: RoundState) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
  renameSync(tmp, file);
}

function rememberModel(cache: { model: LogisticModel; card: ModelCard } | null) {
  return cache;
}

function findUnfinished(stateDir: string): string | null {
  if (!existsSync(stateDir)) return null;
  let best: { id: string; mtime: number } | null = null;
  for (const f of readdirSync(stateDir).filter((x) => x.endsWith(".json"))) {
    const id = f.replace(/\.json$/, "");
    try {
      const s = JSON.parse(readFileSync(`${stateDir}/${f}`, "utf8")) as RoundState;
      if (s.phase === "scored") continue;
      const t = Date.parse(s.createdAtISO) || 0;
      if (!best || t > best.mtime) best = { id, mtime: t };
    } catch {
      /* ignore */
    }
  }
  return best?.id ?? null;
}

async function ensureSol(conn: Connection, kp: Keypair, minSol: number) {
  const sol = Number(await conn.getBalance(kp.publicKey)) / LAMPORTS_PER_SOL;
  if (sol >= minSol) return;
  throw new FundingRequiredError(
    kp.publicKey.toBase58(),
    `wallet ${kp.publicKey.toBase58()} has ${sol.toFixed(4)} devSOL, needs ~${minSol}. ` +
      `Fund it at https://faucet.solana.com (Devnet) — the pm-AMM faucet drips mUSDC only.`,
  );
}

async function fundUsdc(conn: Connection, pk: PublicKey, min: number, log: (m: string) => void) {
  const bal = await balances(conn, pk);
  if ((bal.usdc ?? 0) >= min) return bal;
  const res = await faucetFund(conn, pk);
  if (!res.ok) throw new Error(`faucet failed for ${pk.toBase58()}: ${res.error}`);
  log(
    `faucet ${pk.toBase58().slice(0, 8)}… +${res.mUSDC ?? 0} mUSDC (SOL: ${res.sol ?? 0}${res.solSkipped ? `, ${res.solSkipped}` : ""})`,
  );
  return balances(conn, pk);
}

async function sendSol(conn: Connection, from: Keypair, to: PublicKey, sol: number) {
  await sendIxsHttp(conn, from, [
    SystemProgram.transfer({
      fromPubkey: from.publicKey,
      toPubkey: to,
      lamports: Math.floor(sol * LAMPORTS_PER_SOL),
    }),
  ]);
}

/** Next 900-second clock boundary (rounds align to UTC :00/:15/:30/:45). */
function nextStart(now: number): number {
  return Math.ceil((now + 5) / ROUND_SECS) * ROUND_SECS;
}

async function waitUntil(ts: number, log: (m: string) => void) {
  let announced = false;
  while (nowSec() < ts) {
    const left = ts - nowSec();
    if (!announced && left > 60) {
      log(`waiting ${Math.ceil(left / 60)} min for the round clock`);
      announced = true;
    }
    await sleep(Math.min(30_000, Math.max(1000, left * 1000)));
  }
}

async function mintBalance(conn: Connection, mint: PublicKey, owner: PublicKey): Promise<number> {
  const ata = toV3PublicKey(
    getAssociatedTokenAddressSync(toLegacyPublicKey(mint), toLegacyPublicKey(owner)),
  );
  try {
    return Number((await conn.getTokenAccountBalance(ata)).value.amount);
  } catch {
    return 0;
  }
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`invariant broken: ${msg}`);
}

class ExpiredNoFillError extends Error {
  constructor() {
    super("market expired before the order was broadcast");
  }
}

let cachedModel: { model: LogisticModel; card: ModelCard } | null = null;

function trainModel(file: string): { model: LogisticModel; card: ModelCard } {
  cachedModel = rememberModel(cachedModel);
  if (cachedModel) return cachedModel;
  const { candles, sha256 } = loadDataset(file);
  const samples = buildSamples(candles);
  const cut = Math.floor(samples.x.length * 0.8);
  const validation = train(samples.x.slice(0, cut), samples.y.slice(0, cut));
  const holdout = evaluate(validation, samples.x.slice(cut), samples.y.slice(cut));
  const live = train(samples.x, samples.y);
  const card: ModelCard = {
    version: modelVersion(live, sha256),
    datasetSha256: sha256,
    samples: samples.x.length,
    trainSamples: cut,
    holdout: {
      n: holdout.n,
      brier: round6(holdout.brier),
      accuracy: round6(holdout.accuracy),
      logLoss: round6(holdout.logLoss),
      baseRate: round6(holdout.baseRate),
    },
    constantBrier: 0.25,
    features: FEATURE_SPEC.lookbacksMin.map((k) => `logret_${k * 15}m`).concat(["rv_24h"]),
    hyper: { iterations: live.hyper.iterations, lr: live.hyper.lr, l2: live.hyper.l2 },
  };
  cachedModel = { model: live, card };
  return cachedModel;
}

async function fetchMarket(client: PmAmmClient, market: PublicKey): Promise<MarketAccount> {
  const m = await client.fetchMarket(toLegacyPublicKey(market));
  if (!m) throw new Error(`market ${market.toBase58()} not found`);
  return m;
}

async function loadCandles(
  file: string,
  cutoffTs: number,
): Promise<{ candles: Candle[]; lastTs: number; hash: string }> {
  const { candles: ds } = loadDataset(file);
  const liveStart = Math.max(ds[ds.length - 1].t - 4 * 3600, cutoffTs - 3 * 24 * 3600);
  const live = await fetchCoinbaseCandles(900, liveStart, cutoffTs + 1);
  const map = new Map<number, Candle>();
  for (const c of ds) map.set(c.t, c);
  for (const c of live) map.set(c.t, c);
  const candles = [...map.values()].sort((a, b) => a.t - b.t);
  for (let i = Math.max(1, candles.length - 200); i < candles.length; i++) {
    if (candles[i].t !== candles[i - 1].t + 900) {
      throw new Error(`candle gap at ${iso(candles[i].t)}; cannot build a clean input snapshot`);
    }
  }
  const slice = candles.slice(-FEATURE_SPEC.volWindowBars - 32);
  return {
    candles,
    lastTs: candles[candles.length - 1].t,
    hash: sha256Hex(canonicalJson(slice.map((c) => [c.t, c.open, c.high, c.low, c.close]))),
  };
}

async function findMarketSignature(
  conn: Connection,
  wallet: Keypair,
  marketPk: PublicKey,
  startedAt: number,
): Promise<string | null> {
  const market = marketPk.toBase58();
  const signatures = await conn.getSignaturesForAddress(wallet.publicKey, { limit: 20 });
  for (const info of signatures) {
    if (info.err) continue;
    if (info.blockTime && info.blockTime < startedAt - 15) break;
    try {
      const tx = await conn.getTransaction(info.signature, {
        maxSupportedTransactionVersion: 0,
        commitment: "confirmed",
      });
      if (tx && JSON.stringify(tx.transaction.message).includes(market)) return info.signature;
    } catch (err) {
      throw new Error(
        `chain lookup failed while reconciling ${info.signature}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }
  return null;
}

async function completeSwap(
  conn: Connection,
  client: PmAmmClient,
  wallet: Keypair,
  marketPk: PublicKey,
  pending: PendingSwapRecord,
  signature: string,
  confirmedAt: number,
  ledger: Ledger,
): Promise<FillRecord> {
  const direction = pending.side === "UP" ? "usdcToYes" : "usdcToNo";
  const usdcAfter = await mintBalance(conn, USDC_MINT, wallet.publicKey);
  const tokensAfter = await mintBalance(conn, new PublicKey(pending.mint), wallet.publicKey);
  const solAfter = await conn.getBalance(wallet.publicKey);
  const received = tokensAfter - pending.tokensBefore;
  assert(
    received >= pending.minOutMicro,
    `swap received ${received} below minOut ${pending.minOutMicro}`,
  );
  let blockTime: number | null = null;
  try {
    const tx = await conn.getTransaction(signature, {
      maxSupportedTransactionVersion: 0,
      commitment: "confirmed",
    });
    blockTime = tx?.blockTime === null || tx?.blockTime === undefined ? null : Number(tx.blockTime);
  } catch {
    blockTime = null;
  }
  const post = await fetchMarket(client, marketPk);
  const fill: FillRecord = {
    agent: pending.agent,
    side: pending.side,
    amountInMicro: pending.amountInMicro,
    quoteOutMicro: pending.quoteOutMicro,
    minOutMicro: pending.minOutMicro,
    receivedOutMicro: received,
    signature,
    confirmedAt,
    blockTime,
    usdcBefore: round6(pending.usdcBefore / 1e6),
    usdcAfter: round6(usdcAfter / 1e6),
    solBefore: pending.solBefore,
    solAfter: Number(solAfter),
    tokensBefore: pending.tokensBefore,
    tokensAfter,
    priceBefore: pending.priceBefore,
    rawAfter: rawFromMarket(post),
  };
  if (!ledger.all().some((r) => r.signature === signature)) {
    ledger.append({
      ts: confirmedAt,
      actor: pending.agent === "A" ? "model-agent" : "rule-bot",
      action: "swap",
      agent: pending.agent,
      market: marketPk.toBase58(),
      detail: {
        direction,
        amountInMicro: pending.amountInMicro,
        quoteOutMicro: pending.quoteOutMicro,
        minOutMicro: pending.minOutMicro,
        receivedOutMicro: received,
        feeMicro: pending.feeMicro,
        usdcBefore: fill.usdcBefore,
        usdcAfter: fill.usdcAfter,
        solBefore: pending.solBefore,
        solAfter,
      },
      signature,
    });
  }
  return fill;
}

async function swapFor(
  conn: Connection,
  client: PmAmmClient,
  wallet: Keypair,
  marketPk: PublicKey,
  market: MarketAccount,
  agent: "A" | "B",
  side: Side,
  amountInMicro: number,
  ledger: Ledger,
  state: RoundState,
  save: () => void,
): Promise<FillRecord> {
  const direction = side === "UP" ? "usdcToYes" : "usdcToNo";
  const mint = toV3PublicKey(side === "UP" ? market.yesMint : market.noMint);

  if (state.pendingSwap) {
    const pending = state.pendingSwap;
    assert(
      pending.agent === agent &&
        pending.side === side &&
        pending.amountInMicro === amountInMicro &&
        pending.mint === mint.toBase58(),
      "pending swap does not match the committed plan being resumed",
    );
    const signature = await findMarketSignature(conn, wallet, marketPk, pending.startedAt);
    const tokensNow = await mintBalance(conn, mint, wallet.publicKey);
    const usdcNow = await mintBalance(conn, USDC_MINT, wallet.publicKey);
    if (signature && tokensNow - pending.tokensBefore >= pending.minOutMicro) {
      const fill = await completeSwap(
        conn,
        client,
        wallet,
        marketPk,
        pending,
        signature,
        nowSec(),
        ledger,
      );
      state.pendingSwap = null;
      return fill;
    }
    if (tokensNow !== pending.tokensBefore || usdcNow !== pending.usdcBefore) {
      throw new Error(
        "pending swap has partial/ambiguous balance changes; refusing to double-trade without a chain signature",
      );
    }
    if (nowSec() - pending.startedAt < 180) {
      throw new Error("pending swap outcome is not yet visible on chain; retry resume shortly");
    }
    state.pendingSwap = null;
    save();
  }

  if (market.endTs.toNumber() <= nowSec()) throw new ExpiredNoFillError();
  const quote = quoteSwap(market, direction, amountInMicro);
  const minOut = minOutput(quote, 100);
  const usdcBefore = await mintBalance(conn, USDC_MINT, wallet.publicKey);
  const tokensBefore = await mintBalance(conn, mint, wallet.publicKey);
  const solBefore = Number(await conn.getBalance(wallet.publicKey));
  const pre = poolStateFromRaw(rawFromMarket(market), nowSec());
  const pending: PendingSwapRecord = {
    agent,
    side,
    amountInMicro,
    quoteOutMicro: quote.out,
    minOutMicro: minOut,
    feeMicro: quote.fee,
    mint: mint.toBase58(),
    startedAt: nowSec(),
    usdcBefore,
    tokensBefore,
    solBefore,
    priceBefore: pre.price,
  };
  state.pendingSwap = pending;
  save();
  try {
    const confirmedAt = nowSec();
    const signature = await swapHttp(
      client,
      conn,
      wallet,
      marketPk,
      direction,
      amountInMicro,
      minOut,
    );
    const fill = await completeSwap(
      conn,
      client,
      wallet,
      marketPk,
      pending,
      signature,
      confirmedAt,
      ledger,
    );
    state.pendingSwap = null;
    return fill;
  } catch (err) {
    save();
    throw err;
  }
}

export async function runRound(
  opts: RunOptions = {},
): Promise<{ state: RoundState; receiptPath: string }> {
  const o = {
    keysDir: opts.keysDir ?? ".keys",
    dataFile: opts.dataFile ?? "data/sol15m.json",
    outDir: opts.outDir ?? "receipts",
    stateDir: opts.stateDir ?? "state",
    log: opts.log ?? logLine,
  };
  const log = o.log;
  mkdirSync(o.stateDir, { recursive: true });

  const conn = new Connection(RPC_URL, "confirmed");
  const creator = await loadWallet(o.keysDir, "creator");
  const executorA = await loadWallet(o.keysDir, "A");
  const walletB = await loadWallet(o.keysDir, "B");

  let state: RoundState | null = null;
  const resumeId = opts.resume ?? findUnfinished(o.stateDir);
  if (opts.resume && !existsSync(`${o.stateDir}/${opts.resume}.json`)) {
    throw new Error(`resume checkpoint not found: ${o.stateDir}/${opts.resume}.json`);
  }
  if (resumeId && existsSync(`${o.stateDir}/${resumeId}.json`)) {
    state = JSON.parse(readFileSync(`${o.stateDir}/${resumeId}.json`, "utf8")) as RoundState;
    assert(
      state.actors.creator.wallet === creator.publicKey.toBase58() &&
        state.actors.A.wallet === executorA.publicKey.toBase58() &&
        state.actors.B.wallet === walletB.publicKey.toBase58(),
      "checkpoint signer identities do not match the loaded wallets",
    );
    log(`resuming round ${resumeId} at phase ${state.phase}`);
  }

  if (!state) {
    await ensureSol(conn, creator, 0.1);
    await fundUsdc(conn, creator.publicKey, SEED_USDC + 10, log);
    await fundUsdc(conn, executorA.publicKey, 40, log);
    await fundUsdc(conn, walletB.publicKey, 40, log);
    for (const w of [executorA, walletB]) {
      const sol = Number(await conn.getBalance(w.publicKey)) / LAMPORTS_PER_SOL;
      if (sol < 0.004) {
        await sendSol(conn, creator, w.publicKey, 0.02);
        log(`funded ${w.publicKey.toBase58().slice(0, 8)}… with 0.02 devSOL for fees`);
      }
    }

    await waitUntil(nextStart(nowSec()), log);
    const client = makeClient(conn, creator);
    const tag = `SOL up at ${iso(nowSec()).slice(11, 16)} UTC?`;
    log(`creating market on devnet: "${tag}"`);
    const res = await createMarketHttp(client, conn, creator, {
      name: tag,
      durationSecs: ROUND_SECS,
      initialPriceBps: 5000,
      depositUsdc: SEED_USDC,
    });
    const market = new PublicKey(res.marketPda);
    state = {
      schema: "oddsay.agent-lane.state/v1",
      market: market.toBase58(),
      marketId: res.marketId,
      createdAtISO: new Date().toISOString(),
      createdTs: nowSec(),
      createdSignature: res.signature,
      startTs: 0,
      endTs: 0,
      phase: "creating",
      actors: {
        creator: { wallet: creator.publicKey.toBase58(), role: "payer + market authority" },
        operator: {
          wallet: creator.publicKey.toBase58(),
          role: "resolves once from one price snapshot",
        },
        A: {
          wallet: executorA.publicKey.toBase58(),
          name: "model sol-15m-drift-v1 (no key) + executor wallet that signs the precommitted plan",
        },
        B: { wallet: walletB.publicKey.toBase58(), name: "rule bot: momentum 1h / reversion 4h" },
      },
      commitments: { file: "", sha256: "" },
      decisions: null,
      inputs: {} as RoundInputs,
      plans: {} as RoundState["plans"],
      forecasts: [],
      baselines: { poolUp: 0.5, constant: 0.5 },
      fillA: null,
      decisionB: null,
      fillB: null,
      pendingSwap: null,
      pendingClaim: null,
      settlement: null,
      reserveImpact: null,
      scores: null,
      pnl: null,
      shield: null,
      shieldTicketCost: null,
      modelCard: null,
      warnings: [],
    };
    saveState(`${o.stateDir}/${state.market}.json`, state);
    const acct = await fetchMarket(client, market);
    state.startTs = acct.startTs.toNumber();
    state.endTs = acct.endTs.toNumber();
    state.phase = "created";
    saveState(`${o.stateDir}/${state.market}.json`, state);
    log(`market ${state.market} created; ends ${iso(state.endTs)}`);
  }

  assert(state, "state exists");
  if (state.phase === "creating") {
    const acct = await fetchMarket(makeClient(conn, creator), new PublicKey(state.market));
    state.startTs = acct.startTs.toNumber();
    state.endTs = acct.endTs.toNumber();
    state.phase = "created";
    saveState(`${o.stateDir}/${state.market}.json`, state);
    log(`recovered market creation ${state.market}; ends ${iso(state.endTs)}`);
  }

  const marketPk = new PublicKey(state.market);
  const dir = `${o.outDir}/${state.market}`;
  mkdirSync(dir, { recursive: true });
  const ledger = new Ledger(`${dir}/ledger.json`);
  const clientCreator = makeClient(conn, creator);
  const clientA = makeClient(conn, executorA);
  const clientB = makeClient(conn, walletB);
  const save = () => saveState(`${o.stateDir}/${state!.market}.json`, state!);

  // ---- phase: committed ----
  if (state.phase === "created") {
    const market = await fetchMarket(clientCreator, marketPk);
    const cutoff = Math.max(state.startTs, market.startTs.toNumber());
    const spot = await spotEvidence();
    const pool = poolStateFromRaw(rawFromMarket(market), cutoff);
    const bundle = await loadCandles(o.dataFile, cutoff);
    const idx = lastClosedIndex(bundle.candles, cutoff);
    assert(idx >= MIN_CANDLES, `only ${idx + 1} closed candles at cutoff`);
    const features = featuresAt(bundle.candles, idx);
    const { model, card } = trainModel(o.dataFile);
    const pUp = Math.min(Math.max(predict(model, features), 0.01), 0.99);
    const rule = ruleDecide(bundle.candles, idx, DEFAULT_RULES);
    const planA = kellySize({
      pUp,
      poolUp: pool.price,
      edgeFloor: 0,
      bankrollUsdc: AGENT_BANKROLL,
      kellyFraction: KELLY_FRACTION,
    });
    const planB: AgentPlan = {
      agent: "B",
      side: rule.triggered ? rule.side : null,
      pUp: rule.triggered ? (rule.side === "UP" ? 0.62 : 0.38) : 0.5,
      sizeUsdc: B_DECLARED_USDC,
      rules: rule.rules,
      rationale: rule.triggered
        ? `rule triggered ${rule.side}; declared ${B_DECLARED_USDC} mUSDC, BUY only if all-in ≤ 0.48`
        : `no rule triggered (flat 0.5); declared ${B_DECLARED_USDC} mUSDC, will skip`,
    };
    const raw = rawFromMarket(market);
    const inputs: RoundInputs = {
      cutoffTs: cutoff,
      market: { address: state.market, startTs: state.startTs, endTs: state.endTs },
      spot: {
        price: spot.point.price,
        ts: spot.point.ts,
        source: spot.point.source,
        crossSource: spot.crossCheck?.source,
        crossPrice: spot.crossCheck?.price,
      },
      pool: {
        price: round6(pool.price),
        secondsLeft: pool.secondsLeft,
        reserveYesRaw: raw.reserveYes,
        reserveNoRaw: raw.reserveNo,
      },
      candles: {
        count: bundle.candles.length,
        lastTs: bundle.lastTs,
        source: "coinbase-exchange",
        windowSha256: sha256Hex(canonicalJson(bundle.candles.slice(0, idx + 1))),
      },
      dataSha256: card.datasetSha256,
      pyth: spot.pyth,
      warnings: spot.warnings,
    };
    const hash = inputsHash(inputs);
    const commitments = {
      schema: "oddsay.agent-lane.commitments/v1",
      round: {
        market: state.market,
        startTs: state.startTs,
        endTs: state.endTs,
        createdAt: new Date().toISOString(),
        cutoffTs: cutoff,
      },
      inputs,
      forecasts: [
        {
          agent: "A",
          agentName: "model-agent",
          pUp: round6(pUp),
          version: card.version,
          inputsHash: hash,
          producedAt: new Date().toISOString(),
          features: features.map(round6),
          notes: `logistic regression on 15m SOL-USD closes; ${card.samples} samples; holdout Brier ${card.holdout.brier}`,
        },
        {
          agent: "B",
          agentName: "rule-bot",
          pUp: planB.pUp ?? 0.5,
          version: "rule-bot-momentum-reversion-v1",
          inputsHash: hash,
          producedAt: new Date().toISOString(),
          notes: rule.rules.join(" | "),
        },
      ],
      plans: { A: planA, B: planB },
      baselines: { poolUp: round6(pool.price), constant: 0.5 },
      noUpdateAfterFill: true,
    };
    const file = `${dir}/commitments.json`;
    const sha = writeCanonical(file, commitments);

    const downQuote = quoteSwap(market, "usdcToNo", 4_000_000, cutoff);
    state.shieldTicketCost = 4_000_000 / downQuote.out;
    state.inputs = inputs;
    state.plans = {
      A: {
        agent: "A",
        side: planA?.side ?? null,
        pUp: round6(pUp),
        sizeUsdc: planA?.usdc ?? 0,
        rules: [
          `kelly ${KELLY_FRACTION} of edge ${planA?.edge ?? 0}`,
          "positive edge is sized by Kelly; zero or negative edge skips",
        ],
        rationale: planA
          ? `p(UP)=${round6(pUp)} vs pool ${round6(pool.price)} → ${planA.side} ${planA.usdc} mUSDC`
          : `p(UP)=${round6(pUp)} vs pool ${round6(pool.price)} → no sizeable edge, no fill`,
      },
      B: planB,
    };
    state.commitments = { file, sha256: sha };
    state.baselines = { poolUp: round6(pool.price), constant: 0.5 };
    state.modelCard = card;
    state.phase = "committed";
    save();
    ledger.append({
      ts: nowSec(),
      actor: "operator",
      action: "plan",
      agent: null,
      market: state.market,
      detail: {
        commitmentsSha256: sha,
        inputsHash: hash,
        poolPrice: round6(pool.price),
        shieldTicketCost: round6(state.shieldTicketCost),
        marketCreationSignature: state.createdSignature,
      },
    });
    log(
      `precommitted A p(UP)=${round6(pUp)} (${card.version}), B p=${planB.pUp}, pool=${round6(pool.price)}; sha ${sha.slice(0, 12)}`,
    );
  }

  // ---- phase: filledA ----
  if (state.phase === "committed") {
    assert(
      readCanonicalHash(state.commitments.file) === state.commitments.sha256,
      "commitments changed before A filled",
    );
    const committed = JSON.parse(readFileSync(state.commitments.file, "utf8")) as {
      plans?: { A?: { side: Side; usdc: number } | null };
    };
    const committedA = committed.plans?.A ?? null;
    assert(
      state.plans.A.side === (committedA?.side ?? null) &&
        state.plans.A.sizeUsdc === (committedA?.usdc ?? 0),
      "checkpoint A plan differs from the verified commitment",
    );
    const plan = state.plans.A;
    if (!plan.side || !plan.sizeUsdc) {
      state.warnings.push("agent A produced no sizeable edge; no fill (never invented)");
      state.phase = "filledA";
      save();
    } else {
      const market = await fetchMarket(clientA, marketPk);
      const amount = Math.floor(plan.sizeUsdc * 1_000_000);
      log(`A executor filling ${plan.side} ${plan.sizeUsdc} mUSDC`);
      assert(
        readCanonicalHash(state.commitments.file) === state.commitments.sha256,
        "commitments changed before A filled",
      );
      try {
        const fill = await swapFor(
          conn,
          clientA,
          executorA,
          marketPk,
          market,
          "A",
          plan.side,
          amount,
          ledger,
          state,
          save,
        );
        state.fillA = fill;
        log(
          `A filled: ${plan.side} ${plan.sizeUsdc} mUSDC → ${fill.receivedOutMicro / 1e6} tokens, tx ${fill.signature.slice(0, 16)}…`,
        );
      } catch (err) {
        if (!(err instanceof ExpiredNoFillError)) throw err;
        state.warnings.push("A order was not broadcast before expiry; advancing as no-fill");
      }
      state.phase = "filledA";
      save();
    }
  }

  // ---- phase: decidedB ----
  if (state.phase === "filledA") {
    assert(
      readCanonicalHash(state.commitments.file) === state.commitments.sha256,
      "commitments changed after A's fill",
    );
    const market = await fetchMarket(clientB, marketPk);
    const ts = nowSec();
    if (state.pendingSwap?.agent === "B" && state.decisionB?.action === "BUY") {
      const existingSig = await findMarketSignature(
        conn,
        walletB,
        marketPk,
        state.pendingSwap.startedAt,
      );
      if (!existingSig) {
        if (ts >= state.endTs) {
          state.pendingSwap = null;
          state.warnings.push(
            "B order had no chain outcome after transaction expiry; recorded BUY left unfilled",
          );
          state.phase = "decidedB";
          save();
        } else {
          const replacementAmount = Math.floor(state.decisionB.declaredSizeUsdc * 1_000_000);
          const replacementDirection = state.decisionB.side === "UP" ? "usdcToYes" : "usdcToNo";
          const replacementQuote = quoteSwap(market, replacementDirection, replacementAmount, ts);
          if (replacementAmount / replacementQuote.out > 0.48) {
            state.pendingSwap = null;
            state.warnings.push(
              "B replacement quote exceeded the committed 0.48 all-in limit; recorded BUY left unfilled",
            );
            state.phase = "decidedB";
            save();
          }
        }
      }
      if (state.phase === "decidedB") {
        // Price-limit path above; no replacement was broadcast.
      } else {
        const fill = await swapFor(
          conn,
          clientB,
          walletB,
          marketPk,
          market,
          "B",
          state.decisionB.side,
          Math.floor(state.decisionB.declaredSizeUsdc * 1_000_000),
          ledger,
          state,
          save,
        );
        state.fillB = fill;
        state.phase = "decidedB";
        save();
      }
    } else if (ts >= state.endTs - 5) {
      if (state.pendingSwap?.agent === "B") {
        const pending = state.pendingSwap;
        const signature = await findMarketSignature(conn, walletB, marketPk, pending.startedAt);
        if (signature) {
          state.fillB = await completeSwap(
            conn,
            clientB,
            walletB,
            marketPk,
            pending,
            signature,
            nowSec(),
            ledger,
          );
        } else {
          state.warnings.push(
            "B had a pre-expiry pending swap with no visible chain outcome; not replayed after expiry",
          );
        }
        state.pendingSwap = null;
      }
      if (!state.decisionB && state.decisions && existsSync(state.decisions.file)) {
        const recorded = JSON.parse(readFileSync(state.decisions.file, "utf8")) as {
          decision?: DecisionRecord;
        };
        state.decisionB = recorded.decision ?? null;
      }
      state.warnings.push(
        "round resumed after expiry; no new B decision or trade was recorded post-expiry",
      );
      if (
        !state.fillB &&
        !ledger.all().some((r) => r.action === "noop-expired" && r.market === state.market)
      ) {
        ledger.append({
          ts,
          actor: "operator",
          action: "noop-expired",
          agent: "B",
          market: state.market,
          detail: { reason: "resume reached B phase after expiry; advancing to settlement" },
        });
      }
      state.phase = "decidedB";
      save();
    } else {
      const plan = state.plans.B;
      const side: Side = plan.side ?? "UP";
      const direction = side === "UP" ? "usdcToYes" : "usdcToNo";
      const amount = Math.floor(B_DECLARED_USDC * 1_000_000);
      const quote = quoteSwap(market, direction, amount, ts);
      const allIn = amount / quote.out;
      const pool = poolStateFromRaw(rawFromMarket(market), ts);
      const action: "BUY" | "SKIP" = plan.side && allIn <= 0.48 ? "BUY" : "SKIP";
      const reasons: string[] = [];
      if (!plan.side) reasons.push("rule did not trigger (no edge declared)");
      if (plan.side) {
        reasons.push(
          `rule side ${side}; all-in ${round6(allIn)} mUSDC/share vs buy threshold 0.48`,
        );
        reasons.push(
          allIn <= 0.48 ? "quote at or below threshold" : "quote above threshold → skip",
        );
      }
      if (state.fillA)
        reasons.push(`post-A pool price ${round6(pool.price)} (A filled ${state.fillA.side})`);
      const decision: DecisionRecord = {
        ts,
        declaredSizeUsdc: B_DECLARED_USDC,
        side,
        quoteOutMicro: quote.out,
        allInPrice: round6(allIn),
        poolPrice: round6(pool.price),
        secondsLeft: pool.secondsLeft,
        action,
        reasons,
        rules: plan.rules,
      };
      const decisionFile = `${dir}/decisions.json`;
      const decisionSha = writeCanonical(decisionFile, {
        schema: "oddsay.agent-lane.decisions/v1",
        market: state.market,
        commitmentsSha256: state.commitments.sha256,
        decision,
        noFillIfSkip: true,
      });
      state.decisionB = decision;
      state.decisions = { file: decisionFile, sha256: decisionSha };
      log(
        `B committed ${action} at all-in ${decision.allInPrice} (declared ${B_DECLARED_USDC} mUSDC)`,
      );
      if (action === "BUY") {
        const fill = await swapFor(
          conn,
          clientB,
          walletB,
          marketPk,
          market,
          "B",
          side,
          amount,
          ledger,
          state,
          save,
        );
        state.fillB = fill;
        log(`B filled: tx ${fill.signature.slice(0, 16)}…`);
      } else {
        ledger.append({
          ts,
          actor: "rule-bot",
          action: "requote-commit",
          agent: "B",
          market: state.market,
          detail: { ...decision, action, decisionSha256: decisionSha },
        });
      }
      state.phase = "decidedB";
      save();
    }
  }

  // ---- phase: settled ----
  if (state.phase === "decidedB") {
    if (state.endTs + 2 > nowSec()) await waitUntil(state.endTs + 2, log);
    let market = await fetchMarket(clientCreator, marketPk);

    if (!state.settlement) {
      const spot = await spotEvidence({ expectedTs: state.endTs, toleranceSec: 120 });
      const open = state.inputs.spot.price;
      const close = spot.point.price;
      const outcome: Outcome = close >= open ? "UP" : "DOWN";
      state.settlement = {
        openPrice: open,
        openTs: state.inputs.spot.ts,
        closePrice: close,
        closeTs: spot.point.ts,
        closeSource: spot.point.source,
        crossCheck: spot.crossCheck
          ? { source: spot.crossCheck.source, price: spot.crossCheck.price }
          : null,
        pyth: spot.pyth,
        outcome,
        resolved: false,
        resolveSignature: null,
        resolveBlockTime: null,
        claims: [],
        settledAt: nowSec(),
        warnings: spot.warnings,
      };
      save();
    }

    const settlement = state.settlement;
    const outcome = settlement.outcome;
    let resolveSignature = settlement.resolveSignature;
    let resolveBlockTime = settlement.resolveBlockTime;
    if (!market.resolved) {
      log(`resolving ${outcome}: close ${settlement.closePrice} vs open ${settlement.openPrice}`);
      try {
        resolveSignature = await resolveMarketHttp(
          clientCreator,
          conn,
          creator,
          marketPk,
          outcome === "UP" ? "yes" : "no",
        );
      } catch (err) {
        resolveSignature = await findMarketSignature(conn, creator, marketPk, settlement.settledAt);
        if (!resolveSignature) throw err;
      }
      settlement.resolveSignature = resolveSignature;
      save();
      try {
        const tx = await conn.getTransaction(resolveSignature, {
          maxSupportedTransactionVersion: 0,
          commitment: "confirmed",
        });
        resolveBlockTime =
          tx?.blockTime === null || tx?.blockTime === undefined ? null : Number(tx.blockTime);
      } catch {
        resolveBlockTime = null;
      }
      settlement.resolveBlockTime = resolveBlockTime;
      if (!ledger.all().some((r) => r.signature === resolveSignature)) {
        ledger.append({
          ts: nowSec(),
          actor: "operator",
          action: "resolve",
          agent: null,
          market: state.market,
          detail: {
            outcome,
            open: settlement.openPrice,
            close: settlement.closePrice,
            source: settlement.closeSource,
          },
          signature: resolveSignature,
        });
      }
      save();
    } else if (!resolveSignature) {
      resolveSignature = await findMarketSignature(conn, creator, marketPk, state.endTs - 10);
      settlement.resolveSignature = resolveSignature;
      save();
    }

    market = await fetchMarket(clientCreator, marketPk);
    if (market.resolved) {
      const chainOutcome: Outcome | null =
        market.winningSide === 1 ? "UP" : market.winningSide === 2 ? "DOWN" : null;
      if (chainOutcome) {
        assert(
          chainOutcome === outcome,
          `chain winner ${chainOutcome} differs from recorded outcome ${outcome}`,
        );
      }
      settlement.resolved = true;
    }
    save();

    if (resolveSignature && !ledger.all().some((r) => r.signature === resolveSignature)) {
      if (!settlement.resolveBlockTime) {
        try {
          const tx = await conn.getTransaction(resolveSignature, {
            maxSupportedTransactionVersion: 0,
            commitment: "confirmed",
          });
          settlement.resolveBlockTime =
            tx?.blockTime === null || tx?.blockTime === undefined ? null : Number(tx.blockTime);
        } catch {
          settlement.resolveBlockTime = null;
        }
      }
      ledger.append({
        ts: nowSec(),
        actor: "operator",
        action: "resolve",
        agent: null,
        market: state.market,
        detail: {
          outcome,
          open: settlement.openPrice,
          close: settlement.closePrice,
          source: settlement.closeSource,
        },
        signature: resolveSignature,
      });
      save();
    }

    for (const [agent, client, kp] of [
      ["A", clientA, executorA],
      ["B", clientB, walletB],
    ] as const) {
      if (settlement.claims.some((c) => c.agent === agent)) continue;
      const fill = agent === "A" ? state.fillA : state.fillB;
      const before = await mintBalance(conn, USDC_MINT, kp.publicKey);
      if (!fill) {
        settlement.claims.push({
          agent,
          signature: null,
          claimed: false,
          reason: "no fill",
          usdcBefore: round6(before / 1e6),
          usdcAfter: round6(before / 1e6),
          solAfter: Number(await conn.getBalance(kp.publicKey)),
        });
        save();
        continue;
      }

      if (state.pendingClaim && state.pendingClaim.agent !== agent) {
        throw new Error(
          `pending claim belongs to ${state.pendingClaim.agent}, refusing to start ${agent}`,
        );
      }
      let sig: string | null = null;
      if (state.pendingClaim) {
        sig = await findMarketSignature(conn, kp, marketPk, state.pendingClaim.startedAt);
        if (!sig && nowSec() - state.pendingClaim.startedAt < 180) {
          throw new Error(
            `pending ${agent} claim outcome is not yet visible; retry resume shortly`,
          );
        }
        if (!sig) state.pendingClaim = null;
      }
      if (!sig) {
        state.pendingClaim = { agent, startedAt: nowSec(), usdcBefore: before };
        save();
        try {
          sig = await claimWinningsHttp(client, conn, kp, marketPk);
        } catch (err) {
          save();
          throw err;
        }
      }
      const after = await mintBalance(conn, USDC_MINT, kp.publicKey);
      const claim: ClaimRecord = {
        agent,
        signature: sig,
        claimed: true,
        reason:
          fill.side === outcome
            ? "winning tokens redeemed at 1 mUSDC"
            : "losing tokens burned, 0 payout",
        usdcBefore: round6((state.pendingClaim?.usdcBefore ?? before) / 1e6),
        usdcAfter: round6(after / 1e6),
        solAfter: Number(await conn.getBalance(kp.publicKey)),
      };
      settlement.claims.push(claim);
      state.pendingClaim = null;
      if (!ledger.all().some((r) => r.signature === sig)) {
        ledger.append({
          ts: nowSec(),
          actor: agent === "A" ? "model-agent" : "rule-bot",
          action: "claim",
          agent,
          market: state.market,
          detail: {
            side: fill.side,
            outcome,
            usdcBefore: claim.usdcBefore,
            usdcAfter: claim.usdcAfter,
          },
          signature: sig,
        });
      }
      save();
      log(`${agent} claimed: ${round6((after - before) / 1e6)} mUSDC`);
    }
    settlement.settledAt = nowSec();
    state.phase = "settled";
    save();
  }

  // ---- phase: scored ----
  if (state.phase === "settled") {
    const outcome = state.settlement!.outcome;
    const fillA = state.fillA;
    const fillB = state.fillB;
    if (fillA) {
      const sameClock = poolStateFromRaw(fillA.rawAfter, fillA.confirmedAt);
      const nearExpiry = poolStateFromRaw(fillA.rawAfter, state.endTs - 60);
      state.reserveImpact = {
        preTradePrice: round6(fillA.priceBefore),
        postFillSameClock: round6(sameClock.price),
        postFillAtEndMinus60: round6(nearExpiry.price),
        tradeImpact: round6(sameClock.price - fillA.priceBefore),
        decayImpact: round6(nearExpiry.price - sameClock.price),
      };
    }
    const pA = state.plans.A.pUp ?? null;
    const pB = state.plans.B.pUp ?? null;
    const scores = {
      outcome,
      agents: (["A", "B"] as const).map((agent) => {
        const p = agent === "A" ? pA : pB;
        const fill = agent === "A" ? fillA : fillB;
        return {
          agent,
          pUp: p,
          brier: p === null ? null : brier(p, outcome),
          pnl: fill
            ? fill.side === outcome
              ? fill.receivedOutMicro / 1e6 - fill.amountInMicro / 1e6
              : -fill.amountInMicro / 1e6
            : 0,
          filled: Boolean(fill),
          side: fill?.side ?? (agent === "A" ? state.plans.A.side : state.plans.B.side),
        };
      }),
      pool: { pUp: state.baselines.poolUp, brier: brier(state.baselines.poolUp, outcome) },
      constant: { pUp: 0.5, brier: 0.25 },
      meanBrier: {
        A: pA === null ? null : brier(pA, outcome),
        B: pB === null ? null : brier(pB, outcome),
        n: 1,
      },
    };
    const pnlFor = (fill: FillRecord | null, claim: ClaimRecord | undefined) => {
      if (!fill)
        return { debitUsdc: 0, creditUsdc: 0, realizedUsdc: 0, networkLamports: 0, filled: false };
      const debit = fill.amountInMicro / 1e6;
      const credit = fill.side === outcome ? fill.receivedOutMicro / 1e6 : 0;
      return {
        debitUsdc: round6(debit),
        creditUsdc: round6(credit),
        realizedUsdc: round6(credit - debit),
        networkLamports: claim ? fill.solBefore - claim.solAfter : 0,
        filled: true,
      };
    };
    const claimA = state.settlement!.claims.find((c) => c.agent === "A");
    const claimB = state.settlement!.claims.find((c) => c.agent === "B");
    const pnl = {
      A: pnlFor(fillA, claimA),
      B: pnlFor(fillB, claimB),
      notes: [
        "realized PnL = redemption credit − collateral debited; fees and slippage are inside the swap amounts",
        "network costs in lamports are shown separately and never deducted from PnL",
      ],
    };
    const ticketCost = state.shieldTicketCost ?? 0.5;
    const shieldSetup = {
      launch: state.settlement!.openPrice,
      sizeSol: 1,
      tickets: 4,
      ticketCost,
      closes: [0.9, 0.95, 0.99, 1.0, 1.01, 1.05].map(
        (k) => Math.round(state.settlement!.openPrice * k * 100) / 100,
      ),
    };
    state.scores = scores;
    state.pnl = pnl;
    state.shield = {
      ...shieldSetup,
      premium: shieldPremium(shieldSetup),
      breakEvenDown: shieldBreakEvenDown(shieldSetup),
      table: shieldTable(shieldSetup),
      caveat:
        "SIMULATED 1 SOL-equivalent exposure at the round's open price; no perp exists on devnet. " +
        "Ticket cost is the market's actual 4 mUSDC DOWN all-in quote at precommit. Tie goes to UP. " +
        "Pending packages/perp-shield (job7): reference arithmetic from the research spec, not a live perp hedge.",
    };
    const receipt = buildReceipt(state, ledger.all());
    const receiptFile = `${dir}/receipt.json`;
    const receiptSha = writeCanonical(receiptFile, receipt);
    writeFileSync(`${dir}/receipt.sha256`, receiptSha + "\n", "utf8");
    updateScoreboard(o.outDir, state, scores);
    state.phase = "scored";
    save();
    log(`receipt ${receiptFile} sha256 ${receiptSha}`);
    return { state, receiptPath: receiptFile };
  }

  if (state.phase === "scored") {
    const receiptFile = `${dir}/receipt.json`;
    const shaFile = `${dir}/receipt.sha256`;
    if (!existsSync(receiptFile) || !existsSync(shaFile)) {
      const receipt = buildReceipt(state, ledger.all());
      const receiptSha = writeCanonical(receiptFile, receipt);
      writeFileSync(shaFile, receiptSha + "\n", "utf8");
      if (state.scores) updateScoreboard(o.outDir, state, state.scores);
      log(`repaired publication ${receiptFile} sha256 ${receiptSha}`);
    }
  }

  return { state, receiptPath: `${dir}/receipt.json` };
}

function updateScoreboard(
  outDir: string,
  state: RoundState,
  scores: NonNullable<RoundState["scores"]>,
) {
  const file = `${outDir}/scoreboard.json`;
  const board = existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as { schema: string; rounds: { market: string }[] })
    : { schema: "oddsay.agent-lane.scoreboard/v1", rounds: [] as { market: string }[] };
  const entry = {
    market: state.market,
    endTs: state.endTs,
    outcome: scores.outcome,
    A: scores.agents.find((a) => a.agent === "A"),
    B: scores.agents.find((a) => a.agent === "B"),
    pool: scores.pool,
    constant: scores.constant,
  };
  const rounds = board.rounds.filter((r) => r.market !== state.market);
  rounds.push(entry);
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(
    tmp,
    JSON.stringify({ schema: board.schema, updatedAt: new Date().toISOString(), rounds }, null, 2),
    "utf8",
  );
  renameSync(tmp, file);
}

export { RPC_URL };
