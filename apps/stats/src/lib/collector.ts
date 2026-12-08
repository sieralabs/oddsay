/**
 * Server-side stats collector. Reads ODDSAY rounds and their transaction
 * history from Solana devnet via the configured RPC (Helius when
 * HELIUS_API_KEY is set, the public devnet RPC otherwise), indexes swaps /
 * resolutions / claims once per transaction, and serves aggregates from an
 * in-memory snapshot persisted to disk so a cold server start is fast.
 *
 * Honesty rules baked in: every figure comes from chain; nothing is invented;
 * the page labels everything devnet and never presents test trades as paying
 * demand.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { PmAmmClient } from "@pm-amm/sdk";
import { legacyConnection, legacyPublicKey } from "@oddsay/web3-legacy";
import {
  CACHE_DIR,
  MUSDC_MINT,
  PM_AMM_PROGRAM_ID,
  REFRESH_MS,
  RPC_HEADERS,
  RPC_URL,
  cohortOf,
  getCohortConfig,
  type Cohort,
} from "./config";
import { shouldScanMarket } from "./scan-policy";
import { mapWithConcurrency, rpc, rpcStats, redactRpcSecrets } from "./rpc";
import { decodeTransaction, swapMetricsFrom, winnerOfSide, bindCoder } from "./decode";
import type {
  ClaimRecord,
  CohortStats,
  LpRecord,
  ResolveRecord,
  RoundMarket,
  PairStats,
  RoundView,
  Snapshot,
  SwapRecord,
} from "./types";
import { loadProofs, lookupProofEntry, type ProofIndex } from "./proofStore";
import {
  ASSET_PAIRS,
  hasExplicitPairQuestion,
  hasUnsupportedPairQuestion,
  pairContractConflict,
  pairForMarket,
  type AssetPair,
} from "./pairs";

const CACHE_FILENAME = "oddsay-stats-cache.json";
const SIGNATURES_PER_PAGE = 1000;
/** After this many sync cycles a still-null transaction is given up on. */
const MAX_NULL_TX_RETRIES = 3;
const TX_FETCH_CONCURRENCY = 4;

interface CacheShape {
  savedAt: string;
  /** ISO timestamp of the most recent completed sync cycle, or null if none succeeded yet. */
  lastSyncAt?: string | null;
  /**
   * Redacted RPC URL the cache was written with. Abandoned signatures are
   * only skipped while the endpoint stays the same (see loadCache).
   */
  rpcUrl?: string;
  /**
   * One-way SHA-256 fingerprint of the Helius API key the cache was written
   * with, so a rotated key invalidates abandoned markers without the key
   * ever hitting disk. Absent when no key is configured.
   */
  apiKeyFingerprint?: string;
  markets: RoundMarket[];
  processed: Array<[string, string[]]>;
  /** Newest fully-processed signature per market - the `until` cursor for incremental fetches. */
  newestProcessed?: Array<[string, string]>;
  /** Signatures given up on after repeated null getTransaction responses. */
  abandoned?: Array<[string, string[]]>;
  /** Null-response retry counts for lookups neither indexed nor abandoned yet. */
  unavailable?: Array<[string, number]>;
  /** Markets whose last scan threw partway — must stay retry-eligible. */
  scanIncomplete?: string[];
  /** Clean scan metadata per market: [pda, { atSec, resolved }]. */
  lastScanState?: Array<[string, { atSec: number; resolved: boolean }]>;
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
  private readonly cacheReady: Promise<void>;
  private readonly swapAccountNames: string[];
  private readonly claimAccountNames: string[];
  private readonly depositAccountNames: string[];
  private readonly resolveAccountNames: string[];

