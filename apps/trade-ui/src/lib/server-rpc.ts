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
  const secrets = [orbKey, heliusKey, heliusKey ? encodeURIComponent(heliusKey) : undefined].filter(
    (v): v is string => Boolean(v),
  );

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
 * Ordered fallback chain for the proxy: OrbitFlare first for non-history
 * calls when ORBITFLARE_API_KEY is set (preserving Helius archival credits),
 * falling back to Helius and then public devnet. History calls skip
 * OrbitFlare (it rejects getSignaturesForAddress/getTransaction with -32011)
 * and go straight to Helius -> public devnet. An explicit ODDSAY_DEVNET_RPC
 * override stays first when set.
 */
export function serverRpcChain(options: { needsHistory?: boolean } = {}): ServerRpcTarget[] {
  const needsHistory = options.needsHistory === true;
  const orbKey = process.env.ORBITFLARE_API_KEY?.trim();
  const explicit = process.env.ODDSAY_DEVNET_RPC?.trim();
  const heliusKey = process.env.HELIUS_API_KEY?.trim();
  const secrets = [orbKey, heliusKey, heliusKey ? encodeURIComponent(heliusKey) : undefined].filter(
    (v): v is string => Boolean(v),
  );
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
  if (!needsHistory && orbKey) {
    push({
      url: ORBITFLARE_DEVNET_RPC,
      headers: { "x-api-key": orbKey },
      secrets,
      isPublicFallback: false,
    });
  }
  if (heliusKey) {
    const u = new URL(HELIUS_DEVNET_RPC);
    u.searchParams.set("api-key", heliusKey);
    push({
      url: u.toString(),
      headers: {},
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
