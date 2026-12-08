/**
 * Live-round daemon: instead of creating its own market (the `run` flow), this
 * runner joins the keeper's 15-minute devnet rounds listed in rounds.json.
 *
 * Principles preserved from the single-round engine:
 *  - separation of duties: the model never signs; each agent wallet signs only
 *    its own precommitted plan;
 *  - SHA-256 pre-commitment is written to receipts/ BEFORE the swap is sent;
 *  - idempotency: state/<roundId>-<agent>.json exists => that agent already
 *    participated in that round, never twice;
 *  - the daemon must never crash on a transient round state: every round and
 *    every agent is isolated in its own try/catch.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Connection, PublicKey } from "@solana/web3.js";
import type { PmAmmClient } from "@pm-amm/sdk";
import { stringifyRpcValue, toLegacyPublicKey } from "./web3-v3";

import { sha256Hex, canonicalJson, writeCanonical } from "./canonical";
import { featuresAt, buildSamples, lastClosedIndex, MIN_CANDLES } from "./model/features";
import { predict, train, type LogisticModel } from "./model/logistic";
import { fetchCoinbaseCandles } from "./prices";
import { marketState, minOutput, quoteSwap } from "./pmamm/quote";
import { DEFAULT_RULES, ruleDecide } from "./rules/bot";
import type { Candle, Side } from "./types";
import { nowSec, round6, sleep } from "./util";
import { balances, loadWallet, makeClient } from "./wallet";
import { claimWinningsHttp, swapHttp } from "./send";

export type AgentId = "A" | "B";

export interface DaemonConfig {
  roundsFile: string;
  keysDir: string;
  stateDir: string;
  receiptsDir: string;
  sizeUsdc: number;
  edgeFloor: number;
  maxPricePaid: number;
  pollSecs: number;
  log?: (msg: string) => void;
}

export const DAEMON_DEFAULTS = {
  sizeUsdc: 2,
  edgeFloor: 0.03,
  maxPricePaid: 0.48,
  pollSecs: 30,
} as const;

export interface RoundRow {
  roundId: string;
  market: string;
  status: string;
  endTs: number;
  winner?: string;
  name?: string;
  pair?: string;
  kind?: string;
  marketId?: string;
}

export function readRoundsFile(file: string): RoundRow[] {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { rounds?: any[] };
    return (raw.rounds ?? []).map((r) => ({
      roundId: String(r.roundId ?? r.marketId ?? r.market),
      market: String(r.market ?? ""),
      status: String(r.status ?? ""),
      endTs: Number(r.endTs ?? 0),
      winner: r.winner ? String(r.winner) : undefined,
      name: r.name ? String(r.name) : undefined,
      pair: r.pair ? String(r.pair) : undefined,
      kind: r.kind ? String(r.kind) : undefined,
      marketId: r.marketId !== undefined ? String(r.marketId) : undefined,
    }));
  } catch {
    return [];
  }
}

/** Pure decision for agent A: edge of the logistic prob vs the pool implied prob. */
export function decideA(pUp: number, poolUp: number, edgeFloor: number): Side | null {
  if (pUp - poolUp >= edgeFloor) return "UP";
  if (poolUp - pUp >= edgeFloor) return "DOWN";
  return null;
}

/** Pure decision for agent B: rule must trigger and the all-in price must be affordable. */
export function decideB(
  triggered: boolean,
  side: Side | null,
  poolUp: number,
  maxPricePaid: number,
): Side | null {
  if (!triggered || !side) return null;
  const price = side === "UP" ? poolUp : 1 - poolUp;
  return price <= maxPricePaid ? side : null;
}

export function participationKey(roundId: string, agent: AgentId, pair = "SOL/USD"): string {
  // SOL/USD keeps the legacy key shape so existing state files and receipts
  // stay valid; any future pair gets its own namespace.
  return pair === "SOL/USD" ? `${roundId}-${agent}` : `${pair}:${roundId}-${agent}`;
}

/**
 * SOL/USD-only admission guard. The agents' models are trained on SOL Coinbase
 * candles — running them on BTC/ETH/XAU/EUR rounds would be silent garbage
 * trading, so until multi-pair models exist only canonical SOL/USD production
 * rounds pass: pair absent or "SOL/USD", never lab rounds, and when a name is
 * present it must be the canonical "ODDSAY SOL/USD …" label (or the canonical
 * marketId === roundId identity for pre-label files).
 */