  private markets = new Map<string, RoundMarket>();
  private processed = new Map<string, Set<string>>();
  /**
   * Newest signature fully processed per market - the `until` cursor for the
   * next incremental fetch. Advanced only on a completed sync cycle (no fetch
   * failures), so a transient failure never strands an unprocessed signature
   * behind the cursor.
   */
  private newestProcessed = new Map<string, string>();
  /** Transactions that returned null from getTransaction, by attempt count. */
  private unavailable = new Map<string, number>();
  private scanIncomplete = new Set<string>();
  private lastScanState = new Map<string, { atSec: number; resolved: boolean }>();
  /**
   * Signatures given up on after MAX_NULL_TX_RETRIES null responses, kept
   * separate from successfully indexed ones so a cutover to a different RPC
   * endpoint can retry them instead of skipping them forever.
   */
  private abandoned = new Map<string, Set<string>>();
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
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private persistInflight: Promise<void> = Promise.resolve();
  private persistSerial = 0;

  constructor() {
    // next.config.ts sets experimental.esmExternals=false so this static
    // import resolves to the SDK's CJS build (dist/index.cjs) in the built
    // server - its ESM build does a named BN import from CommonJS
    // @anchor-lang/core, which Node 22 rejects.
    const connection = legacyConnection(RPC_URL, {
      commitment: "confirmed",
      httpHeaders: RPC_HEADERS,
    });
    this.client = PmAmmClient.readOnly(
      connection,
      legacyPublicKey(PM_AMM_PROGRAM_ID),
      legacyPublicKey(MUSDC_MINT),
    );
    bindCoder(this.client);
    this.swapAccountNames = accountNamesOf(this.client, "swap");
    this.claimAccountNames = accountNamesOf(this.client, "claimWinnings");
    this.depositAccountNames = accountNamesOf(this.client, "depositLiquidity");
    this.resolveAccountNames = accountNamesOf(this.client, "resolveMarket");
    this.cacheDir = CACHE_DIR || path.join(process.cwd(), ".cache");
    this.cacheReady = this.loadCache();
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
      await this.cacheReady;
      await this.syncOnce();
      this.lastSyncAt = new Date();
      this.syncedOnce = true;
      this.syncError = null;
      void this.persist();
    } catch (error) {
      // syncError is published by the unauthenticated snapshot, so upstream
      // error text must never carry the RPC credential (see rpc.ts).
      this.syncError = redactRpcSecrets(error instanceof Error ? error.message : String(error));
      // Persist updated scanIncomplete / unavailable / processed retry state so
      // an interrupted cycle never loses its retry obligation across restarts.
      void this.persist();
    } finally {
      this.syncing = false;
    }
  }

  /** One sync cycle: refresh markets, then index unseen transactions per market. */
  private async syncOnce(): Promise<void> {
    const config = getCohortConfig();
    const creators = new Set(config.creatorWallets.map((w) => w));
    const all = await this.client.fetchAllMarkets(443);
    const eligiblePdas = new Set<string>();
    const publiclyIndexedPdas = new Set<string>();
    for (const { publicKey, account } of all) {
      const authority = account.authority.toBase58();
      const name = Buffer.from(account.name).toString("utf8").replace(/\0+$/u, "");
      const creator = creators.has(authority);
      const isOddsay = creator || /^oddsay/iu.test(name);
      if (!isOddsay) continue;
      const pda = publicKey.toBase58();
      eligiblePdas.add(pda);
      const marketId = account.marketId.toString();
      const pair = pairForMarket(name, marketId);
      // Unsupported pairs, and pair-branded markets outside the configured
      // creator set, are retained in cache/cursors but hidden from the five-pair
      // statistics. Retaining them makes a code rollback non-destructive while
      // preventing a copycat question from gaining asset-specific authority.
      // Hidden markets are not transaction-indexed at all: they cannot affect
      // any public total, and scanning attacker-created hidden markets would let
      // them impose unbounded RPC cost on the collector. If a creator-list change
      // later makes one visible, it enters the scan set on that sync and its
      // history is backfilled then.
      const pairConflict = pairContractConflict(name, marketId);
      const excludedPair =
        pairConflict ||
        hasUnsupportedPairQuestion(name) ||
        (!creator && (hasExplicitPairQuestion(name) || pair !== "SOL/USD"));
      if (!excludedPair) publiclyIndexedPdas.add(pda);
      else this.lastScanState.delete(pda);
      const market: RoundMarket = {
        pair,
        pairConflict,
        excludedPair,
        marketPda: pda,
        marketId,
        authority,
        name,
        startTs: Number(account.startTs.toString()),
        endTs: Number(account.endTs.toString()),
        resolved: Boolean(account.resolved),
        winningSide: (account.winningSide as 0 | 1 | 2) ?? 0,
        initialPriceBps: account.initialPriceBps,
      };
      const prevMarket = this.markets.get(pda);
      if (prevMarket && !prevMarket.resolved && market.resolved) {
        // Resolution observed since previous pass: clear scan throttle so we inspect immediately.
        this.lastScanState.delete(pda);
      }
      this.markets.set(pda, market); // always take fresh on-chain state
      if (!this.processed.has(pda)) this.processed.set(pda, new Set());
    }
    this.reconcileMarkets(eligiblePdas);
    if (eligiblePdas.size === 0) {
      // No ODDSAY markets on chain yet - nothing else to index.
      return;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const pdas = [...eligiblePdas].filter((pda) => {
      if (!publiclyIndexedPdas.has(pda)) return false;
      const market = this.markets.get(pda);
      if (!market) return true;
      let pendingUnavailable = false;
      for (const key of this.unavailable.keys()) {
        if (key.startsWith(`${pda}:`)) {
          pendingUnavailable = true;
          break;
        }
      }
      // An incomplete scan (any transaction fetch threw in a previous cycle)
      // must keep the market eligible even after its claim is recorded —
      // otherwise the failed transactions would never be retried.
      const needsRetry = pendingUnavailable || this.scanIncomplete.has(pda);
      const scanState = this.lastScanState.get(pda);
      return shouldScanMarket(
        { resolved: market.resolved, endTs: market.endTs },
        this.claims.has(pda),
        needsRetry,
        nowSec,
        scanState
          ? { lastScannedAtSec: scanState.atSec, resolvedAtLastScan: scanState.resolved }
          : undefined,
      );
    });
    if (pdas.length === 0) {
      return;
    }
    // Mark selected PDAs retry-eligible before RPC calls so any thrown signature
    // or transaction fetch leaves the obligation tracked even across restarts.
    for (const pda of pdas) {
      this.scanIncomplete.add(pda);
    }
    await this.persistNow();
    const sigLists = await mapWithConcurrency(pdas, 3, async (pda) => {
      // Incremental fetch: only signatures newer than the newest one already
      // processed. `until` is exclusive, so the cursor itself is never
      // re-fetched. First run (no cursor) pages the whole retained history
      // once; every later cycle fetches just the new tail.
      const until = this.newestProcessed.get(pda);
      const sigs: Array<{ signature: string }> = [];
      for (;;) {
        const before = sigs.length > 0 ? sigs[sigs.length - 1].signature : undefined;
        const batch = await rpc<Array<{ signature: string }>>("getSignaturesForAddress", [
          pda,
          {
            limit: SIGNATURES_PER_PAGE,
            commitment: "confirmed",
            ...(before ? { before } : {}),
            ...(until ? { until } : {}),
          },
        ]);
        if (!batch || batch.length === 0) break;
        sigs.push(...batch);
        if (batch.length < SIGNATURES_PER_PAGE) break;
      }
      return { pda, sigs };
    });

    const pending: Array<{ pda: string; signature: string }> = [];
    for (const { pda, sigs } of sigLists) {
      const done = this.processed.get(pda) ?? new Set();
      for (const sig of sigs) {
        if (!done.has(sig.signature)) pending.push({ pda, signature: sig.signature });
      }
    }

    let fetchFailures = 0;
    const failedPdas = new Set<string>();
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
        fetchFailures += 1;
        failedPdas.add(pda);
        return;
      }
      if (!tx) {
        // Not found at this commitment - not necessarily pruned. Retry on
        // the next sync cycles; after several misses, give up for good.
        const unavailableKey = `${pda}:${signature}`;
        const misses = (this.unavailable.get(unavailableKey) ?? 0) + 1;
        this.unavailable.set(unavailableKey, misses);
        if (misses >= MAX_NULL_TX_RETRIES) {
          done.add(signature);
          // Abandoned means terminal: drop the retry entry so it cannot pin
          // the whole market as scan-eligible forever. The abandoned set
          // below is what keeps the signature distinguishable.
          this.unavailable.delete(unavailableKey);
          // Keep abandoned lookups distinguishable from indexed ones so an
          // RPC endpoint cutover can retry them from the cache.
          let market = this.abandoned.get(pda);
          if (!market) {
            market = new Set();
            this.abandoned.set(pda, market);
          }
          market.add(signature);
        }
        return;
      }
      this.unavailable.delete(`${pda}:${signature}`);
      this.abandoned.get(pda)?.delete(signature);
      done.add(signature);
      this.recordTx(pda, signature, tx);
    });
    const unavailablePdas = new Set<string>();
    for (const key of this.unavailable.keys()) {
      const sep = key.indexOf(":");
      if (sep > 0) unavailablePdas.add(key.slice(0, sep));
    }
    for (const { pda } of sigLists) {
      this.processed.set(pda, this.processed.get(pda) ?? new Set());
      if (failedPdas.has(pda)) {
        this.scanIncomplete.add(pda);
      } else {
        this.scanIncomplete.delete(pda);
        const market = this.markets.get(pda);
        if (!unavailablePdas.has(pda) && market && nowSec >= market.endTs) {
          this.lastScanState.set(pda, { atSec: nowSec, resolved: market.resolved });
        }
      }
    }
    if (fetchFailures === 0) {
      // Advance the `until` cursor to the newest signature fetched per
      // market. Only on a completed cycle: a failed fetch leaves the cursor
      // behind so the next cycle re-fetches (and retries) the failed one.
      for (const { pda, sigs } of sigLists) {
        if (sigs.length === 0) continue;
        // The cursor may only advance to a signature whose whole older tail
        // is already processed: `until` never returns anything older than
        // the cursor, so advancing past an unresolved transaction (e.g. one
        // whose getTransaction returned null this cycle and is still pending
        // retry) would strand it permanently behind the cursor.
        const doneSet = this.processed.get(pda) ?? new Set<string>();
        let k = sigs.length;
        while (k > 0 && doneSet.has(sigs[k - 1].signature)) k--;
        if (k < sigs.length) this.newestProcessed.set(pda, sigs[k].signature);
      }
    }
    if (fetchFailures > 0) {
      // A partial scan must not be reported as a successful sync: keep the
      // previous lastSyncAt and surface the failure in the snapshot.
      throw new Error(`incomplete sync: ${fetchFailures} transaction fetches failed`);
    }
  }

  /** Drop cached/indexed state for markets that no longer meet the current eligibility rule. */
  private reconcileMarkets(eligiblePdas: Set<string>): void {
    for (const pda of [...this.markets.keys()]) {
      if (eligiblePdas.has(pda)) continue;
      this.markets.delete(pda);
      this.processed.delete(pda);
      this.newestProcessed.delete(pda);
      this.lastScanState.delete(pda);
      this.abandoned.delete(pda);
      this.resolves.delete(pda);
      this.claims.delete(pda);
    }
    this.swaps = this.swaps.filter((swap) => eligiblePdas.has(swap.marketPda));
    this.liquidity = this.liquidity.filter((deposit) => eligiblePdas.has(deposit.marketPda));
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
            record.pair = this.markets.get(pda)?.pair ?? "SOL/USD";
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
          // A shared transaction may deposit into a different market than
          // the one whose history it appeared in - record only the match.
          if (named.get("market") !== pda) break;
          const wallet = named.get("signer");
          const amount = instruction.data.amount;
          if (wallet) {
            this.liquidity.push({
              pair: this.markets.get(pda)?.pair ?? "SOL/USD",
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
          const named = new Map<string, string>();
          instruction.accounts.forEach((account, index) => {
            const name = this.resolveAccountNames[index];
            if (name) named.set(name, account);
          });
          if (named.get("market") !== pda) break;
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
          if (named.get("market") !== pda) break;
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
      roundsVoid: 0,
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

    const visibleMarkets = [...this.markets.values()].filter(
      (market) => !market.excludedPair && !market.pairConflict,
    );
    const visibleMarketPdas = new Set(visibleMarkets.map((market) => market.marketPda));
    const marketVisible = (marketPda: string) => visibleMarketPdas.has(marketPda);

    const pairAgg = Object.fromEntries(
      ASSET_PAIRS.map((pair) => [pair, emptyPairAggregate()]),
    ) as Record<AssetPair, PairAggregate>;

    let visibleSwapCount = 0;
    let totalVolume = 0n;
    let totalFees = 0n;
    let totalProtocolFees = 0n;
    let totalCreatorFees = 0n;
    const allWallets = new Set<string>();
    for (const swap of this.swaps) {
      if (!marketVisible(swap.marketPda)) continue;
      visibleSwapCount += 1;
      totalVolume += BigInt(swap.volumeRaw);
      totalFees += BigInt(swap.feeRaw);
      totalProtocolFees += BigInt(swap.protocolFeeRaw);
      totalCreatorFees += BigInt(swap.creatorFeeRaw);
      allWallets.add(swap.wallet);
      const pair = this.markets.get(swap.marketPda)?.pair ?? swap.pair ?? "SOL/USD";
      const pairStats = pairAgg[pair];
      pairStats.swaps += 1;
      pairStats._volume += BigInt(swap.volumeRaw);
      pairStats._fees += BigInt(swap.feeRaw);
      pairStats._protocolFees += BigInt(swap.protocolFeeRaw);
      pairStats._creatorFees += BigInt(swap.creatorFeeRaw);
      pairStats._wallets.add(swap.wallet);
      const cohort = cohortOf(swap.wallet);
      const agg = cohortAgg[cohort];
      agg.swaps += 1;
      agg._volume += BigInt(swap.volumeRaw);
      agg._fees += BigInt(swap.feeRaw);
      agg._wallets.add(swap.wallet);
    }
    for (const deposit of this.liquidity) {
      if (!marketVisible(deposit.marketPda)) continue;
      allWallets.add(deposit.wallet);
      cohortAgg[cohortOf(deposit.wallet)]._wallets.add(deposit.wallet);
      const pair = this.markets.get(deposit.marketPda)?.pair ?? deposit.pair ?? "SOL/USD";
      pairAgg[pair]._wallets.add(deposit.wallet);
    }

    // A proof record does not carry the market PDA in the legacy schema. If two
    // tracked markets share the same pair, round id and close window, no proof
    // can be honestly attributed to either one of them.
    const proofKeyCounts = new Map<string, number>();
    const proofCloseCounts = new Map<string, number>();
    for (const market of visibleMarkets) {
      if (market.pairConflict) continue;
      const key = `${market.pair}:${roundIdOf(market)}:${market.endTs * 1_000_000}`;
      const closeKey = `${market.pair}:${market.endTs * 1_000_000}`;
      proofKeyCounts.set(key, (proofKeyCounts.get(key) ?? 0) + 1);
      proofCloseCounts.set(closeKey, (proofCloseCounts.get(closeKey) ?? 0) + 1);
    }

    const coveredRoundKeys = new Set(
      visibleMarkets.map(
        (market) => `${market.pair}:${roundIdOf(market)}:${market.endTs * 1_000_000}`,
      ),
    );
    const coveredMarketPdas = new Set(visibleMarkets.map((market) => market.marketPda));

    for (const market of visibleMarkets) {
      const resolve = this.resolves.get(market.marketPda) ?? null;
      const claim = this.claims.get(market.marketPda) ?? null;
      const proofKey = `${market.pair}:${roundIdOf(market)}:${market.endTs * 1_000_000}`;
      const proofEntry =
        market.pairConflict ||
        (market.resolved && !resolve?.signature) ||
        (proofKeyCounts.get(proofKey) ?? 0) !== 1
          ? null
          : lookupProofEntry(
              this.proofIndex,
              market.pair,
              roundIdOf(market),
              market.endTs * 1_000_000,
              resolve?.signature ?? null,
              (proofCloseCounts.get(`${market.pair}:${market.endTs * 1_000_000}`) ?? 0) === 1,
            );
      const proofStatus = proofEntry?.status ?? proofEntry?.view.proofStatus ?? null;
      let status: RoundView["status"];
      if (market.resolved && claim) status = "claimed";
      else if (market.resolved) status = "resolved";
      else if (proofStatus === "void") status = "void";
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

      pairAgg[market.pair].rounds += 1;
      totals.rounds += 1;
      if (status === "live") totals.roundsLive += 1;
      if (status === "pending") totals.roundsPending += 1;
      if (status === "resolved") totals.roundsResolved += 1;
      if (status === "claimed") totals.roundsClaimed += 1;
      if (status === "void") totals.roundsVoid += 1;

      rounds.push({
        pair: market.pair,
        roundId: roundIdOf(market),
        name: market.name,
        marketPda: market.marketPda,
        marketId: market.marketId,
        startTs: market.startTs,
        endTs: market.endTs,
        status,
        statusReason: status === "void" ? (proofEntry?.reason ?? null) : null,
        winner: market.resolved
          ? (winnerOfSide(market.winningSide) ?? resolve?.winner ?? null)
          : null,
        resolveTx: resolve?.signature ?? null,
        claimTx: claim?.signature ?? null,
        swaps: roundSwaps.length,
        volumeMusdc: toMusdc(volume),
        feesMusdc: toMusdc(fees),
        wallets: roundWallets.size,
        pyth: proofEntry?.view ?? null,
      });
    }

    const syntheticProofKeys = new Set<string>();
    for (const entry of this.proofIndex?.records ?? []) {
      const entryStatus = entry.status ?? entry.view.proofStatus ?? null;
      if (entryStatus !== "void" || !entry.startTs || !entry.endTs) continue;
      const entryRoundId = entry.roundId ?? entry.numericRoundId;
      if (!entryRoundId) continue;
      const roundKey = `${entry.pair}:${entryRoundId}:${entry.closeTsUs}`;
      if (entry.marketPda && coveredMarketPdas.has(entry.marketPda)) continue;
      if (coveredRoundKeys.has(roundKey) || syntheticProofKeys.has(roundKey)) continue;
      syntheticProofKeys.add(roundKey);

      pairAgg[entry.pair].rounds += 1;
      totals.rounds += 1;
      totals.roundsVoid += 1;
      rounds.push({
        pair: entry.pair,
        roundId: entryRoundId,
        name: `ODDSAY ${entry.pair} 15m ${entryRoundId}`,
        marketPda: entry.marketPda ?? "",
        marketId: entry.marketId ?? entry.numericRoundId ?? "",
        startTs: entry.startTs,
        endTs: entry.endTs,
        status: "void",
        statusReason: entry.reason ?? null,
        winner: entry.winner ?? null,
        resolveTx: entry.resolveTxSignature ?? null,
        claimTx: entry.claimTxSignature ?? null,
        swaps: 0,
        volumeMusdc: 0,
        feesMusdc: 0,
        wallets: 0,
        pyth: entry.view,
      });
    }
    rounds.sort(
      (a, b) =>
        b.endTs - a.endTs || a.pair.localeCompare(b.pair) || a.marketPda.localeCompare(b.marketPda),
    );

    totals.swaps = visibleSwapCount;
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

    const pairs = Object.fromEntries(
      ASSET_PAIRS.map((pair) => [pair, cleanPair(pairAgg[pair])]),
    ) as Record<AssetPair, PairStats>;

    const recentSwaps = [...this.swaps]
      .filter((swap) => marketVisible(swap.marketPda))
      .sort((a, b) => (b.blockTime ?? 0) - (a.blockTime ?? 0))
      .slice(0, 25)
      .map((swap) => {
        const pair = this.markets.get(swap.marketPda)?.pair ?? swap.pair ?? "SOL/USD";
        return { ...swap, pair, cohort: cohortOf(swap.wallet) };
      });

    return {
      cluster: "devnet",
      generatedAt: new Date().toISOString(),
      collector: {
        lastSyncAt: this.lastSyncAt ? this.lastSyncAt.toISOString() : null,
        syncStatus: this.syncing ? "syncing" : this.syncedOnce ? "synced" : "idle",
        syncError: this.syncError,
        marketsTracked: visibleMarkets.length,
        transactionsIndexed: [...this.processed.values()].reduce((sum, set) => sum + set.size, 0),
        rpcCalls: rpcStats.calls,
        rpcRetries: rpcStats.retries,
      },
      totals,
      cohorts,
      pairs,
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
      if (typeof raw.rpcUrl !== "string") {
        // Pre-cutover cache format: abandoned lookups are indistinguishable
        // from indexed ones, so their history cannot be repaired in place.
        // Rebuild from scratch against the current endpoint instead.
        return;
      }
      this.markets = new Map(
        raw.markets.map((market) => {
          const migrated = {
            ...market,
            pair: market.pair ?? pairForMarket(market.name, market.marketId),
            pairConflict: market.pairConflict ?? pairContractConflict(market.name, market.marketId),
            excludedPair:
              pairContractConflict(market.name, market.marketId) ||
              hasUnsupportedPairQuestion(market.name) ||
              (!getCohortConfig().creatorWallets.includes(market.authority) &&
                (hasExplicitPairQuestion(market.name) ||
                  pairForMarket(market.name, market.marketId) !== "SOL/USD")),
          };
          return [migrated.marketPda, migrated];
        }),
      );
      this.processed = new Map(raw.processed.map(([pda, sigs]) => [pda, new Set(sigs)]));
      this.newestProcessed = new Map(raw.newestProcessed ?? []);
      // Abandoned lookups stay skipped only while the cache was written by
      // the same RPC endpoint and the same Helius API key. After a cutover
      // (public devnet <-> Helius) or a key rotation the new endpoint may
      // serve them, so they are retried; otherwise their history is
      // silently dropped from the published totals. The gate uses the
      // redacted URL plus a one-way key fingerprint, so the key never hits
      // disk yet a rotated key still invalidates the markers.
      const endpointMatches = raw.rpcUrl === redactRpcSecrets(RPC_URL);
      const keyMatches = (raw.apiKeyFingerprint ?? null) === heliusKeyFingerprint();
      if (endpointMatches && keyMatches) {
        for (const [pda, sigs] of raw.abandoned ?? []) {
          const market = new Set(sigs);
          this.abandoned.set(pda, market);
          const done = this.processed.get(pda);
          if (done) for (const sig of market) done.add(sig);
        }
        // Pending-null retry counts are endpoint-specific for the same reason
        // abandoned markers are: a different endpoint may serve the lookup.
        this.unavailable = new Map(raw.unavailable ?? []);
      }
      // Incomplete scans are endpoint-independent retry obligations: without
      // restoring them a restart could retire a partially indexed market the
      // moment its claim is recorded, silently dropping the missing swaps.
      this.scanIncomplete = new Set(raw.scanIncomplete ?? []);
      if (endpointMatches && keyMatches && Array.isArray(raw.lastScanState)) {
        for (const [pda, state] of raw.lastScanState) {
          const market = this.markets.get(pda);
          if (
            typeof pda === "string" &&
            market &&
            market.excludedPair !== true &&
            !this.scanIncomplete.has(pda) &&
            state &&
            typeof state.atSec === "number" &&
            Number.isFinite(state.atSec) &&
            state.atSec > 0 &&
            state.atSec >= market.endTs &&
            typeof state.resolved === "boolean"
          ) {
            this.lastScanState.set(pda, { atSec: state.atSec, resolved: state.resolved });
          }
        }
      }
      this.swaps = raw.swaps ?? [];
      this.liquidity = raw.liquidity ?? [];
      this.resolves = new Map(raw.resolves ?? []);
      this.claims = new Map(raw.claims ?? []);
      const syncTs = raw.lastSyncAt === undefined ? raw.savedAt : raw.lastSyncAt;
      this.lastSyncAt = syncTs ? new Date(syncTs) : null;
      this.syncedOnce = this.lastSyncAt !== null; // only mark synced when a prior sync actually succeeded
    } catch {
      // No cache yet - first sync builds it.
    }
  }

  private buildCachePayload(): CacheShape {
    return {
      savedAt: new Date().toISOString(),
      lastSyncAt: this.lastSyncAt ? this.lastSyncAt.toISOString() : null,
      rpcUrl: redactRpcSecrets(RPC_URL),
      apiKeyFingerprint: heliusKeyFingerprint() ?? undefined,
      markets: [...this.markets.values()],
      // Persist only genuinely indexed signatures as processed; abandoned
      // ones are stored separately so a future cutover can retry them.
      processed: [...this.processed.entries()].map(([pda, set]) => {
        const market = this.abandoned.get(pda);
        return [pda, market ? [...set].filter((sig) => !market.has(sig)) : [...set]];
      }),
      abandoned: [...this.abandoned.entries()].map(([pda, market]) => [pda, [...market]]),
      unavailable: [...this.unavailable.entries()],
      scanIncomplete: [...this.scanIncomplete],
      lastScanState: [...this.lastScanState.entries()].filter(
        ([pda]) => this.markets.get(pda)?.excludedPair !== true && !this.scanIncomplete.has(pda),
      ),
      newestProcessed: [...this.newestProcessed.entries()],
      swaps: [...this.swaps],
      liquidity: [...this.liquidity],
      resolves: [...this.resolves.entries()],
      claims: [...this.claims.entries()],
    };
  }

  private async writeCacheNow(): Promise<void> {
    const payload = this.buildCachePayload();
    const run = async () => {
      try {
        await mkdir(this.cacheDir, { recursive: true });
        const file = path.join(this.cacheDir, CACHE_FILENAME);
        const temporary = `${file}.${process.pid}.${(this.persistSerial += 1)}.tmp`;
        await writeFile(temporary, JSON.stringify(payload), "utf8");
        await rename(temporary, file);
      } catch {
        // Cache write failures are non-fatal; the next cycle retries.
      }
    };
    this.persistInflight = this.persistInflight.then(run, run);
    await this.persistInflight;
  }

  private async persistNow(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    await this.writeCacheNow();
  }

  private persist(): void {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.writeCacheNow();
    }, 500);
  }
}

