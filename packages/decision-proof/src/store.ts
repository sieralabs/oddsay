import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
  private cache = new Map<string, ProofRecord>();
  private loaded = false;
  private writes = 0;
  private closed = false;
  private holdsLock = false;

  constructor(private readonly filePath: string) {
    this.writerKey = resolve(filePath);
    this.lockPath = `${this.writerKey}.lock`;
    if (activeWriters.has(this.writerKey)) {
      throw new Error(
        `proof store ${this.writerKey} already has an active writer; one writer per file path`,
      );
    }
    mkdirSync(dirname(this.writerKey), { recursive: true });
    // Exclusive create: fails when another process already holds the lock.
    // A stale lock (owner pid dead) is reclaimed atomically, then retried.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        writeFileSync(this.lockPath, `${process.pid}\n`, { flag: "wx" });
        this.holdsLock = true;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt === 1) {
          throw new Error(
            `proof store ${this.writerKey} already has an active writer; one writer per file path`,
          );
        }
        // Atomically move the existing lock aside: only one contender wins
        // the rename, so two processes cannot both decide it is stale and
        // delete a live writer's lock.
        const stalePath = `${this.lockPath}.stale-${process.pid}`;
        try {
          renameSync(this.lockPath, stalePath);
        } catch {
          continue; // another contender moved it first; retry acquisition
        }
        // Inspect the owner pid from OUR private copy of the lock.
        let content = "";
        try {
          content = readFileSync(stalePath, "utf8");
        } catch {
          content = "";
        }
        const ownerPid = Number.parseInt(content.trim(), 10);
        if (!Number.isNaN(ownerPid) && !pidAlive(ownerPid)) {
          // Positively dead owner: discard the stale lock and retry.
          rmSync(stalePath, { force: true });
          continue;
        }
        // Owner alive or unknown (empty/unreadable lockfile): never delete a
        // lock we cannot prove is stale. Restore the original lock if no
        // replacement appeared, then refuse.
        try {
          writeFileSync(this.lockPath, content, { flag: "wx" });
        } catch {
          // A replacement lock exists; leave it alone.
        }
        rmSync(stalePath, { force: true });
        throw new Error(
          `proof store ${this.writerKey} already has an active writer; one writer per file path`,
        );
      }
    }
    activeWriters.add(this.writerKey);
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
      rmSync(this.lockPath, { force: true });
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
