import { tryGetCurrentAuthEndpointContext } from "@better-auth/core/context";
import type { DBAdapter, DBAdapterInstance } from "@better-auth/core/db/adapter";
import { APIError } from "better-auth/api";

const DB_OUTAGE_CODES = new Set([
  "P1001",
  "P1002",
  "P1008",
  "P1017",
  "P2024",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "57P01",
  "57P02",
  "57P03",
  "08000",
  "08001",
  "08003",
  "08004",
  "08006",
  "08007",
]);

export const OAUTH_DATABASE_OUTAGE_BODY = {
  error: "temporarily_unavailable",
  error_description: "Database temporarily unavailable. Please retry.",
} as const;

export function isDatabaseOutageError(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 3) return false;
  const err = error as { code?: unknown; name?: unknown; cause?: unknown };
  if (typeof err.code === "string" && DB_OUTAGE_CODES.has(err.code)) return true;
  if (
    err.name === "PrismaClientInitializationError" &&
    DB_OUTAGE_CODES.has(String((err as { errorCode?: unknown }).errorCode))
  ) {
    return true;
  }
  return isDatabaseOutageError(err.cause, depth + 1);
}

export function tokenDatabaseOutageResponse(): Response {
  return Response.json(OAUTH_DATABASE_OUTAGE_BODY, {
    status: 503,
    headers: { "Cache-Control": "no-store" },
  });
}

function throwIfTokenDatabaseOutage(error: unknown): never {
  if (
    tryGetCurrentAuthEndpointContext()?.path === "/oauth2/token" &&
    isDatabaseOutageError(error)
  ) {
    console.error("[oauth] token endpoint database outage:", error);
    throw new APIError("SERVICE_UNAVAILABLE", OAUTH_DATABASE_OUTAGE_BODY, {
      "Cache-Control": "no-store",
    });
  }
  throw error;
}

function wrapAdapter<T extends object>(adapter: T): T {
  return new Proxy(adapter, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      if (prop === "transaction") {
        return async (callback: (trx: object) => Promise<unknown>) => {
          try {
            return await (
              value as (cb: (trx: object) => Promise<unknown>) => Promise<unknown>
            ).call(target, (trx) => callback(wrapAdapter(trx)));
          } catch (error) {
            throwIfTokenDatabaseOutage(error);
          }
        };
      }
      return async (...args: unknown[]) => {
        try {
          return await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        } catch (error) {
          throwIfTokenDatabaseOutage(error);
        }
      };
    },
  });
}

/**
 * Wraps a Better Auth database adapter so database outage errors during
 * `/oauth2/token` surface as a 503 `APIError` instead of being swallowed into
 * Better Auth's generic 500 response.
 */
export function withTokenDatabaseOutageAdapter(
  adapterFactory: DBAdapterInstance,
): DBAdapterInstance {
  return (options) => wrapAdapter(adapterFactory(options)) as DBAdapter;
}
