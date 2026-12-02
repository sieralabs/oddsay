export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function iso(ts: number): string {
  return new Date(ts * 1000).toISOString();
}

export function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

export function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

export function round6(x: number): number {
  return Math.round(x * 1e6) / 1e6;
}

/** Retry a network call a few times with backoff; 4xx other than 429 is not retried. */
export async function retry<T>(
  label: string,
  fn: () => Promise<T>,
  attempts = 4,
  baseMs = 400,
): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (/\b(400|401|403|404)\b/.test(msg)) break;
      await sleep(baseMs * 2 ** i);
    }
  }
  throw new Error(`${label} failed: ${last instanceof Error ? last.message : String(last)}`);
}
