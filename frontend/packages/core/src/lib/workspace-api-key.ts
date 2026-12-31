import { prisma } from "./prisma.ts";
import { decryptKey } from "./encryption.ts";

/** Cache: `${workspaceId}:${provider}` → { key, expiresAt } */
const keyCache = new Map<string, { key: string; expiresAt: number }>();
const CACHE_TTL_MS = 60_000;
// Bumped on every invalidation so a lookup already in flight does not cache the
// key it read before the change. Global rather than per key: the only cost of
// the extra skip is one more DB read.
let generation = 0;
// Sweep expired entries when the cache grows past this size — bounds memory
// without paying a sweep cost on every lookup.
const CACHE_SWEEP_AT = 256;

function evictExpired(now: number): void {
  for (const [k, v] of keyCache) {
    if (v.expiresAt <= now) keyCache.delete(k);
  }
}

/** Evict cached BYOK API key(s) for a workspace (all providers if omitted). */
export function invalidateWorkspaceApiKeyCache(workspaceId: string, provider?: string): void {
  generation++;
  if (provider !== undefined) {
    keyCache.delete(`${workspaceId}:${provider}`);
    return;
  }
  const prefix = `${workspaceId}:`;
  for (const key of keyCache.keys()) {
    if (key.startsWith(prefix)) keyCache.delete(key);
  }
}

/**
 * Resolve an API key for a workspace + provider.
 * Checks BYOK (modelProvider table) first, then falls back to env var.
 * Throws if neither source produces a key — silently returning "" would let
 * SDK constructors accept an empty string and fail later with a misleading
 * authentication error far from the configuration mistake.
 *
 * @param workspaceId - workspace to look up BYOK for
 * @param provider    - "anthropic" | "openai" (matches modelProvider.provider in DB)
 * @param envVar      - env var name to fall back to (e.g. "ANTHROPIC_API_KEY")
 */
export async function resolveWorkspaceApiKey(
  workspaceId: string,
  provider: string,
  envVar: string,
): Promise<string> {
  const now = Date.now();
  const cacheKey = `${workspaceId}:${provider}`;
  const cached = keyCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.key;
  }

  if (keyCache.size >= CACHE_SWEEP_AT) evictExpired(now);

  if (workspaceId) {
    const startGeneration = generation;
    try {
      const row = await prisma.modelProvider.findFirst({
        where: { workspaceId, provider, enabled: true },
        select: { keyCipher: true },
      });
      if (row?.keyCipher) {
        const key = decryptKey(row.keyCipher);
        if (key.trim()) {
          if (startGeneration === generation) {
            keyCache.set(cacheKey, { key, expiresAt: now + CACHE_TTL_MS });
          }
          return key;
        }
      }
    } catch (err) {
      console.warn(`[resolveWorkspaceApiKey] DB lookup failed for ${provider}:`, err);
    }
  }

  const envKey = process.env[envVar];
  if (!envKey) {
    throw new Error(
      `No API key configured for provider "${provider}". Set ${envVar} or configure a BYOK key in workspace settings.`,
    );
  }
  return envKey;
}
