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
import { useSearchParams } from "next/navigation";
import { PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { PmAmmClient, mapAnchorError } from "@pm-amm/sdk";
import { round6, TICKET_PAYOUT_MUSDC } from "@oddsay/perp-shield";
import { useBurnerWallet } from "@/lib/kit/useBurnerWallet";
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
  isOddsayRound,
  roundIdAt,
  sideOfWinner,
} from "@/lib/rounds";
import { trustedOpenEvidenceFor, type RoundsResponse } from "@/lib/replay";
import { receiptFromWalletDeltas, transactionTokenDeltas } from "@/lib/receipt";
import type { ClaimablePosition, RoundView, TxReceipt } from "@/lib/views";
import type { ShieldPrefill } from "@/components/PerpShieldPanel";
import WalletBar from "@/components/WalletBar";
import LiveRound from "@/components/LiveRound";
import ReceiptCard from "@/components/ReceiptCard";
import ClaimPanel from "@/components/ClaimPanel";
import PerpShieldPanel from "@/components/PerpShieldPanel";
import ReplayPanel from "@/components/ReplayPanel";

const TRADED_KEY = "oddsay-traded-markets";
const UNCERTAIN_TX_KEY = "oddsay-uncertain-transaction";
const POLL_MS = 15_000;
const UNSIGNED_RECOVERY_WAIT_MS = 5 * 60_000;

interface TradedMarket {
  pda: string;
  at: number;
}

