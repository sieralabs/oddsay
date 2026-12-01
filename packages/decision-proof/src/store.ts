import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseProofRecord } from "./schema";
import type { ProofRecord } from "./types";

export interface ProofStore {
  get(roundId: string): ProofRecord | null;
  put(record: ProofRecord): void;
  list(): ProofRecord[];
}

export class MemoryProofStore implements ProofStore {
  private readonly rounds = new Map<string, ProofRecord>();

  get(roundId: string): ProofRecord | null {
    return this.rounds.get(roundId) ?? null;
  }

  put(record: ProofRecord): void {
    this.rounds.set(record.roundId, record);
  }

  list(): ProofRecord[] {
    return [...this.rounds.values()];
  }
}

/** JSON file backed store; one file holds every round. */
export class JsonFileProofStore implements ProofStore {
  private readonly cache = new Map<string, ProofRecord>();
  private loaded = false;

  constructor(private readonly filePath: string) {}

  private load(): void {
    if (this.loaded) {
      return;
    }
    this.loaded = true;
    let raw: unknown = [];
    try {
      raw = JSON.parse(readFileSync(this.filePath, "utf8"));
    } catch {
      return;
    }
    if (!Array.isArray(raw)) {
      return;
    }
    for (const entry of raw) {
      try {
        const record = parseProofRecord(entry);
        this.cache.set(record.roundId, record);
      } catch {
        // Skip malformed entries; the file may be edited by hand.
      }
    }
  }

  get(roundId: string): ProofRecord | null {
    this.load();
    return this.cache.get(roundId) ?? null;
  }

  put(record: ProofRecord): void {
    this.load();
    this.cache.set(record.roundId, record);
    this.flush();
  }

  list(): ProofRecord[] {
    this.load();
    return [...this.cache.values()];
  }

  private flush(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, `${JSON.stringify([...this.cache.values()], null, 2)}\n`);
  }
}
