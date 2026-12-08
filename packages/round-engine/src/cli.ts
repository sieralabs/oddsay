/**
 * ODDSAY round-engine CLI.
 *
 *   node dist/src/cli.js status
 *   node dist/src/cli.js recompute <roundId> [--verify-onchain]
 *   node dist/src/cli.js round        # queue + run the next 15m round now
 *   node dist/src/cli.js lab          # queue + run a 5m lab round now
 *   node dist/src/cli.js advance <roundId>
 *   node dist/src/cli.js recover-void <roundId>
 *   node dist/src/cli.js compact [--dry-run]  # compact rounds.json history safely
 *   node dist/src/cli.js keeper       # long-running keeper
 */
import { Keypair, PublicKey } from "@solana/web3.js";
import { Keeper } from "./keeper";
import {
  MarketOps,
  classifySignatureStatus,
  classifyTrackedTransactionStatus,
  decodeWinningSide,
} from "./market";
import { PythDevnetSource } from "./pyth";
import { RoundStore } from "./store";
import { ManualTradeIntent, RoundRecord, Side, recompute, roundKey, roundLabel } from "./rounds";
import {
  COLLATERAL_MINT,
  KEYPAIR_PATH,
  createConnection,
  RPC_URL,
  SEED_RAW,
  STATE_DIR,
  TRADE_MUSDC,
  KEEPER_LAB,
  loadKeypair,
  enabledPairs,
} from "./config";
import { stringifyRpcValue } from "./web3-v3";

async function readOnlyOps(): Promise<MarketOps> {
  // A random key is never used to sign; it only satisfies the MarketOps shape
  // while readOnlyClient performs public RPC reads.
  return new MarketOps(await Keypair.generate());
}

function sameKey(a: { toBase58(): string } | undefined, b: { toBase58(): string }): boolean {
  return a?.toBase58() === b.toBase58();
}

const VALUE_FLAGS = new Set(["--state", "--keypair", "--request-id"]);

/** Parse command tokens into value/boolean flags plus ordered positionals. */
export function parseCommandArgs(tokens: string[]): {
  flags: Map<string, string | true>;
  positionals: string[];
} {
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.startsWith("--")) {
      const equals = token.indexOf("=");
      const name = equals >= 0 ? token.slice(0, equals) : token;
      if (flags.has(name)) throw new Error(`duplicate option ${name}`);
      if (VALUE_FLAGS.has(name)) {
        let value: string | undefined;
        if (equals >= 0) {
          value = token.slice(equals + 1);
        } else {
          value = tokens[i + 1];
          i++;
        }
        if (value === undefined || value === "" || value.startsWith("--")) {
          throw new Error(`option ${name} requires an operand`);
        }
        flags.set(name, value);
      } else if (equals >= 0) {
        throw new Error(`option ${name} does not take an operand`);
      } else {
        flags.set(name, true);
      }
    } else {
      positionals.push(token);
    }
  }
  return { flags, positionals };
}

function flagValue(flags: Map<string, string | true>, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
}

function validateInvocationFlags(
  cmd: string,
  flags: Map<string, string | true>,
): string | undefined {
  const allowed = new Set(["--state", "--keypair"]);
  if (cmd === "trade") allowed.add("--request-id");
  if (cmd === "recompute") allowed.add("--verify-onchain");
  if (cmd === "compact") allowed.add("--dry-run");
  return [...flags.keys()].find((flag) => !allowed.has(flag));
}

function rpcHost(): string {
  try {
    return new URL(RPC_URL).host;
  } catch {
    return "configured-endpoint";
  }
}

function formatRaw6(raw: bigint): string {
  const negative = raw < 0n;
  const abs = negative ? -raw : raw;
  const whole = abs / 1_000_000n;
  const frac = (abs % 1_000_000n).toString().padStart(6, "0");
  return `${negative ? "-" : ""}${whole}.${frac}`;
}

