import { mapAnchorError } from "@pm-amm/sdk";
import type { Connection } from "@solana/web3.js";
import { stringifyRpcValue } from "./web3-v3";

const CONFIRM_CHECK_TIMEOUT_MS = 4_000;
const FAILED_TX_LOGS_TIMEOUT_MS = 3_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function safeRpcValue(value: unknown): string {
  try {
    return stringifyRpcValue(value);
  } catch {
    return "[unserializable value]";
  }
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
      parts.push(safeRpcValue(err));
    } else if (!(err instanceof Error)) {
      parts.push(safeRpcValue(err));
    }
  }
  return parts;
}

/**
 * Flatten Errors, Anchor SendTransactionError logs, and plain RPC/web3
 * error objects (e.g. `{ InstructionError: [3, { Custom: 6007 }] }`) into
 * normalized searchable text without `[object Object]` or throwing on cycles.
 */
export function extractTransactionErrorText(err: unknown): string {
  const joined = collectErrorText(err).join("\n");
  return joined.replace(/"Custom"\s*:\s*(\d+)/g, "Custom($1)");
}

/**
 * Map a thrown transaction error to a known pm-AMM Anchor error even when
 * `@solana/web3.js` `confirmTransaction` rejects with a raw `InstructionError`
 * object or when log lines carry the error code.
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
    return "Transaction failed";
  }
  if (isRecord(err)) {
    if (typeof err.message === "string" && err.message.trim()) return err.message;
    return safeRpcValue(err);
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
 * Synchronous check only for Error subclasses that guarantee confirmed/finalized
 * commitment (never raw `getSignatureStatus` `value.err` rejections or
 * malformed `"Unknown action 'undefined'"` wrappers without verified logs).
 */
export function isConfirmedOnChainFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const rec = err as unknown as Record<string, unknown>;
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
  return (
    logs.length > 0 &&
    !/simulation failed/i.test(err.message) &&
    logs.some((line) =>
      /AnchorError thrown|failed: custom program error|Program .* failed:/i.test(line),
    )
  );
}

async function withBoundedTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export type SignatureStatusLookup = Pick<Connection, "getSignatureStatus"> &
  Partial<Pick<Connection, "getTransaction">>;

/**
 * Verify via RPC whether a broadcast failure already reached confirmed or
 * finalized commitment with an on-chain error (atomic revert), and recover
 * program logs when Anchor's SendTransactionError constructor discarded them.
 */
export async function resolveConfirmedTransactionFailure(
  connection: SignatureStatusLookup,
  signature: string,
  err: unknown,
): Promise<{
  confirmedFailure: boolean;
  mapped: ReturnType<typeof mapAnchorError>;
  displayErr: unknown;
}> {
  const initialMapped = mapTransactionAnchorError(err);
  const statusRes = await withBoundedTimeout(
    connection.getSignatureStatus(signature, { searchTransactionHistory: false }),
    CONFIRM_CHECK_TIMEOUT_MS,
  );
  const status = statusRes?.value;
  const confirmed =
    status !== null &&
    status !== undefined &&
    (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized") &&
    status.err !== null;
  if (!confirmed) {
    return { confirmedFailure: false, mapped: initialMapped, displayErr: err };
  }

  let logs: string[] = [];
  if (typeof connection.getTransaction === "function") {
    const failedTx = await withBoundedTimeout(
      connection.getTransaction(signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      }),
      FAILED_TX_LOGS_TIMEOUT_MS,
    );
    if (Array.isArray(failedTx?.meta?.logMessages)) {
      logs = failedTx.meta.logMessages;
    }
  }

  const enrichedErr =
    logs.length > 0 || status.err
      ? Object.assign(new Error(safeRpcValue(status.err)), {
          err: status.err,
          transactionLogs: logs,
        })
      : err;
  const resolvedMapped = mapTransactionAnchorError(enrichedErr) ?? initialMapped;
  return {
    confirmedFailure: true,
    mapped: resolvedMapped,
    displayErr: resolvedMapped
      ? enrichedErr
      : err instanceof Error && !/^Unknown action 'undefined'/i.test(err.message)
        ? err
        : enrichedErr,
  };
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
