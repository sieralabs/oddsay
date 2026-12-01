import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseProofRecord } from "./schema";
import type { ProofRecord } from "./types";

/**
 * One writer per file path, enforced in this process and across processes:
 * a second store opened on the same path fails instead of racing the first.
 * The cross-process claim is a lockfile holding the owner's pid; a lock
 * whose pid is no longer alive is stale (crashed owner) and is removed.
 * Call close() to release the claim (tests and short-lived tooling); a
 * long-running service keeps one store open for its lifetime.
 */
const activeWriters = new Set<string>();

/** True when the pid is a live process in this environment. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH: no such process (stale lock). EPERM or anything else: the
    // process exists or cannot be probed, so treat the lock as held.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export interface ProofStore {
  get(roundId: string): ProofRecord | null;
  put(record: ProofRecord): void;
  list(): ProofRecord[];
}

/** Structural copy through the parser: declared fields only, no caller aliasing. */
function snapshot(record: ProofRecord): ProofRecord {
  return parseProofRecord(JSON.parse(JSON.stringify(record)));
}

export class MemoryProofStore implements ProofStore {
  private readonly rounds = new Map<string, ProofRecord>();

  get(roundId: string): ProofRecord | null {
    const record = this.rounds.get(roundId);
    return record === undefined ? null : snapshot(record);
  }

  put(record: ProofRecord): void {
    const stored = snapshot(record);
    this.rounds.set(stored.roundId, stored);
  }

  list(): ProofRecord[] {
    return [...this.rounds.values()].map(snapshot);
  }
}

/** JSON file backed store; one file holds every round. */
export class JsonFileProofStore implements ProofStore {
  private readonly writerKey: string;
  private readonly lockPath: string;
  private readonly reclaimGuardPath: string;
  private cache = new Map<string, ProofRecord>();
  private loaded = false;
  private writes = 0;
  private closed = false;
  private holdsLock = false;

  constructor(private readonly filePath: string) {
    this.writerKey = resolve(filePath);
    this.lockPath = `${this.writerKey}.lock`;
    this.reclaimGuardPath = `${this.lockPath}.reclaim`;
    if (activeWriters.has(this.writerKey)) {
      throw new Error(
        `proof store ${this.writerKey} already has an active writer; one writer per file path`,
      );
    }
    mkdirSync(dirname(this.writerKey), { recursive: true });
    // Exclusive create: fails when another process already holds the lock.
    // Reclaim uses a short-lived guard plus a self-rescind check: a writer that
    // raced the guard deletes its own newborn lock, so confirming/removing the
    // stale lock cannot overlap another contender acquiring the path.
    let reclaimAttempted = false;
    for (;;) {
      if (existsSync(this.reclaimGuardPath)) {
        throw new Error(
          `proof store ${this.writerKey} already has an active writer; one writer per file path`,
        );
      }

      let createError: unknown = null;
      try {
        writeFileSync(this.lockPath, `${process.pid}\n`, { flag: "wx" });
      } catch (error) {
        createError = error;
      }

      if (createError === null) {
        if (existsSync(this.reclaimGuardPath)) {
          // This acquisition raced a reclaimer. The reclaimer may already have
          // confirmed the old lock stale, so this newborn lock cannot proceed.
          this.removeOwnedFile(this.lockPath);
          throw new Error(
            `proof store ${this.writerKey} already has an active writer; one writer per file path`,
          );
        }
        this.holdsLock = true;
        break;
      }

      if ((createError as NodeJS.ErrnoException).code !== "EEXIST" || reclaimAttempted) {
        throw new Error(
          `proof store ${this.writerKey} already has an active writer; one writer per file path`,
        );
      }
      reclaimAttempted = true;
      if (this.tryReclaimStaleLock() === "held") {
        throw new Error(
          `proof store ${this.writerKey} already has an active writer; one writer per file path`,
        );
      }
    }
    activeWriters.add(this.writerKey);
  }

  /** Remove one of this process's lock files, never a replacement owner's file. */
  private removeOwnedFile(path: string): void {
    let content = "";
    try {
      content = readFileSync(path, "utf8");
    } catch {
      return;
    }
    if (content.trim() === String(process.pid)) {
      rmSync(path, { force: true });
    }
  }