/** Replace a stale in-memory round with the full fresh store row, preserving object identity. */
function replaceRecordContents(target: RoundRecord, source: RoundRecord): void {
  for (const key of Object.keys(target)) {
    if (!(key in source)) delete (target as unknown as Record<string, unknown>)[key];
  }
  Object.assign(target, source);
}

/** Mark a manual swap confirmed together with the slot floor downstream settlement must see. */
function noteManualTradeConfirmation(
  rec: RoundRecord,
  intent: ManualTradeIntent,
  slot: number,
): void {
  intent.status = "confirmed";
  intent.slot = slot;
  rec.lastManualTradeSlot = Math.max(rec.lastManualTradeSlot ?? 0, slot);
}

/** Reconcile persisted manual swap identities without submitting replacements. */
export async function reconcileManualTrades(
  ops: Pick<MarketOps, "signatureStatus" | "blockHeight">,
  store: RoundStore,
  rec: RoundRecord,
): Promise<{ recoveredConfirmed: ManualTradeIntent[]; pending: ManualTradeIntent[] }> {
  // Persistence can race a concurrent keeper write (especially around endTs).
  // Reconciliation is idempotent, so reload and retry the whole pass on conflict.
  for (let attempt = 0; ; attempt++) {
    try {
      return await reconcileManualTradesOnce(ops, store, rec);
    } catch (err) {
      const conflict = err instanceof Error && err.message.includes("round store conflict");
      if (!conflict || attempt >= 3) throw err;
      store.load();
      const fresh = store.get(rec.roundId);
      if (!fresh) throw err;
      replaceRecordContents(rec, fresh);
    }
  }
}

async function reconcileManualTradesOnce(
  ops: Pick<MarketOps, "signatureStatus" | "blockHeight">,
  store: RoundStore,
  rec: RoundRecord,
): Promise<{ recoveredConfirmed: ManualTradeIntent[]; pending: ManualTradeIntent[] }> {
  const recoveredConfirmed: ManualTradeIntent[] = [];
  for (const intent of rec.manualTrades ?? []) {
    if (intent.status !== "pending") continue;
    const tx = await classifyTrackedTransactionStatus(
      ops,
      intent.signature,
      intent.lastValidBlockHeight,
    );
    if (tx.state === "pending") continue;
    if (tx.state === "confirmed") {
      if (tx.slot === undefined) continue; // keep the exact identity pending until its slot is known
      noteManualTradeConfirmation(rec, intent, tx.slot);
      store.log(rec, "manual-trade", `${intent.side} recovered confirmed`, intent.signature);
      recoveredConfirmed.push(intent);
    } else if (tx.state === "failed") {
      intent.status = "failed";
      store.log(rec, "manual-trade-failed", stringifyRpcValue(tx.err), intent.signature);
    } else {
      intent.status = "expired";
      store.log(
        rec,
        "manual-trade-expired",
        "signature was still unconfirmed after expiry grace",
        intent.signature,
      );
    }
  }
  const pending = (rec.manualTrades ?? []).filter((intent) => intent.status === "pending");
  return { recoveredConfirmed, pending };
}