export function isEligibleSolRound(r: RoundRow): boolean {
  if (r.pair !== undefined && r.pair !== "SOL/USD") return false;
  if (r.kind === "lab") return false;
  if (r.name) {
    if (r.name.includes(" lab ")) return false;
    if (!r.name.startsWith("ODDSAY SOL/USD ")) {
      const canonical = r.marketId !== undefined && r.marketId === r.roundId;
      if (!canonical) return false;
    }
  }
  return true;
}

interface ParticipationState {
  roundId: string;
  agent: AgentId;
  market: string;
  // "submitted" is the crash-safe intermediate: the swap transaction was
  // accepted by the network for processing but confirmation never finished
  // (process death, or a throw before the state upgrade). It is reconciled
  // at the start of every tick into either "traded" or "skipped".
  decision: "traded" | "skipped" | "submitted";
  side?: Side;
  pUp?: number;
  poolUp?: number;
  sizeUsdc?: number;
  signature?: string;
  commitmentSha256?: string;
  poolQuoteOutMicro?: number;
  receiptsPending?: boolean;
  reason?: string;
  at: number;
  claimed?: boolean;
  claimSignature?: string;
}

const logLine = (msg: string) => console.log(`[${new Date().toISOString()}] [lane] ${msg}`);

/**
 * State records gate both idempotency and claim recovery, so a half-written
 * file is worse than a missing one: the JSON parse failure skips the round
 * forever. Write to a sibling temp file and rename atomically — a crash then
 * leaves either the previous complete record or the new one, never a partial.
 */
function writeFileAtomic(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, data, "utf8");
  renameSync(tmp, file);
}

/**
 * One shared connection for the whole daemon lifetime. Creating a Connection
 * per 30s tick used to leak a permanent rpc-websockets reconnect loop per tick
 * the moment any send/confirm touched it; submission is now HTTP-only and the
 * connection object is reused across ticks.
 */
let sharedConn: Connection | null = null;
function sharedConnection(): Connection {
  if (!sharedConn) {
    sharedConn = new Connection(
      process.env.RPC_URL ?? "https://api.devnet.solana.com",
      "confirmed",
    );
  }
  return sharedConn;
}

