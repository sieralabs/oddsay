/**
 * Ledger: every on-chain action in one auditable JSON file.
 * Kept append-only — a receipt is never edited, only appended.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { canonicalJson, sha256Hex } from "./canonical";

export interface Receipt {
  seq: number;
  ts: number;
  actor: "model-agent" | "rule-bot" | "operator";
  action:
    "plan" | "swap" | "requote-commit" | "resolve" | "claim" | "noop-resolved" | "noop-expired";
  agent: "A" | "B" | null;
  market: string;
  detail: Record<string, unknown>;
  signature?: string;
  /** sha256 of the canonical JSON of `detail` — lets a reader re-hash the file. */
  detailHash: string;
  prevReceiptHash: string | null;
}

export class Ledger {
  private receipts: Receipt[] = [];
  constructor(private readonly file: string) {
    if (existsSync(file)) {
      this.receipts = JSON.parse(readFileSync(file, "utf8")) as Receipt[];
    }
  }
  append(r: Omit<Receipt, "seq" | "detailHash" | "prevReceiptHash">): Receipt {
    const prev = this.receipts[this.receipts.length - 1] ?? null;
    const receipt: Receipt = {
      ...r,
      seq: this.receipts.length,
      detailHash: sha256Hex(canonicalJson(r.detail)),
      prevReceiptHash: prev ? sha256Hex(canonicalJson(prev)) : null,
    };
    this.receipts.push(receipt);
    this.flush();
    return receipt;
  }
  all(): Receipt[] {
    return this.receipts;
  }
  private flush() {
    writeFileSync(this.file, JSON.stringify(this.receipts, null, 2), "utf8");
  }
}