/** Execute one manual swap with caller-supplied request-id idempotency and safe reconciliation. */
export async function executeManualTrade(
  ops: Pick<MarketOps, "trade" | "signatureStatus" | "blockHeight">,
  store: RoundStore,
  rec: RoundRecord,
  market: PublicKey,
  side: Side,
  musdc: number,
  requestId: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<{ exitCode: number; output: Record<string, unknown>; stderr?: string }> {
  const id = requestId.trim();
  if (!id) {
    return {
      exitCode: 2,
      output: {
        roundId: rec.roundId,
        error: "missing --request-id; supply a stable request ID for idempotent manual swaps",
      },
      stderr: "trade requires a non-empty --request-id <id>",
    };
  }

  // Always reconcile persisted intents first — even after the round ends — so a
  // timed-out swap that landed before endTs is never stranded in pending state.
  const { recoveredConfirmed, pending } = await reconcileManualTrades(ops, store, rec);
  if (pending.length > 0) {
    const unresolved = pending[0];
    return {
      exitCode: 1,
      output: {
        roundId: rec.roundId,
        requestId: unresolved.requestId,
        side: unresolved.side,
        musdc: unresolved.musdc,
        signature: unresolved.signature,
        status: "pending",
      },
      stderr: `manual trade ${unresolved.signature} is still inside its validity/confirmation window; not safe to retry yet`,
    };
  }

  if (rec.pendingTradeSide || rec.pendingTradeSignature) {
    return {
      exitCode: 1,
      output: {
        roundId: rec.roundId,
        requestId: id,
        executed: false,
        automaticPending: {
          side: rec.pendingTradeSide,
          signature: rec.pendingTradeSignature,
        },
      },
      stderr: "automatic keeper swap is still pending; refusing overlapping manual swap",
    };
  }

  // A requestId is bound to its first swap: reusing it with different parameters
  // is rejected regardless of the prior attempt's outcome (confirmed/failed/expired).
  const priorForId = (rec.manualTrades ?? []).find((intent) => intent.requestId === id);
  if (priorForId && (priorForId.side !== side || priorForId.musdc !== musdc)) {
    return {
      exitCode: 2,
      output: {
        roundId: rec.roundId,
        requestId: id,
        executed: false,
        requested: { side, musdc },
        existing: {
          side: priorForId.side,
          musdc: priorForId.musdc,
          signature: priorForId.signature,
          status: priorForId.status,
        },
        error: `requestId ${id} was already used for a different swap`,
      },
      stderr: `requestId ${id} already used for ${priorForId.side} ${priorForId.musdc}mUSDC (${priorForId.status}); use a new --request-id for ${side} ${musdc}mUSDC`,
    };
  }

  // If this exact requestId already confirmed (either previously or in this
  // reconciliation pass), return the existing confirmed result without sending again.
  const existingForId = [...(rec.manualTrades ?? [])]
    .reverse()
    .find((intent) => intent.requestId === id && intent.status === "confirmed");
  if (existingForId) {
    return {
      exitCode: 0,
      output: {
        roundId: rec.roundId,
        requestId: id,
        side: existingForId.side,
        musdc: existingForId.musdc,
        signature: existingForId.signature,
        status: "confirmed",
        recovered: true,
      },
    };
  }

  // A different prior pending swap just confirmed during reconciliation: never
  // report it as success for this new request and do not silently submit a second swap.
  if (recoveredConfirmed.length > 0) {
    return {
      exitCode: 1,
      output: {
        roundId: rec.roundId,
        requestId: id,
        executed: false,
        requested: { side, musdc },
        recoveredTrades: recoveredConfirmed.map((intent) => ({
          requestId: intent.requestId,
          side: intent.side,
          musdc: intent.musdc,
          signature: intent.signature,
          status: intent.status,
        })),
        error: "recovered prior manual swap confirmation; requested swap did not run",
      },
      stderr:
        "recovered a different prior manual swap confirmation; the requested swap did not run (rerun to submit)",
    };
  }

  // Enforce the live-round guard only for initiating a new swap.
  if (rec.status !== "open" || nowSec >= rec.endTs) {
    return {
      exitCode: 2,
      output: {
        roundId: rec.roundId,
        requestId: id,
        executed: false,
        status: rec.status,
        error: `round ${rec.roundId} is not live for trading`,
      },
      stderr: `round ${rec.roundId} is not live for trading`,
    };
  }

  let submitted: ManualTradeIntent | undefined;
  let trade: { signature: string; minOutputRaw: bigint; expected: number } | undefined;
  let tradeError: string | undefined;
  try {
    trade = await ops.trade(
      {
        market,
        side,
        musdc,
      },
      (signature, lastValidBlockHeight) => {
        const intent: ManualTradeIntent = {
          requestId: id,
          side,
          musdc,
          signature,
          lastValidBlockHeight,
          status: "pending",
          createdAt: Date.now(),
        };
        const prior = rec.manualTrades;
        rec.manualTrades = [...(prior ?? []), intent];
        try {
          // Persist the signed identity before submission; failure aborts the send.
          store.save(rec);
        } catch (saveErr) {
          rec.manualTrades = prior;
          throw saveErr;
        }
        submitted = intent;
      },
    );
  } catch (err) {
    tradeError = err instanceof Error ? err.message : String(err);
  }
  if (!trade) {
    return {
      exitCode: 1,
      output: {
        roundId: rec.roundId,
        requestId: id,
        side,
        musdc,
        signature: submitted?.signature,
        intentPersisted: !!submitted,
        error: tradeError,
      },
    };
  }

  const { signature, expected, minOutputRaw } = trade;
  let confirmedSlot: number | undefined;
  try {
    const observed = classifySignatureStatus(await ops.signatureStatus(signature));
    if (observed?.state === "confirmed") confirmedSlot = observed.slot;
  } catch {
    confirmedSlot = undefined;
  }
  if (confirmedSlot === undefined) {
    return {
      exitCode: 1,
      output: {
        roundId: rec.roundId,
        requestId: id,
        side,
        musdc,
        signature,
        status: "pending",
        intentPersisted: !!submitted,
        error: "confirmed swap slot is not yet available; reconcile before claiming or retrying",
      },
      stderr: `manual trade ${signature} landed, but its confirmed slot is unavailable; rerun with the same --request-id to reconcile`,
    };
  }
  if (submitted && submitted.signature === signature) {
    noteManualTradeConfirmation(rec, submitted, confirmedSlot);
  } else {
    const persisted = [...(rec.manualTrades ?? [])]
      .reverse()
      .find((intent) => intent.signature === signature);
    if (persisted) noteManualTradeConfirmation(rec, persisted, confirmedSlot);
  }
  let auditWrite = "ok";
  let auditError: string | undefined;
  const auditDetail = `${side} ${musdc}mUSDC expected=${expected.toFixed(0)} min=${minOutputRaw}`;
  try {
    store.log(rec, "manual-trade", auditDetail, signature);
  } catch (err) {
    auditError = err instanceof Error ? err.message : String(err);
    try {
      store.load();
      const fresh = store.get(rec.roundId);
      if (!fresh) throw new Error("round disappeared while retrying audit write");
      const freshIntent = [...(fresh.manualTrades ?? [])]
        .reverse()
        .find((intent) => intent.signature === signature);
      let intentChanged = false;
      if (freshIntent) {
        const beforeStatus = freshIntent.status;
        const beforeSlot = freshIntent.slot;
        const beforeFloor = fresh.lastManualTradeSlot;
        noteManualTradeConfirmation(fresh, freshIntent, confirmedSlot);
        intentChanged =
          beforeStatus !== freshIntent.status ||
          beforeSlot !== freshIntent.slot ||
          beforeFloor !== fresh.lastManualTradeSlot;
      } else if (submitted) {
        const confirmedIntent = { ...submitted, status: "confirmed" as const, slot: confirmedSlot };
        fresh.manualTrades = [...(fresh.manualTrades ?? []), confirmedIntent];
        fresh.lastManualTradeSlot = Math.max(fresh.lastManualTradeSlot ?? 0, confirmedSlot);
        intentChanged = true;
      }
      const alreadyLogged = fresh.history.some(
        (entry) => entry.event === "manual-trade" && entry.signature === signature,
      );
      if (!alreadyLogged) {
        store.log(fresh, "manual-trade", auditDetail, signature);
      } else if (intentChanged) {
        store.save(fresh);
      }
      auditWrite = "retried";
      auditError = undefined;
    } catch (retryErr) {
      auditWrite = "failed";
      auditError = retryErr instanceof Error ? retryErr.message : String(retryErr);
    }
  }
  return {
    exitCode: auditWrite === "failed" ? 1 : 0,
    output: {
      roundId: rec.roundId,
      requestId: id,
      side,
      musdc,
      signature,
      expected,
      minOutputRaw: minOutputRaw.toString(),
      auditWrite,
      auditError,
    },
    stderr:
      auditWrite === "failed"
        ? `manual trade confirmed as ${signature}, but only its audit write failed`
        : undefined,
  };
}

async function main(): Promise<void> {
  const cmd = process.argv[2] ?? "status";
  let invocation: ReturnType<typeof parseCommandArgs>;
  try {
    invocation = parseCommandArgs(process.argv.slice(3));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 2;
    return;
  }
  const unknownCommandFlag = validateInvocationFlags(cmd, invocation.flags);
  if (unknownCommandFlag) {
    console.error(`unknown option ${unknownCommandFlag} for ${cmd}`);
    process.exitCode = 2;
    return;
  }
  const stateDir =
    flagValue(invocation.flags, "--state") ?? process.env.ODDSAY_STATE_DIR ?? undefined;

  if (cmd === "price") {
    const snap = await new PythDevnetSource(createConnection()).read();
    console.log(
      JSON.stringify(
        {
          feedId: snap.feedId,
          price: snap.priceRaw.toString(),
          expo: snap.expo,
          conf: snap.confRaw.toString(),
          publishTime: snap.publishTime,
          ageSecs: Math.floor(Date.now() / 1000) - snap.publishTime,
          slot: snap.slot,
          accountSha256: snap.accountSha256,
        },
        null,
        2,
      ),
    );
    return;
  }

  const store = new RoundStore(stateDir ?? STATE_DIR);

  if (cmd === "recompute") {
    const roundId = Number(invocation.positionals[0]);
    const rec = store.get(roundId);
    if (!rec) {
      console.error(`round ${roundId} not found in store`);
      process.exitCode = 2;
      return;
    }
    const settlement = recompute(rec);
    if (invocation.flags.has("--verify-onchain")) {
      if (!rec.market) {
        console.log(
          JSON.stringify(
            {
              ...settlement,
              onchain: {
                verification: "not-verified",
                reason: "round has no stored market address",
              },
            },
            null,
            2,
          ),
        );
        return;
      }
      const ops = await readOnlyOps();
      const expectedMarket = ops.marketPda(rec.marketId);
      if (rec.market !== expectedMarket.toBase58()) {
        console.error(`stored market mismatch for round ${roundId}`);
        process.exitCode = 2;
        return;
      }
      const market = await ops.fetchMarket(expectedMarket);
      if (!market) {
        console.log(
          JSON.stringify(
            {
              ...settlement,
              onchain: {
                verification: "market-not-found",
                market: rec.market,
                resolved: false,
              },
            },
            null,
            2,
          ),
        );
        return;
      }
      if (
        market.marketId?.toString() !== rec.marketId.toString() ||
        Number(market.endTs?.toString()) !== rec.endTs ||
        !sameKey(market.collateralMint, COLLATERAL_MINT)
      ) {
        console.error(`on-chain market binding mismatch for round ${roundId}`);
        process.exitCode = 2;
        return;
      }
      const onchainWinner = market.resolved ? decodeWinningSide(market.winningSide) : undefined;
      console.log(
        JSON.stringify(
          {
            ...settlement,
            onchain: {
              verification: market.resolved
                ? settlement.recomputedWinner !== undefined && onchainWinner !== undefined
                  ? "verified"
                  : "comparison-unavailable"
                : "market-unresolved",
              market: rec.market,
              resolved: market.resolved,
              winner: onchainWinner,
              matchesRecomputed:
                settlement.recomputedWinner === undefined || onchainWinner === undefined
                  ? undefined
                  : onchainWinner === settlement.recomputedWinner,
            },
          },
          null,
          2,
        ),
      );
    } else {
      console.log(JSON.stringify(settlement, null, 2));
    }
    return;
  }

  if (cmd === "status") {
    await status(store);
    return;
  }

  if (cmd === "compact") {
    const result = store.compact({ dryRun: invocation.flags.has("--dry-run") });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (cmd === "trade") {
    if (invocation.positionals.length < 1 || invocation.positionals.length > 3) {
      console.error("usage: trade <roundId> [yes|no] [musdc] --request-id <id>");
      process.exitCode = 2;
      return;
    }
    const sideArg = invocation.positionals[1] ?? "yes";
    if (sideArg !== "yes" && sideArg !== "no") {
      console.error(`invalid side ${sideArg}; expected yes or no`);
      process.exitCode = 2;
      return;
    }
    const rawMusdc = invocation.positionals[2] ?? "1";
    if (!Number.isFinite(Number(rawMusdc)) || Number(rawMusdc) <= 0) {
      console.error(`invalid trade amount ${rawMusdc}; expected a positive number`);
      process.exitCode = 2;
      return;
    }
    if (!String(invocation.flags.get("--request-id") ?? "").trim()) {
      console.error("trade requires --request-id <id> for idempotent retries");
      process.exitCode = 2;
      return;
    }
  }

  const ops = new MarketOps(
    await loadKeypair(flagValue(invocation.flags, "--keypair") ?? KEYPAIR_PATH),
  );
  if (cmd === "balances") {
    await ops.assertSixDecimalCollateral();
    const b = await ops.balances();
    console.log(
      JSON.stringify(
        {
          wallet: ops.payerPubkey.toBase58(),
          sol: b.solLamports / 1e9,
          musdc: formatRaw6(b.musdcRaw),
          musdcRaw: b.musdcRaw.toString(),
          seedMusdc: formatRaw6(SEED_RAW),
          seedRaw: SEED_RAW.toString(),
        },
        null,
        2,
      ),
    );
    return;
  }

  const pyth = new PythDevnetSource(ops.connection);
  const pairs = enabledPairs((msg) => console.warn(`[keeper] ${msg}`));
  const pythByPair: Record<string, PythDevnetSource> = {};
  for (const asset of pairs) {
    if (asset.pair === "SOL/USD") continue;
    pythByPair[asset.pair] = new PythDevnetSource(ops.connection, asset.pythAccount, asset.feedId);
  }
  if (pairs.length > 1) {
    console.log(`[keeper] multi-asset pairs enabled: ${pairs.map((a) => a.pair).join(", ")}`);
  }
  const keeper = new Keeper(ops, pyth, store, {
    tradeMusdc: TRADE_MUSDC,
    lab: KEEPER_LAB,
    pairs,
    pythByPair,
  });

  if (cmd === "keeper") {
    console.log(`[keeper] start rpc=${rpcHost()} wallet=${ops.payerPubkey.toBase58()}`);
    await keeper.runForever();
    return;
  }

  if (cmd === "round" || cmd === "lab") {
    const now = Math.floor(Date.now() / 1000);
    const rec = cmd === "lab" ? keeper.queueLab(now) : keeper.queueNext(now);
    if (!rec) {
      console.error("nothing to queue (round already exists)");
      process.exitCode = 1;
      return;
    }
    const wait = Math.max(0, rec.T - now);
    console.log(`[${cmd}] queued ${rec.name} roundId=${rec.roundId} in ${wait}s`);
    let timedOut = false;
    while (true) {
      const nowSec = Math.floor(Date.now() / 1000);
      const passPromise = keeper.dispatchPass(undefined, rec.roundId);
      void passPromise.then((pass) => {
        if (pass.touched.length) console.log(`[${cmd}] ${pass.touched.join(", ")}`);
      });
      const cur = store.get(rec.roundId);
      if (cur && ["claimed", "void", "unresolvable"].includes(cur.status)) break;
      if (nowSec > rec.endTs + 900) {
        timedOut = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 5000));
    }
    const done = store.get(rec.roundId);
    console.log(JSON.stringify(done ? recompute(done) : null, null, 2));
    if (timedOut) {
      console.error(`[${cmd}] deadline expired before a terminal state`);
      process.exitCode = 1;
    }
    if (done?.status === "unresolvable") {
      console.error(`[${cmd}] oracle proof verification exhausted; manual advance may retry`);
      process.exitCode = 1;
    }
    if (done?.status === "void" && (done.voidRecoveryPending || done.pendingTradeSide)) {
      console.error(`[${cmd}] void collateral recovery is still pending`);
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === "trade") {
    let parsed: ReturnType<typeof parseCommandArgs>;
    try {
      parsed = parseCommandArgs(process.argv.slice(3));
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 2;
      return;
    }
    const unknownFlag = [...parsed.flags.keys()].find((flag) => !VALUE_FLAGS.has(flag));
    if (unknownFlag) {
      console.error(`unknown option ${unknownFlag} for trade`);
      process.exitCode = 2;
      return;
    }
    if (parsed.positionals.length < 1 || parsed.positionals.length > 3) {
      console.error("usage: trade <roundId> [yes|no] [musdc] --request-id <id>");
      process.exitCode = 2;
      return;
    }
    const roundId = Number(parsed.positionals[0]);
    const sideArg = parsed.positionals[1] ?? "yes";
    if (sideArg !== "yes" && sideArg !== "no") {
      console.error(`invalid side ${sideArg}; expected yes or no`);
      process.exitCode = 2;
      return;
    }
    const side = sideArg;
    const rawMusdc = parsed.positionals[2] ?? "1";
    const musdc = Number(rawMusdc);
    if (!Number.isFinite(musdc) || musdc <= 0) {
      console.error(`invalid trade amount ${rawMusdc}; expected a positive number`);
      process.exitCode = 2;
      return;
    }
    const requestId = String(parsed.flags.get("--request-id") ?? "").trim();
    if (!requestId) {
      console.error("trade requires --request-id <id> for idempotent retries");
      process.exitCode = 2;
      return;
    }
    const rec = store.get(roundId);
    if (!rec) {
      console.error(`round ${roundId} not found`);
      process.exitCode = 2;
      return;
    }
    const expectedMarket = ops.marketPda(rec.marketId);
    if (rec.market !== expectedMarket.toBase58()) {
      console.error(`stored market mismatch for round ${roundId}`);
      process.exitCode = 2;
      return;
    }
    const onchain = await ops.fetchMarket(expectedMarket);
    if (
      !onchain ||
      !sameKey(onchain.authority, ops.payerPubkey) ||
      !sameKey(onchain.collateralMint, COLLATERAL_MINT) ||
      onchain.marketId?.toString() !== rec.marketId.toString() ||
      Number(onchain.endTs?.toString()) !== rec.endTs
    ) {
      console.error(`on-chain market binding mismatch for round ${roundId}`);
      process.exitCode = 2;
      return;
    }
    const outcome = await executeManualTrade(
      ops,
      store,
      rec,
      expectedMarket,
      side,
      musdc,
      requestId,
    );
    console.log(JSON.stringify(outcome.output, null, 2));
    if (outcome.stderr) console.error(outcome.stderr);
    if (outcome.exitCode !== 0) process.exitCode = outcome.exitCode;
    return;
  }

  if (cmd === "advance") {
    const roundId = Number(invocation.positionals[0]);
    const rec = store.get(roundId);
    if (!rec) {
      console.error(`round ${roundId} not found`);
      process.exitCode = 2;
      return;
    }
    if (rec.oracleProofHaltedTs !== undefined || rec.oracleProofRetryAfterTs !== undefined) {
      rec.oracleProofAttempts = undefined;
      rec.oracleProofRetryAfterTs = undefined;
      rec.oracleProofHaltedTs = undefined;
      rec.oracleProofHaltReason = undefined;
      store.save(rec);
    }
    const pass = await keeper.pass(undefined, roundId);
    const key = roundKey(rec.pair, roundId);
    if (pass.failures[key] || pass.conflicts.includes(key)) {
      console.error(
        `advance failed for round ${roundId}: ${pass.failures[key] ?? "store revision conflict"}`,
      );
      process.exitCode = 1;
      return;
    }
    console.log(pass.touched.length ? `advanced: ${pass.touched.join(", ")}` : "no action needed");
    return;
  }

  if (cmd === "recover-void") {
    const roundId = Number(invocation.positionals[0]);
    const rec = store.get(roundId);
    if (!rec) {
      console.error(`round ${roundId} not found`);
      process.exitCode = 2;
      return;
    }
    if (rec.status !== "void") {
      console.error(`round ${roundId} is ${rec.status}; recover-void requires a void round`);
      process.exitCode = 2;
      return;
    }
    const expected = ops.marketPda(rec.marketId);
    if (rec.market !== expected.toBase58()) {
      console.error(`stored market mismatch for round ${roundId}`);
      process.exitCode = 2;
      return;
    }
    if (rec.voidRecoveryPending === undefined) {
      // Restored/legacy void rows may lack the flag entirely. An explicit operator
      // recovery command must still inspect LP shares and redeemable inventory once;
      // saved signatures below prevent completed legs from being sent again.
      rec.voidRecoveryPending = true;
      store.save(rec);
    }
    const keeper = new Keeper(ops, new PythDevnetSource(createConnection()), store, {});
    let result = await keeper.pass(undefined, roundId);
    const key = roundKey(rec.pair, roundId);
    if (result.conflicts.includes(key)) {
      // Retry once against the reloaded store; confirmed transactions are not
      // resubmitted because their exact signatures are reconciled first.
      result = await keeper.pass(undefined, roundId);
    }
    store.load();
    const fresh = store.get(roundId) ?? rec;
    const failure = result.failures[key];
    console.log(
      JSON.stringify(
        {
          roundId,
          touched: result.touched.includes(fresh.name),
          withdrawSignature: fresh.voidWithdrawSignature,
          redeemSignature: fresh.voidRedeemSignature,
          pendingWithdrawSignature: fresh.pendingVoidWithdrawSignature,
          pendingRedeemSignature: fresh.pendingVoidRedeemSignature,
          pendingTradeSignature: fresh.pendingTradeSignature,
          recoveryPending: fresh.voidRecoveryPending ?? false,
          recoveryError: failure ?? fresh.voidRecoveryError,
        },
        null,
        2,
      ),
    );
    if (
      failure ||
      result.conflicts.includes(key) ||
      fresh.voidRecoveryPending ||
      fresh.pendingTradeSide
    ) {
      process.exitCode = 1;
    }
    return;
  }

  console.error(`unknown command: ${cmd}`);
  process.exitCode = 2;
}

async function status(store: RoundStore): Promise<void> {
  const rounds = store.load();
  if (!rounds.length) {
    console.log("no rounds in store");
    return;
  }
  const ops = await readOnlyOps();
  const latestByTime = [...rounds].sort((a, b) => a.T - b.T || a.roundId - b.roundId).slice(-20);
  for (const r of latestByTime) {
    let onchain = "";
    if (r.market) {
      try {
        const m = await ops.fetchMarket(new PublicKey(r.market));
        if (m) {
          onchain = ` onchain=${m.resolved ? "resolved" : "live"} endTs=${m.endTs} reserves=${m.reserveYes}/${m.reserveNo}`;
        }
      } catch {
        onchain = " onchain=unreadable";
      }
    }
    const s = recompute(r);
    console.log(
      `#${r.roundId} ${roundLabel(r.T)} ${r.status}${s.winner ? ` winner=${s.winner}` : ""}` +
        `${r.oracleProofHaltedTs ? " oracle-proof=halted" : ""}` +
        ` open=${s.open?.price ?? "-"} close=${s.close?.price ?? "-"}${onchain}`,
    );
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
