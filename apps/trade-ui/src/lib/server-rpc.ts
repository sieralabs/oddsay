/**
 * Shared server-side Solana devnet RPC selector.
 *
 * Uses OrbitFlare (`x-api-key`) for fast live reads and tx submission,
 * falling back cleanly to Helius (for history lookups when available) or the
 * public devnet RPC. Never logs or leaks API keys.
 */
export const PUBLIC_DEVNET_RPC = "https://api.devnet.solana.com";
export const ORBITFLARE_DEVNET_RPC = "https://devnet.rpc.orbitflare.com";
export const HELIUS_DEVNET_RPC = "https://devnet.helius-rpc.com";

export interface ServerRpcTarget {
  url: string;
  headers: Record<string, string>;
  secrets: string[];
  isPublicFallback: boolean;
}

export function serverRpcTarget(options: { needsHistory?: boolean } = {}): ServerRpcTarget {
  const needsHistory = options.needsHistory === true;
  const orbKey = process.env.ORBITFLARE_API_KEY?.trim();
  const explicit = process.env.ODDSAY_DEVNET_RPC?.trim();
  const heliusKey = process.env.HELIUS_API_KEY?.trim();
  const secrets = [orbKey, heliusKey].filter((v): v is string => Boolean(v));

  if (!needsHistory && orbKey) {
    return {
      url: ORBITFLARE_DEVNET_RPC,
      headers: { "x-api-key": orbKey },
      secrets,
      isPublicFallback: false,
    };
  }
  if (explicit) {
    return {
      url: explicit,
      headers: {},
      secrets,
      isPublicFallback: explicit === PUBLIC_DEVNET_RPC,
    };
  }
  if (heliusKey) {
    const u = new URL(HELIUS_DEVNET_RPC);
    u.searchParams.set("api-key", heliusKey);
    return {
      url: u.toString(),
      headers: {},
      secrets: [...secrets, encodeURIComponent(heliusKey)],
      isPublicFallback: false,
    };
  }
  return { url: PUBLIC_DEVNET_RPC, headers: {}, secrets, isPublicFallback: true };
}

/**
 * Ordered fallback chain for the proxy: Helius first (healthy key, supports
 * history), then OrbitFlare, then public devnet as the last resort. An
 * explicit ODDSAY_DEVNET_RPC override is honored first when set. History
 * methods skip OrbitFlare because it rejects them with -32011.
 */
export function serverRpcChain(options: { needsHistory?: boolean } = {}): ServerRpcTarget[] {
  const needsHistory = options.needsHistory === true;
  const orbKey = process.env.ORBITFLARE_API_KEY?.trim();
  const explicit = process.env.ODDSAY_DEVNET_RPC?.trim();
  const heliusKey = process.env.HELIUS_API_KEY?.trim();
  const secrets = [orbKey, heliusKey].filter((v): v is string => Boolean(v));
  const chain: ServerRpcTarget[] = [];
  const seen = new Set<string>();
  const push = (target: ServerRpcTarget) => {
    if (!seen.has(target.url)) {
      seen.add(target.url);
      chain.push(target);
    }
  };
  if (explicit) {
    push({ url: explicit, headers: {}, secrets, isPublicFallback: explicit === PUBLIC_DEVNET_RPC });
  }
  if (heliusKey) {
    push({
      url: `${HELIUS_DEVNET_RPC}/?api-key=${heliusKey}`,
      headers: {},
      secrets,
      isPublicFallback: false,
    });
  }
  if (!needsHistory && orbKey) {
    push({
      url: ORBITFLARE_DEVNET_RPC,
      headers: { "x-api-key": orbKey },
      secrets,
      isPublicFallback: false,
    });
  }
  push({ url: PUBLIC_DEVNET_RPC, headers: {}, secrets, isPublicFallback: true });
  return chain;
}

export function redactSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const s of secrets) {
    if (s) out = out.split(s).join("[redacted]");
  }
  return out;
}
