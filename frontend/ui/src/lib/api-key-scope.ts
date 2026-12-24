// Kept free of server-only imports so client and dashboard code can share it.

export const API_KEY_SCOPES = ["read", "ingest", "admin"] as const;
export const MINTABLE_API_KEY_SCOPES = ["read", "ingest"] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

/** Narrow a stored scope value, failing closed to `ingest`. */
export function parseScope(value: unknown): ApiKeyScope {
  return value === "read" || value === "admin" ? value : "ingest";
}

const SCOPE_ORDER: Record<ApiKeyScope, number> = { read: 0, ingest: 1, admin: 2 };

/** Return whether `held` covers `required` (`read < ingest < admin`). */
export function scopeCovers(held: ApiKeyScope, required: ApiKeyScope): boolean {
  return SCOPE_ORDER[held] >= SCOPE_ORDER[required];
}
