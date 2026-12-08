"use client";
/**
 * ODDSAY trade app — the single client page.
 *
 * Owns the data flow:
 *   - the kit's useBurnerWallet (created + faucet-funded on open, no wallet install),
 *   - round discovery: the current round's market PDA derives from the round
 *     ID (T/900, shared contract with the round engine), fetched in ONE
 *     batched RPC call every 15 s (paused when the tab is hidden),
 *   - exact fee-aware quotes (kit quoteSwap/minOutput), one-tap UP/DOWN buys
 *     with a minimum-output guard, receipts from wallet/tx deltas, claims,
 *   - the REPLAY panel from the operator's round records (/api/rounds).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  type Blockhash,
  type Connection,
  type ParsedInstruction,
  type ParsedTransactionWithMeta,
  type PartiallyDecodedInstruction,
  PublicKey,
} from "@solana/web3.js";
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { PmAmmClient } from "@pm-amm/sdk";
import { PythPriceChart } from "@/components/PythPriceChart";
import {
  formatFailedSubmission,
  formatTransactionErrorMessage,
  isConfirmedOnChainFailure,
  isPreflightRejection,
  mapTransactionAnchorError,
  resolveConfirmedTransactionFailure,
} from "@/lib/tx-error";
import bs58 from "bs58";
import { round6, TICKET_PAYOUT_MUSDC } from "@oddsay/perp-shield";
import { isWalletStored, type SignedTransactionInfo } from "@/lib/kit/burner";
import { useWalletSession } from "@/lib/kit/useWalletSession";
import ConnectWalletMenu from "@/components/ConnectWalletMenu";
import { fetchMarkets, marketState, minOutput, quoteSwap } from "@/lib/kit/pm-amm-helpers";
import {
  BUILDER_WALLET,
  DEFAULT_SLIPPAGE_BPS,
  MICROS,
  MUSDC_MINT,
  PROGRAM_ID,
  ROUND_LOOKBACK,
  ROUND_SECS,
  RPC_URL,
} from "@/lib/config";
import {
  currentRoundWindow,
  directionFor,
  formatCountdown,
  isOddsayRound,
  roundIdAt,
  roundWindowLabel,
  shortAddress,
  sideOfWinner,
} from "@/lib/rounds";
import { inferRecordPair, trustedOpenEvidenceFor, type RoundsResponse } from "@/lib/replay";
import {
  marketIdForRound,
  normalizePairParam,
  pairConfig,
  pairForMarketId,
  TRADE_PAIRS,
  type SupportedPair,
} from "@/lib/pairs";
import { receiptFromWalletDeltas, transactionTokenDeltas } from "@/lib/receipt";
import { toLegacyPublicKey, toV3PublicKey } from "@/lib/web3-v3";
import { legacyConnection } from "@oddsay/web3-legacy";
import type { ClaimablePosition, HeldPosition, PythSpot, RoundView, TxReceipt } from "@/lib/views";
import type { ShieldPrefill } from "@/components/PerpShieldPanel";
import WalletBar from "@/components/WalletBar";
import MarketSelector from "@/components/MarketSelector";
import LiveRound from "@/components/LiveRound";
import ReceiptCard from "@/components/ReceiptCard";
import ClaimPanel from "@/components/ClaimPanel";
import PerpShieldPanel from "@/components/PerpShieldPanel";
import RoundSessionFeed from "@/components/RoundSessionFeed";
import AiMarketBrief from "@/components/AiMarketBrief";
import ReplayPanel from "@/components/ReplayPanel";
import { PartnerTicker } from "@/components/ShowcaseSections";
import ProtocolTelemetryStrip from "@/components/ProtocolTelemetryStrip";
import SiteFooter from "@/components/SiteFooter";

const TRADED_KEY = "oddsay-traded-markets";
const UNCERTAIN_TX_KEY = "oddsay-uncertain-transaction";
const RECOVERY_OUTCOME_KEY = "oddsay-recovery-outcome";
const POLL_MS = 15_000;
const ORACLE_RECHECK_TIMEOUT_MS = 12_000;
const UNSIGNED_RECOVERY_WAIT_MS = 5 * 60_000;
const MAX_HISTORY_PAGES = 20;
const BLOCK_TIME_SKEW_MS = 60_000;
const SWAP_DISCRIMINATOR = [248, 198, 158, 145, 225, 117, 135, 200] as const;
const CLAIM_WINNINGS_DISCRIMINATOR = [161, 215, 24, 59, 14, 236, 242, 221] as const;

interface TradedMarket {
  pda: string;
  at: number;
}

interface CustomMarketConsent {
  market: string;
  authority: string;
}

interface UncertainTransaction {
  id: string;
  wallet: string;
  market: string;
  kind: "swap" | "claim";
  signature: string | null;
  blockhash?: string | null;
  preBlockhash?: string | null;
  baselineSignature?: string | null;
  side?: "UP" | "DOWN";
  amountIn?: number;
  recoveredSignature?: boolean;
  at: number;
}

type HistoryScanResult =
  | { outcome: "matched"; signature: string }
  | { outcome: "incomplete"; reason: string }
  | { outcome: "absent" };

function isCustomMarketConsentValid(
  round: RoundView,
  consent: CustomMarketConsent | null,
): boolean {
  if (round.oddsayRound) return true;
  return (
    consent !== null &&
    consent.market === round.pda &&
    consent.authority === round.account.authority.toBase58()
  );
}

function spotSnapshotLive(snapshot: PythSpot, pair: SupportedPair, nowSecs: number): boolean {
  // A server-classified stale snapshot cannot become fresh again for the same
  // publishTime; live snapshots still age out locally between oracle polls.
  if (snapshot.status === "stale") return false;
  const configuredBudget = snapshot.staleAfterSecs ?? pairConfig(pair).staleAfterSecs;
  // Pairless legacy SOL responses have no server observation timestamp and
  // come from a producer whose own freshness ceiling was 120 seconds. Apply
  // that ceiling locally because its later timestamp-less 503 cannot be ordered
  // against an already accepted snapshot.
  const budget =
    pair === "SOL/USD" && snapshot.generatedAt === undefined
      ? Math.min(configuredBudget, 120)
      : configuredBudget;
  return nowSecs - snapshot.publishTime <= budget;
}

function matchesDiscriminator(bytes: Uint8Array, expected: readonly number[]): boolean {
  if (bytes.length < expected.length) return false;
  for (let i = 0; i < expected.length; i++) {
    if (bytes[i] !== expected[i]) return false;
  }
  return true;
}

function keyBase58(key: PublicKey | string | undefined): string | null {
  if (!key) return null;
  return typeof key === "string" ? key : key.toBase58();
}

function instructionMatchesIntent(
  ix: ParsedInstruction | PartiallyDecodedInstruction,
  intent: UncertainTransaction,
): boolean {
  if (ix.programId.toBase58() !== PROGRAM_ID.toBase58()) return false;
  if (!("data" in ix) || !("accounts" in ix)) return false;
  if (keyBase58(ix.accounts[0]) !== intent.wallet || keyBase58(ix.accounts[1]) !== intent.market) {
    return false;
  }
  let bytes: Uint8Array;
  try {
    bytes = bs58.decode(ix.data);
  } catch {
    return false;
  }
  if (intent.kind === "swap") {
    if (bytes.length < 25 || !matchesDiscriminator(bytes, SWAP_DISCRIMINATOR)) return false;
    if (intent.side !== undefined && bytes[8] !== (intent.side === "UP" ? 0 : 1)) return false;
    if (intent.amountIn !== undefined) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (view.getBigUint64(9, true) !== BigInt(intent.amountIn)) return false;
    }
    return true;
  }
  return matchesDiscriminator(bytes, CLAIM_WINNINGS_DISCRIMINATOR);
}

function matchesPmAmmIntent(tx: ParsedTransactionWithMeta, intent: UncertainTransaction): boolean {
  if (!tx.meta || tx.meta.err !== null) return false;
  if (tx.transaction.message.instructions.some((ix) => instructionMatchesIntent(ix, intent))) {
    return true;
  }
  for (const inner of tx.meta.innerInstructions ?? []) {
    if (inner.instructions.some((ix) => instructionMatchesIntent(ix, intent))) {
      return true;
    }
  }
  return false;
}

async function rpcCoversSubmissionWindow(
  connection: Connection,
  intent: UncertainTransaction,
): Promise<boolean> {
  if (intent.baselineSignature) {
    const baseStatus = await connection.getSignatureStatus(intent.baselineSignature, {
      searchTransactionHistory: true,
    });
    if (baseStatus?.value !== null && baseStatus?.value !== undefined) {
      return true;
    }
  }
  const firstSlot = Number(await connection.getFirstAvailableBlock());
  if (firstSlot === 0) return true;
  const firstBlockTime = await connection.getBlockTime(BigInt(firstSlot));
  if (firstBlockTime === null) return false;
  return Number(firstBlockTime) * 1000 <= intent.at - BLOCK_TIME_SKEW_MS;
}

async function scanWalletHistoryForIntent(
  connection: Connection,
  intent: UncertainTransaction,
): Promise<HistoryScanResult> {
  const wallet = new PublicKey(intent.wallet);
  let before: string | undefined;
  let reachedBoundary = false;

  for (let pageIdx = 0; pageIdx < MAX_HISTORY_PAGES; pageIdx++) {
    const page = await connection.getSignaturesForAddress(wallet, {
      limit: 100,
      ...(before ? { before } : {}),
      ...(intent.baselineSignature ? { until: intent.baselineSignature } : {}),
    });
    if (page.length === 0) {
      reachedBoundary = await rpcCoversSubmissionWindow(connection, intent);
      break;
    }
    for (const entry of page) {
      if (intent.baselineSignature && entry.signature === intent.baselineSignature) {
        reachedBoundary = true;
        break;
      }
      if (
        !intent.baselineSignature &&
        entry.blockTime != null &&
        Number(entry.blockTime) * 1000 < intent.at - BLOCK_TIME_SKEW_MS
      ) {
        reachedBoundary = true;
        break;
      }
      if (entry.err !== null) continue;
      const tx = await connection.getParsedTransaction(entry.signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
      if (!tx || !tx.meta) {
        return {
          outcome: "incomplete",
          reason: `Could not inspect candidate transaction ${entry.signature} yet; recovery stays locked until metadata is available.`,
        };
      }
      if (matchesPmAmmIntent(tx, intent)) {
        return { outcome: "matched", signature: entry.signature };
      }
    }
    if (reachedBoundary) break;
    if (page.length < 100) {
      reachedBoundary = await rpcCoversSubmissionWindow(connection, intent);
      break;
    }
    before = page[page.length - 1].signature;
  }

  if (!reachedBoundary) {
    return {
      outcome: "incomplete",
      reason:
        "Could not confirm that the RPC retains wallet history covering the entire submission window; recovery stays locked.",
    };
  }
  return { outcome: "absent" };
}

async function fetchWalletPositions(
  connection: Connection,
  owner: PublicKey,
  rounds: RoundView[],
  readClient: PmAmmClient,
): Promise<{
  positions: ClaimablePosition[];
  heldPositions: HeldPosition[];
  hasHeldPositions: boolean;
  unclassifiedTokenCount: number;
  heldForDebug: Array<[string, number]>;
}> {
  const res = await connection.getParsedTokenAccountsByOwner(owner, {
    programId: toV3PublicKey(TOKEN_PROGRAM_ID),
  });
  const byAccountUi = new Map<string, number>();
  const byMintUi = new Map<string, number>();
  const byMintRaw = new Map<string, bigint>();
  for (const { pubkey, account } of res.value) {
    const parsed = (
      account.data as {
        parsed?: { info?: { mint?: string; tokenAmount?: { amount?: string; uiAmount?: number } } };
      }
    ).parsed;
    const mint = parsed?.info?.mint;
    if (!mint) continue;
    const uiAmt = Number(parsed?.info?.tokenAmount?.uiAmount ?? 0);
    byAccountUi.set(pubkey.toBase58(), uiAmt);
    byMintUi.set(mint, (byMintUi.get(mint) ?? 0) + uiAmt);
    try {
      const rawAmt = BigInt(parsed?.info?.tokenAmount?.amount ?? "0");
      byMintRaw.set(mint, (byMintRaw.get(mint) ?? 0n) + rawAmt);
    } catch {
      // ignore unparseable raw amount while preserving prior account total
    }
  }

  const verifiedPositionMints = new Set<string>();
  const knownLosingMints = new Set<string>();
  const positions: ClaimablePosition[] = [];
  const heldPositions: HeldPosition[] = [];
  for (const v of rounds) {
    const pda = new PublicKey(v.pda);
    const yesMint58 = readClient.yesMint(toLegacyPublicKey(pda)).toBase58();
    const noMint58 = readClient.noMint(toLegacyPublicKey(pda)).toBase58();
    if (v.state.resolved && v.state.winner) {
      const winner = v.state.winner as "yes" | "no";
      const winningMint =
        winner === "yes"
          ? readClient.yesMint(toLegacyPublicKey(pda))
          : readClient.noMint(toLegacyPublicKey(pda));
      const winningMint58 = winningMint.toBase58();
      const losingMint58 = winner === "yes" ? noMint58 : yesMint58;
      verifiedPositionMints.add(winningMint58);
      knownLosingMints.add(losingMint58);
      const winningAta = getAssociatedTokenAddressSync(
        winningMint,
        toLegacyPublicKey(owner),
      ).toBase58();
      const tickets = byAccountUi.get(winningAta) ?? 0;
      if (tickets > 0) {
        positions.push({
          pda: v.pda,
          marketId: v.marketId,
          startTs: v.startTs,
          endTs: v.endTs,
          winner,
          side: sideOfWinner(winner),
          tickets,
          // A winning token pays exactly 1 mUSDC on claim, no protocol fee.
          // Balances are fractional (6 dp), so this is not claimValue's
          // integer-ticket reference case.
          payoutMusdc: round6(tickets * TICKET_PAYOUT_MUSDC),
          oddsayRound: v.oddsayRound,
          pair: v.pair,
        });
      }
    } else {
      verifiedPositionMints.add(yesMint58);
      verifiedPositionMints.add(noMint58);
      const yesAta = getAssociatedTokenAddressSync(
        readClient.yesMint(toLegacyPublicKey(pda)),
        toLegacyPublicKey(owner),
      ).toBase58();
      const noAta = getAssociatedTokenAddressSync(
        readClient.noMint(toLegacyPublicKey(pda)),
        toLegacyPublicKey(owner),
      ).toBase58();
      const upTickets = byAccountUi.get(yesAta) ?? 0;
      const downTickets = byAccountUi.get(noAta) ?? 0;
      if (upTickets > 0) {
        heldPositions.push({
          pda: v.pda,
          marketId: v.marketId,
          startTs: v.startTs,
          endTs: v.endTs,
          side: "UP",
          tickets: upTickets,
          maxPayoutMusdc: round6(upTickets * TICKET_PAYOUT_MUSDC),
          oddsayRound: v.oddsayRound,
          pair: v.pair,
        });
      }
      if (downTickets > 0) {
        heldPositions.push({
          pda: v.pda,
          marketId: v.marketId,
          startTs: v.startTs,
          endTs: v.endTs,
          side: "DOWN",
          tickets: downTickets,
          maxPayoutMusdc: round6(downTickets * TICKET_PAYOUT_MUSDC),
          oddsayRound: v.oddsayRound,
          pair: v.pair,
        });
      }
    }
  }

  let hasHeldPositions = positions.length > 0 || heldPositions.length > 0;
  if (!hasHeldPositions) {
    for (const mint of verifiedPositionMints) {
      if ((byMintRaw.get(mint) ?? 0n) > 0n) {
        hasHeldPositions = true;
        break;
      }
    }
  }

  let unclassifiedTokenCount = 0;
  const usdc58 = MUSDC_MINT.toBase58();
  for (const [mint, rawAmt] of byMintRaw) {
    if (
      rawAmt > 0n &&
      mint !== usdc58 &&
      !verifiedPositionMints.has(mint) &&
      !knownLosingMints.has(mint)
    ) {
      unclassifiedTokenCount += 1;
    }
  }

  return {
    positions,
    heldPositions,
    hasHeldPositions,
    unclassifiedTokenCount,
    heldForDebug: [...byMintUi.entries()].map(([m, n]) => [m.slice(0, 8), n]),
  };
}

type NavigatorWithLocks = Navigator & {
  locks?: {
    request: (name: string, callback: () => Promise<void>) => Promise<void>;
  };
};

function acquireSubmissionLock(wallet: string): Promise<() => void> {
  if (typeof navigator === "undefined") {
    return Promise.reject(new Error("wallet submission locks require a browser"));
  }
  const locks = (navigator as NavigatorWithLocks).locks;
  if (!locks?.request) {
    return Promise.reject(new Error("this browser does not support exclusive wallet locks"));
  }
  return new Promise((resolve, reject) => {
    let release: () => void = () => {};
    const hold = new Promise<void>((done) => {
      release = done;
    });
    void locks
      .request(`oddsay-submit-${wallet}`, async () => {
        resolve(release);
        await hold;
      })
      .catch(reject);
  });
}

function loadTraded(): string[] {
  try {
    const raw = localStorage.getItem(TRADED_KEY);
    if (!raw) return [];
    const list = JSON.parse(raw) as TradedMarket[];
    return Array.isArray(list) ? list.map((t) => t.pda).filter((p) => typeof p === "string") : [];
  } catch {
    return [];
  }
}

function uncertainTxKey(wallet: string): string {
  return `${UNCERTAIN_TX_KEY}:${wallet}`;
}

function parseUncertainTx(raw: string | null): UncertainTransaction | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<UncertainTransaction>;
    if (
      !parsed ||
      typeof parsed.id !== "string" ||
      typeof parsed.wallet !== "string" ||
      typeof parsed.market !== "string" ||
      (parsed.kind !== "swap" && parsed.kind !== "claim") ||
      (parsed.signature !== null && typeof parsed.signature !== "string") ||
      typeof parsed.at !== "number" ||
      !Number.isFinite(parsed.at)
    ) {
      return null;
    }
    return parsed as UncertainTransaction;
  } catch {
    return null;
  }
}

function readUncertainTx(wallet: string): UncertainTransaction | null {
  try {
    const key = uncertainTxKey(wallet);
    let raw = localStorage.getItem(key);
    if (!raw) {
      const legacyRaw = localStorage.getItem(UNCERTAIN_TX_KEY);
      const legacy = parseUncertainTx(legacyRaw);
      if (legacy?.wallet === wallet) {
        localStorage.setItem(key, legacyRaw as string);
        localStorage.removeItem(UNCERTAIN_TX_KEY);
        raw = legacyRaw;
      }
    }
    return parseUncertainTx(raw);
  } catch {
    return null;
  }
}

function writeUncertainTx(record: UncertainTransaction): boolean {
  try {
    const persisted = readUncertainTx(record.wallet);
    if (persisted !== null && persisted.id !== record.id) return false;
    localStorage.setItem(uncertainTxKey(record.wallet), JSON.stringify(record));
    return true;
  } catch {
    return false;
  }
}

function clearUncertainTx(expectedId: string | undefined, wallet: string): boolean {
  try {
    const persisted = readUncertainTx(wallet);
    if (expectedId !== undefined && persisted !== null && persisted.id !== expectedId) return false;
    localStorage.removeItem(uncertainTxKey(wallet));
    return true;
  } catch {
    return true;
  }
}

type StoredTxReceipt = Omit<TxReceipt, "debitMicro" | "receivedMicro"> & {
  debitMicro?: string;
  receivedMicro?: string;
};

function receiptsKey(wallet: string): string {
  return `oddsay-receipts:${wallet}`;
}

function loadStoredReceipts(wallet: string): TxReceipt[] {
  try {
    const raw = localStorage.getItem(receiptsKey(wallet));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as StoredTxReceipt[];
    if (!Array.isArray(parsed)) return [];
    return parsed.slice(0, 5).map((receipt) => ({
      ...receipt,
      debitMicro: receipt.debitMicro === undefined ? undefined : BigInt(receipt.debitMicro),
      receivedMicro:
        receipt.receivedMicro === undefined ? undefined : BigInt(receipt.receivedMicro),
    }));
  } catch {
    return [];
  }
}

function writeStoredReceipts(wallet: string, receipts: TxReceipt[]): boolean {
  try {
    const serialized: StoredTxReceipt[] = receipts.slice(0, 5).map((receipt) => ({
      ...receipt,
      debitMicro: receipt.debitMicro?.toString(),
      receivedMicro: receipt.receivedMicro?.toString(),
    }));
    localStorage.setItem(receiptsKey(wallet), JSON.stringify(serialized));
    return true;
  } catch {
    return false;
  }
}

function appendStoredReceipt(
  wallet: string,
  receipt: TxReceipt,
  displayedReceipts: TxReceipt[],
): { receipts: TxReceipt[]; persisted: boolean } {
  const bySignature = new Map<string, TxReceipt>();
  for (const item of [receipt, ...displayedReceipts, ...loadStoredReceipts(wallet)]) {
    if (!bySignature.has(item.signature)) bySignature.set(item.signature, item);
  }
  const next = [...bySignature.values()].sort((a, b) => b.at - a.at).slice(0, 5);
  return { receipts: next, persisted: writeStoredReceipts(wallet, next) };
}

function receiptPersistenceOutcome(signature: string): { message: string; signature: string } {
  return {
    message:
      "Transaction confirmed, but this browser could not persist the receipt for reload recovery. Save the signature before leaving this page.",
    signature,
  };
}

function recoveryOutcomeKey(wallet: string): string {
  return `${RECOVERY_OUTCOME_KEY}:${wallet}`;
}

function readStoredRecoveryOutcome(wallet: string): { message: string; signature?: string } | null {
  try {
    const raw = localStorage.getItem(recoveryOutcomeKey(wallet));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { message?: unknown; signature?: unknown; at?: unknown };
    if (typeof parsed.message !== "string") return null;
    return {
      message: parsed.message,
      ...(typeof parsed.signature === "string" ? { signature: parsed.signature } : {}),
    };
  } catch {
    return null;
  }
}

function writeStoredRecoveryOutcome(
  wallet: string,
  outcome: { message: string; signature?: string },
): boolean {
  try {
    localStorage.setItem(
      recoveryOutcomeKey(wallet),
      JSON.stringify({ ...outcome, at: Date.now() }),
    );
    return readStoredRecoveryOutcome(wallet)?.message === outcome.message;
  } catch {
    return false;
  }
}

function rememberTraded(pda: string) {
  try {
    const list = (JSON.parse(localStorage.getItem(TRADED_KEY) ?? "[]") as TradedMarket[]).filter(
      (t) => t && typeof t.pda === "string",
    );
    const next = [{ pda, at: Date.now() }, ...list.filter((t) => t.pda !== pda)];
    localStorage.setItem(TRADED_KEY, JSON.stringify(next));
  } catch {
    // localStorage unavailable: claim discovery still covers the recent rounds
  }
}

export default function TradeApp({ marketOnly = false }: { marketOnly?: boolean } = {}) {
  const activeIntentRef = useRef<UncertainTransaction | null>(null);
  const activeIntentSignedRef = useRef(false);
  const [uncertainTx, setUncertainTx] = useState<UncertainTransaction | null>(null);

  const onSigned = useCallback((info: SignedTransactionInfo) => {
    const intent = activeIntentRef.current;
    if (!intent) return;
    const updated: UncertainTransaction = {
      ...intent,
      signature: info.signature,
      blockhash: info.blockhash,
    };
    if (!writeUncertainTx(updated)) {
      throw new Error("could not persist transaction signature before broadcast; aborted");
    }
    activeIntentRef.current = updated;
    activeIntentSignedRef.current = true;
    setUncertainTx(updated);
  }, []);

  const browserRpc = useMemo(
    () =>
      process.env.NEXT_PUBLIC_ODDSAY_RPC || typeof window === "undefined"
        ? RPC_URL
        : `${window.location.origin}/api/rpc`,
    [],
  );
  const session = useWalletSession({ storageKey: "oddsay-burner", rpc: browserRpc, onSigned });
  const {
    publicKey,
    client: walletClient,
    connection,
    status,
    refresh: refreshWallet,
    switchToBurner,
    importBurnerKey,
    resetBurnerWallet,
    restoreBurnerArchived,
    burner,
  } = session;

  const readClient = useMemo(
    () =>
      PmAmmClient.readOnly(
        legacyConnection(connection.rpcEndpoint, { commitment: "confirmed" }),
        toLegacyPublicKey(PROGRAM_ID),
        toLegacyPublicKey(MUSDC_MINT),
      ),
    [connection],
  );

  const params = useSearchParams();
  const rawOverride = useMemo(() => {
    const raw = params.get("market");
    if (!raw) return null;
    try {
      return new PublicKey(raw);
    } catch {
      return null;
    }
  }, [params]);
  const [overrideCleared, setOverrideCleared] = useState(false);
  const override = overrideCleared ? null : rawOverride;
  const overridePda = override?.toBase58() ?? null;
  const [selectedPair, setSelectedPair] = useState<SupportedPair>(() =>
    normalizePairParam(params.get("pair")),
  );
  const [spotsByPair, setSpotsByPair] = useState<Partial<Record<SupportedPair, PythSpot>>>({});
  const [spotStatusByPair, setSpotStatusByPair] = useState<
    Partial<Record<SupportedPair, "live" | "stale" | "unavailable" | "unknown">>
  >({});
  const spotsByPairRef = useRef(spotsByPair);
  const spotStatusByPairRef = useRef(spotStatusByPair);
  const [oracleAdmissionByPair, setOracleAdmissionByPair] = useState<
    Partial<Record<SupportedPair, PythSpot>>
  >({});
  const oracleAdmissionByPairRef = useRef(oracleAdmissionByPair);

  useEffect(() => {
    const next = normalizePairParam(params.get("pair"));
    setSelectedPair((current) => (current === next ? current : next));
  }, [params]);

  const selectPair = useCallback((pair: SupportedPair) => {
    setSelectedPair(pair);
    // Pair selection is an explicit exit from direct-market deep-link mode;
    // otherwise a verified SOL override could still receive a BTC-labelled buy.
    setOverrideCleared(true);
    try {
      const url = new URL(window.location.href);
      url.searchParams.set("pair", pair);
      url.searchParams.delete("market");
      window.history.replaceState(
        window.history.state,
        "",
        `${url.pathname}${url.search}${url.hash}`,
      );
    } catch {
      // URL sync is progressive enhancement; pair state still switches locally.
    }
  }, []);

  useEffect(() => {
    setOverrideCleared(false);
  }, [rawOverride]);

  const spotObservedAtRef = useRef<Partial<Record<SupportedPair, number>>>({});
  const admissionObservedAtRef = useRef<Partial<Record<SupportedPair, number>>>({});
  const acceptSpotObservation = useCallback((pair: SupportedPair, observedAt: number) => {
    const previous = spotObservedAtRef.current[pair] ?? 0;
    if (observedAt < previous) return false;
    spotObservedAtRef.current[pair] = observedAt;
    return true;
  }, []);
  // Dedicated admission observations have their own watermark. Selector-batch
  // observations may refresh display labels, but must not reject or otherwise
  // order the dedicated reads that control verified-buy admission.
  const acceptAdmissionSpotObservation = useCallback((pair: SupportedPair, observedAt: number) => {
    const previous = admissionObservedAtRef.current[pair] ?? 0;
    if (observedAt < previous) return false;
    admissionObservedAtRef.current[pair] = observedAt;
    return true;
  }, []);

  const [rounds, setRounds] = useState<RoundView[]>([]);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [records, setRecords] = useState<RoundsResponse | null>(null);
  const [nowSecs, setNowSecs] = useState(() => Math.floor(Date.now() / 1000));
  const [amountStr, setAmountStr] = useState("5");
  const [guard, setGuard] = useState<{
    side: "UP" | "DOWN";
    minTokens: number;
    marketPda: string;
    wallet: string;
  } | null>(null);
  const [receipts, setReceipts] = useState<TxReceipt[]>([]);
  const [claimable, setClaimable] = useState<ClaimablePosition[]>([]);
  const [heldPositions, setHeldPositions] = useState<HeldPosition[]>([]);
  const [quickstartOpen, setQuickstartOpen] = useState(false);
  const [hasHeldPositions, setHasHeldPositions] = useState(false);
  const [unclassifiedTokenCount, setUnclassifiedTokenCount] = useState(0);
  const [claimScanState, setClaimScanState] = useState<"idle" | "scanning" | "ok">("idle");
  const debug = params.get("debug") === "1";
  const [buyBusy, setBuyBusy] = useState<"UP" | "DOWN" | null>(null);
  const [buyOraclePair, setBuyOraclePair] = useState<SupportedPair | null>(null);
  const [claimBusy, setClaimBusy] = useState<string | null>(null);
  const [resetBusy, setResetBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [claimError, setClaimError] = useState<string | null>(null);
  const [claimNotice, setClaimNotice] = useState<string | null>(null);
  const [resetError, setResetError] = useState<string | null>(null);
  const [recoveryNotice, setRecoveryNotice] = useState<{
    message: string;
    signature?: string;
  } | null>(null);
  const [reconciliationPending, setReconciliationPending] = useState(false);
  const [acceptedCustomMarket, setAcceptedCustomMarket] = useState<CustomMarketConsent | null>(
    null,
  );
  const polling = useRef(false);
  const walletMutationBusy = useRef(false);
  const walletRefreshNeeded = useRef(false);
  const claimScanSeq = useRef(0);
  const publicKeyRef = useRef(publicKey);
  const roundsRef = useRef(rounds);
  const receiptsRef = useRef(receipts);
  const rawSpot = spotsByPair[selectedPair] ?? null;
  const spot = useMemo(() => {
    if (!rawSpot) return null;
    const ageSecs = Math.max(0, nowSecs - rawSpot.publishTime);
    return {
      ...rawSpot,
      ageSecs,
      status: spotSnapshotLive(rawSpot, selectedPair, nowSecs) ? "live" : "stale",
    } satisfies PythSpot;
  }, [rawSpot, nowSecs, selectedPair]);

  const admissionSpot = oracleAdmissionByPair[selectedPair] ?? null;
  const oracleLive =
    admissionSpot !== null && spotSnapshotLive(admissionSpot, selectedPair, nowSecs);

  // A buy transaction can remain in progress across oracle polls. This
  // callback reads the newest accepted snapshots rather than the value captured
  // when the button was clicked. The refs are updated synchronously by the poll
  // handlers, before React state is committed.
  const oracleLiveNow = useCallback((pair: SupportedPair) => {
    const snapshot = oracleAdmissionByPairRef.current[pair];
    if (!snapshot) return false;
    return spotSnapshotLive(snapshot, pair, Math.floor(Date.now() / 1000));
  }, []);

  // Force one dedicated, ordered oracle observation immediately before wallet
  // handoff. Unlike the background pollers, transport/gateway failure is
  // fail-closed here instead of relying on a prior positive snapshot.
  const recheckOracleAdmission = useCallback(
    async (pair: SupportedPair) => {
      const watermarkAtStart = admissionObservedAtRef.current[pair] ?? 0;
      try {
        const r = await fetch(`/api/spot?pair=${encodeURIComponent(pair)}&fresh=1`, {
          cache: "no-store",
          signal: AbortSignal.timeout(ORACLE_RECHECK_TIMEOUT_MS),
        });
        const data = (await r.json().catch(() => null)) as
          | (PythSpot & { status?: "live" | "stale" | "unavailable" })
          | { error?: string; pair?: SupportedPair; status?: "unavailable"; generatedAt?: number }
          | null;
        const legacySolResponse = pair === "SOL/USD" && data?.pair === undefined;
        if (!data || (!legacySolResponse && data.pair !== pair)) return false;
        if (typeof data.generatedAt === "number" && Number.isFinite(data.generatedAt)) {
          if (!acceptAdmissionSpotObservation(pair, data.generatedAt)) {
            const current = oracleAdmissionByPairRef.current[pair];
            return current ? spotSnapshotLive(current, pair, Math.floor(Date.now() / 1000)) : false;
          }
        }
        if (!r.ok || data.status === "unavailable" || "error" in data) {
          if (typeof data.generatedAt === "number" && Number.isFinite(data.generatedAt)) {
            const nextAdmission = { ...oracleAdmissionByPairRef.current };
            delete nextAdmission[pair];
            oracleAdmissionByPairRef.current = nextAdmission;
            setOracleAdmissionByPair(nextAdmission);
          }
          return false;
        }
        if (!("price" in data) || typeof data.price !== "number") return false;
        if (legacySolResponse && (admissionObservedAtRef.current[pair] ?? 0) !== watermarkAtStart) {
          const current = oracleAdmissionByPairRef.current[pair];
          return current ? spotSnapshotLive(current, pair, Math.floor(Date.now() / 1000)) : false;
        }
        oracleAdmissionByPairRef.current = {
          ...oracleAdmissionByPairRef.current,
          [pair]: data as PythSpot,
        };
        setOracleAdmissionByPair(oracleAdmissionByPairRef.current);
        return spotSnapshotLive(data as PythSpot, pair, Math.floor(Date.now() / 1000));
      } catch {
        return false;
      }
    },
    [acceptAdmissionSpotObservation],
  );

  useEffect(() => {
    receiptsRef.current = receipts;
  }, [receipts]);

  useEffect(() => {
    publicKeyRef.current = publicKey;
  }, [publicKey]);

  useEffect(() => {
    roundsRef.current = rounds;
  }, [rounds]);

  // Clock tick for the countdown (display only — no RPC).
  useEffect(() => {
    const id = setInterval(() => setNowSecs(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    if (!publicKey) {
      setUncertainTx(null);
      return;
    }
    const walletAddress = publicKey.toBase58();
    const syncUncertain = () => {
      setUncertainTx(readUncertainTx(walletAddress));
    };
    syncUncertain();
    const onStorage = (event: StorageEvent) => {
      if (event.key === uncertainTxKey(walletAddress) || event.key === null) syncUncertain();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [publicKey]);

  useEffect(() => {
    claimScanSeq.current += 1;
    walletRefreshNeeded.current = false;
    setReconciliationPending(false);
    setClaimable([]);
    setHeldPositions([]);
    setHasHeldPositions(false);
    setUnclassifiedTokenCount(0);
    setClaimScanState("idle");
    setReceipts(publicKey ? loadStoredReceipts(publicKey.toBase58()) : []);
    setAmountStr("5");
    setGuard(null);
    setActionError(null);
    setClaimError(null);
    setResetError(null);
    setRecoveryNotice(publicKey ? readStoredRecoveryOutcome(publicKey.toBase58()) : null);
  }, [publicKey]);

  // One batched read for every round this page tracks (see header comment).
  const scanClaimable = useCallback(
    async (allViews: RoundView[]) => {
      if (!publicKey) {
        claimScanSeq.current += 1;
        setClaimable([]);
        setHasHeldPositions(false);
        setUnclassifiedTokenCount(0);
        return;
      }
      const scanId = ++claimScanSeq.current;
      const walletAtStart = publicKey;
      const isCurrent = () =>
        scanId === claimScanSeq.current && publicKeyRef.current?.equals(walletAtStart) === true;
      try {
        if (!publicKeyRef.current?.equals(walletAtStart)) return;
        setClaimScanState("scanning");
        const {
          positions,
          heldPositions: activeHeld,
          hasHeldPositions: held,
          unclassifiedTokenCount: unclassified,
          heldForDebug,
        } = await fetchWalletPositions(connection, walletAtStart, allViews, readClient);
        if (!isCurrent()) return;
        setClaimable(positions);
        setHeldPositions(activeHeld);
        setHasHeldPositions(held);
        setUnclassifiedTokenCount(unclassified);
        setClaimScanState("ok");
        if (debug) {
          console.debug(
            "[oddsay] claim scan:",
            JSON.stringify({
              resolved: allViews
                .filter((v) => v.state.resolved && v.state.winner)
                .map((v) => ({ pda: v.pda, winner: v.state.winner })),
              held: heldForDebug,
              hasHeldPositions: held,
              unclassifiedTokenCount: unclassified,
              positions: positions.length,
            }),
          );
        }
      } catch (e) {
        if (isCurrent()) setClaimScanState("idle");
        // devnet read failed (often 429): retried on the next poll tick
        if (debug) console.debug("[oddsay] claim scan failed:", String(e));
      }
    },
    [publicKey, connection, readClient, debug],
  );

  const poll = useCallback(async () => {
    if (polling.current) return;
    polling.current = true;
    try {
      const now = Math.floor(Date.now() / 1000);
      const { roundId } = currentRoundWindow(now);
      const ids: number[] = [];
      for (let i = ROUND_LOOKBACK; i >= 0; i--) ids.push(roundId - i);
      const gridPdas = ids.flatMap((id) =>
        TRADE_PAIRS.map((cfg) =>
          toV3PublicKey(readClient.marketPda(marketIdForRound(cfg.pair, id))),
        ),
      );
      const extra = [...loadTraded(), ...(override ? [override.toBase58()] : [])].filter(
        (p, i, a) => a.indexOf(p) === i,
      );
      const targets = [...gridPdas];
      for (const p of extra) {
        try {
          const k = new PublicKey(p);
          if (!targets.some((t) => t.equals(k))) targets.push(k);
        } catch {
          // ignore malformed stored keys
        }
      }
      const accounts = await fetchMarkets(readClient, targets);
      const views: RoundView[] = [];
      targets.forEach((pda, i) => {
        const m = accounts[i];
        if (!m) return;
        const marketId = Number(m.marketId);
        const pair = pairForMarketId(marketId);
        views.push({
          pda: pda.toBase58(),
          marketId,
          startTs: Number(m.startTs),
          endTs: Number(m.endTs),
          account: m,
          state: marketState(m),
          oddsayRound: pair !== null && isOddsayRound(m, BUILDER_WALLET.toBase58(), now, pair),
          directLink: override ? pda.equals(override) : false,
          pair,
        });
      });
      setRounds(views);
      setUpdatedAt(Date.now());
      setPollError(null);
      if (debug) {
        console.debug(
          "[oddsay] poll:",
          JSON.stringify({
            targets: targets.map((t) => t.toBase58().slice(0, 8)),
            views: views.map((v) => ({
              pda: v.pda.slice(0, 8),
              resolved: v.state.resolved,
              winner: v.state.winner,
              secondsLeft: v.state.secondsLeft,
            })),
          }),
        );
      }
      if (walletRefreshNeeded.current) {
        try {
          if (await refreshWallet()) {
            walletRefreshNeeded.current = false;
            setReconciliationPending(false);
          }
        } catch {
          // retried on the next poll tick
        }
      }
      // claim scan on every tick (keeps retrying through devnet 429s)
      void scanClaimable(views);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setPollError(
        /429|rate limit/i.test(msg) ? "Devnet RPC busy — retrying automatically in 15 s…" : msg,
      );
    } finally {
      polling.current = false;
    }
  }, [readClient, override, scanClaimable, refreshWallet]);

  useEffect(() => {
    try {
      setQuickstartOpen(localStorage.getItem("oddsay-quickstart-dismissed") !== "1");
    } catch {}
  }, []);

  useEffect(() => {
    const watchedPairs = [
      ...new Set([selectedPair, ...(buyOraclePair ? [buyOraclePair] : [])] as SupportedPair[]),
    ];
    const loadSpot = (pair: SupportedPair) => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      void fetch(`/api/spot?pair=${encodeURIComponent(pair)}`, { cache: "no-store" })
        .then(async (r) => {
          const data = (await r.json().catch(() => null)) as
            | (PythSpot & { status?: "live" | "stale" | "unavailable" })
            | { error?: string; pair?: SupportedPair; status?: "unavailable"; generatedAt?: number }
            | null;
          const invalidateSpot = () => {
            // A current unavailable/error response invalidates the pair snapshot
            // immediately in both render state and the running-transaction ref.
            const nextSpots = { ...spotsByPairRef.current };
            delete nextSpots[pair];
            spotsByPairRef.current = nextSpots;
            const nextAdmission = { ...oracleAdmissionByPairRef.current };
            delete nextAdmission[pair];
            oracleAdmissionByPairRef.current = nextAdmission;
            setOracleAdmissionByPair(nextAdmission);
            spotStatusByPairRef.current = {
              ...spotStatusByPairRef.current,
              [pair]: "unavailable",
            };
            setSpotsByPair(nextSpots);
            setSpotStatusByPair(spotStatusByPairRef.current);
          };
          const legacySolResponse = pair === "SOL/USD" && data?.pair === undefined;
          if (data && !legacySolResponse && data.pair !== pair) return;
          if (data && typeof data.generatedAt === "number" && Number.isFinite(data.generatedAt)) {
            if (!acceptAdmissionSpotObservation(pair, data.generatedAt)) return;
          }
          if (!r.ok) {
            // Intermediary/gateway failures can arrive without the structured
            // server timestamp. Those transport errors are not ordered oracle
            // observations and must not erase a newer accepted live snapshot.
            if (!data || typeof data.generatedAt !== "number" || !Number.isFinite(data.generatedAt))
              return;
            invalidateSpot();
            return;
          }
          if (!data) return;
          if (data.status === "unavailable" || "error" in data) {
            invalidateSpot();
            return;
          }
          // Positive and negative snapshots are ordered by server observation
          // time across dedicated admission polls.
          if ("price" in data && typeof data.price === "number") {
            spotsByPairRef.current = {
              ...spotsByPairRef.current,
              [pair]: data as PythSpot,
            };
            oracleAdmissionByPairRef.current = {
              ...oracleAdmissionByPairRef.current,
              [pair]: data as PythSpot,
            };
            setOracleAdmissionByPair(oracleAdmissionByPairRef.current);
            spotStatusByPairRef.current = {
              ...spotStatusByPairRef.current,
              [pair]: data.status ?? "live",
            };
            setSpotsByPair(spotsByPairRef.current);
            setSpotStatusByPair(spotStatusByPairRef.current);
          }
        })
        .catch(() => {});
    };
    const loadWatchedSpots = () => {
      for (const pair of watchedPairs) loadSpot(pair);
    };
    loadWatchedSpots();
    const spotTimer = setInterval(loadWatchedSpots, 3_000);
    return () => {
      // Clearing the interval must not discard an already-started dedicated
      // response: after a pair switch that response may still own admission
      // for an in-flight buy. It is keyed by pair and ordered by generatedAt.
      clearInterval(spotTimer);
    };
  }, [selectedPair, buyOraclePair, acceptAdmissionSpotObservation]);

  // A lower-frequency all-pair oracle read drives truthful market-selector
  // PENDING/OFF-HOURS labels without fabricating prices for inactive pairs.
  useEffect(() => {
    let active = true;
    const loadAllSpots = () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      void fetch(`/api/spot?pair=all&exclude=${encodeURIComponent(selectedPair)}`, {
        cache: "no-store",
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          if (!active || !data || typeof data !== "object" || !data.spots) return;
          const updates: Partial<Record<SupportedPair, PythSpot>> = {};
          const removals: SupportedPair[] = [];
          const statuses: Partial<
            Record<SupportedPair, "live" | "stale" | "unavailable" | "unknown">
          > = {};
          for (const cfg of TRADE_PAIRS) {
            // The dedicated selected-pair poller is the only writer allowed to
            // control verified-buy admission for that pair; the batch refreshes
            // selector status for the other pairs only.
            if (cfg.pair === selectedPair) continue;
            const spot = data.spots[cfg.pair];
            if (spot && typeof spot.generatedAt === "number" && Number.isFinite(spot.generatedAt)) {
              if (!acceptSpotObservation(cfg.pair, spot.generatedAt)) continue;
            }
            const validSnapshot = spot && typeof spot.price === "number" && spot.pair === cfg.pair;
            if (validSnapshot) {
              updates[cfg.pair] = spot as PythSpot;
              statuses[cfg.pair] = spot.status === "stale" ? "stale" : "live";
            } else {
              removals.push(cfg.pair);
              statuses[cfg.pair] = "unavailable";
            }
          }
          const nextSpots = { ...spotsByPairRef.current, ...updates };
          for (const pair of removals) delete nextSpots[pair];
          spotsByPairRef.current = nextSpots;
          spotStatusByPairRef.current = { ...spotStatusByPairRef.current, ...statuses };
          setSpotsByPair(nextSpots);
          setSpotStatusByPair(spotStatusByPairRef.current);
        })
        .catch(() => {});
    };
    loadAllSpots();
    const timer = setInterval(loadAllSpots, 30_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [acceptSpotObservation, selectedPair]);

  useEffect(() => {
    poll();
    const id = setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState === "visible") poll();
    }, POLL_MS);
    const onVis = () => {
      if (document.visibilityState === "visible") poll();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [poll]);

  const activeRound = useMemo(() => {
    const live = rounds.filter(
      (v) => !v.state.resolved && v.state.secondsLeft > 0 && v.startTs <= nowSecs,
    );
    if (overridePda) {
      const linked = live.find((v) => v.pda === overridePda) ?? null;
      // Never expose a verified override under a mismatched pair label, even
      // for the single render before the deep-link pair synchronization effect.
      if (linked?.oddsayRound && linked.pair && linked.pair !== selectedPair) return null;
      return linked;
    }
    return live.find((v) => v.oddsayRound && v.pair === selectedPair) ?? null;
  }, [rounds, overridePda, nowSecs, selectedPair]);

  useEffect(() => {
    if (!overridePda) return;
    const linked = rounds.find((v) => v.pda === overridePda);
    if (!linked?.oddsayRound || !linked.pair || linked.pair === selectedPair) return;
    setSelectedPair(linked.pair);
    try {
      const url = new URL(window.location.href);
      url.searchParams.set("pair", linked.pair);
      window.history.replaceState(
        window.history.state,
        "",
        `${url.pathname}${url.search}${url.hash}`,
      );
    } catch {
      // deep-link state is already correct locally even when URL sync is unavailable
    }
  }, [rounds, overridePda, selectedPair]);

  const activeRoundPda = activeRound?.pda ?? null;

  // Operator round records (REPLAY + strike evidence). Refresh every 15s and on round transition.
  useEffect(() => {
    let stop = false;
    const load = async () => {
      try {
        const res = await fetch(`/api/rounds?pair=${encodeURIComponent(selectedPair)}`, {
          cache: "no-store",
        });
        const body = res.ok ? ((await res.json()) as RoundsResponse) : null;
        if (body && !stop) {
          const legacySolRecords = selectedPair === "SOL/USD" && body.pair === undefined;
          if (body.pair === selectedPair || legacySolRecords) {
            // During a mixed backend rollback a legacy response can be
            // unfiltered. Re-filter every informational row client-side before
            // assigning the selected-pair label to the response.
            const matchesPair = (round: { pair?: unknown; name?: unknown; marketId?: unknown }) =>
              inferRecordPair(round) === selectedPair;
            setRecords({
              ...body,
              pair: selectedPair,
              rounds: Array.isArray(body.rounds) ? body.rounds.filter(matchesPair) : [],
              missingExample:
                body.missingExample && matchesPair(body.missingExample)
                  ? body.missingExample
                  : null,
            });
          }
        }
      } catch {
        // keep the previous records; the panel labels the source
      }
    };
    load();
    const id = setInterval(load, 15_000);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, [activeRoundPda, selectedPair]);
  const activeRoundAuthority = activeRound?.account.authority.toBase58() ?? null;
  const previousRoundPdaRef = useRef<string | null>(null);
  useEffect(() => {
    const previousRoundPda = previousRoundPdaRef.current;
    previousRoundPdaRef.current = activeRoundPda;
    if (previousRoundPda !== null && previousRoundPda !== activeRoundPda && guard !== null) {
      setAmountStr("5");
      setGuard(null);
    }
  }, [activeRoundPda, guard]);

  useEffect(() => {
    setAcceptedCustomMarket((current) => {
      if (!current) return null;
      if (current.market === activeRoundPda && current.authority === activeRoundAuthority) {
        return current;
      }
      return null;
    });
  }, [overridePda, activeRoundPda, activeRoundAuthority]);

  const resolvedRounds = useMemo(
    () =>
      rounds
        .filter((v) => v.state.resolved && v.state.winner && v.pair === selectedPair)
        .sort((a, b) => b.endTs - a.endTs),
    [rounds, selectedPair],
  );

  const roundWindow = useMemo(() => currentRoundWindow(nowSecs), [nowSecs]);
  const strike = useMemo(() => {
    if (!activeRound || !activeRound.oddsayRound || !records || records.fixture) return null;
    const open = trustedOpenEvidenceFor(
      records.rounds,
      roundIdAt(activeRound.endTs - ROUND_SECS),
      activeRound.pda,
      selectedPair,
    );
    return open ? open.price : null;
  }, [activeRound, records, selectedPair]);

  useEffect(() => {
    setGuard(null);
    setActionError(null);
    setRecords((current) => (current?.pair === selectedPair ? current : null));
  }, [selectedPair]);

  const activeGuard = useMemo(() => {
    if (!guard || !activeRound || !publicKey) return null;
    if (guard.marketPda !== activeRound.pda || guard.wallet !== publicKey.toBase58()) return null;
    return guard;
  }, [guard, activeRound, publicKey]);

  // Claimable positions: winning tokens held across all resolved rounds in
  // view. Runs with EVERY poll (every 15 s) so a rate-limited read retries on
  // the next tick instead of leaving a stale "no winning tickets" state.
  const refreshAll = useCallback(async () => {
    const [, walletResult] = await Promise.allSettled([poll(), refreshWallet()]);
    return walletResult.status === "fulfilled" && walletResult.value === true;
  }, [poll, refreshWallet]);

  const pairClaimable = useMemo(
    () => claimable.filter((p) => p.pair === selectedPair || p.pair === null),
    [claimable, selectedPair],
  );
  const pairHeldPositions = useMemo(
    () => heldPositions.filter((p) => p.pair === selectedPair || p.pair === null),
    [heldPositions, selectedPair],
  );
  const pairAvailability = useMemo(() => {
    const out: Record<
      string,
      { activeRoundId: number | null; spotStatus?: "live" | "stale" | "unavailable" | "unknown" }
    > = {};
    for (const cfg of TRADE_PAIRS) {
      // On-chain round discovery is authoritative for the LIVE pill; operator
      // records are only a fallback while the first scan is still in flight.
      const discovered = rounds.find(
        (v) =>
          v.pair === cfg.pair &&
          v.oddsayRound &&
          !v.state.resolved &&
          v.state.secondsLeft > 0 &&
          v.startTs <= nowSecs,
      );
      const status = records?.pairs?.find((p) => p.pair === cfg.pair);
      out[cfg.pair] = {
        activeRoundId: discovered?.marketId ?? status?.activeRoundId ?? null,
        spotStatus: (() => {
          const snapshot = spotsByPair[cfg.pair];
          if (snapshot) {
            return spotSnapshotLive(snapshot, cfg.pair, nowSecs) ? "live" : "stale";
          }
          return spotStatusByPair[cfg.pair] ?? "unknown";
        })(),
      };
    }
    return out;
  }, [rounds, nowSecs, records, spotsByPair, spotStatusByPair]);

  const buy = useCallback(
    async (side: "UP" | "DOWN") => {
      if (
        !activeRound ||
        (overridePda !== null && activeRound.pda !== overridePda) ||
        !walletClient ||
        !publicKey ||
        walletMutationBusy.current ||
        walletRefreshNeeded.current ||
        uncertainTx !== null
      )
        return;
      if (!isCustomMarketConsentValid(activeRound, acceptedCustomMarket)) {
        setActionError(
          `Acknowledge unverified custom market ${activeRound.pda} (authority ${activeRound.account.authority.toBase58()}) before buying.`,
        );
        return;
      }
      if (activeRound.oddsayRound && activeRound.pair && activeRound.pair !== selectedPair) {
        setActionError(
          `Selected pair ${selectedPair} does not control verified ${activeRound.pair} market ${activeRound.pda}; pair synchronization is required before buying.`,
        );
        return;
      }
      const oraclePair = activeRound.pair ?? selectedPair;
      if (activeRound.oddsayRound && !oracleLive) {
        setActionError(
          `${oraclePair} oracle is not live; trading is paused rather than substituting another price.`,
        );
        return;
      }
      const amount = Number(amountStr);
      if (!Number.isFinite(amount) || amount <= 0) return;
      if (session.balances !== null && session.balances.sol <= 0) {
        if (session.mode === "burner") {
          setBuyBusy(side);
          setActionError(null);
          const drip = await session.airdropSol();
          setBuyBusy(null);
          if (!drip.ok) {
            setActionError(
              drip.message ||
                "Burner wallet has 0 devnet SOL for tx fees — use Airdrop SOL / faucet.solana.com or Connect Wallet.",
            );
            return;
          }
        } else {
          setActionError(
            "Connected wallet has 0 devnet SOL for tx fees — fund devSOL via faucet.solana.com.",
          );
          return;
        }
      }
      const amountIn = Math.round(amount * Number(MICROS));
      const direction = directionFor(side);
      const pda = new PublicKey(activeRound.pda);
      const walletAtStart = publicKey;
      const isCurrentWallet = () => publicKeyRef.current?.equals(walletAtStart) === true;
      const ticketMint =
        side === "UP"
          ? readClient.yesMint(toLegacyPublicKey(pda))
          : readClient.noMint(toLegacyPublicKey(pda));
      walletMutationBusy.current = true;
      setBuyOraclePair(oraclePair);
      let releaseSubmissionLock: () => void;
      try {
        releaseSubmissionLock = await acquireSubmissionLock(walletAtStart.toBase58());
      } catch (e) {
        walletMutationBusy.current = false;
        setActionError(
          `Could not take the wallet submission lock: ${e instanceof Error ? e.message : String(e)}`,
        );
        setBuyOraclePair(null);
        return;
      }
      let signature: string | null = null;
      let sendReturned = false;
      let persistedIntent: UncertainTransaction | null = null;
      const recoveryId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const guardForBuy = activeGuard;
      try {
        if (!isCurrentWallet() || !(await session.isSubmissionValid(walletAtStart.toBase58()))) {
          setActionError("Active wallet changed before submission; retry with the active wallet.");
          return;
        }
        const existingUncertain = readUncertainTx(walletAtStart.toBase58());
        if (existingUncertain !== null) {
          setUncertainTx(existingUncertain);
          return;
        }
        setBuyBusy(side);
        setActionError(null);
        setRecoveryNotice(null);
        const q = quoteSwap(activeRound.account, direction, amountIn);
        const minTokensMicro =
          guardForBuy && guardForBuy.side === side
            ? Math.floor(guardForBuy.minTokens * Number(MICROS))
            : null;
        const minOut = minTokensMicro ?? minOutput(q, DEFAULT_SLIPPAGE_BPS);

        let baselineSignature: string | null = null;
        let preBlockhash: string | null = null;
        try {
          const [sigsRes, bhRes] = await Promise.allSettled([
            connection.getSignaturesForAddress(walletAtStart, { limit: 1 }),
            connection.getLatestBlockhash("confirmed"),
          ]);
          if (sigsRes.status === "fulfilled" && sigsRes.value.length > 0) {
            baselineSignature = sigsRes.value[0].signature;
          }
          if (bhRes.status === "fulfilled") {
            preBlockhash = bhRes.value.blockhash;
          }
        } catch {
          // baseline metadata is best-effort
        }

        if (activeRound.oddsayRound) {
          const oracleCurrent = await recheckOracleAdmission(oraclePair);
          if (!oracleCurrent || !oracleLiveNow(oraclePair)) {
            setActionError(
              `${oraclePair} oracle is not live; trading is paused rather than substituting another price.`,
            );
            return;
          }
        }

        // Persist the intended market before submission so a reload during the
        // broadcast/confirmation window still leaves the position discoverable.
        rememberTraded(activeRound.pda);
        const uncertainIntent: UncertainTransaction = {
          id: recoveryId,
          wallet: walletAtStart.toBase58(),
          market: activeRound.pda,
          kind: "swap",
          signature: null,
          preBlockhash,
          baselineSignature,
          side,
          amountIn,
          at: Date.now(),
        };
        if (!writeUncertainTx(uncertainIntent)) {
          throw new Error("could not persist the transaction recovery lock; submission blocked");
        }
        persistedIntent = uncertainIntent;
        activeIntentRef.current = uncertainIntent;
        activeIntentSignedRef.current = false;
        setUncertainTx(uncertainIntent);

        signature = await walletClient.send.swap(
          toLegacyPublicKey(pda),
          direction,
          amountIn,
          minOut,
        );
        sendReturned = true;
        const signedUncertain: UncertainTransaction = {
          ...(activeIntentRef.current ?? uncertainIntent),
          signature,
        };
        writeUncertainTx(signedUncertain);
        setUncertainTx(signedUncertain);
        const deltas = await transactionTokenDeltas(connection, signature, walletAtStart, [
          MUSDC_MINT,
          toV3PublicKey(ticketMint),
        ]);
        const usdcDelta = deltas.get(MUSDC_MINT.toBase58()) ?? 0n;
        const ticketDelta = deltas.get(ticketMint.toBase58()) ?? 0n;
        const receipt = receiptFromWalletDeltas(
          { mUsdc: -usdcDelta, tickets: 0n },
          { mUsdc: 0n, tickets: ticketDelta },
          q.out / 1e6,
        );
        const txReceipt: TxReceipt = {
          kind: "swap" as const,
          pair: activeRound.pair ?? selectedPair,
          marketPda: activeRound.pda,
          signature: signature as string,
          side,
          expectedTokensMicro: q.out,
          minTokensMicro: minOut,
          feeMicro: q.fee,
          actualTokens: receipt.tokensReceived,
          debitMicro: receipt.debit,
          matchesExpectation: receipt.shield.matchesExpectation,
          at: Date.now(),
        };
        const storedReceipt = appendStoredReceipt(
          walletAtStart.toBase58(),
          txReceipt,
          isCurrentWallet() ? receiptsRef.current : [],
        );
        if (!isCurrentWallet()) return;
        setReceipts(storedReceipt.receipts);
        if (!storedReceipt.persisted) {
          setRecoveryNotice(receiptPersistenceOutcome(signature as string));
        }
        if (guardForBuy) {
          setGuard((current) => (current === guardForBuy ? null : current));
        }
        const swapRefreshed = await refreshAll();
        if (!isCurrentWallet()) return;
        walletRefreshNeeded.current = !swapRefreshed;
        setReconciliationPending(!swapRefreshed);
        if (swapRefreshed) {
          if (!storedReceipt.persisted) {
            writeStoredRecoveryOutcome(
              walletAtStart.toBase58(),
              receiptPersistenceOutcome(signature as string),
            );
          }
          if (clearUncertainTx(recoveryId, walletAtStart.toBase58())) {
            setUncertainTx((cur) => (cur?.id === recoveryId ? null : cur));
          }
        }
      } catch (e) {
        const captured = activeIntentRef.current;
        const effectiveSig = signature ?? captured?.signature ?? null;
        const signedOrBroadcast = effectiveSig !== null || activeIntentSignedRef.current;
        let mapped = mapTransactionAnchorError(e);
        let displayErr: unknown = e;
        const preflight = !sendReturned && isPreflightRejection(e, mapped);
        let confirmedFailure = !sendReturned && isConfirmedOnChainFailure(e);
        if (signedOrBroadcast && !sendReturned && !preflight && !confirmedFailure && effectiveSig) {
          const verified = await resolveConfirmedTransactionFailure(connection, effectiveSig, e);
          confirmedFailure = verified.confirmedFailure;
          if (verified.mapped) mapped = verified.mapped;
          if (verified.confirmedFailure) displayErr = verified.displayErr;
        }
        const needsRecovery =
          signedOrBroadcast && (sendReturned || (!preflight && !confirmedFailure));
        if (persistedIntent) {
          if (!needsRecovery) {
            if (clearUncertainTx(recoveryId, walletAtStart.toBase58())) {
              setUncertainTx((cur) => (cur?.id === recoveryId ? null : cur));
            }
          } else {
            const uncertain: UncertainTransaction = {
              ...(captured ?? persistedIntent),
              signature: effectiveSig,
            };
            writeUncertainTx(uncertain);
            if (isCurrentWallet()) setUncertainTx(uncertain);
          }
        }
        if (!isCurrentWallet()) return;
        setActionError(
          formatFailedSubmission({
            err: displayErr,
            mapped,
            fallbackLabel: "swap failed",
            postBalanceMsg: "but the post-swap balance snapshot failed.",
            sendReturned,
            needsRecovery,
            effectiveSig,
          }),
        );
        if (persistedIntent && needsRecovery) {
          walletRefreshNeeded.current = true;
          setReconciliationPending(true);
          const recovered = await refreshAll();
          if (isCurrentWallet()) {
            walletRefreshNeeded.current = !recovered;
            setReconciliationPending(!recovered);
          }
        }
      } finally {
        activeIntentRef.current = null;
        activeIntentSignedRef.current = false;
        releaseSubmissionLock();
        walletMutationBusy.current = false;
        setBuyBusy(null);
        setBuyOraclePair(null);
      }
    },
    [
      activeRound,
      overridePda,
      walletClient,
      publicKey,
      amountStr,
      activeGuard,
      acceptedCustomMarket,
      readClient,
      connection,
      refreshAll,
      uncertainTx,
      oracleLive,
      oracleLiveNow,
      recheckOracleAdmission,
      selectedPair,
      session.balances,
      session.mode,
      session.airdropSol,
    ],
  );

  const claim = useCallback(
    async (p: ClaimablePosition) => {
      if (
        !walletClient ||
        !publicKey ||
        walletMutationBusy.current ||
        walletRefreshNeeded.current ||
        uncertainTx !== null
      )
        return;
      const walletAtStart = publicKey;
      const isCurrentWallet = () => publicKeyRef.current?.equals(walletAtStart) === true;
      walletMutationBusy.current = true;
      let releaseSubmissionLock: () => void;
      try {
        releaseSubmissionLock = await acquireSubmissionLock(walletAtStart.toBase58());
      } catch (e) {
        walletMutationBusy.current = false;
        setClaimError(
          `Could not take the wallet submission lock: ${e instanceof Error ? e.message : String(e)}`,
        );
        return;
      }
      let signature: string | null = null;
      let sendReturned = false;
      let persistedIntent: UncertainTransaction | null = null;
      const recoveryId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      try {
        if (!isCurrentWallet() || !(await session.isSubmissionValid(walletAtStart.toBase58()))) {
          setClaimError("Active wallet changed before claim; retry with the active wallet.");
          return;
        }
        const existingUncertain = readUncertainTx(walletAtStart.toBase58());
        if (existingUncertain !== null) {
          setUncertainTx(existingUncertain);
          return;
        }
        setClaimBusy(p.pda);
        setClaimError(null);
        setClaimNotice(null);
        setRecoveryNotice(null);

        let baselineSignature: string | null = null;
        let preBlockhash: string | null = null;
        try {
          const [sigsRes, bhRes] = await Promise.allSettled([
            connection.getSignaturesForAddress(walletAtStart, { limit: 1 }),
            connection.getLatestBlockhash("confirmed"),
          ]);
          if (sigsRes.status === "fulfilled" && sigsRes.value.length > 0) {
            baselineSignature = sigsRes.value[0].signature;
          }
          if (bhRes.status === "fulfilled") {
            preBlockhash = bhRes.value.blockhash;
          }
        } catch {
          // baseline metadata is best-effort
        }

        const uncertainIntent: UncertainTransaction = {
          id: recoveryId,
          wallet: walletAtStart.toBase58(),
          market: p.pda,
          kind: "claim",
          signature: null,
          preBlockhash,
          baselineSignature,
          at: Date.now(),
        };
        if (!writeUncertainTx(uncertainIntent)) {
          throw new Error("could not persist the transaction recovery lock; submission blocked");
        }
        persistedIntent = uncertainIntent;
        activeIntentRef.current = uncertainIntent;
        activeIntentSignedRef.current = false;
        setUncertainTx(uncertainIntent);

        signature = await walletClient.send.claimWinnings(toLegacyPublicKey(new PublicKey(p.pda)));
        sendReturned = true;
        const signedUncertain: UncertainTransaction = {
          ...(activeIntentRef.current ?? uncertainIntent),
          signature,
        };
        writeUncertainTx(signedUncertain);
        setUncertainTx(signedUncertain);
        const deltas = await transactionTokenDeltas(connection, signature, walletAtStart, [
          MUSDC_MINT,
        ]);
        const received = deltas.get(MUSDC_MINT.toBase58()) ?? 0n;
        const txReceipt: TxReceipt = {
          kind: "claim" as const,
          pair: p.pair ?? selectedPair,
          signature: signature as string,
          actualTokens: p.tickets,
          payoutMusdc: p.payoutMusdc,
          receivedMicro: received,
          at: Date.now(),
        };
        const storedReceipt = appendStoredReceipt(
          walletAtStart.toBase58(),
          txReceipt,
          isCurrentWallet() ? receiptsRef.current : [],
        );
        if (!isCurrentWallet()) return;
        setReceipts(storedReceipt.receipts);
        setClaimNotice(
          received > 0n
            ? `Your claim has succeeded — ${(Number(received) / 1e6).toFixed(6)} mUSDC received.`
            : "Your claim has succeeded.",
        );
        if (!storedReceipt.persisted) {
          setRecoveryNotice(receiptPersistenceOutcome(signature as string));
        }
        const claimRefreshed = await refreshAll();
        if (!isCurrentWallet()) return;
        walletRefreshNeeded.current = !claimRefreshed;
        setReconciliationPending(!claimRefreshed);
        if (claimRefreshed) {
          if (!storedReceipt.persisted) {
            writeStoredRecoveryOutcome(
              walletAtStart.toBase58(),
              receiptPersistenceOutcome(signature as string),
            );
          }
          if (clearUncertainTx(recoveryId, walletAtStart.toBase58())) {
            setUncertainTx((cur) => (cur?.id === recoveryId ? null : cur));
          }
        }
      } catch (e) {
        const captured = activeIntentRef.current;
        const effectiveSig = signature ?? captured?.signature ?? null;
        const signedOrBroadcast = effectiveSig !== null || activeIntentSignedRef.current;
        let mapped = mapTransactionAnchorError(e);
        let displayErr: unknown = e;
        const preflight = !sendReturned && isPreflightRejection(e, mapped);
        let confirmedFailure = !sendReturned && isConfirmedOnChainFailure(e);
        if (signedOrBroadcast && !sendReturned && !preflight && !confirmedFailure && effectiveSig) {
          const verified = await resolveConfirmedTransactionFailure(connection, effectiveSig, e);
          confirmedFailure = verified.confirmedFailure;
          if (verified.mapped) mapped = verified.mapped;
          if (verified.confirmedFailure) displayErr = verified.displayErr;
        }
        const needsRecovery =
          signedOrBroadcast && (sendReturned || (!preflight && !confirmedFailure));
        if (persistedIntent) {
          if (!needsRecovery) {
            if (clearUncertainTx(recoveryId, walletAtStart.toBase58())) {
              setUncertainTx((cur) => (cur?.id === recoveryId ? null : cur));
            }
          } else {
            const uncertain: UncertainTransaction = {
              ...(captured ?? persistedIntent),
              signature: effectiveSig,
            };
            writeUncertainTx(uncertain);
            if (isCurrentWallet()) setUncertainTx(uncertain);
          }
        }
        if (!isCurrentWallet()) return;
        const msg = formatFailedSubmission({
          err: displayErr,
          mapped,
          fallbackLabel: "claim failed",
          postBalanceMsg: "but the post-claim balance lookup failed.",
          sendReturned,
          needsRecovery,
          effectiveSig,
        });
        const alreadyClaimed =
          /InsufficientBalance|Insufficient user token balance/i.test(msg) &&
          receiptsRef.current.some(
            (r) => r.kind === "claim" && (r.pair ?? selectedPair) === (p.pair ?? selectedPair),
          );
        if (alreadyClaimed) {
          setClaimError(null);
          setClaimNotice("Your claim has already succeeded.");
          void refreshAll();
        } else {
          setClaimError(msg);
        }
        if (persistedIntent && needsRecovery) {
          walletRefreshNeeded.current = true;
          setReconciliationPending(true);
          const recovered = await refreshAll();
          if (isCurrentWallet()) {
            walletRefreshNeeded.current = !recovered;
            setReconciliationPending(!recovered);
          }
        }
      } finally {
        activeIntentRef.current = null;
        activeIntentSignedRef.current = false;
        releaseSubmissionLock();
        walletMutationBusy.current = false;
        setClaimBusy(null);
      }
    },
    [walletClient, publicKey, connection, refreshAll, uncertainTx],
  );

  const acknowledgeUncertain = useCallback(async () => {
    if (!uncertainTx) return;
    let releaseRecoveryLock: () => void;
    try {
      releaseRecoveryLock = await acquireSubmissionLock(uncertainTx.wallet);
    } catch (e) {
      setActionError(
        `Could not take the recovery lock: ${e instanceof Error ? e.message : String(e)}`,
      );
      return;
    }
    try {
      const persisted = readUncertainTx(uncertainTx.wallet);
      if (persisted === null) {
        setActionError(null);
        setUncertainTx(null);
        return;
      }
      const current = persisted.id === uncertainTx.id ? persisted : uncertainTx;
      if (persisted.id === uncertainTx.id && persisted.signature !== uncertainTx.signature) {
        setUncertainTx(persisted);
      }
      let verifiedOutcome: { message: string; signature?: string } = {
        message: `Verified: previous ${current.kind} outcome was checked. Check your updated balances before retrying.`,
      };
      if (current.signature) {
        try {
          const statusRes = await connection.getSignatureStatus(current.signature, {
            searchTransactionHistory: true,
          });
          if (statusRes?.value) {
            if (
              statusRes.value.confirmationStatus !== "confirmed" &&
              statusRes.value.confirmationStatus !== "finalized"
            ) {
              setActionError(
                `Transaction ${current.signature} is still processing; trading stays locked until it is confirmed.`,
              );
              return;
            }
            verifiedOutcome =
              statusRes.value.err === null
                ? {
                    message: `Verified: previous ${current.kind} confirmed on chain. Check your updated balances before retrying.`,
                    signature: current.signature,
                  }
                : {
                    message: `Verified: previous ${current.kind} failed on chain (no fill/payout). Trading is unlocked.`,
                    signature: current.signature,
                  };
          } else {
            if (current.recoveredSignature) {
              setActionError(
                `Transaction ${current.signature} is not visible on chain yet; trading stays locked until the outcome can be checked.`,
              );
              return;
            }
            if (Date.now() - current.at < UNSIGNED_RECOVERY_WAIT_MS) {
              setActionError(
                `Transaction ${current.signature} is not visible on chain yet; trading stays locked until it is confirmed or expires.`,
              );
              return;
            }
            if (current.blockhash) {
              const validity = await connection.isBlockhashValid(current.blockhash as Blockhash, {
                commitment: "confirmed",
              });
              if (validity.value) {
                setActionError(
                  `Transaction ${current.signature} blockhash is still valid; trading stays locked until expiry and history confirmation.`,
                );
                return;
              }
            }
            const scan = await scanWalletHistoryForIntent(connection, current);
            if (scan.outcome === "matched") {
              const matched: UncertainTransaction = {
                ...current,
                signature: scan.signature,
                recoveredSignature: true,
              };
              writeUncertainTx(matched);
              setUncertainTx(matched);
              setActionError(
                `Matched wallet transaction ${scan.signature} for this market. Verify confirmation before unlocking.`,
              );
              return;
            }
            if (scan.outcome === "incomplete") {
              setActionError(scan.reason);
              return;
            }
            verifiedOutcome = {
              message: `Verified: signed ${current.kind} expired and no landed transaction was found in RPC history. Trading is unlocked.`,
              signature: current.signature,
            };
          }
        } catch (e) {
          setActionError(
            `Could not verify transaction ${current.signature}: ${formatTransactionErrorMessage(e)}`,
          );
          return;
        }
      } else {
        try {
          const scan = await scanWalletHistoryForIntent(connection, current);
          if (scan.outcome === "matched") {
            const matched: UncertainTransaction = {
              ...current,
              signature: scan.signature,
              recoveredSignature: true,
            };
            writeUncertainTx(matched);
            setUncertainTx(matched);
            setActionError(
              `Matched wallet transaction ${scan.signature} for this market. Unlock again after it is confirmed on chain.`,
            );
            return;
          }
          if (scan.outcome === "incomplete") {
            setActionError(scan.reason);
            return;
          }
          if (Date.now() - current.at < UNSIGNED_RECOVERY_WAIT_MS) {
            setActionError(
              "The previous submission has no signature yet. Wait until the transaction window expires and history scan confirms no landed fill before unlocking.",
            );
            return;
          }
          if (current.preBlockhash) {
            const validity = await connection.isBlockhashValid(current.preBlockhash as Blockhash, {
              commitment: "confirmed",
            });
            if (validity.value) {
              setActionError(
                "The pre-submission blockhash has not expired yet; wait until expiry before unlocking.",
              );
              return;
            }
          }
          verifiedOutcome = {
            message: `Verified: no landed ${current.kind} was found after expiry and full history coverage check. Trading is unlocked.`,
          };
        } catch (e) {
          setActionError(
            `Could not scan wallet history for the unsigned submission: ${e instanceof Error ? e.message : String(e)}`,
          );
          return;
        }
      }

      const latest = readUncertainTx(current.wallet);
      if (latest?.id === current.id && latest.signature !== current.signature) {
        setUncertainTx(latest);
        setActionError(
          "The recovery record gained a signature while it was being checked. Verify that transaction before unlocking.",
        );
        return;
      }
      if (!writeStoredRecoveryOutcome(current.wallet, verifiedOutcome)) {
        setActionError(
          "Transaction outcome was verified, but this browser could not persist that terminal result. Trading stays locked until storage succeeds.",
        );
        return;
      }
      if (clearUncertainTx(current.id, current.wallet)) {
        setActionError(null);
        setRecoveryNotice(verifiedOutcome);
        setUncertainTx((currentState) => (currentState?.id === current.id ? null : currentState));
      }

      const refreshed = await refreshAll();
      walletRefreshNeeded.current = !refreshed;
      setReconciliationPending(!refreshed);
      if (!refreshed) {
        setActionError(
          "Transaction outcome was verified and saved, but refreshing wallet balances failed. Balances may be stale until the next refresh.",
        );
      }
    } finally {
      releaseRecoveryLock();
    }
  }, [uncertainTx, connection, refreshAll]);

  const runLockedWalletSwitch = useCallback(
    async (
      actionLabel: string,
      applySwitch: () => void | Promise<void>,
      options?: { allowPositions?: boolean },
    ): Promise<boolean> => {
      const allowPositions = options?.allowPositions === true;
      if (
        !publicKey ||
        walletMutationBusy.current ||
        buyBusy !== null ||
        claimBusy !== null ||
        resetBusy ||
        reconciliationPending ||
        uncertainTx !== null ||
        (!allowPositions && (claimable.length > 0 || hasHeldPositions))
      ) {
        return false;
      }
      const walletAtStart = publicKey;
      const isCurrentWallet = () => publicKeyRef.current?.equals(walletAtStart) === true;
      walletMutationBusy.current = true;
      setResetBusy(true);
      setResetError(null);
      let releaseLock: () => void;
      try {
        releaseLock = await acquireSubmissionLock(walletAtStart.toBase58());
      } catch (e) {
        walletMutationBusy.current = false;
        setResetBusy(false);
        setResetError(
          `Could not take the wallet lock: ${e instanceof Error ? e.message : String(e)}`,
        );
        return false;
      }
      try {
        if (
          !isCurrentWallet() ||
          !(await isWalletStored(walletAtStart.toBase58(), "oddsay-burner"))
        ) {
          setResetError("Wallet changed in another tab; retry on the active wallet.");
          return false;
        }
        const existingUncertain = readUncertainTx(walletAtStart.toBase58());
        if (existingUncertain !== null) {
          setUncertainTx(existingUncertain);
          setResetError(`Verify pending transaction recovery before ${actionLabel}.`);
          return false;
        }
        const fresh = await fetchWalletPositions(
          connection,
          walletAtStart,
          roundsRef.current,
          readClient,
        );
        setUnclassifiedTokenCount(fresh.unclassifiedTokenCount);
        if (!allowPositions && (fresh.positions.length > 0 || fresh.hasHeldPositions)) {
          setClaimable(fresh.positions);
          setHasHeldPositions(true);
          setResetError(`Cannot ${actionLabel} while active or claimable positions remain.`);
          return false;
        }
        await applySwitch();
        return true;
      } catch (e) {
        setResetError(`Could not ${actionLabel}: ${e instanceof Error ? e.message : String(e)}`);
        return false;
      } finally {
        releaseLock();
        walletMutationBusy.current = false;
        setResetBusy(false);
      }
    },
    [
      publicKey,
      buyBusy,
      claimBusy,
      resetBusy,
      reconciliationPending,
      uncertainTx,
      claimable.length,
      hasHeldPositions,
      connection,
      readClient,
    ],
  );

  const resetWallet = useCallback(
    () =>
      runLockedWalletSwitch("replace the wallet", async () => {
        switchToBurner();
        await resetBurnerWallet();
      }),
    [runLockedWalletSwitch, switchToBurner, resetBurnerWallet],
  );

  const restoreArchivedWallet = useCallback(
    (address: string) =>
      runLockedWalletSwitch(
        "switch wallets",
        async () => {
          switchToBurner();
          await restoreBurnerArchived(address);
        },
        {
          allowPositions: true,
        },
      ),
    [runLockedWalletSwitch, switchToBurner, restoreBurnerArchived],
  );

  const importSecretWallet = useCallback(
    (secret: string) =>
      runLockedWalletSwitch(
        "import wallet",
        async () => {
          switchToBurner();
          await importBurnerKey(secret);
        },
        {
          allowPositions: true,
        },
      ),
    [runLockedWalletSwitch, switchToBurner, importBurnerKey],
  );

  const onPrefill = useCallback(
    (p: ShieldPrefill) => {
      if (!publicKey) return;
      setAmountStr(String(Number(p.amountMusdc.toFixed(6))));
      setGuard({
        side: p.side,
        minTokens: p.minTokens,
        marketPda: p.marketPda,
        wallet: publicKey.toBase58(),
      });
      document.getElementById("live-round")?.scrollIntoView({ behavior: "smooth" });
    },
    [publicKey],
  );

  const onAmountChange = useCallback((value: string) => {
    setAmountStr(value);
    setGuard(null);
  }, []);

  const nextRoundHint = ROUND_SECS - (nowSecs % ROUND_SECS);

  return (
    <>
      <div className="aurora" aria-hidden="true">
        <i />
        <i />
      </div>
      <div className="gridlines" aria-hidden="true" />

      <main className="page">
        <header className="topbar">
          <Link className="topbar-brand" href="/" aria-label="ODDSAY Trade Home">
            <svg viewBox="0 0 32 32" width="26" height="26" aria-hidden="true">
              <rect width="32" height="32" rx="8" fill="#0b0e14" stroke="rgba(255,255,255,0.14)" />
              <circle cx="16" cy="16" r="8.5" fill="none" stroke="#14f195" strokeWidth="2.4" />
              <path d="M16 7.5 A8.5 8.5 0 0 1 24.5 16 L16 16 Z" fill="#9945ff" />
            </svg>
            <span>ODDSAY</span>
            <span className="badge net">DEVNET</span>
          </Link>

          <nav className="topbar-nav" aria-label="Workspace sections">
            <Link
              href={
                selectedPair && selectedPair !== "SOL/USD"
                  ? `/market?pair=${encodeURIComponent(selectedPair)}`
                  : "/market"
              }
              aria-current={marketOnly ? "page" : undefined}
            >
              Market
            </Link>
            <Link href="/docs#pillars">Architecture</Link>
            <Link href="/docs#how-it-works">Workflow</Link>
            <Link href="/demo">Demo</Link>
            <Link href="/docs#faq">FAQ</Link>
            <a href="https://oddsay-stats.sieralabs.com" target="_blank" rel="noreferrer noopener">
              Stats ↗
            </a>
          </nav>

          <div className="topbar-meta">
            <span className="clock-pill" title="Next 15-minute UTC round boundary">
              <span
                className={`live-dot ${activeRound || (updatedAt === null && pollError === null) ? "" : "warn"}`}
                aria-hidden="true"
              />
              {formatCountdown(nextRoundHint)}
            </span>
            <ConnectWalletMenu
              mode={session.mode}
              walletName={session.walletName}
              address={publicKey ? publicKey.toBase58() : null}
              burnerAddress={burner.publicKey ? burner.publicKey.toBase58() : null}
              burnerUsdc={burner.balances?.usdc ?? null}
              sol={session.balances?.sol ?? null}
              usdc={session.balances?.usdc ?? null}
              wallets={session.discoveredWallets}
              connectingId={session.connectingId}
              error={session.connectError}
              open={session.pickerOpen}
              disabled={
                buyBusy !== null ||
                claimBusy !== null ||
                resetBusy ||
                reconciliationPending ||
                uncertainTx !== null
              }
              onOpenChange={session.setPickerOpen}
              onBeforeOpen={session.refreshDiscovered}
              onConnect={session.connectExternal}
              walletConnectAvailable={session.walletConnectAvailable}
              onDisconnect={session.disconnectExternal}
              onSwitchToBurner={session.switchToBurner}
              onRefresh={session.refresh}
              onDripFaucet={session.dripExternalFaucet}
            />
          </div>
        </header>

        {!marketOnly && (
          <>
            <section className="hero-stage" id="top">
              <span className="hero-eyebrow">
                <span className="live-dot" aria-hidden="true" />
                {selectedPair} · 15-Minute UTC Prediction Markets · Pyth Oracle
              </span>
              <h1>
                ODDSAY{" "}
                <span className="hero-core-badge" aria-hidden="true">
                  <svg viewBox="0 0 32 32">
                    <circle
                      cx="16"
                      cy="16"
                      r="9.5"
                      fill="none"
                      stroke="#5eead4"
                      strokeWidth="2.4"
                    />
                    <path d="M16 6.5 A9.5 9.5 0 0 1 25.5 16 L16 16 Z" fill="#d6adf2" />
                  </svg>
                </span>{" "}
                <span className="serif-it grad-text">protection markets</span>
              </h1>
              <p className="tagline">
                Hedge simulated {pairConfig(selectedPair).base} perpetual exposure in deterministic
                15-minute rounds on Solana devnet — fixed all-in pm-AMM quotes upfront, browser
                burner ready, and verifiable Pyth settlement proof on every round.
              </p>
              <div className="hero-ctas">
                <a className="cta-primary" href="#live-desk">
                  Open Trading Terminal ↓
                </a>
                <Link className="cta-secondary" href="/docs#how-it-works">
                  How It Works →
                </Link>
                <Link className="cta-secondary" href="/demo">
                  Demo &amp; Walkthroughs →
                </Link>
                <Link className="cta-secondary" href="/docs">
                  Docs &amp; FAQ →
                </Link>
              </div>
              <div className="hero-facts">
                <span>Rounds open :00 / :15 / :30 / :45 UTC</span>
                <span className="dot-sep" aria-hidden="true">
                  ·
                </span>
                <span>Zero wallet install (free devnet mUSDC)</span>
                <span className="dot-sep" aria-hidden="true">
                  ·
                </span>
                <span>2% fee shown upfront · 0% claim fee</span>
              </div>
            </section>

            <PartnerTicker />

            <ProtocolTelemetryStrip onSelectPair={selectPair} />
          </>
        )}

        <div className={marketOnly ? "market-only-shell" : "workstation-frame"} id="live-desk">
          {!marketOnly && (
            <div className="ws-chrome">
              <div className="ws-dots" aria-hidden="true">
                <i />
                <i />
                <i />
              </div>
              <span className="ws-tab">
                <span className={`live-dot ${activeRound ? "" : "warn"}`} aria-hidden="true" />
                oddsay.devnet — PREDICT pm-AMM
              </span>
              <div className="ws-chrome-nav">
                <a href="#live-round">Current Round</a>
                <a href="#perp-shield">Perp Shield</a>
                <a href="#claim-panel">Claim</a>
                <a href="#replay-panel">Decision Proof</a>
              </div>
              <div className="ws-epoch" aria-label="Current 15-minute UTC epoch telemetry">
                <span className="ws-epoch-label">
                  {activeRound ? "ACTIVE ROUND" : "STANDBY · NEXT EPOCH"}
                </span>
                <span className="mono ws-epoch-win">
                  {roundWindowLabel(roundWindow.T, roundWindow.endTs)}
                </span>
                <span className="mono ws-epoch-time">{formatCountdown(nextRoundHint)}</span>
                <div className="ws-epoch-bar" aria-hidden="true">
                  <div
                    className="ws-epoch-fill"
                    style={{
                      width: `${Math.min(
                        100,
                        Math.max(4, ((ROUND_SECS - nextRoundHint) / ROUND_SECS) * 100),
                      ).toFixed(1)}%`,
                    }}
                  />
                </div>
              </div>
            </div>
          )}
          <div className={marketOnly ? "market-only-body" : "ws-body"}>
            {!marketOnly && quickstartOpen && (
              <div className="quickstart-strip" aria-label="3-step quickstart guide">
                <div className="quickstart-steps">
                  <span className="quickstart-step">
                    <strong>1. Wallet &amp; Devnet Credits</strong> — Auto-burner ready with devnet
                    mUSDC &amp; SOL (or connect Solflare / Phantom).
                  </span>
                  <span className="quickstart-step">
                    <strong>2. Spot vs Strike</strong> — Compare live Pyth Spot against Strike,
                    enter stake or Perp Shield, click <strong>Buy UP / DOWN</strong>.
                  </span>
                  <span className="quickstart-step">
                    <strong>3. Collect 1.00 mUSDC / win</strong> — Claim winning tickets with 0% fee
                    after the 15m close.
                  </span>
                </div>
                <button
                  type="button"
                  className="ghost quickstart-close"
                  onClick={() => {
                    setQuickstartOpen(false);
                    try {
                      localStorage.setItem("oddsay-quickstart-dismissed", "1");
                    } catch {}
                  }}
                >
                  Hide guide
                </button>
              </div>
            )}
            {overridePda &&
              activeRound &&
              activeRound.pda === overridePda &&
              !activeRound.oddsayRound && (
                <div className="banner error-text">
                  Direct market view (?market= link): this is not a verified ODDSAY 15-minute round.
                  The authority, window, and outcome rule are not the production ODDSAY rule;
                  minimum-output protection does not verify the market itself. Market{" "}
                  {activeRound.pda}; authority {activeRound.account.authority.toBase58()}.
                  <label className="fine" style={{ display: "block", marginTop: 8 }}>
                    <input
                      type="checkbox"
                      checked={isCustomMarketConsentValid(activeRound, acceptedCustomMarket)}
                      onChange={(e) =>
                        setAcceptedCustomMarket(
                          e.target.checked
                            ? {
                                market: activeRound.pda,
                                authority: activeRound.account.authority.toBase58(),
                              }
                            : null,
                        )
                      }
                    />{" "}
                    I understand this is an unverified custom devnet market.
                  </label>
                </div>
              )}
            {overridePda &&
              activeRound &&
              activeRound.pda === overridePda &&
              activeRound.oddsayRound && (
                <div className="banner">
                  Direct market view (?market= link): this market passes the same ODDSAY builder and
                  15-minute round checks as discovery.
                </div>
              )}

            {uncertainTx && buyBusy === null && claimBusy === null && (
              <div className="banner error-text">
                A previous {uncertainTx.kind} submission
                {publicKey && uncertainTx.wallet !== publicKey.toBase58()
                  ? ` for wallet ${shortAddress(uncertainTx.wallet)}`
                  : ""}{" "}
                may have been broadcast before the app could confirm it. Further buys and claims are
                locked until you verify the wallet history.
                {uncertainTx.signature && (
                  <>
                    {" "}
                    Check transaction{" "}
                    <a
                      href={`https://solscan.io/tx/${uncertainTx.signature}?cluster=devnet`}
                      target="_blank"
                      rel="noreferrer noopener"
                    >
                      {uncertainTx.signature.slice(0, 8)}…
                    </a>
                    .
                  </>
                )}
                {actionError && <div className="fine">{actionError}</div>}
                <button type="button" className="ghost" onClick={() => void acknowledgeUncertain()}>
                  I verified the outcome — unlock trading
                </button>
              </div>
            )}

            {!uncertainTx && recoveryNotice && (
              <div className="banner">
                {recoveryNotice.message}
                {recoveryNotice.signature && (
                  <>
                    {" "}
                    <a
                      href={`https://solscan.io/tx/${recoveryNotice.signature}?cluster=devnet`}
                      target="_blank"
                      rel="noreferrer noopener"
                    >
                      {recoveryNotice.signature.slice(0, 8)}…
                    </a>
                  </>
                )}{" "}
                <button type="button" className="ghost" onClick={() => setRecoveryNotice(null)}>
                  Dismiss
                </button>
              </div>
            )}

            {pollError && <div className="banner error-text">devnet poll: {pollError}</div>}
            <WalletBar
              mode={session.mode}
              walletName={session.walletName}
              status={status}
              error={session.error}
              address={publicKey ? publicKey.toBase58() : null}
              sol={session.balances?.sol ?? null}
              usdc={session.balances?.usdc ?? null}
              onRefresh={session.mode === "external" ? session.refresh : session.retryOrDrip}
              onAirdropSol={session.airdropSol}
              onOpenConnect={() => {
                session.refreshDiscovered();
                session.setPickerOpen(true);
              }}
              onDripFaucet={session.dripExternalFaucet}
              onSwitchToBurner={session.switchToBurner}
              onDisconnect={session.disconnectExternal}
              modeSwitchDisabled={
                buyBusy !== null ||
                claimBusy !== null ||
                resetBusy ||
                reconciliationPending ||
                uncertainTx !== null
              }
              onReset={resetWallet}
              onImportKey={importSecretWallet}
              exportKey={burner.exportKey}
              archivedKeys={burner.archivedKeys}
              onRestoreArchived={restoreArchivedWallet}
              resetError={resetError}
              unclassifiedTokenCount={unclassifiedTokenCount}
              resetDisabled={
                buyBusy !== null ||
                claimBusy !== null ||
                resetBusy ||
                reconciliationPending ||
                uncertainTx !== null ||
                claimable.length > 0 ||
                hasHeldPositions
              }
              restoreDisabled={
                buyBusy !== null ||
                claimBusy !== null ||
                resetBusy ||
                reconciliationPending ||
                uncertainTx !== null
              }
            />

            <div id="market-terminal">
              <MarketSelector
                selectedPair={selectedPair}
                onSelectPair={selectPair}
                availability={pairAvailability}
                loading={updatedAt === null && pollError === null}
              />
            </div>

            <PythPriceChart
              pair={selectedPair}
              spot={spot?.price ?? null}
              spotPublishTime={spot?.publishTime ?? null}
              spotAgeSecs={spot?.ageSecs ?? null}
              strike={strike ? Number(strike) : null}
              spotStatus={
                spotStatusByPair[selectedPair] === "unavailable"
                  ? "unavailable"
                  : spotStatusByPair[selectedPair] === "stale" ||
                      spot?.status === "stale" ||
                      (spot !== null && !oracleLive)
                    ? "stale"
                    : "live"
              }
              roundWindow={
                activeRound
                  ? { startTs: activeRound.startTs, endTs: activeRound.endTs }
                  : { startTs: roundWindow.T, endTs: roundWindow.endTs }
              }
            />

            <div className="cockpit">
              <div className="cockpit-main">
                <div id="live-round">
                  <LiveRound
                    round={activeRound}
                    roundStatus={
                      records?.rounds.find((r) => r.market === activeRound?.pda)?.status ?? null
                    }
                    roundWindow={roundWindow}
                    pair={selectedPair}
                    nowSecs={nowSecs}
                    strike={strike}
                    spot={spot}
                    spotUnavailable={spotStatusByPair[selectedPair] === "unavailable" && !spot}
                    oracleLive={oracleLive}
                    amountStr={amountStr}
                    onAmountChange={onAmountChange}
                    minTokensGuard={activeGuard}
                    busy={buyBusy}
                    onBuy={buy}
                    disabled={
                      status === "loading" ||
                      status === "funding" ||
                      !walletClient ||
                      claimBusy !== null ||
                      resetBusy ||
                      reconciliationPending ||
                      uncertainTx !== null ||
                      (activeRound !== null &&
                        !isCustomMarketConsentValid(activeRound, acceptedCustomMarket))
                    }
                    error={uncertainTx ? null : actionError}
                    fundingNotice={
                      session.balances !== null && session.balances.sol <= 0
                        ? session.mode === "burner"
                          ? "0 devnet SOL for tx fees — click Buy to retry starter-sol, or use Airdrop SOL / Connect Wallet."
                          : "Connected wallet has 0 devnet SOL for tx fees — drip devSOL at faucet.solana.com."
                        : null
                    }
                    updatedAt={updatedAt}
                  />
                </div>
              </div>

              <div className="cockpit-side">
                <div id="perp-shield">
                  {!activeRound || activeRound.oddsayRound ? (
                    <PerpShieldPanel
                      key={selectedPair}
                      round={activeRound}
                      roundStatus={
                        records?.rounds.find((r) => r.market === activeRound?.pda)?.status ?? null
                      }
                      pair={selectedPair}
                      oracleLive={oracleLive}
                      strike={strike}
                      loading={updatedAt === null && pollError === null}
                      onPrefill={onPrefill}
                    />
                  ) : (
                    <section className="card" aria-label="Perp Shield unavailable">
                      <div className="card-title">Perp Shield</div>
                      <div className="fine">
                        Unavailable for this unverified custom market because no canonical asset
                        pair, strike, or oracle relationship can be verified.
                      </div>
                    </section>
                  )}
                </div>
              </div>
            </div>

            {receipts.length > 0 && (
              <div className="receipts-full-row" aria-label="Transaction receipts">
                <ReceiptCard receipt={receipts[0]} />
                {receipts.length > 1 && (
                  <details className="receipt-history">
                    <summary>Earlier transaction receipts ({receipts.length - 1})</summary>
                    <div className="receipt-history-list">
                      {receipts.slice(1).map((r) => (
                        <ReceiptCard key={r.signature} receipt={r} />
                      ))}
                    </div>
                  </details>
                )}
              </div>
            )}

            <div id="claim-panel" className="claim-full-row">
              <ClaimPanel
                positions={pairClaimable}
                heldPositions={pairHeldPositions}
                selectedPair={selectedPair}
                spotPrice={spot?.price ?? null}
                spotIsLive={spot?.status === "live"}
                strikeByMarket={Object.fromEntries(
                  rounds
                    .map((r) => {
                      const s = trustedOpenEvidenceFor(
                        records?.rounds ?? [],
                        roundIdAt(r.endTs - ROUND_SECS),
                        r.pda,
                        r.pair ?? selectedPair,
                      );
                      const n = s ? Number(s.price) : NaN;
                      return Number.isFinite(n) ? ([r.pda, n] as const) : null;
                    })
                    .filter((entry): entry is readonly [string, number] => entry !== null),
                )}
                scanState={claimScanState}
                busyPda={claimBusy}
                disabled={
                  buyBusy !== null ||
                  resetBusy ||
                  status === "funding" ||
                  reconciliationPending ||
                  uncertainTx !== null
                }
                error={claimError}
                notice={claimNotice}
                receipts={receipts}
                onClaim={claim}
              />
            </div>

            <div className="brief-full-row">
              <RoundSessionFeed
                key={`feed-${selectedPair}`}
                pair={selectedPair}
                activeMarket={activeRound?.pda ?? null}
                walletAddress={publicKey?.toBase58() ?? null}
                receipts={receipts}
              />
            </div>

            <div className="brief-full-row">
              <AiMarketBrief key={selectedPair} pair={selectedPair} />
            </div>

            <div id="replay-panel" className="cockpit cockpit-secondary">
              <ReplayPanel records={records} pair={selectedPair} onChainResolved={resolvedRounds} />
            </div>
          </div>
        </div>

        {!marketOnly && <SiteFooter showExplore nextRoundHint={nextRoundHint} />}
      </main>
    </>
  );
}
