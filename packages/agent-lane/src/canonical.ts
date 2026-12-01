import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

/**
 * Deterministic JSON: object keys sorted recursively, no whitespace.
 * Two runs that produce the same decision produce the same bytes, so a
 * receipt hash is a claim about the content, not about formatting.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === "object") {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(src).sort()) {
      if (src[key] === undefined) continue;
      out[key] = sortValue(src[key]);
    }
    return out;
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new Error(`non-finite number is not allowed in a receipt: ${value}`);
  }
  return value;
}

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

export function writeCanonical(file: string, value: unknown): string {
  const text = canonicalJson(value);
  writeFileSync(file, text, "utf8");
  return sha256Hex(text);
}

export function readCanonicalHash(file: string): string {
  return sha256Hex(readFileSync(file));
}

export function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}