interface UncertainTransaction {
  id: string;
  wallet: string;
  market: string;
  kind: "swap" | "claim";
  signature: string | null;
  recoveredSignature?: boolean;
  at: number;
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

function readUncertainTx(): UncertainTransaction | null {
  try {
    const raw = localStorage.getItem(UNCERTAIN_TX_KEY);
    return raw ? (JSON.parse(raw) as UncertainTransaction) : null;
  } catch {
    return null;
  }
}

function writeUncertainTx(record: UncertainTransaction): boolean {
  try {
    const persisted = readUncertainTx();
    if (persisted !== null && persisted.id !== record.id) return false;
    localStorage.setItem(UNCERTAIN_TX_KEY, JSON.stringify(record));
    return true;
  } catch {
    return false;
  }
}

function clearUncertainTx(expectedId?: string): boolean {
  try {
    const persisted = readUncertainTx();
    if (expectedId !== undefined && persisted !== null && persisted.id !== expectedId) return false;
    localStorage.removeItem(UNCERTAIN_TX_KEY);
    return true;
  } catch {
    // callers still clear their in-memory lock after explicit completion
    return true;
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

export default function TradeApp() {
  const burner = useBurnerWallet({ storageKey: "oddsay-burner", rpc: RPC_URL });
  const { publicKey, client: walletClient, connection, status, refresh: refreshWallet } = burner;

  const readClient = useMemo(
    () => PmAmmClient.readOnly(connection, PROGRAM_ID, MUSDC_MINT),
    [connection],
  );

  const params = useSearchParams();
  const override = useMemo(() => {
    const raw = params.get("market");
    if (!raw) return null;
    try {
      return new PublicKey(raw);
    } catch {
      return null;
    }
  }, [params]);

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
  const [claimScanState, setClaimScanState] = useState<"idle" | "scanning" | "ok">("idle");
  const debug = params.get("debug") === "1";
  const [buyBusy, setBuyBusy] = useState<"UP" | "DOWN" | null>(null);
  const [claimBusy, setClaimBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [claimError, setClaimError] = useState<string | null>(null);
  const [reconciliationPending, setReconciliationPending] = useState(false);
  const [customMarketAccepted, setCustomMarketAccepted] = useState(false);
  const [uncertainTx, setUncertainTx] = useState<UncertainTransaction | null>(null);
  const polling = useRef(false);
  const walletMutationBusy = useRef(false);
  const walletRefreshNeeded = useRef(false);
  const claimScanSeq = useRef(0);
  const publicKeyRef = useRef(publicKey);

  useEffect(() => {
    publicKeyRef.current = publicKey;
  }, [publicKey]);

  // Clock tick for the countdown (display only — no RPC).
  useEffect(() => {
    const id = setInterval(() => setNowSecs(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    setCustomMarketAccepted(false);
  }, [override]);

  useEffect(() => {
    const syncUncertain = () => {
      if (!publicKey) {
        setUncertainTx(null);
        return;
      }
      const record = readUncertainTx();
      setUncertainTx(record?.wallet === publicKey.toBase58() ? record : null);
    };
    syncUncertain();
    const onStorage = (event: StorageEvent) => {
      if (event.key === UNCERTAIN_TX_KEY) syncUncertain();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [publicKey]);

  useEffect(() => {
    claimScanSeq.current += 1;
    walletRefreshNeeded.current = false;
    setReconciliationPending(false);
    setClaimable([]);
    setClaimScanState("idle");
    setReceipts([]);
    setGuard(null);
    setActionError(null);
    setClaimError(null);
  }, [publicKey]);

  // One batched read for every round this page tracks (see header comment).
  const scanClaimable = useCallback(
    async (resolved: RoundView[]) => {
      if (!publicKey) {
        claimScanSeq.current += 1;
        setClaimable([]);
        return;
      }
      if (resolved.length === 0) {
        claimScanSeq.current += 1;
        setClaimable([]);
        setClaimScanState("ok");
        return;
      }
      const scanId = ++claimScanSeq.current;
      const walletAtStart = publicKey;
      const isCurrent = () =>
        scanId === claimScanSeq.current && publicKeyRef.current?.equals(walletAtStart) === true;
      try {
        if (!publicKeyRef.current?.equals(walletAtStart)) return;
        setClaimScanState("scanning");
        const res = await connection.getParsedTokenAccountsByOwner(walletAtStart, {
          programId: TOKEN_PROGRAM_ID,
        });
        const byMint = new Map<string, number>();
        for (const { account } of res.value) {
          const parsed = (
            account.data as {
              parsed?: { info?: { mint?: string; tokenAmount?: { uiAmount?: number } } };
            }
          ).parsed;
          const mint = parsed?.info?.mint;
          if (mint) byMint.set(mint, Number(parsed?.info?.tokenAmount?.uiAmount ?? 0));
        }
        const positions: ClaimablePosition[] = [];
        for (const v of resolved) {
          const winner = v.state.winner as "yes" | "no";
          const pda = new PublicKey(v.pda);
          const mint = winner === "yes" ? readClient.yesMint(pda) : readClient.noMint(pda);
          const tickets = byMint.get(mint.toBase58()) ?? 0;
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
            });
          }
        }
        if (!isCurrent()) return;
        setClaimable(positions);
        setClaimScanState("ok");
        if (debug) {
          console.debug(
            "[oddsay] claim scan:",
            JSON.stringify({
              resolved: resolved.map((v) => ({ pda: v.pda, winner: v.state.winner })),
              held: [...byMint.entries()].map(([m, n]) => [m.slice(0, 8), n]),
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
    [publicKey, connection, readClient],
  );

  const poll = useCallback(async () => {
    if (polling.current) return;
    polling.current = true;
    try {
      const now = Math.floor(Date.now() / 1000);
      const { roundId } = currentRoundWindow(now);
      const ids: number[] = [];
      for (let i = ROUND_LOOKBACK; i >= 0; i--) ids.push(roundId - i);
      const gridPdas = ids.map((id) => readClient.marketPda(id));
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
        views.push({
          pda: pda.toBase58(),
          marketId: Number(m.marketId),
          startTs: Number(m.startTs),
          endTs: Number(m.endTs),
          account: m,
          state: marketState(m),
          oddsayRound: isOddsayRound(m, BUILDER_WALLET.toBase58(), now),
          directLink: override ? pda.equals(override) : false,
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
      void scanClaimable(views.filter((v) => v.state.resolved && v.state.winner));
    } catch (e) {
      setPollError(e instanceof Error ? e.message : String(e));
    } finally {
      polling.current = false;
    }
  }, [readClient, override, scanClaimable, refreshWallet]);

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

  // Operator round records (REPLAY + strike evidence).
  useEffect(() => {
    let stop = false;
    const load = async () => {
      try {
        const res = await fetch("/api/rounds", { cache: "no-store" });
        if (res.ok && !stop) setRecords((await res.json()) as RoundsResponse);
      } catch {
        // keep the previous records; the panel labels the source
      }
    };
    load();
    const id = setInterval(load, 60_000);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, []);

  const activeRound = useMemo(() => {
    const live = rounds.filter(
      (v) => !v.state.resolved && v.state.secondsLeft > 0 && v.startTs <= nowSecs,
    );
    if (override) return live.find((v) => v.directLink) ?? null;
    return live.find((v) => v.oddsayRound) ?? null;
  }, [rounds, override, nowSecs]);

  const resolvedRounds = useMemo(
    () =>
      rounds.filter((v) => v.state.resolved && v.state.winner).sort((a, b) => b.endTs - a.endTs),
    [rounds],
  );

  const roundWindow = useMemo(() => currentRoundWindow(nowSecs), [nowSecs]);
  const strike = useMemo(() => {
    if (!activeRound || !activeRound.oddsayRound || !records || records.fixture) return null;
    const open = trustedOpenEvidenceFor(
      records.rounds,
      roundIdAt(activeRound.startTs),
      activeRound.pda,
    );
    return open && open.publishTime >= activeRound.startTs ? open.price : null;
  }, [activeRound, records]);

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

  const buy = useCallback(
    async (side: "UP" | "DOWN") => {
      if (
        !activeRound ||
        !walletClient ||
        !publicKey ||
        walletMutationBusy.current ||
        walletRefreshNeeded.current ||
        uncertainTx !== null
      )
        return;
      const amount = Number(amountStr);
      if (!Number.isFinite(amount) || amount <= 0) return;
      const amountIn = Math.round(amount * Number(MICROS));
      const direction = directionFor(side);
      const pda = new PublicKey(activeRound.pda);
      const walletAtStart = publicKey;
      const isCurrentWallet = () => publicKeyRef.current?.equals(walletAtStart) === true;
      const ticketMint = side === "UP" ? readClient.yesMint(pda) : readClient.noMint(pda);
      walletMutationBusy.current = true;
      let releaseSubmissionLock: () => void;
      try {
        releaseSubmissionLock = await acquireSubmissionLock(publicKey.toBase58());
      } catch (e) {
        walletMutationBusy.current = false;
        setActionError(
          `Could not take the wallet submission lock: ${e instanceof Error ? e.message : String(e)}`,
        );
        return;
      }
      if (readUncertainTx() !== null) {
        releaseSubmissionLock();
        walletMutationBusy.current = false;
        return;
      }
      setBuyBusy(side);
      setActionError(null);
      let signature: string | null = null;
      let submissionStarted = false;
      const recoveryId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const guardForBuy = activeGuard;
      try {
        const q = quoteSwap(activeRound.account, direction, amountIn);
        const minTokensMicro =
          guardForBuy && guardForBuy.side === side
            ? Math.floor(guardForBuy.minTokens * Number(MICROS))
            : null;
        const minOut = minTokensMicro ?? minOutput(q, DEFAULT_SLIPPAGE_BPS);
        // Persist the intended market before submission so a reload during the
        // broadcast/confirmation window still leaves the position discoverable.
        rememberTraded(activeRound.pda);
        const uncertainIntent: UncertainTransaction = {
          id: recoveryId,
          wallet: publicKey.toBase58(),
          market: activeRound.pda,
          kind: "swap",
          signature: null,
          at: Date.now(),
        };
        if (!writeUncertainTx(uncertainIntent)) {
          throw new Error("could not persist the transaction recovery lock; submission blocked");
        }
        setUncertainTx(uncertainIntent);
        submissionStarted = true;
        signature = await walletClient.send.swap(pda, direction, amountIn, minOut);
        const signedUncertain = { ...uncertainIntent, signature };
        writeUncertainTx(signedUncertain);
        setUncertainTx(signedUncertain);
        const deltas = await transactionTokenDeltas(connection, signature, publicKey, [
          MUSDC_MINT,
          ticketMint,
        ]);
        const usdcDelta = deltas.get(MUSDC_MINT.toBase58()) ?? 0n;
        const ticketDelta = deltas.get(ticketMint.toBase58()) ?? 0n;
        const receipt = receiptFromWalletDeltas(
          { mUsdc: -usdcDelta, tickets: 0n },
          { mUsdc: 0n, tickets: ticketDelta },
          q.out / 1e6,
        );
        if (clearUncertainTx(recoveryId)) setUncertainTx(null);
        if (!isCurrentWallet()) return;
        setReceipts((prev) =>
          [
            {
              kind: "swap" as const,
              signature: signature as string,
              side,
              expectedTokensMicro: q.out,
              minTokensMicro: minOut,
              feeMicro: q.fee,
              actualTokens: receipt.tokensReceived,
              debitMicro: receipt.debit,
              matchesExpectation: receipt.shield.matchesExpectation,
              at: Date.now(),
            },
            ...prev,
          ].slice(0, 5),
        );
        if (guardForBuy) {
          setGuard((current) => (current === guardForBuy ? null : current));
        }
        const swapRefreshed = await refreshAll();
        if (!isCurrentWallet()) return;
        walletRefreshNeeded.current = !swapRefreshed;
        setReconciliationPending(!swapRefreshed);
      } catch (e) {
        if (!isCurrentWallet()) return;
        const mapped = mapAnchorError(e);
        const reason = mapped
          ? `${mapped.name}: ${mapped.msg ?? "swap failed"}`
          : e instanceof Error
            ? e.message
            : String(e);
        setActionError(
          signature
            ? `${reason} Transaction ${signature} was submitted, but the post-swap balance snapshot failed.`
            : reason,
        );
        if (signature || submissionStarted) {
          const uncertain: UncertainTransaction = {
            id: recoveryId,
            wallet: publicKey.toBase58(),
            market: activeRound.pda,
            kind: "swap",
            signature,
            at: Date.now(),
          };
          writeUncertainTx(uncertain);
          setUncertainTx(uncertain);
          walletRefreshNeeded.current = true;
          setReconciliationPending(true);
          const recovered = await refreshAll();
          walletRefreshNeeded.current = !recovered;
          setReconciliationPending(!recovered);
        }
      } finally {
        releaseSubmissionLock();
        walletMutationBusy.current = false;
        setBuyBusy(null);
      }
    },
    [
      activeRound,
      walletClient,
      publicKey,
      amountStr,
      activeGuard,
      readClient,
      connection,
      refreshAll,
      uncertainTx,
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
        releaseSubmissionLock = await acquireSubmissionLock(publicKey.toBase58());
      } catch (e) {
        walletMutationBusy.current = false;
        setClaimError(
          `Could not take the wallet submission lock: ${e instanceof Error ? e.message : String(e)}`,
        );
        return;
      }
      if (readUncertainTx() !== null) {
        releaseSubmissionLock();
        walletMutationBusy.current = false;
        return;
      }
      setClaimBusy(p.pda);
      setClaimError(null);
      let signature: string | null = null;
      let submissionStarted = false;
      const recoveryId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      try {
        const uncertainIntent: UncertainTransaction = {
          id: recoveryId,
          wallet: publicKey.toBase58(),
          market: p.pda,
          kind: "claim",
          signature: null,
          at: Date.now(),
        };
        if (!writeUncertainTx(uncertainIntent)) {
          throw new Error("could not persist the transaction recovery lock; submission blocked");
        }
        setUncertainTx(uncertainIntent);
        submissionStarted = true;
        signature = await walletClient.send.claimWinnings(new PublicKey(p.pda));
        const signedUncertain = { ...uncertainIntent, signature };
        writeUncertainTx(signedUncertain);
        setUncertainTx(signedUncertain);
        const deltas = await transactionTokenDeltas(connection, signature, publicKey, [MUSDC_MINT]);
        const received = deltas.get(MUSDC_MINT.toBase58()) ?? 0n;
        if (clearUncertainTx(recoveryId)) setUncertainTx(null);
        if (!isCurrentWallet()) return;
        setReceipts((prev) =>
          [
            {
              kind: "claim" as const,
              signature: signature as string,
              actualTokens: p.tickets,
              payoutMusdc: p.payoutMusdc,
              receivedMicro: received,
              at: Date.now(),
            },
            ...prev,
          ].slice(0, 5),
        );
        const claimRefreshed = await refreshAll();
        if (!isCurrentWallet()) return;
        walletRefreshNeeded.current = !claimRefreshed;
        setReconciliationPending(!claimRefreshed);
      } catch (e) {
        if (!isCurrentWallet()) return;
        const mapped = mapAnchorError(e);
        const reason = mapped
          ? `${mapped.name}: ${mapped.msg ?? "claim failed"}`
          : e instanceof Error
            ? e.message
            : String(e);
        setClaimError(
          signature
            ? `${reason} Transaction ${signature} was submitted, but the post-claim balance lookup failed.`
            : reason,
        );
        if (signature || submissionStarted) {
          const uncertain: UncertainTransaction = {
            id: recoveryId,
            wallet: publicKey.toBase58(),
            market: p.pda,
            kind: "claim",
            signature,
            at: Date.now(),
          };
          writeUncertainTx(uncertain);
          setUncertainTx(uncertain);
          walletRefreshNeeded.current = true;
          setReconciliationPending(true);
          const recovered = await refreshAll();
          walletRefreshNeeded.current = !recovered;
          setReconciliationPending(!recovered);
        }
      } finally {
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
      const persisted = readUncertainTx();
      const current = persisted?.id === uncertainTx.id ? persisted : uncertainTx;
      if (persisted?.id === uncertainTx.id && persisted.signature !== uncertainTx.signature) {
        setUncertainTx(persisted);
      }
      if (current.signature) {
        try {
          const status = await connection.getSignatureStatus(current.signature, {
            searchTransactionHistory: true,
          });
          if (!status?.value) {
            if (current.recoveredSignature || Date.now() - current.at < UNSIGNED_RECOVERY_WAIT_MS) {
              setActionError(
                `Transaction ${current.signature} is not visible on chain yet; trading stays locked until the outcome can be checked.`,
              );
              return;
            }
          }
          if (status?.value?.confirmationStatus === "processed") {
            setActionError(
              `Transaction ${current.signature} is still processing; trading stays locked until it is confirmed.`,
            );
            return;
          }
        } catch (e) {
          setActionError(
            `Could not verify transaction ${current.signature}: ${e instanceof Error ? e.message : String(e)}`,
          );
          return;
        }
      } else {
        if (Date.now() - current.at < UNSIGNED_RECOVERY_WAIT_MS) {
          setActionError(
            "The previous submission has no signature yet. Wait five minutes so any in-flight transaction can appear on chain before unlocking.",
          );
          return;
        }
        try {
          const recent = await connection.getSignaturesForAddress(new PublicKey(current.wallet), {
            limit: 100,
          });
          let matchedSignature: string | null = null;
          for (const entry of recent) {
            if (entry.blockTime != null && entry.blockTime * 1000 < current.at - 1000) continue;
            const tx = await connection.getParsedTransaction(entry.signature, {
              commitment: "confirmed",
              maxSupportedTransactionVersion: 0,
            });
            if (!tx) {
              setActionError(
                `Could not inspect candidate transaction ${entry.signature} yet; recovery stays locked until metadata is available.`,
              );
              return;
            }
            const mentionsMarket = tx.transaction.message.accountKeys.some(
              (account) => account.pubkey.toBase58() === current.market,
            );
            if (mentionsMarket) {
              matchedSignature = entry.signature;
              break;
            }
          }
          if (matchedSignature) {
            const matched = { ...current, signature: matchedSignature, recoveredSignature: true };
            writeUncertainTx(matched);
            setUncertainTx(matched);
            setActionError(
              `Matched wallet transaction ${matchedSignature} for this market. Unlock again after it is confirmed on chain.`,
            );
            return;
          }
        } catch (e) {
          setActionError(
            `Could not scan wallet history for the unsigned submission: ${e instanceof Error ? e.message : String(e)}`,
          );
          return;
        }
      }
      const latest = readUncertainTx();
      if (latest?.id === current.id && latest.signature !== current.signature) {
        setUncertainTx(latest);
        setActionError(
          "The recovery record gained a signature while it was being checked. Verify that transaction before unlocking.",
        );
        return;
      }
      if (clearUncertainTx(current.id)) {
        setActionError(null);
        setUncertainTx((currentState) => (currentState?.id === current.id ? null : currentState));
      }
    } finally {
      releaseRecoveryLock();
    }
  }, [uncertainTx, connection]);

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
    <main className="page">
      <header className="hero">
        <h1>
          ODDSAY <span className="badge live">LIVE</span>
        </h1>
        <p className="tagline">
          15-minute SOL/USD rounds on the PREDICT pm-AMM · devnet · open, quote with the 2% fee
          included, buy UP or DOWN in one tap, claim when your side wins.
        </p>
      </header>

      {override && activeRound?.directLink && !activeRound.oddsayRound && (
        <div className="banner error-text">
          Direct market view (?market= link): this is not a verified ODDSAY 15-minute round. The
          authority, window, and outcome rule are not the production ODDSAY rule; minimum-output
          protection does not verify the market itself. Market {activeRound.pda}; authority{" "}
          {activeRound.account.authority.toBase58()}.
          <label className="fine" style={{ display: "block", marginTop: 8 }}>
            <input
              type="checkbox"
              checked={customMarketAccepted}
              onChange={(e) => setCustomMarketAccepted(e.target.checked)}
            />{" "}
            I understand this is an unverified custom devnet market.
          </label>
        </div>
      )}
      {override && activeRound?.oddsayRound && (
        <div className="banner">
          Direct market view (?market= link): this market passes the same ODDSAY builder and
          15-minute round checks as discovery.
        </div>
      )}

      {uncertainTx && buyBusy === null && claimBusy === null && (
        <div className="banner error-text">
          A previous {uncertainTx.kind} submission may have been broadcast before the app could
          confirm it. Further buys and claims are locked until you verify the wallet history.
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

      <WalletBar
        status={status}
        error={burner.error}
        address={publicKey ? publicKey.toBase58() : null}
        sol={burner.balances?.sol ?? null}
        usdc={burner.balances?.usdc ?? null}
        onReset={burner.reset}
        exportKey={burner.exportKey}
        resetDisabled={
          buyBusy !== null ||
          claimBusy !== null ||
          reconciliationPending ||
          uncertainTx !== null ||
          claimable.length > 0
        }
      />

      <div id="live-round">
        <LiveRound
          round={activeRound}
          roundWindow={roundWindow}
          nowSecs={nowSecs}
          strike={strike}
          amountStr={amountStr}
          onAmountChange={onAmountChange}
          minTokensGuard={activeGuard}
          busy={buyBusy}
          onBuy={buy}
          disabled={
            status !== "ready" ||
            !walletClient ||
            claimBusy !== null ||
            reconciliationPending ||
            uncertainTx !== null ||
            (activeRound?.directLink === true && !activeRound.oddsayRound && !customMarketAccepted)
          }
          error={uncertainTx ? null : actionError}
          updatedAt={updatedAt}
        />
      </div>

      {pollError && <div className="banner error-text">devnet poll: {pollError}</div>}

      {receipts.map((r) => (
        <ReceiptCard key={r.signature} receipt={r} />
      ))}

      <PerpShieldPanel round={activeRound} strike={strike} onPrefill={onPrefill} />

      <ClaimPanel
        positions={claimable}
        scanState={claimScanState}
        busyPda={claimBusy}
        disabled={
          buyBusy !== null || status === "funding" || reconciliationPending || uncertainTx !== null
        }
        error={claimError}
        receipts={receipts}
        onClaim={claim}
      />

      <ReplayPanel records={records} onChainResolved={resolvedRounds} />

      <footer className="footer">
        <p className="fine">
          Devnet only. mUSDC and tickets have no real value; devnet trades are not paying demand.
          Resolution is authority-only (the operator resolves and posts the Pyth proof); rounds with
          missing oracle data stay PENDING.
        </p>
        <p className="fine">
          Next round opens in {nextRoundHint}s · markets every 15 minutes at UTC boundaries.
        </p>
        <p className="fine">
          <a href="https://github.com/sieralabs/oddsay" target="_blank" rel="noreferrer noopener">
            github.com/sieralabs/oddsay
          </a>
        </p>
      </footer>
    </main>
  );
}
