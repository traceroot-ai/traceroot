// The key scope vocabulary, kept free of server-only imports so dashboard
// routes and client code can share it without loading the public auth path.

/**
 * What a key is allowed to do.
 *
 * Deliberately three ordered levels, not a permission matrix: each includes the
 * one below it (`read < ingest < admin`). `read` is a key that can read project
 * data but not write it — for exports, BI tools, scripts and CI that only need
 * to look. `ingest` is the credential an instrumented
 * application carries — it must be able to send telemetry and read, and nothing
 * else, because it ships to wherever that application runs. `admin` is
 * everything the project allows. Anything finer is speculation until a real
 * caller needs it.
 */
export type ApiKeyScope = "read" | "ingest" | "admin";

/**
 * Narrows an arbitrary stored value. An exact `"read"` or `"admin"` is itself;
 * anything else (another casing, an unknown value, null) fails closed to
 * `ingest`, which is what every key could do before scopes were narrowed.
 *
 * `read` must be recognised here (and enforced by `resolveApiKeyProject`), and by `parse_scope` in the
 * Python service, *before* any key can be minted with it: a build that does not
 * know `read` narrows it to `ingest` like any other unknown value, and `ingest`
 * can write. `internal/validate-api-key` refuses a `read` key to a caller that
 * does not declare it understands the scope, for the same reason.
 */
export function parseScope(value: unknown): ApiKeyScope {
  return value === "read" || value === "admin" ? value : "ingest";
}

export const SCOPE_ORDER: Record<ApiKeyScope, number> = { read: 0, ingest: 1, admin: 2 };

/** Whether a key of scope `held` may do what `required` allows. Compares by order. */
export function scopeCovers(held: ApiKeyScope, required: ApiKeyScope): boolean {
  return SCOPE_ORDER[held] >= SCOPE_ORDER[required];
}
