import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@traceroot/core";
import { OFFLINE_ACCESS_SCOPE } from "@traceroot/core/oauth-scopes";
import { verifyInternalSecret } from "@/lib/auth-helpers";
import { sharedConsentScopes } from "@/lib/oauth/consent-scopes";
import { resolveUserProjectAccess } from "@/lib/user-project-access";

const grantAccessSchema = z.object({
  userId: z.string().min(1, "userId is required"),
  projectId: z.string().min(1, "projectId is required"),
  clientId: z.string().min(1, "clientId is required"),
  // The token's `iat`, in seconds.
  issuedAt: z.number().int().nonnegative({ message: "issuedAt is required" }),
});

// POST /api/internal/oauth-grant-access
//
// Called by the Python backend for every request an OAuth access token makes. The
// backend has already verified the token's signature, audience and scope offline;
// this answers what a signature cannot: is the grant still live, does the user
// still belong to the project the token names, and which scopes the consent
// still grants. Answering per request is what makes revoking a connection,
// removing someone from a project, or turning changes off take effect at once
// instead of when the token expires.
//
// A grant is live while the client is enabled, the consent is older than the
// token (Disconnect deletes it; connecting again keeps the row and its
// createdAt), and, for a consent that includes refresh tokens, the token's
// refresh family still has a row as old as the token. The provider writes a
// refresh row with the same timestamp as each access token it issues with one,
// and deletes the whole family for the user and client when a revoked refresh
// token is reused; the access tokens are JWTs it cannot revoke, so this is what
// stops them. A revoked grant is a 401, a lost membership a 403.
//
// `consentScopes` lists the scopes every consent row for the connection grants,
// including rows newer than the token. Nothing makes a consent row unique per
// user, client and project, and connecting again rewrites a row in place while
// keeping its createdAt, so the backend allows writes only when no row has
// dropped them: a newer row that turned changes off narrows an older token too.
// Only the rows older than the token decide whether it is still live. Never log
// ids.
export async function POST(request: NextRequest) {
  if (!verifyInternalSecret(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const result = grantAccessSchema.safeParse(body);
  if (!result.success) {
    return NextResponse.json({ error: result.error.issues[0].message }, { status: 400 });
  }
  const { userId, projectId, clientId, issuedAt } = result.data;
  const connection = { userId, clientId, referenceId: projectId };
  // Rows created no later than the token. `iat` is whole seconds, rounded down;
  // rows are stored to the millisecond.
  const issuedBy = new Date((issuedAt + 1) * 1000);

  const [allConsents, client, refreshFamilyRow, user] = await Promise.all([
    prisma.oauthConsent.findMany({
      where: connection,
      select: { scopes: true, createdAt: true },
    }),
    prisma.oauthClient.findUnique({ where: { clientId }, select: { disabled: true } }),
    prisma.oauthRefreshToken.findFirst({
      where: { ...connection, createdAt: { lte: issuedBy } },
      select: { id: true },
    }),
    prisma.user.findUnique({ where: { id: userId }, select: { banned: true, banExpires: true } }),
  ]);
  const consents = allConsents.filter((consent) => consent.createdAt <= issuedBy);
  const refreshFamilyGone =
    consents.some((consent) => consent.scopes.includes(OFFLINE_ACCESS_SCOPE)) && !refreshFamilyRow;
  // A ban ends the user's sessions; it ends their assistants' access too.
  const banned = user?.banned === true && (!user.banExpires || user.banExpires > new Date());
  if (consents.length === 0 || !client || client.disabled || refreshFamilyGone || !user || banned) {
    return NextResponse.json({ valid: false }, { status: 401 });
  }

  const access = await resolveUserProjectAccess(userId, projectId);
  if (!access) {
    return NextResponse.json({ hasAccess: false }, { status: 403 });
  }
  return NextResponse.json({ ...access, consentScopes: sharedConsentScopes(allConsents) });
}
