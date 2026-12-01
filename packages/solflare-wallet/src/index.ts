export type SolflareWalletErrorCode =
  | "NOT_INSTALLED"
  | "NOT_CONNECTED"
  | "USER_REJECTED"
  | "CONNECTION_FAILED"
  | "DISCONNECT_FAILED"
  | "SIGNING_FAILED"
  | "INVALID_TRANSACTION"
  | "INVALID_PUBLIC_KEY";

export class SolflareWalletError extends Error {
  readonly code: SolflareWalletErrorCode;

  constructor(code: SolflareWalletErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SolflareWalletError";
    this.code = code;
  }
}

/**
 * Structural subset of the injected Solflare provider. Keeping this type local
 * avoids a runtime dependency on a wallet adapter while remaining compatible
 * with transactions created by @solana/web3.js.
 */
export interface SolflareProvider {
  readonly isSolflare?: boolean;
  readonly isConnected?: boolean;
  publicKey?: unknown;
  connect(options?: { onlyIfTrusted?: boolean }): Promise<unknown>;
  disconnect(): Promise<void>;
  signTransaction<TTransaction>(transaction: TTransaction): Promise<TTransaction>;
}

type SolflareWindow = Window & {
  solflare?: unknown;
  solana?: unknown;
};

const BASE58_PUBLIC_KEY = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asSolflareProvider(candidate: unknown): SolflareProvider | undefined {
  if (!isRecord(candidate) || candidate.isSolflare === false) return undefined;
  if (
    typeof candidate.connect !== "function" ||
    typeof candidate.disconnect !== "function" ||
    typeof candidate.signTransaction !== "function"
  ) {
    return undefined;
  }
  return candidate as unknown as SolflareProvider;
}

function browserWindow(): SolflareWindow | undefined {
  return (globalThis as { window?: SolflareWindow }).window;
}

function getSolflareProvider(): SolflareProvider | undefined {
  const win = browserWindow();
  if (!win) return undefined;

  const direct = asSolflareProvider(win.solflare);
  if (direct) return direct;

  if (isRecord(win.solana) && win.solana.isSolflare === true) {
    return asSolflareProvider(win.solana);
  }

  return undefined;
}

function requireSolflareProvider(): SolflareProvider {
  const provider = getSolflareProvider();
  if (!provider) {
    throw new SolflareWalletError(
      "NOT_INSTALLED",
      "Solflare is not installed or its browser provider is unavailable.",
    );
  }
  return provider;
}

function base58FromUnknown(value: unknown): string | null {
  let candidate: unknown = value;

  if (isRecord(candidate)) {
    if (typeof candidate.toBase58 === "function") {
      try {
        candidate = (candidate.toBase58 as () => unknown)();
      } catch {
        return null;
      }
    } else if (typeof candidate.toString === "function") {
      try {
        candidate = (candidate.toString as () => unknown)();
      } catch {
        return null;
      }
    }
  }

  return typeof candidate === "string" && BASE58_PUBLIC_KEY.test(candidate) ? candidate : null;
}

function connectedPublicKey(provider: SolflareProvider): string | null {
  if (provider.isConnected === false) return null;
  return base58FromUnknown(provider.publicKey);
}

function publicKeyFromConnectResult(result: unknown, provider: SolflareProvider): string | null {
  if (isRecord(result) && "publicKey" in result) {
    const key = base58FromUnknown(result.publicKey);
    if (key) return key;
  }

  return base58FromUnknown(result) ?? connectedPublicKey(provider);
}

function hasActiveConnection(provider: SolflareProvider): boolean {
  if (provider.isConnected === true) return connectedPublicKey(provider) !== null;
  return connectedPublicKey(provider) !== null;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (isRecord(error) && typeof error.message === "string") return error.message;
  return String(error);
}

function isUserRejection(error: unknown): boolean {
  const code = isRecord(error) ? error.code : undefined;
  const message = errorMessage(error);
  return code === 4001 || /reject|declin|cancel|denied/i.test(message);
}

function providerError(
  error: unknown,
  fallbackCode: SolflareWalletErrorCode,
  fallbackMessage: string,
): SolflareWalletError {
  if (error instanceof SolflareWalletError) return error;

  const detail = errorMessage(error);
  const code = isUserRejection(error) ? "USER_REJECTED" : fallbackCode;
  const suffix = detail && detail !== "undefined" ? `: ${detail}` : "";
  return new SolflareWalletError(code, `${fallbackMessage}${suffix}`, { cause: error });
}

/** Returns true when the Solflare browser extension provider is available. */
export function isSolflareAvailable(): boolean {
  return getSolflareProvider() !== undefined;
}

/**
 * Connects to the injected Solflare wallet and returns the connected public
 * key as a base58 string. The promise rejects with SolflareWalletError when
 * Solflare is unavailable, the user declines, or the provider misbehaves.
 */
export async function connectSolflare(): Promise<string> {
  const provider = requireSolflareProvider();

  try {
    const result = await provider.connect();
    const publicKey = publicKeyFromConnectResult(result, provider);
    if (!publicKey) {
      throw new SolflareWalletError(
        "INVALID_PUBLIC_KEY",
        "Solflare connected but did not expose a valid base58 public key.",
      );
    }
    return publicKey;
  } catch (error) {
    throw providerError(error, "CONNECTION_FAILED", "Unable to connect Solflare");
  }
}

/** Disconnects Solflare cleanly. Calling this while already disconnected is a no-op. */
export async function disconnectSolflare(): Promise<void> {
  const provider = requireSolflareProvider();
  if (!hasActiveConnection(provider)) return;

  try {
    await provider.disconnect();
  } catch (error) {
    throw providerError(error, "DISCONNECT_FAILED", "Unable to disconnect Solflare");
  }
}

/** Returns the connected base58 public key, or null when unavailable or disconnected. */
export function getSolflarePublicKey(): string | null {
  const provider = getSolflareProvider();
  return provider ? connectedPublicKey(provider) : null;
}

/**
 * Asks the connected Solflare wallet to sign a transaction created by the
 * caller, usually with @solana/web3.js, and returns the signed transaction.
 * The private key never leaves the wallet extension.
 */
export async function signTransactionWithSolflare<TTransaction>(
  transaction: TTransaction,
): Promise<TTransaction> {
  const provider = requireSolflareProvider();

  if (transaction === null || transaction === undefined) {
    throw new SolflareWalletError(
      "INVALID_TRANSACTION",
      "A transaction object is required before Solflare can sign it.",
    );
  }

  if (!hasActiveConnection(provider)) {
    throw new SolflareWalletError(
      "NOT_CONNECTED",
      "Solflare is not connected. Call connectSolflare() before signing.",
    );
  }

  try {
    return await provider.signTransaction(transaction);
  } catch (error) {
    throw providerError(error, "SIGNING_FAILED", "Solflare did not sign the transaction");
  }
}
