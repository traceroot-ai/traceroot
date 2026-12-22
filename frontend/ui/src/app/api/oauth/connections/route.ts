import { NextResponse } from "next/server";
import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { hasMinRole, prisma, Role } from "@traceroot/core";
import { MCP_WRITE_SCOPE, OFFLINE_ACCESS_SCOPE } from "@traceroot/core/oauth-scopes";
import { requireAuth } from "@/lib/auth-helpers";
import { describeOAuthClient } from "@/lib/oauth/client-display";

// GET /api/oauth/connections
//
// The assistants the signed-in user has connected: one row per consent, with the
// project it is limited to, who vouches for the assistant and whether it can
// make changes there. A connection whose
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
    select: { id: true, name: true, workspaceId: true },
  });
  const byId = new Map(projects.map((p) => [p.id, p]));
  const memberships = await prisma.workspaceMember.findMany({
    where: {
      userId: authResult.user.id,
      workspaceId: { in: [...new Set(projects.map((p) => p.workspaceId))] },
    },
    select: { workspaceId: true, role: true },
  });
  const roles = new Map(memberships.map((m) => [m.workspaceId, m.role]));

  // A connection can make changes when its consent grants mcp:write and the user
  // may still make changes in its project. The backend asks the same of every
  // consent the user gave the assistant for that project, so one without
  // mcp:write makes them all read-only.
  const grantKey = (c: (typeof consents)[number]) => `${c.client.clientId} ${c.referenceId ?? ""}`;
  const readOnlyGrants = new Set(
    consents.filter((c) => !c.scopes.includes(MCP_WRITE_SCOPE)).map(grantKey),
  );
  function canWrite(c: (typeof consents)[number]): boolean {
    const project = c.referenceId ? byId.get(c.referenceId) : undefined;
    const role = project ? roles.get(project.workspaceId) : undefined;
    return (
      c.scopes.includes(MCP_WRITE_SCOPE) &&
      !readOnlyGrants.has(grantKey(c)) &&
      role !== undefined &&
      hasMinRole(role, Role.MEMBER)
    );
  }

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
        projectName: c.referenceId ? (byId.get(c.referenceId)?.name ?? null) : null,
        scopes: c.scopes,
        canWrite: canWrite(c),
        createdAt: c.createdAt,
      };
    }),
  });
}

export const dynamic = "force-dynamic";

export const GET = withImpersonationPolicy(handleGET);
