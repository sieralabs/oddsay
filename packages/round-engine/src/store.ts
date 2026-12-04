/**
 * Atomic JSON persistence for round records.
 *
 * One file, whole-file rewrite under a tmp name + rename, so a keeper crash
 * never leaves a half-written store. Writes are serialized with a small
 * cross-process lock directory and carry a per-record revision so one process
 * cannot overwrite a newer version of the same round.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { HistoryEntry, RoundRecord, pairOf } from "./rounds";

function historyHash(entry: HistoryEntry): string {
  const payload: unknown[] = [
    entry.ts,
    entry.event,
    entry.detail ?? null,
    entry.signature ?? null,
    entry.prevHash ?? "",
  ];
  // Keep hashes compatible with pre-compaction readers. count/lastAt are
  // operational compaction metadata; the original five-field hash payload is
  // intentionally unchanged so mixed-version readers can still parse the file.
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function sealHistoryEntry(entry: HistoryEntry, previous?: HistoryEntry): HistoryEntry {
  const sealed: HistoryEntry = { ...entry, prevHash: previous?.hash ?? "" };
  sealed.hash = historyHash(sealed);
  return sealed;
}

function verifyOrRepairHistory(round: RoundRecord, legacyFormat = false): void {
  let previous: HistoryEntry | undefined;
  for (let i = 0; i < round.history.length; i++) {
    const entry = round.history[i];
    const expectedPrev = previous?.hash ?? "";
    if (entry.hash === undefined || entry.prevHash === undefined) {
      if (!legacyFormat) {
        throw new Error(`missing round history hash for round ${round.roundId} at entry ${i}`);
      }
      round.history[i] = sealHistoryEntry(entry, previous);
    } else if ((entry.prevHash ?? "") !== expectedPrev || entry.hash !== historyHash(entry)) {
      throw new Error(`invalid round history chain for round ${round.roundId} at entry ${i}`);
    }
    previous = round.history[i];
  }
}

interface RoundsFile {
  version: 1 | 2;
  updatedAt: number;
  rounds: RoundRecord[];
  /** Signer this state file is bound to once a keeper first uses it. */
  signingWallet?: string;
}

export const HISTORY_LIMIT = 100;

const PINNED_HISTORY_EVENTS = new Set([
  "queued",
  "queued-lab",
  "open-price",
  "close-price",
  "created+seeded",
  "create-confirmed",
  "market-exists",
  "void",
  "oracle-proof-halted",
  "resolved",
  "resolved-onchain",
  "winner-mismatch",
  "claimed",
]);

function resealHistory(entries: HistoryEntry[]): void {
  let previous: HistoryEntry | undefined;
  for (const entry of entries) {
    entry.prevHash = previous?.hash ?? "";
    entry.hash = historyHash(entry);
    previous = entry;
  }
}

function sameErrorEntry(
  entry: HistoryEntry | undefined,
  detail?: string,
  signature?: string,
): boolean {
  return entry?.event === "error" && entry.detail === detail && entry.signature === signature;
}

interface HistoryCompaction {
  entries: HistoryEntry[];
  dropped: HistoryEntry[];
}

function capHistoryEntriesDetailed(
  entries: HistoryEntry[],
  limit = HISTORY_LIMIT,
  now = Date.now(),
): HistoryCompaction {
  if (entries.length <= limit) return { entries, dropped: [] };
  // Reserve one slot for an explicit truncation marker, then retain critical
  // settlement events plus as much recent context as the hard cap allows.
  const slots = Math.max(0, limit - 1);
  const selected = new Set<number>();
  for (let i = 0; i < entries.length && selected.size < slots; i++) {
    if (PINNED_HISTORY_EVENTS.has(entries[i].event)) selected.add(i);
  }
  for (let i = entries.length - 1; i >= 0 && selected.size < slots; i--) {
    selected.add(i);
  }
  const kept = entries.filter((_, i) => selected.has(i)).map((entry) => ({ ...entry }));
  const droppedEntries = entries.filter((_, i) => !selected.has(i)).map((entry) => ({ ...entry }));
  const dropped = entries.length - kept.length;
  const marker: HistoryEntry = {
    ts: now,
    event: "history-truncated",
    detail: `dropped ${dropped} oldest history entries after cap ${limit}`,
  };
  const capped = [marker, ...kept];
  resealHistory(capped);
  return { entries: capped, dropped: droppedEntries };
}

