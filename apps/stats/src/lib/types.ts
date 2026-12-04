import type { Cohort } from "./config";
import type { AssetPair } from "./pairs";

/** One executed swap on an ODDSAY market, decoded from a devnet transaction. */
export interface SwapRecord {
  signature: string;
  blockTime: number | null;
  wallet: string;
  marketPda: string;
  /** Raw swap direction as decoded from the instruction, e.g. "usdcToYes". */
  direction: string;
  /** Raw amountIn (6-dp micro units for USDC buys, token units for sells). */
  amountInRaw: string;
  /** USDC leg of the swap in raw 6-dp units (0 for pure YES<->NO). */
  volumeRaw: string;
  /** 2% fee on the USDC leg, raw 6-dp units, as actually transferred on chain. */
  feeRaw: string;
  /** DAO (protocol) half of the fee, raw 6-dp units. */
  protocolFeeRaw: string;
  /** Market-creator half of the fee, raw 6-dp units. */
  creatorFeeRaw: string;
  /** Pair indexed from the market; absent only in pre-multi-asset cache entries. */
  pair?: AssetPair;
}

/** A liquidity deposit on an ODDSAY market (counts as participation, never as volume). */
export interface LpRecord {
  /** Pair indexed from the market; absent only in pre-multi-asset cache entries. */
  pair?: AssetPair;
  signature: string;
  blockTime: number | null;
  wallet: string;
  marketPda: string;
  amountRaw: string;
}

export interface ResolveRecord {
  signature: string;
  blockTime: number | null;
  /** "UP" | "DOWN" as recorded on chain (YES | NO). */
  winner: "UP" | "DOWN";
}

export interface ClaimRecord {
  signature: string;
  blockTime: number | null;
  wallet: string;
}

/** Chain-side view of one ODDSAY round (one pm-AMM market). */
export interface RoundMarket {
  pair: AssetPair;
  /** True when the canonical question pair and production market-id slot disagree. */
  pairConflict?: boolean;
  /** Indexed for rollback safety but omitted because the pair is unsupported/untrusted. */
  excludedPair?: boolean;
  marketPda: string;
  marketId: string;
  authority: string;
  name: string;
  startTs: number;
  endTs: number;
  resolved: boolean;
  winningSide: 0 | 1 | 2;
  initialPriceBps: number;
}

export interface RoundView {
  pair: AssetPair;
  roundId: string;
  name: string;
  marketPda: string;
  marketId: string;
  startTs: number;
  endTs: number;
  status: "live" | "pending" | "resolved" | "claimed" | "void";
  /** Operator explanation for an operator-published void, when available. */
  statusReason?: string | null;
  winner: "UP" | "DOWN" | null;
  resolveTx: string | null;
  claimTx: string | null;
  swaps: number;
  volumeMusdc: number;
  feesMusdc: number;
  wallets: number;
  /** Pyth evidence from the decision-proof store, when published. */
  pyth: PythView | null;
}

/** Optional per-round Pyth evidence from the decision-proof store. */
export interface PythView {
  pair: AssetPair;
  openPrice: string | null;
  closePrice: string | null;
  confidence: string | null;
  openFeedTime: string | null;
  closeFeedTime: string | null;
  proofStatus: string | null;
  proofHash: string | null;
}

export interface PairStats {
  rounds: number;
  swaps: number;
  wallets: number;
  volumeMusdc: number;
  feesMusdc: number;
  protocolFeesMusdc: number;
  creatorFeesMusdc: number;
}

export interface CohortStats {
  wallets: number;
  swaps: number;
  volumeMusdc: number;
  feesMusdc: number;
}

export interface Snapshot {
  /** Always "devnet": every number on this page is devnet demo data. */
  cluster: "devnet";
  generatedAt: string;
  collector: {
    lastSyncAt: string | null;
    syncStatus: "idle" | "syncing" | "synced";
    syncError: string | null;
    marketsTracked: number;
    transactionsIndexed: number;
    rpcCalls: number;
    rpcRetries: number;
  };
  totals: {
    rounds: number;
    roundsLive: number;
    roundsPending: number;
    roundsResolved: number;
    roundsClaimed: number;
    roundsVoid?: number;
    swaps: number;
    wallets: number;
    volumeMusdc: number;
    feesMusdc: number;
    protocolFeesMusdc: number;
    creatorFeesMusdc: number;
  };
  cohorts: Record<Cohort, CohortStats>;
  /** Per-pair totals across every indexed ODDSAY market. */
  pairs: Record<AssetPair, PairStats>;
  rounds: RoundView[];
  recentSwaps: Array<SwapRecord & { cohort: Cohort; pair: AssetPair }>;
  proofStore: {
    configured: boolean;
    rounds: number;
    note: string;
  };
}