  /**
   * Reclaim only a positively dead owner's lock while holding the reclaim
   * guard. Unknown ownership is held: an empty or partially written lockfile
   * can belong to a creator between open(2) and write(2). The guard is never
   * bypassed by a racing acquirer: acquisitions check it before creation and
   * self-rescind if it appeared while they were being created.
   *
   * A guard left behind by a crashed reclaimer is treated as held. That is a
   * fail-closed availability loss for manual recovery, never a reason to risk
   * deleting a live writer's lock.
   */
  private tryReclaimStaleLock(): "reclaimed" | "retry" | "held" {
    try {
      writeFileSync(this.reclaimGuardPath, `${process.pid}\n`, { flag: "wx" });
    } catch {
      return "held";
    }

    try {
      let content: string;
      try {
        content = readFileSync(this.lockPath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return "retry";
        }
        return "held";
      }
      const ownerPid = Number.parseInt(content.trim(), 10);
      if (Number.isNaN(ownerPid) || pidAlive(ownerPid)) {
        return "held";
      }

      rmSync(this.lockPath);
      return "reclaimed";
    } finally {
      this.removeOwnedFile(this.reclaimGuardPath);
    }
  }

  /**
   * Release the single-writer claim so another store may open the path.
   * The first call marks this instance closed and disables it; later calls
   * are no-ops, so an old instance cannot release a newer instance's claim.
   */
  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    activeWriters.delete(this.writerKey);
    if (this.holdsLock) {
      this.holdsLock = false;
      let content = "";
      try {
        content = readFileSync(this.lockPath, "utf8");
      } catch {
        content = "";
      }
      // Never remove a successor's lock: if this instance was displaced or the
      // path was recreated, only the original owner-written pid may be deleted.
      if (content.trim() === String(process.pid)) {
        rmSync(this.lockPath, { force: true });
      }
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error(`proof store ${this.writerKey} is closed`);
    }
  }

  /**
   * The lockfile must still name this process. If another writer replaced
   * it (or it vanished), this instance lost the single-writer claim and
   * must not write: a silent double writer could drop accepted rounds.
   */
  private assertOwnsLock(): void {
    let content = "";
    try {
      content = readFileSync(this.lockPath, "utf8");
    } catch {
      content = "";
    }
    if (content.trim() !== String(process.pid)) {
      throw new Error(`proof store ${this.writerKey} lost its writer lock`);
    }
  }

  private load(): void {
    if (this.loaded) {
      return;
    }
    this.cache = this.readFromDisk();
    this.loaded = true;
  }

  /**
   * Read the file. A missing file is an empty store; an unreadable or corrupt
   * file throws instead of being silently treated as empty.
   */
  private readFromDisk(): Map<string, ProofRecord> {
    const rounds = new Map<string, ProofRecord>();
    let raw: string;
    try {
      raw = readFileSync(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return rounds;
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`proof store ${this.filePath} holds invalid JSON`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error(`proof store ${this.filePath} must hold a JSON array`);
    }
    for (const entry of parsed) {
      // A malformed entry fails the whole load (fail-closed): silently
      // skipping it would let a later put rewrite the file without it.
      const record = parseProofRecord(entry);
      rounds.set(record.roundId, record);
    }
    return rounds;
  }

  get(roundId: string): ProofRecord | null {
    this.assertOpen();
    this.load();
    const record = this.cache.get(roundId);
    return record === undefined ? null : snapshot(record);
  }

  put(record: ProofRecord): void {
    this.assertOpen();
    this.assertOwnsLock();
    this.load();
    const stored = snapshot(record);
    // Merge into a fresh read so a concurrent writer's rounds are not lost,
    // then only publish the new cache after the write succeeded.
    const merged = this.readFromDisk();
    merged.set(stored.roundId, stored);
    this.persist(merged);
    this.cache = merged;
  }

  list(): ProofRecord[] {
    this.assertOpen();
    this.load();
    return [...this.cache.values()].map(snapshot);
  }

  private persist(rounds: Map<string, ProofRecord>): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${++this.writes}.tmp`;
    try {
      writeFileSync(tmp, `${JSON.stringify([...rounds.values()], null, 2)}\n`);
      renameSync(tmp, this.filePath);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
  }
}