function dedupeConsecutiveErrorsDetailed(entries: HistoryEntry[]): HistoryCompaction {
  const out: HistoryEntry[] = [];
  const dropped: HistoryEntry[] = [];
  for (const original of entries) {
    const entry = { ...original };
    const last = out.at(-1);
    if (entry.event === "error" && sameErrorEntry(last, entry.detail, entry.signature)) {
      last!.count = (last!.count ?? 1) + (entry.count ?? 1);
      last!.lastAt = Math.max(last!.lastAt ?? last!.ts, entry.lastAt ?? entry.ts);
      dropped.push(entry);
    } else {
      out.push(entry);
    }
  }
  return { entries: out, dropped };
}

function compactHistoryEntriesDetailed(
  entries: HistoryEntry[],
  limit = HISTORY_LIMIT,
): HistoryCompaction {
  const deduped = dedupeConsecutiveErrorsDetailed(entries);
  const capped = capHistoryEntriesDetailed(deduped.entries, limit);
  resealHistory(capped.entries);
  // Repeated-error aggregation is lossless for occurrence count and first/last
  // timing by design; only entries evicted by the hard cap need exact archival.
  return { entries: capped.entries, dropped: capped.dropped };
}

function compactHistoryEntries(entries: HistoryEntry[], limit = HISTORY_LIMIT): HistoryEntry[] {
  return compactHistoryEntriesDetailed(entries, limit).entries;
}

export interface CompactRoundStoreOptions {
  dryRun?: boolean;
  nowTs?: number;
  maxHistoryEntries?: number;
}

export interface CompactRoundStoreResult {
  file: string;
  dryRun: boolean;
  beforeBytes: number;
  afterBytes: number;
  rounds: number;
  changedRounds: number;
  haltedRounds: number[];
  historyBefore: number;
  historyAfter: number;
  backupPath?: string;
  changed: boolean;
}

const LOCK_TIMEOUT_MS = 5_000;
const LOCK_STALE_MS = 30_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function processStartTime(pid: number): string | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen < 0) return undefined;
    return stat.slice(closeParen + 2).split(" ")[19];
  } catch {
    return undefined;
  }
}

export class RoundStore {
  private file: string;
  private lockDir: string;
  private lockOwner: string;
  private lockToken = `${process.pid}:${processStartTime(process.pid) ?? "unknown"}:${crypto.randomBytes(8).toString("hex")}`;
  private cache: RoundsFile | null = null;

  constructor(stateDir: string) {
    this.file = path.join(stateDir, "rounds.json");
    this.lockDir = `${this.file}.lock`;
    this.lockOwner = path.join(this.lockDir, "owner");
    fs.mkdirSync(stateDir, { recursive: true });
  }

  load(): RoundRecord[] {
    if (!fs.existsSync(this.file)) {
      this.cache = { version: 2, updatedAt: 0, rounds: [] };
      return this.cache.rounds;
    }
    const parsed = this.readValidFile();
    this.cache = parsed;
    return parsed.rounds;
  }

  /**
   * Legacy single-pair lookup: matches the SOL/USD record for this round id.
   * Multi-pair callers must use getByPair — round ids repeat across pairs.
   */
  get(roundId: number): RoundRecord | undefined {
    return this.getByPair("SOL/USD", roundId);
  }

  getByPair(pair: string | undefined, roundId: number): RoundRecord | undefined {
    return this.all().find((r) => r.roundId === roundId && pairOf(r) === (pair ?? "SOL/USD"));
  }

  all(): RoundRecord[] {
    if (!this.cache) this.load();
    return this.cache!.rounds;
  }

