import { NextResponse } from "next/server";
import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { prisma } from "@traceroot/core";
import { OFFLINE_ACCESS_SCOPE } from "@traceroot/core/oauth-scopes";
import { requireAuth } from "@/lib/auth-helpers";
import { describeOAuthClient } from "@/lib/oauth/client-display";

// GET /api/oauth/connections
//
// The assistants the signed-in user has connected: one row per consent, with the
// project it is limited to and who vouches for the assistant. A connection whose
// refresh tokens the provider deleted (a stale refresh token was reused) is left
// out: the grant check already refuses it, by the same rule, so it can no longer
// read anything and is not worth disconnecting.
async function handleGET() {
  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;

  const consents = await prisma.oauthConsent.findMany({
    where: { userId: authResult.user.id },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      referenceId: true,
      scopes: true,
      createdAt: true,
      client: {
        select: { name: true, clientId: true, clientDiscoveryId: true, redirectUris: true },
      },
    },
  });
  const refreshFamilies = await prisma.oauthRefreshToken.findMany({
    where: { userId: authResult.user.id },
    select: { clientId: true, referenceId: true },
    distinct: ["clientId", "referenceId"],
  });
  const live = new Set(refreshFamilies.map((r) => `${r.clientId} ${r.referenceId ?? ""}`));
  const connected = consents.filter(
    (c) =>
      !c.scopes.includes(OFFLINE_ACCESS_SCOPE) ||
      live.has(`${c.client.clientId} ${c.referenceId ?? ""}`),
  );
  const projectIds = [...new Set(connected.map((c) => c.referenceId).filter(Boolean))] as string[];
  const projects = await prisma.project.findMany({
    where: { id: { in: projectIds }, deleteTime: null },
    select: { id: true, name: true },
  });
  const names = new Map(projects.map((p) => [p.id, p.name]));

  return NextResponse.json({
    connections: connected.map((c) => {
      // The name to show and the host that vouches for it (null for a client
      // that registered itself), as the consent screen showed them.
      const { name, verifiedHost } = describeOAuthClient(c.client);
      return {
        id: c.id,
        clientName: name,
        verifiedHost,
        projectId: c.referenceId,
        projectName: c.referenceId ? (names.get(c.referenceId) ?? null) : null,
        scopes: c.scopes,
        createdAt: c.createdAt,
      };
    }),
  });
}

export const dynamic = "force-dynamic";

export const GET = withImpersonationPolicy(handleGET);
