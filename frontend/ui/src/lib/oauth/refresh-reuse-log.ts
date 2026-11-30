import { createHash } from "node:crypto";
import type { BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { prisma } from "@traceroot/core";

type RefreshTokenRow = {
  clientId: string;
  revoked: Date | null;
  rotatedAt: Date | null;
  rotationReplayExpiresAt: Date | null;
};

/** Reads one refresh token row by its stored form; the Prisma client in production. */
export type FindRefreshToken = (storedToken: string) => Promise<RefreshTokenRow | null>;

const findInDatabase: FindRefreshToken = (token) =>
  prisma.oauthRefreshToken.findUnique({
    where: { token },
    select: { clientId: true, revoked: true, rotatedAt: true, rotationReplayExpiresAt: true },
  });

/**
 * The form the provider stores a refresh token in (its default "hashed"
 * storage): SHA-256, base64url without padding.
 */
export function storedRefreshToken(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}

/**
 * Logs an assistant presenting a refresh token that was already revoked, with
 * its client and age, so the reuse window can be checked against real clients.
 * The provider decides what happens: inside the window it replays its earlier
 * response, outside it deletes the whole refresh family, and the grant check
 * (oauth-grant-access) then refuses the access tokens already issued. A token
 * revoked without a rotation (/oauth2/revoke) gets its own line. No token value
 * or user id is logged.
 */
export async function logRefreshTokenReuse(
  refreshToken: string,
  find: FindRefreshToken = findInDatabase,
  now: Date = new Date(),
): Promise<void> {
  const row = await find(storedRefreshToken(refreshToken));
  if (!row?.revoked) return;
  if (!row.rotatedAt) {
    const revokedSeconds = Math.round((now.getTime() - row.revoked.getTime()) / 1000);
    console.warn(
      `[oauth] revoked refresh token presented: client_id=${row.clientId} age_s=${revokedSeconds}`,
    );
    return;
  }
  const ageSeconds = Math.round((now.getTime() - row.rotatedAt.getTime()) / 1000);
  const withinWindow = row.rotationReplayExpiresAt !== null && row.rotationReplayExpiresAt >= now;
  console.warn(
    `[oauth] refresh token reused: client_id=${row.clientId} age_s=${ageSeconds} ` +
      `within_reuse_window=${withinWindow}`,
  );
}

// Runs before the provider, because a reuse past the window deletes the row.
// It never changes the request, and a failed lookup is only logged.
export const oauthRefreshReuseLog = (find: FindRefreshToken = findInDatabase) =>
  ({
    id: "oauth-refresh-reuse-log",
    hooks: {
      before: [
        {
          matcher: (context) => context.path === "/oauth2/token",
          handler: createAuthMiddleware(async (ctx) => {
            const body = ctx.body as Record<string, unknown> | undefined;
            const token = body?.refresh_token;
            if (body?.grant_type !== "refresh_token" || typeof token !== "string" || !token) {
              return;
            }
            try {
              await logRefreshTokenReuse(token, find);
            } catch (error) {
              console.error("[oauth] refresh token reuse check failed:", error);
            }
          }),
        },
      ],
    },
  }) satisfies BetterAuthPlugin;