  /** Bind this store to its first signing wallet and reject later mismatches. */
  assertSigningWallet(expected: string): void {
    this.withLock(() => {
      const disk = fs.existsSync(this.file)
        ? this.readValidFile()
        : ({ version: 2, updatedAt: 0, rounds: [] } as RoundsFile);
      if (disk.signingWallet && disk.signingWallet !== expected) {
        throw new Error(
          `round store ${this.file} is bound to signing wallet ${disk.signingWallet}; refusing signer ${expected}`,
        );
      }
      if (disk.signingWallet) {
        this.cache = disk;
        return;
      }
      disk.signingWallet = expected;
      disk.updatedAt = Date.now();
      const tmp = `${this.file}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(disk, null, 2) + "\n");
      fs.renameSync(tmp, this.file);
      this.cache = disk;
    });
  }

  save(round: RoundRecord): void {
    const baseRevision = round.revision ?? 0;
    this.withLock(() => {
      const disk = fs.existsSync(this.file)
        ? this.readValidFile()
        : ({ version: 2, updatedAt: 0, rounds: [] } as RoundsFile);
      disk.version = 2;
      const idx = disk.rounds.findIndex(
        (r) => r.roundId === round.roundId && pairOf(r) === pairOf(round),
      );
      const onDisk = idx >= 0 ? disk.rounds[idx] : undefined;
      if (onDisk && (onDisk.revision ?? 0) !== baseRevision) {
        throw new Error(
          `round store conflict for round ${round.roundId} in ${this.file}: ` +
            `disk revision ${onDisk.revision ?? 0}, caller base ${baseRevision}`,
        );
      }

      verifyOrRepairHistory(round);
      const compaction = compactHistoryEntriesDetailed(round.history);
      if (compaction.dropped.length) {
        this.tryArchiveDroppedHistory(round.roundId, compaction.dropped, "routine-save");
      }
      round.history = compaction.entries;
      verifyOrRepairHistory(round);
      const committed: RoundRecord = {
        ...round,
        revision: baseRevision + 1,
        updatedAt: Date.now(),
      };
      if (idx >= 0) disk.rounds[idx] = committed;
      else disk.rounds.push(committed);
      disk.rounds.sort((a, b) => a.roundId - b.roundId || pairOf(a).localeCompare(pairOf(b)));
      disk.updatedAt = committed.updatedAt;

      const tmp = `${this.file}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(disk, null, 2) + "\n");
      fs.renameSync(tmp, this.file);
      // Publish the new revision only after the rename commits; a failed write
      // must not turn the caller into a stale writer for the unchanged disk row.
      round.revision = committed.revision;
      round.updatedAt = committed.updatedAt;
      this.cache = disk;
    });
  }

  /** Append a sealed history entry to an in-memory round without persisting it. */
  appendHistory(round: RoundRecord, event: string, detail?: string, signature?: string): void {
    verifyOrRepairHistory(round);
    const now = Date.now();
    const last = round.history.at(-1);
    if (event === "error" && sameErrorEntry(last, detail, signature)) {
      last!.count = (last!.count ?? 1) + 1;
      last!.lastAt = now;
      last!.hash = historyHash(last!);
      return;
    }
    const entry = sealHistoryEntry({ ts: now, event, detail, signature }, round.history.at(-1));
    round.history.push(entry);
  }

  /** Append a history entry and persist. */
  log(round: RoundRecord, event: string, detail?: string, signature?: string): void {
    this.appendHistory(round, event, detail, signature);
    this.save(round);
  }

  /**
   * Atomically mutate the latest disk copy of one round. Unlike save(), this is
   * safe for independent time-critical lanes: it merges with concurrent writes
   * to other fields instead of overwriting them from a stale whole-record copy.
   */
  updateRound(
    roundRef: Pick<RoundRecord, "pair" | "roundId">,
    mutator: (round: RoundRecord) => boolean,
  ): { changed: boolean; round: RoundRecord } {
    let result: { changed: boolean; round: RoundRecord } | undefined;
    this.withLock(() => {
      const disk = fs.existsSync(this.file)
        ? this.readValidFile()
        : ({ version: 2, updatedAt: 0, rounds: [] } as RoundsFile);
      disk.version = 2;
      // roundId alone is NOT an identity in multi-pair stores: every pair
      // shares the same roundId for one boundary. Matching by roundId only
      // silently mutated the alphabetically-first pair (BTC/USD) for SOL/XAU
      // closes — evidence landed on the wrong market or never landed at all.
      const idx = disk.rounds.findIndex(
        (r) => r.roundId === roundRef.roundId && pairOf(r) === pairOf(roundRef),
      );
      if (idx < 0) {
        throw new Error(
          `round ${roundRef.roundId} (${pairOf(roundRef)}) missing from ${this.file}`,
        );
      }
      const current = disk.rounds[idx];
      const working = structuredClone(current);
      const changed = mutator(working);
      if (!changed) {
        result = { changed: false, round: current };
        this.cache = disk;
        return;
      }
      verifyOrRepairHistory(working);
      const compaction = compactHistoryEntriesDetailed(working.history);
      if (compaction.dropped.length) {
        this.tryArchiveDroppedHistory(roundRef.roundId, compaction.dropped, "atomic-update");
      }
      working.history = compaction.entries;
      verifyOrRepairHistory(working);
      const committed: RoundRecord = {
        ...working,
        revision: (current.revision ?? 0) + 1,
        updatedAt: Date.now(),
      };
      disk.rounds[idx] = committed;
      disk.rounds.sort((a, b) => a.roundId - b.roundId || pairOf(a).localeCompare(pairOf(b)));
      disk.updatedAt = committed.updatedAt;
      const tmp = `${this.file}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(disk, null, 2) + "\n");
      fs.renameSync(tmp, this.file);
      this.cache = disk;
      result = { changed: true, round: committed };
    });
    return result!;
  }

  /** Compact repeated/truncated history; retry/halting policy stays in the live keeper. */
  compact(options: CompactRoundStoreOptions = {}): CompactRoundStoreResult {
    const dryRun = options.dryRun ?? false;
    const nowTs = options.nowTs ?? Math.floor(Date.now() / 1000);
    const maxHistoryEntries = options.maxHistoryEntries ?? HISTORY_LIMIT;
    if (!Number.isSafeInteger(maxHistoryEntries) || maxHistoryEntries < 10) {
      throw new Error("maxHistoryEntries must be an integer >= 10");
    }

    const execute = (): CompactRoundStoreResult => {
      if (!fs.existsSync(this.file)) throw new Error(`round store not found: ${this.file}`);
      const beforeBytes = fs.statSync(this.file).size;
      const disk = this.readValidFile();
      const compacted = structuredClone(disk) as RoundsFile;
      const haltedRounds: number[] = compacted.rounds
        .filter(
          (round) => round.status === "unresolvable" || round.oracleProofHaltedTs !== undefined,
        )
        .map((round) => round.roundId);
      let changedRounds = 0;
      let historyBefore = 0;
      let historyAfter = 0;

      for (const round of compacted.rounds) {
        const beforeRound = JSON.stringify(round);
        historyBefore += round.history.length;
        round.history = compactHistoryEntries(round.history, maxHistoryEntries);

        historyAfter += round.history.length;
        if (JSON.stringify(round) !== beforeRound) {
          // Compaction deliberately bumps every row it rewrites. A running keeper
          // holding the pre-compaction row then hits a revision conflict instead
          // of silently resurrecting the pre-compaction 18MB history.
          round.revision = (round.revision ?? 0) + 1;
          round.updatedAt = Date.now();
          changedRounds++;
        }
      }

      compacted.updatedAt = Date.now();
      const serialized = JSON.stringify(compacted, null, 2) + "\n";
      const afterBytes = Buffer.byteLength(serialized);
      const changed = changedRounds > 0;
      let backupPath: string | undefined;
      if (!dryRun && changed) {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        backupPath = `${this.file}.${stamp}-${process.pid}.bak`;
        fs.copyFileSync(this.file, backupPath);
        const tmp = `${this.file}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, serialized);
        fs.renameSync(tmp, this.file);
        this.cache = compacted;
      }
      return {
        file: this.file,
        dryRun,
        beforeBytes,
        afterBytes,
        rounds: compacted.rounds.length,
        changedRounds,
        haltedRounds,
        historyBefore,
        historyAfter,
        backupPath,
        changed,
      };
    };

    return dryRun ? execute() : this.withLock(execute);
  }

  private tryArchiveDroppedHistory(roundId: number, entries: HistoryEntry[], reason: string): void {
    try {
      this.archiveDroppedHistory(roundId, entries, reason);
    } catch (err) {
      // Audit archival must not become a settlement availability dependency. The
      // compacted live row still preserves count/lastAt for aggregated errors.
      console.error(
        `failed to archive dropped history for round ${roundId}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  /** Archive the exact entries a destructive history compaction is about to drop. */
  private archiveDroppedHistory(roundId: number, entries: HistoryEntry[], reason: string): void {
    if (!entries.length) return;
    const dir = `${this.file}.history-archive`;
    fs.mkdirSync(dir, { recursive: true });
    const suffix = crypto.randomBytes(4).toString("hex");
    const payload = {
      schema: "oddsay-history-archive-v1",
      roundId,
      reason,
      archivedAt: Date.now(),
      entries,
    };
    const serialized = JSON.stringify(payload, null, 2) + "\n";
    // Content-addressed archive names make an interrupted write idempotent: a
    // retry of the same eviction replaces the same object rather than adding
    // redundant copies. The timestamped prefix remains useful for operators.
    // Identify the eviction by its immutable round/content, not by the retry
    // timestamp or archivedAt clock, so an interrupted write is idempotent.
    const digest = crypto
      .createHash("sha256")
      .update(JSON.stringify({ roundId, entries }))
      .digest("hex")
      .slice(0, 16);
    const file = path.join(dir, `round-${roundId}-${digest}.json`);
    if (!fs.existsSync(file)) {
      const tmp = `${file}.tmp-${process.pid}-${suffix}`;
      try {
        fs.writeFileSync(tmp, serialized);
        fs.renameSync(tmp, file);
      } finally {
        if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
      }
    }
  }

  private readValidFile(): RoundsFile {
    const raw: unknown = JSON.parse(fs.readFileSync(this.file, "utf8"));
    if (
      raw === null ||
      typeof raw !== "object" ||
      Array.isArray(raw) ||
      !Array.isArray((raw as RoundsFile).rounds)
    ) {
      throw new Error(`invalid round store (expected { rounds: [] }): ${this.file}`);
    }
    const legacy = (raw as RoundsFile).version === 1;
    for (const round of (raw as RoundsFile).rounds) verifyOrRepairHistory(round, legacy);
    return raw as RoundsFile;
  }

  private withLock<T>(fn: () => T): T {
    this.acquireLock();
    try {
      return fn();
    } finally {
      this.releaseLock();
    }
  }

  private acquireLock(): void {
    const started = Date.now();
    for (;;) {
      try {
        fs.mkdirSync(this.lockDir);
        try {
          fs.writeFileSync(this.lockOwner, this.lockToken);
        } catch (writeErr) {
          fs.rmSync(this.lockDir, { recursive: true, force: true });
          throw writeErr;
        }
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        this.reclaimStaleLock();
        if (Date.now() - started > LOCK_TIMEOUT_MS) {
          throw new Error(`timed out waiting for round store lock: ${this.lockDir}`);
        }
        sleepSync(10);
      }
    }
  }

  private reclaimStaleLock(): void {
    try {
      const stat = fs.statSync(this.lockDir);
      if (Date.now() - stat.mtimeMs < LOCK_STALE_MS) return;
      const owner = fs.existsSync(this.lockOwner) ? fs.readFileSync(this.lockOwner, "utf8") : "";
      const [pidRaw, ownerStart] = owner.split(":", 2);
      const pid = Number(pidRaw);
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0);
          const currentStart = processStartTime(pid);
          if (ownerStart && ownerStart !== "unknown" && currentStart === ownerStart) {
            return; // the original owner is still alive; never remove its lock
          }
          if (!currentStart || !ownerStart || ownerStart === "unknown") {
            return; // cannot prove PID reuse; prefer safety over stealing a live lock
          }
          // Same PID, different start time: the original owner exited and the PID was reused.
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "EPERM") return;
          // ESRCH means the owner is gone, so the lock is safe to reclaim.
        }
      }
      // Re-read immediately before removal, then move the exact directory to a
      // unique trash name before deleting it. This closes most of the race where
      // another process reclaimed and re-created the lock while we were inspecting it.
      const ownerAgain = fs.existsSync(this.lockOwner)
        ? fs.readFileSync(this.lockOwner, "utf8")
        : "";
      const statAgain = fs.statSync(this.lockDir);
      if (ownerAgain !== owner || Date.now() - statAgain.mtimeMs < LOCK_STALE_MS) return;
      const trash = `${this.lockDir}.stale-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
      fs.renameSync(this.lockDir, trash);
      fs.rmSync(trash, { recursive: true, force: true });
    } catch {
      // If the owner finishes while we inspect it, acquisition simply retries.
    }
  }

  private releaseLock(): void {
    try {
      if (fs.readFileSync(this.lockOwner, "utf8") === this.lockToken) {
        fs.rmSync(this.lockDir, { recursive: true, force: true });
      }
    } catch {
      // Another owner may already hold a reclaimed lock; never remove it.
    }
  }
}

/** Deep-copy helper so callers mutate their own record. */
export function cloneRound(round: RoundRecord): RoundRecord {
  return JSON.parse(JSON.stringify(round)) as RoundRecord;
}
