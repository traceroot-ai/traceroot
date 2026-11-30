import { createHash } from "node:crypto";
import type { BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { prisma } from "@traceroot/core";

type RefreshTokenRow = {
  clientId: string;
  userId: string;
  expiresAt: Date;
  revoked: Date | null;
  rotatedAt: Date | null;
  rotationReplayExpiresAt: Date | null;
};

/** The database reads and writes the guard needs; the Prisma client in production. */
export type RefreshReuseStore = {
  /** Reads one refresh token row by its stored form. */
  lookup: (storedToken: string) => Promise<RefreshTokenRow | null>;
  /** Removes every consent the user gave the client, in all projects. */
  revokeConnection: (userId: string, clientId: string) => Promise<void>;
};

const prismaStore: RefreshReuseStore = {
  lookup: (token) =>
    prisma.oauthRefreshToken.findUnique({
      where: { token },
      select: {
        clientId: true,
        userId: true,
        expiresAt: true,
        revoked: true,
        rotatedAt: true,
        rotationReplayExpiresAt: true,
      },
    }),
  revokeConnection: async (userId, clientId) => {
    await prisma.oauthConsent.deleteMany({ where: { userId, clientId } });
  },
};

/**
 * The form the provider stores a refresh token in (its default "hashed"
 * storage): SHA-256, base64url without padding. Only this form is ever read.
 */
export function storedRefreshToken(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}

/**
 * Handles an assistant presenting a refresh token that was already revoked.
 *
 * Inside the reuse window the provider replays its earlier response, so this
 * only logs the client and the age. Outside it the provider treats the token as
 * stolen and deletes every refresh token the assistant holds for that user, but
 * the access tokens it already issued are signed JWTs that nothing stores: they
 * stay valid until they expire, because the backend checks the consent on every
 * request and the provider leaves it in place. So this also removes the user's
 * consents for that client, as Disconnect does, and those access tokens stop
 * working on their next call. Reuse after the window is more often a client
 * that lost a response or refreshes from two places at once than a theft; the
 * logged ages tell which. A token revoked without a rotation (/oauth2/revoke)
 * gets its own log line. No token value or user id is logged.
 */
export async function checkRefreshTokenReuse(
  refreshToken: string,
  store: RefreshReuseStore = prismaStore,
  now: Date = new Date(),
  clientId?: string,
): Promise<void> {
  const row = await store.lookup(storedRefreshToken(refreshToken));
  if (!row?.revoked) return;
  // The provider refuses a token presented by another client, or past its
  // expiry, without revoking anything; so does this.
  if ((clientId !== undefined && clientId !== row.clientId) || row.expiresAt < now) return;
  const withinWindow = row.rotationReplayExpiresAt !== null && row.rotationReplayExpiresAt >= now;
  if (!row.rotatedAt) {
    // Revoked without a rotation (/oauth2/revoke, e.g. when the user unlinks):
    // not a reuse, so it gets its own line, aged from the revocation.
    const revokedSeconds = Math.round((now.getTime() - row.revoked.getTime()) / 1000);
    console.warn(
      `[oauth] revoked refresh token presented: client_id=${row.clientId} age_s=${revokedSeconds}`,
    );
  } else {
    const ageSeconds = Math.round((now.getTime() - row.rotatedAt.getTime()) / 1000);
    console.warn(
      `[oauth] refresh token reused: client_id=${row.clientId} age_s=${ageSeconds} ` +
        `within_reuse_window=${withinWindow}`,
    );
  }
  // The provider revokes the refresh tokens whenever it does not replay.
  if (withinWindow) return;
  await store.revokeConnection(row.userId, row.clientId);
  console.warn(`[oauth] connection revoked after refresh token reuse: client_id=${row.clientId}`);
}

// Watches refresh requests for revoked tokens, before the provider handles them
// (afterwards a reuse past the window has deleted the row). It never changes
// the request; a failed lookup or revocation is logged and the provider still
// revokes the refresh tokens.
export const oauthRefreshReuseGuard = (store: RefreshReuseStore = prismaStore) =>
  ({
    id: "oauth-refresh-reuse-guard",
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
              const clientId = typeof body.client_id === "string" ? body.client_id : undefined;
              await checkRefreshTokenReuse(token, store, new Date(), clientId);
            } catch (error) {
              console.error("[oauth] refresh token reuse check failed:", error);
            }
          }),
        },
      ],
    },
  }) satisfies BetterAuthPlugin;
