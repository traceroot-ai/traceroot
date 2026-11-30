import { createHash } from "node:crypto";
import { prisma } from "@traceroot/core";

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
 * Called before the provider handles the request, because a reuse past the
 * window deletes the row. The provider decides what happens: inside the window
 * it replays its earlier response, outside it deletes the whole refresh family,
 * and the grant check (oauth-grant-access) then refuses the access tokens
 * already issued. A token revoked without a rotation (/oauth2/revoke) gets its
 * own line. No token value or user id is logged.
 */
export async function logRefreshTokenReuse(
  refreshToken: string,
  now: Date = new Date(),
): Promise<void> {
  const row = await prisma.oauthRefreshToken.findUnique({
    where: { token: storedRefreshToken(refreshToken) },
    select: { clientId: true, revoked: true, rotatedAt: true, rotationReplayExpiresAt: true },
  });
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