export async function daemonTick(cfg: DaemonConfig): Promise<void> {
  const log = cfg.log ?? logLine;
  const conn = sharedConnection();
  mkdirSync(cfg.stateDir, { recursive: true });
  mkdirSync(cfg.receiptsDir, { recursive: true });

  const rounds = readRoundsFile(cfg.roundsFile);
  if (rounds.length === 0) {
    log("rounds file empty or unreadable; idle tick");
    return;
  }
  const now = nowSec();
  const solRounds = rounds.filter(isEligibleSolRound);
  const openRounds = solRounds.filter((r) => r.status === "open" && r.endTs > now + 90 && r.market);
  const settled = solRounds.filter(
    (r) => (r.status === "claimed" || r.status === "resolved") && r.winner,
  );

  const walletA = await loadWallet(cfg.keysDir, "A");
  const walletB = await loadWallet(cfg.keysDir, "B");
  const walletFor = (agent: AgentId) => (agent === "A" ? walletA : walletB);
  const clients: Record<AgentId, PmAmmClient> = {
    A: makeClient(conn, walletA),
    B: makeClient(conn, walletB),
  };
  const pubkeys: Record<AgentId, string> = {
    A: walletA.publicKey.toBase58(),
    B: walletB.publicKey.toBase58(),
  };

  // ---- claims first: never leave winnings idle ----
  for (const file of readdirSync(cfg.stateDir).filter((f) => f.endsWith(".json"))) {
    try {
      const st = JSON.parse(readFileSync(join(cfg.stateDir, file), "utf8")) as ParticipationState;
      if (st.decision === "submitted" && st.signature) {
        // A previous tick submitted this swap but never recorded the outcome.
        // Reconcile: confirmed/finalized upgrades to traded; a definite error
        // or a round that settled with the signature still unknown means the
        // transaction expired long before settlement and never landed.
        let statusErrored = false;
        const status = await conn
          // searchTransactionHistory: after a restart the recent-status cache
          // no longer covers the signature — without this a finalized swap
          // reads as null and would be misfiled as never-landed.
          .getSignatureStatuses([st.signature], { searchTransactionHistory: true })
          .then((r) => r.value[0])
          .catch(() => {
            statusErrored = true;
            return null;
          });
        if (statusErrored) {
          // A failed RPC read proves nothing about the transaction — retry
          // next tick rather than deciding on a network error.
          continue;
        }
        if (
          status &&
          !status.err &&
          (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")
        ) {
          st.decision = "traded";
          st.reason = `${st.reason ?? ""} reconciled-after-submit`.trim();
          // Evidence before the state upgrade where possible, but a receipt
          // write failure must never bar the claim path: the fill receipt is
          // audit, the claim is money. On failure the state still upgrades
          // with receiptsPending, and every later tick retries the evidence.
          const key = file.replace(/\.json$/, "");
          try {
            writeCanonical(join(cfg.receiptsDir, `${key}-fill.json`), { ...st });
            updateScoreboard(cfg.receiptsDir, st);
          } catch (err) {
            st.receiptsPending = true;
            log(
              `${st.agent} round ${st.roundId}: receipt write failed, flagged for repair: ${err}`,
            );
          }
          writeFileAtomic(join(cfg.stateDir, file), JSON.stringify(st, null, 2));
          log(`${st.agent} round ${st.roundId}: submitted swap reconciled as TRADED`);
        } else if (status?.err) {
          st.decision = "skipped";
          st.reason = `reconciled: transaction failed ${stringifyRpcValue(status.err).slice(0, 80)}`;
          writeFileAtomic(join(cfg.stateDir, file), JSON.stringify(st, null, 2));
          continue;
        } else {
          const round = settled.find((r) => r.market === st.market);
          if (round) {
            st.decision = "skipped";
            st.reason = "reconciled: submitted transaction never confirmed before settlement";
            writeFileAtomic(join(cfg.stateDir, file), JSON.stringify(st, null, 2));
          }
          continue;
        }
      }
      // Receipt repair sits ABOVE the claim filter: a record that already
      // claimed while its evidence was still unwritable would otherwise never
      // get repaired, permanently missing its fill receipt.
      if (st.decision === "traded" && st.receiptsPending) {
        try {
          const key = file.replace(/\.json$/, "");
          writeCanonical(join(cfg.receiptsDir, `${key}-fill.json`), { ...st });
          updateScoreboard(cfg.receiptsDir, st);
          st.receiptsPending = false;
          writeFileAtomic(join(cfg.stateDir, file), JSON.stringify(st, null, 2));
          log(`${st.agent} round ${st.roundId}: receipt evidence repaired`);
        } catch {
          // Still unwritable — retry next tick; the claim path below proceeds
          // regardless because evidence must never block money recovery.
        }
      }
      if (st.decision !== "traded" || st.claimed || !st.side) continue;
      const round = settled.find((r) => r.market === st.market);
      if (!round) continue;
      const won =
        (round.winner === "yes" && st.side === "UP") ||
        (round.winner === "no" && st.side === "DOWN");
      if (!won) {
        st.claimed = true;
        st.reason = `${st.reason ?? ""} lost-${round.winner}`.trim();
        writeFileAtomic(join(cfg.stateDir, file), JSON.stringify(st, null, 2));
        log(`${st.agent} round ${st.roundId}: position lost (${round.winner}), no claim`);
        continue;
      }
      const sig = await claimWinningsHttp(
        clients[st.agent],
        conn,
        walletFor(st.agent),
        new PublicKey(st.market),
      );
      st.claimed = true;
      st.claimSignature = sig;
      writeFileAtomic(join(cfg.stateDir, file), JSON.stringify(st, null, 2));
      writeCanonical(join(cfg.receiptsDir, `${st.roundId}-${st.agent}-claim.json`), {
        roundId: st.roundId,
        agent: st.agent,
        market: st.market,
        side: st.side,
        claimSignature: sig,
        at: nowSec(),
      });
      log(`${st.agent} round ${st.roundId}: CLAIMED winnings ${sig.slice(0, 16)}…`);
    } catch (err) {
      log(`claim scan warning: ${err instanceof Error ? err.message : err}`);
    }
  }

  if (openRounds.length === 0) {
    log("no open rounds with enough time left; idle tick");
    return;
  }

  // ---- candles + model, refreshed per tick, tolerant of failure ----
  let candles: Candle[] = [];
  try {
    const end = nowSec();
    candles = await fetchCoinbaseCandles(900, end - 7 * 86400, end);
  } catch (err) {
    log(`coinbase fetch failed: ${err instanceof Error ? err.message : err}; idle tick`);
    return;
  }
  if (candles.length < MIN_CANDLES + 2) {
    log(`only ${candles.length} candles; idle tick`);
    return;
  }

  let model: LogisticModel | null = null;
  try {
    const samples = buildSamples(candles);
    if (samples.x.length > 40) model = train(samples.x, samples.y);
  } catch (err) {
    log(`model training warning: ${err instanceof Error ? err.message : err}`);
  }

  for (const round of openRounds) {
    for (const agent of ["A", "B"] as const) {
      const key = participationKey(round.roundId, agent);
      const stateFile = join(cfg.stateDir, `${key}.json`);
      if (existsSync(stateFile)) continue; // idempotency: one participation per round per agent
      try {
        let idx: number;
        try {
          idx = lastClosedIndex(candles, nowSec());
        } catch {
          continue;
        }
        if (idx < MIN_CANDLES) {
          log(`${agent} round ${round.roundId}: insufficient candle history, skip`);
          writeFileAtomic(
            stateFile,
            JSON.stringify(
              {
                roundId: round.roundId,
                agent,
                market: round.market,
                decision: "skipped",
                reason: "insufficient-candles",
                at: nowSec(),
              } satisfies ParticipationState,
              null,
              2,
            ),
          );
          continue;
        }
        const client = clients[agent];
        const marketPk = new PublicKey(round.market);
        const market = await client.fetchMarket(toLegacyPublicKey(marketPk));
        if (!market) throw new Error("market account not found on-chain");
        const pool = marketState(market, nowSec());
        if (pool.secondsLeft < 60) {
          log(`${agent} round ${round.roundId}: only ${pool.secondsLeft}s left, skip`);
          writeFileAtomic(
            stateFile,
            JSON.stringify(
              {
                roundId: round.roundId,
                agent,
                market: round.market,
                decision: "skipped",
                reason: "too-late",
                at: nowSec(),
              } satisfies ParticipationState,
              null,
              2,
            ),
          );
          continue;
        }

        let side: Side | null = null;
        let pUp: number | undefined;
        let rationale = "";
        if (agent === "A") {
          if (!model) {
            writeFileAtomic(
              stateFile,
              JSON.stringify(
                {
                  roundId: round.roundId,
                  agent,
                  market: round.market,
                  decision: "skipped",
                  reason: "model-unavailable",
                  at: nowSec(),
                } satisfies ParticipationState,
                null,
                2,
              ),
            );
            continue;
          }
          const features = featuresAt(candles, idx);
          pUp = Math.min(Math.max(predict(model, features), 0.01), 0.99);
          side = decideA(pUp, pool.price, cfg.edgeFloor);
          rationale = `logistic p(UP)=${round6(pUp)} vs pool ${round6(pool.price)} edge floor ${cfg.edgeFloor}`;
        } else {
          const rule = ruleDecide(candles, idx, DEFAULT_RULES);
          side = decideB(
            rule.triggered,
            rule.triggered ? rule.side : null,
            pool.price,
            cfg.maxPricePaid,
          );
          pUp = rule.triggered ? (rule.side === "UP" ? 0.62 : 0.38) : 0.5;
          rationale = `rules: ${rule.rules.join("; ")} -> ${rule.triggered ? rule.side : "flat"}`;
        }

        if (!side) {
          // No edge right now: do NOT persist — the pool price moves during the
          // round and the next tick re-evaluates. Idempotency covers trades.
          log(`${agent} round ${round.roundId}: no edge / not triggered, re-check next tick`);
          continue;
        }

        const bal = await balances(conn, new PublicKey(pubkeys[agent]));
        if ((bal.usdc ?? 0) < cfg.sizeUsdc || bal.sol < 0.002) {
          writeFileAtomic(
            stateFile,
            JSON.stringify(
              {
                roundId: round.roundId,
                agent,
                market: round.market,
                decision: "skipped",
                reason: `underfunded usdc=${bal.usdc} sol=${round6(bal.sol)}`,
                at: nowSec(),
              } satisfies ParticipationState,
              null,
              2,
            ),
          );
          log(
            `${agent} round ${round.roundId}: underfunded (usdc=${bal.usdc}, sol=${round6(bal.sol)}), skip`,
          );
          continue;
        }

        // ---- pre-commitment BEFORE signing anything ----
        const amountInMicro = Math.round(cfg.sizeUsdc * 1e6);
        const quote = quoteSwap(market, side === "UP" ? "usdcToYes" : "usdcToNo", amountInMicro);
        const minOut = minOutput(quote, 100);
        const commitment = {
          roundId: round.roundId,
          agent,
          agentName: agent === "A" ? "model-agent" : "rule-bot",
          market: round.market,
          side,
          pUp: round6(pUp ?? 0.5),
          poolUp: round6(pool.price),
          sizeUsdc: cfg.sizeUsdc,
          amountInMicro,
          minOutMicro: minOut,
          secondsLeft: pool.secondsLeft,
          rationale,
          producedAt: new Date().toISOString(),
        };
        const commitmentFile = join(cfg.receiptsDir, `${key}-commitment.json`);
        writeCanonical(commitmentFile, commitment);
        const commitmentSha256 = sha256Hex(canonicalJson(commitment));

        const direction = side === "UP" ? "usdcToYes" : "usdcToNo";
        const onSubmitted = (sig: string) => {
          const pending: ParticipationState = {
            roundId: round.roundId,
            agent,
            market: round.market,
            decision: "submitted",
            side,
            pUp: round6(pUp ?? 0.5),
            poolUp: round6(pool.price),
            sizeUsdc: cfg.sizeUsdc,
            signature: sig,
            commitmentSha256,
            poolQuoteOutMicro: quote.out,
            at: nowSec(),
          };
          writeFileAtomic(stateFile, JSON.stringify(pending, null, 2));
        };
        const signature = await swapHttp(
          client,
          conn,
          walletFor(agent),
          marketPk,
          direction,
          amountInMicro,
          minOut,
          onSubmitted,
        );
        const st: ParticipationState = {
          roundId: round.roundId,
          agent,
          market: round.market,
          decision: "traded",
          side,
          pUp: round6(pUp ?? 0.5),
          poolUp: round6(pool.price),
          sizeUsdc: cfg.sizeUsdc,
          signature,
          commitmentSha256,
          at: nowSec(),
        };
        writeFileAtomic(stateFile, JSON.stringify(st, null, 2));
        writeCanonical(join(cfg.receiptsDir, `${key}-fill.json`), {
          ...st,
          poolQuoteOutMicro: quote.out,
        });
        updateScoreboard(cfg.receiptsDir, st);
        log(
          `${agent} round ${round.roundId}: TRADED ${side} ${cfg.sizeUsdc} mUSDC sig=${signature.slice(0, 16)}…`,
        );
      } catch (err) {
        log(`${agent} round ${round.roundId} error: ${err instanceof Error ? err.message : err}`);
        if (!existsSync(stateFile)) {
          writeFileAtomic(
            stateFile,
            JSON.stringify(
              {
                roundId: round.roundId,
                agent,
                market: round.market,
                decision: "skipped",
                reason: `error: ${err instanceof Error ? err.message.slice(0, 120) : err}`,
                at: nowSec(),
              } satisfies ParticipationState,
              null,
              2,
            ),
          );
        } else {
          // A "submitted" record exists: the swap is live on-chain and its
          // confirmation threw. Reconciliation on the next tick decides —
          // never downgrade it to a terminal skip here.
          log(`${agent} round ${round.roundId}: submitted swap pending reconciliation next tick`);
        }
      }
    }
  }
}

function updateScoreboard(receiptsDir: string, st: ParticipationState): void {
  const file = join(receiptsDir, "scoreboard.json");
  let board: { rounds: any[] } = { rounds: [] };
  try {
    if (existsSync(file)) board = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    board = { rounds: [] };
  }
  let row = board.rounds.find((r) => r.roundId === st.roundId);
  if (!row) {
    row = { roundId: st.roundId, market: st.market, A: {}, B: {} };
    board.rounds.push(row);
  }
  row[st.agent] = { side: st.side, sizeUsdc: st.sizeUsdc, signature: st.signature, pUp: st.pUp };
  writeFileAtomic(file, JSON.stringify(board, null, 2));
}

export async function runDaemon(cfg: DaemonConfig): Promise<void> {
  const log = cfg.log ?? logLine;
  log(`daemon start rounds=${cfg.roundsFile} state=${cfg.stateDir} keys=${cfg.keysDir}`);
  for (;;) {
    try {
      await daemonTick(cfg);
    } catch (err) {
      log(`tick error (isolated): ${err instanceof Error ? err.message : err}`);
    }
    await sleep(cfg.pollSecs * 1000);
  }
}
