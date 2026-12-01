import { createHash } from "node:crypto";

/** Deterministic JSON: sorted object keys, no whitespace, bigint-free. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value, "$"));
}

function canonicalValue(value: unknown, path: string): unknown {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item, i) => canonicalValue(item, `${path}[${i}]`));
  }
  if (typeof value === "object") {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const item = source[key];
      if (item === undefined) {
        continue;
      }
      out[key] = canonicalValue(item, `${path}.${key}`);
    }
    return out;
  }
  throw new Error(`canonicalJson: unsupported value at ${path} (${typeof value})`);
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

export function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

export function fromHex(hex: string, label = "hex"): Uint8Array {
  if (hex.length % 2 !== 0 || /[^0-9a-fA-F]/.test(hex)) {
    throw new Error(`${label} is not valid hex`);
  }
  return new Uint8Array(Buffer.from(hex, "hex"));
}
