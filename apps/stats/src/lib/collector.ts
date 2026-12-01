/**
 * Server-side stats collector. Reads ODDSAY rounds and their transaction
 * history from Solana devnet via the public RPC, indexes swaps / resolutions /
 * claims once per transaction, and serves aggregates from an in-memory
 * snapshot persisted to disk so a cold server start is fast.
 *
 * Honesty rules baked in: every figure comes from chain; nothing is invented;
 * the page labels everything devnet and never presents test trades as paying
 * demand.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Connection, PublicKey } from "@solana/web3.js";
import { PmAmmClient } from "@pm-amm/sdk";
import {
  CACHE_DIR,
  MUSDC_MINT,
  PM_AMM_PROGRAM_ID,
  REFRESH_MS,
  RPC_URL,
  cohortOf,
  getCohortConfig,
  type Cohort,
} from "./config";
import { rpc, mapWithConcurrency, rpcStats } from "./rpc";
import { decodeTransaction, swapMetricsFrom, winnerOfSide, bindCoder } from "./decode";
import type {
  ClaimRecord,
  CohortStats,
  LpRecord,
  ResolveRecord,
  RoundMarket,
  RoundView,
  Snapshot,
  SwapRecord,
} from "./types";
import { loadProofs, type ProofIndex } from "./proofStore";

const CACHE_FILENAME = "oddsay-stats-cache.json";
const MAX_SIGNATURES_PER_MARKET = 1000;
const TX_FETCH_CONCURRENCY = 4;

interface CacheShape {
  savedAt: string;
  markets: RoundMarket[];
  processed: Array<[string, string[]]>;
  swaps: SwapRecord[];
  liquidity: LpRecord[];
  resolves: Array<[string, ResolveRecord]>;
  claims: Array<[string, ClaimRecord]>;
}

interface DecodedInstructionLike {
  name: string;
  data: Record<string, unknown>;
  accounts: string[];
  outerIndex: number;
}

function accountNamesOf(client: PmAmmClient, instructionName: string): string[] {
  const program = client.program as unknown as {
    idl: { instructions: Array<{ name: string; accounts: Array<{ name: string }> }> };
  };
  const def = program.idl.instructions.find((ix) => ix.name === instructionName);
  return def ? def.accounts.map((a) => a.name) : [];
}

class StatsCollector {
  private readonly client: PmAmmClient;
  private readonly cacheDir: string;
  private readonly swapAccountNames: string[];
  private readonly claimAccountNames: string[];
  private readonly depositAccountNames: string[];

  private markets = new Map<string, RoundMarket>();
  private processed = new Map<string, Set<string>>();
  private swaps: SwapRecord[] = [];
  private liquidity: LpRecord[] = [];
  private resolves = new Map<string, ResolveRecord>();
  private claims = new Map<string, ClaimRecord>();

  private started = false;
  private syncing = false;
  private syncedOnce = false;
  private lastSyncAt: Date | null = null;
  private syncError: string | null = null;
  private proofIndex: ProofIndex | null = null;
  private persistQueued = false;

  constructor() {
    const connection = new Connection(RPC_URL, { commitment: "confirmed" });
    this.client = PmAmmClient.readOnly(
      connection,
      new PublicKey(PM_AMM_PROGRAM_ID),
      new PublicKey(MUSDC_MINT),
    );
    bindCoder(this.client);
    this.swapAccountNames = accountNamesOf(this.client, "swap");
    this.claimAccountNames = accountNamesOf(this.client, "claimWinnings");
    this.depositAccountNames = accountNamesOf(this.client, "depositLiquidity");
    this.cacheDir = CACHE_DIR || path.join(process.cwd(), ".cache");
    void this.loadCache();
  }

  /** Start the background refresh loop (polls the RPC no more often than REFRESH_MS). */
  start(): void {
    if (this.started) return;
    this.started = true;
    const loop = async () => {
      await this.refresh();
      setTimeout(loop, REFRESH_MS);
    };
    void loop();
  }

  /** Wait (bounded) for the first completed sync - used on a fully cold start. */
  async ensureReady(maxWaitMs = 20_000): Promise<void> {
    this.start();
    const deadline = Date.now() + maxWaitMs;
    while (!this.syncedOnce && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  isSynced(): boolean {
    return this.syncedOnce;
  }

  private async refresh(): Promise<void> {
    if (this.syncing) return;
    this.syncing = true;
    try {
      await this.syncOnce();
      this.lastSyncAt = new Date();
      this.syncedOnce = true;
      this.syncError = null;
      void this.persist();
    } catch (error) {
      this.syncError = error instanceof Error ? error.message : String(error);
    } finally {
      this.syncing = false;
    }
  }

  /** One sync cycle: refresh markets, then index unseen transactions per market. */
  private async syncOnce(): Promise<void> {
    const config = getCohortConfig();
    const creators = new Set(config.creatorWallets.map((w) => w));
    const all = await this.client.fetchAllMarkets(443);
    let oddsayCount = 0;
    for (const { publicKey, account } of all) {
      const authority = account.authority.toBase58();
      const name = Buffer.from(account.name).toString("utf8").replace(/\0+$/u, "");
      const isOddsay = creators.has(authority) || /^oddsay/iu.test(name);
      if (!isOddsay) continue;
      oddsayCount += 1;
      const pda = publicKey.toBase58();
      const market: RoundMarket = {
        marketPda: pda,
        marketId: account.marketId.toString(),
        authority,
        name,
        startTs: Number(account.startTs.toString()),
        endTs: Number(account.endTs.toString()),
        resolved: Boolean(account.resolved),
        winningSide: (account.winningSide as 0 | 1 | 2) ?? 0,
        initialPriceBps: account.initialPriceBps,
      };
      if (!this.markets.has(pda)) this.markets.set(pda, market);
      else this.markets.set(pda, market); // always take fresh on-chain state
      if (!this.processed.has(pda)) this.processed.set(pda, new Set());
    }
    if (oddsayCount === 0) {
      // No ODDSAY markets on chain yet - nothing else to index.
      return;
    }

    const pdas = [...this.markets.keys()];
    const sigLists = await mapWithConcurrency(pdas, 3, async (pda) => {
      const sigs = await rpc<Array<{ signature: string }>>("getSignaturesForAddress", [
        pda,
        { limit: MAX_SIGNATURES_PER_MARKET, commitment: "confirmed" },
      ]);
      return { pda, sigs: sigs ?? [] };
    });

    const pending: Array<{ pda: string; signature: string }> = [];
    for (const { pda, sigs } of sigLists) {
      const done = this.processed.get(pda) ?? new Set();
      for (const sig of sigs) {
        if (!done.has(sig.signature)) pending.push({ pda, signature: sig.signature });
      }
    }

    await mapWithConcurrency(pending, TX_FETCH_CONCURRENCY, async ({ pda, signature }) => {
      const done = this.processed.get(pda) ?? new Set();
      let tx: unknown = null;
      try {
        tx = await rpc<unknown>("getTransaction", [
          signature,
          { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" },
        ]);
      } catch {
        // Transient RPC failure: leave unprocessed so the next cycle retries.
        return;
      }
      done.add(signature);
      if (!tx) {
        // Pruned from the node's history - nothing to decode, never retry.
        return;
      }
      this.recordTx(pda, signature, tx);
    });
    for (const { pda } of sigLists) this.processed.set(pda, this.processed.get(pda) ?? new Set());
  }

  /** Decode one transaction and record swap / liquidity / resolve / claim events. */
  private recordTx(pda: string, signature: string, tx: unknown): void {
    const decoded = decodeTransaction(signature, tx);
    if (!decoded) return;
    if (decoded.failed) return;
    for (const instruction of decoded.instructions as DecodedInstructionLike[]) {
      switch (instruction.name) {
        case "swap": {
          const transfers = decoded.transfersByGroup.get(instruction.outerIndex) ?? [];
          const record = swapMetricsFrom(
            { ...instruction, accounts: instruction.accounts },
            transfers,
            this.swapAccountNames,
          );
          if (record && record.marketPda === pda) {
            record.signature = signature;
            record.blockTime = decoded.blockTime;
            this.swaps.push(record);
          }
          break;
        }
        case "depositLiquidity": {
          const named = new Map<string, string>();
          instruction.accounts.forEach((account, index) => {
            const name = this.depositAccountNames[index];
            if (name) named.set(name, account);
          });
          const wallet = named.get("signer");
          const amount = instruction.data.amount;
          if (wallet) {
            this.liquidity.push({
              signature,
              blockTime: decoded.blockTime,
              wallet,
              marketPda: pda,
              amountRaw: String(amount ?? "0"),
            });
          }
          break;
        }
        case "resolveMarket": {
          const winningSide = instruction.data.winningSide as Record<string, unknown> | undefined;
          const winner = winningSide && "yes" in winningSide ? "UP" : "DOWN";
          this.resolves.set(pda, { signature, blockTime: decoded.blockTime, winner });
          break;
        }
        case "claimWinnings": {
          const named = new Map<string, string>();
          instruction.accounts.forEach((account, index) => {
            const name = this.claimAccountNames[index];
            if (name) named.set(name, account);
          });
          const wallet = named.get("signer");
          if (wallet) this.claims.set(pda, { signature, blockTime: decoded.blockTime, wallet });
          break;
        }
        default:
          break;
      }
    }
  }

  /** Aggregate the current in-memory state into the published snapshot. */
  async snapshot(): Promise<Snapshot> {
    this.proofIndex = await loadProofs();
    const now = Math.floor(Date.now() / 1000);
    const rounds: RoundView[] = [];
    const totals = {
      rounds: 0,
      roundsLive: 0,
      roundsPending: 0,
      roundsResolved: 0,
      roundsClaimed: 0,
      swaps: 0,
      wallets: 0,
      volumeMusdc: 0,
      feesMusdc: 0,
      protocolFeesMusdc: 0,
      creatorFeesMusdc: 0,
    };
    const cohortAgg: Record<
      Cohort,
      CohortStats & { _wallets: Set<string>; _volume: bigint; _fees: bigint }
    > = {
      builder: {
        wallets: 0,
        swaps: 0,
        volumeMusdc: 0,
        feesMusdc: 0,
        _wallets: new Set(),
        _volume: 0n,
        _fees: 0n,
      },
      agent: {
        wallets: 0,
        swaps: 0,
        volumeMusdc: 0,
        feesMusdc: 0,
        _wallets: new Set(),
        _volume: 0n,
        _fees: 0n,
      },
      external: {
        wallets: 0,
        swaps: 0,
        volumeMusdc: 0,
        feesMusdc: 0,
        _wallets: new Set(),
        _volume: 0n,
        _fees: 0n,
      },
    };

    let totalVolume = 0n;
    let totalFees = 0n;
    let totalProtocolFees = 0n;
    let totalCreatorFees = 0n;
    const allWallets = new Set<string>();
    for (const swap of this.swaps) {
      totalVolume += BigInt(swap.volumeRaw);
      totalFees += BigInt(swap.feeRaw);
      totalProtocolFees += BigInt(swap.protocolFeeRaw);
      totalCreatorFees += BigInt(swap.creatorFeeRaw);
      allWallets.add(swap.wallet);
      const cohort = cohortOf(swap.wallet);
      const agg = cohortAgg[cohort];
      agg.swaps += 1;
      agg._volume += BigInt(swap.volumeRaw);
      agg._fees += BigInt(swap.feeRaw);
      agg._wallets.add(swap.wallet);
    }
    for (const deposit of this.liquidity) {
      allWallets.add(deposit.wallet);
      cohortAgg[cohortOf(deposit.wallet)]._wallets.add(deposit.wallet);
    }

    for (const market of this.markets.values()) {
      const resolve = this.resolves.get(market.marketPda) ?? null;
      const claim = this.claims.get(market.marketPda) ?? null;
      let status: RoundView["status"];
      if (market.resolved && claim) status = "claimed";
      else if (market.resolved) status = "resolved";
      else if (now < market.endTs) status = "live";
      else status = "pending";

      const roundSwaps = this.swaps.filter((s) => s.marketPda === market.marketPda);
      let volume = 0n;
      let fees = 0n;
      const roundWallets = new Set<string>();
      for (const swap of roundSwaps) {
        volume += BigInt(swap.volumeRaw);
        fees += BigInt(swap.feeRaw);
        roundWallets.add(swap.wallet);
      }
      for (const deposit of this.liquidity) {
        if (deposit.marketPda === market.marketPda) roundWallets.add(deposit.wallet);
      }

      totals.rounds += 1;
      if (status === "live") totals.roundsLive += 1;
      if (status === "pending") totals.roundsPending += 1;
      if (status === "resolved") totals.roundsResolved += 1;
      if (status === "claimed") totals.roundsClaimed += 1;

      rounds.push({
        roundId: roundIdOf(market),
        name: market.name,
        marketPda: market.marketPda,
        marketId: market.marketId,
        startTs: market.startTs,
        endTs: market.endTs,
        status,
        winner: market.resolved
          ? (winnerOfSide(market.winningSide) ?? resolve?.winner ?? null)
          : null,
        resolveTx: resolve?.signature ?? null,
        claimTx: claim?.signature ?? null,
        swaps: roundSwaps.length,
        volumeMusdc: toMusdc(volume),
        feesMusdc: toMusdc(fees),
        wallets: roundWallets.size,
        pyth: this.proofIndex?.byCloseTs.get(market.endTs * 1_000_000) ?? null,
      });
    }
    rounds.sort((a, b) => b.endTs - a.endTs);

    totals.swaps = this.swaps.length;
    totals.wallets = allWallets.size;
    totals.volumeMusdc = toMusdc(totalVolume);
    totals.feesMusdc = toMusdc(totalFees);
    totals.protocolFeesMusdc = toMusdc(totalProtocolFees);
    totals.creatorFeesMusdc = toMusdc(totalCreatorFees);

    const cohorts: Record<Cohort, CohortStats> = {
      builder: clean(cohortAgg.builder),
      agent: clean(cohortAgg.agent),
      external: clean(cohortAgg.external),
    };

    const recentSwaps = [...this.swaps]
      .sort((a, b) => (b.blockTime ?? 0) - (a.blockTime ?? 0))
      .slice(0, 25)
      .map((swap) => ({ ...swap, cohort: cohortOf(swap.wallet) }));

    return {
      cluster: "devnet",
      generatedAt: new Date().toISOString(),
      collector: {
        lastSyncAt: this.lastSyncAt ? this.lastSyncAt.toISOString() : null,
        syncStatus: this.syncing ? "syncing" : this.syncedOnce ? "synced" : "idle",
        syncError: this.syncError,
        marketsTracked: this.markets.size,
        transactionsIndexed: [...this.processed.values()].reduce((sum, set) => sum + set.size, 0),
        rpcCalls: rpcStats.calls,
        rpcRetries: rpcStats.retries,
      },
      totals,
      cohorts,
      rounds,
      recentSwaps,
      proofStore: this.proofIndex
        ? {
            configured: this.proofIndex.configured,
            rounds: this.proofIndex.rounds,
            note: this.proofIndex.note,
          }
        : {
            configured: false,
            rounds: 0,
            note: "No decision-proof store configured (set ODDSAY_PROOF_STORE).",
          },
    };
  }

  private async loadCache(): Promise<void> {
    try {
      const file = path.join(this.cacheDir, CACHE_FILENAME);
      const raw = JSON.parse(await readFile(file, "utf8")) as CacheShape;
      this.markets = new Map(raw.markets.map((m) => [m.marketPda, m]));
      this.processed = new Map(raw.processed.map(([pda, sigs]) => [pda, new Set(sigs)]));
      this.swaps = raw.swaps ?? [];
      this.liquidity = raw.liquidity ?? [];
      this.resolves = new Map(raw.resolves ?? []);
      this.claims = new Map(raw.claims ?? []);
      this.lastSyncAt = raw.savedAt ? new Date(raw.savedAt) : null;
      this.syncedOnce = true; // stale snapshot is served while the first refresh runs
    } catch {
      // No cache yet - first sync builds it.
    }
  }

  private async persist(): Promise<void> {
    if (this.persistQueued) return;
    this.persistQueued = true;
    setTimeout(() => {
      this.persistQueued = false;
      const payload: CacheShape = {
        savedAt: new Date().toISOString(),
        markets: [...this.markets.values()],
        processed: [...this.processed.entries()].map(([pda, set]) => [pda, [...set]]),
        swaps: this.swaps,
        liquidity: this.liquidity,
        resolves: [...this.resolves.entries()],
        claims: [...this.claims.entries()],
      };
      void (async () => {
        try {
          await mkdir(this.cacheDir, { recursive: true });
          await writeFile(
            path.join(this.cacheDir, CACHE_FILENAME),
            JSON.stringify(payload),
            "utf8",
          );
        } catch {
          // Cache write failures are non-fatal; the next cycle retries.
        }
      })();
    }, 500);
  }
}

function roundIdOf(market: RoundMarket): string {
  const match = market.name.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/u);
  if (match) return match[0];
  return new Date(market.startTs * 1000).toISOString().replace(".000Z", "Z");
}

function toMusdc(raw: bigint): number {
  return Number(raw) / 1_000_000;
}

function clean(agg: {
  wallets: number;
  swaps: number;
  volumeMusdc: number;
  feesMusdc: number;
  _wallets: Set<string>;
  _volume: bigint;
  _fees: bigint;
}): CohortStats {
  return {
    wallets: agg._wallets.size,
    swaps: agg.swaps,
    volumeMusdc: toMusdc(agg._volume),
    feesMusdc: toMusdc(agg._fees),
  };
}

const globalKey = Symbol.for("oddsay.stats.collector");

/** Process-wide singleton (survives Next.js dev HMR). */
export function getCollector(): StatsCollector {
  const globals = globalThis as Record<symbol, StatsCollector | undefined>;
  if (!globals[globalKey]) {
    globals[globalKey] = new StatsCollector();
  }
  return globals[globalKey];
}