interface PairAggregate {
  rounds: number;
  swaps: number;
  wallets: number;
  volumeMusdc: number;
  feesMusdc: number;
  protocolFeesMusdc: number;
  creatorFeesMusdc: number;
  _wallets: Set<string>;
  _volume: bigint;
  _fees: bigint;
  _protocolFees: bigint;
  _creatorFees: bigint;
}

function emptyPairAggregate(): PairAggregate {
  return {
    rounds: 0,
    swaps: 0,
    wallets: 0,
    volumeMusdc: 0,
    feesMusdc: 0,
    protocolFeesMusdc: 0,
    creatorFeesMusdc: 0,
    _wallets: new Set(),
    _volume: 0n,
    _fees: 0n,
    _protocolFees: 0n,
    _creatorFees: 0n,
  };
}

function cleanPair(agg: PairAggregate): PairStats {
  return {
    rounds: agg.rounds,
    swaps: agg.swaps,
    wallets: agg._wallets.size,
    volumeMusdc: toMusdc(agg._volume),
    feesMusdc: toMusdc(agg._fees),
    protocolFeesMusdc: toMusdc(agg._protocolFees),
    creatorFeesMusdc: toMusdc(agg._creatorFees),
  };
}

/**
 * One-way SHA-256 fingerprint of the configured Helius API key: proves a
 * rotated key differs from the one a cache was written with, without storing
 * the key. Null when no key is configured (keyless public devnet).
 */
function heliusKeyFingerprint(): string | null {
  const key = process.env.HELIUS_API_KEY?.trim();
  return key ? createHash("sha256").update(key).digest("hex") : null;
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
