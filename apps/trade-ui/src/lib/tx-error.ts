import { mapAnchorError } from "@pm-amm/sdk";
import { stringifyRpcValue } from "./web3-v3";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function logArray(err: Record<string, unknown>): string[] {
  const rawLogs = Array.isArray(err.transactionLogs)
    ? err.transactionLogs
    : Array.isArray(err.logs)
      ? err.logs
      : [];
  return rawLogs.filter((entry): entry is string => typeof entry === "string");
}

function collectErrorText(err: unknown, depth = 0, seen = new Set<unknown>()): string[] {
  if (depth > 3 || err === undefined || err === null) return [];
  if (typeof err === "string") return err.trim() ? [err] : [];
  if (typeof err === "number" || typeof err === "boolean" || typeof err === "bigint") {
    return [String(err)];
  }
  if (seen.has(err)) return [];
  if (isRecord(err)) seen.add(err);

  const parts: string[] = [];
  if (err instanceof Error) {
    if (err.message.trim()) parts.push(err.message);
  }
  if (isRecord(err)) {
    if (typeof err.transactionMessage === "string" && err.transactionMessage.trim()) {
      parts.push(err.transactionMessage);
    }
    const logs = logArray(err);
    if (logs.length > 0) parts.push(...logs);
    if ("cause" in err && err.cause !== undefined) {
      parts.push(...collectErrorText(err.cause, depth + 1, seen));
    }
    if ("err" in err && err.err !== undefined) {
      parts.push(...collectErrorText(err.err, depth + 1, seen));
    }
    if ("InstructionError" in err) {
      parts.push(stringifyRpcValue(err));
    } else if (!(err instanceof Error)) {
      parts.push(stringifyRpcValue(err));
    }
  }
  return parts;
}

/**
 * Flatten Errors, Anchor SendTransactionError logs, and plain RPC/web3
 * error objects (e.g. `{ InstructionError: [3, { Custom: 6007 }] }`) into
 * normalized searchable text without `[object Object]`.
 */
export function extractTransactionErrorText(err: unknown): string {
  const joined = collectErrorText(err).join("\n");
  return joined.replace(/"Custom"\s*:\s*(\d+)/g, "Custom($1)");
}

/**
 * Map a thrown transaction error to a known pm-AMM Anchor error even when
 * `@solana/web3.js` `confirmTransaction` rejects with a raw `InstructionError`
 * object or `@anchor-lang/core` `SendTransactionError(msg, logs)` misformats
 * its message as `"Unknown action \x27undefined\x27"`.
 */
export function mapTransactionAnchorError(err: unknown): ReturnType<typeof mapAnchorError> {
  const direct = mapAnchorError(err);
  if (direct) return direct;
  const text = extractTransactionErrorText(err);
  return text ? mapAnchorError(new Error(text)) : null;
}

/** Human-readable fallback error string that never collapses plain objects to `[object Object]`. */
export function formatTransactionErrorMessage(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) {
    // @anchor-lang/core calls `new SendTransactionError(err.message, logs)` against
    // web3.js v1.98's object-arg constructor, yielding "Unknown action 'undefined'".
    if (!/^Unknown action 'undefined'/i.test(err.message) && err.message.trim()) {
      return err.message;
    }
    if (isRecord(err)) {
      const logs = logArray(err);
      const anchorLine = logs.find((line) =>
        /AnchorError|Error Code:|custom program error/i.test(line),
      );
      if (anchorLine) return anchorLine;
      if (typeof err.transactionMessage === "string" && err.transactionMessage.trim()) {
        return err.transactionMessage;
      }
      if (logs.length > 0) return logs.slice(-2).join(" | ");
    }
    return err.message || "Transaction failed";
  }
  if (isRecord(err)) {
    if (typeof err.message === "string" && err.message.trim()) return err.message;
    return stringifyRpcValue(err);
  }
  return String(err);
}

export function isPreflightRejection(
  err: unknown,
  mapped: ReturnType<typeof mapAnchorError>,
): boolean {
  const text = extractTransactionErrorText(err);
  return (
    /simulation failed/i.test(text) &&
    (mapped !== null || /custom program error|InstructionError/i.test(text))
  );
}

/**
 * True when the error proves the signed transaction landed on chain and
 * reverted atomically (no swap or claim occurred), so outcome recovery is
 * unnecessary and trading can stay unlocked.
 */
export function isConfirmedOnChainFailure(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as Record<string, unknown>;
  if ("InstructionError" in rec) return true;
  if (isRecord(rec.err) && "InstructionError" in rec.err) return true;
  if (isRecord(rec.value) && rec.value.err !== null && rec.value.err !== undefined) return true;

  if (err instanceof Error) {
    if (err.name === "TransactionExecutionError" && /^transaction failed:/i.test(err.message)) {
      return true;
    }
    if (
      /^Raw transaction [1-9A-HJ-NP-Za-km-z]+ failed \(/i.test(err.message) &&
      /"err"\s*:/.test(err.message)
    ) {
      return true;
    }
    if (
      typeof rec.transactionMessage === "string" &&
      /^Status:\s*\(\{"err":/i.test(rec.transactionMessage)
    ) {
      return true;
    }
    const logs = logArray(rec);
    if (
      logs.length > 0 &&
      !/simulation failed/i.test(err.message) &&
      logs.some((line) =>
        /AnchorError thrown|failed: custom program error|Program .* failed:/i.test(line),
      )
    ) {
      return true;
    }
  }
  return false;
}

export function formatFailedSubmission(params: {
  err: unknown;
  mapped: ReturnType<typeof mapAnchorError>;
  fallbackLabel: string;
  postBalanceMsg: string;
  sendReturned: boolean;
  needsRecovery: boolean;
  effectiveSig: string | null;
}): string {
  const { err, mapped, fallbackLabel, postBalanceMsg, sendReturned, needsRecovery, effectiveSig } =
    params;
  const reason = mapped
    ? `${mapped.name}: ${mapped.msg ?? fallbackLabel}`
    : formatTransactionErrorMessage(err);
  if (sendReturned && effectiveSig) {
    return `${reason} Transaction ${effectiveSig} was submitted, ${postBalanceMsg}`;
  }
  if (needsRecovery && effectiveSig) {
    return `${reason} Signed transaction ${effectiveSig} did not return confirmation; its outcome is unknown and trading stays locked until verified.`;
  }
  return reason;
}
