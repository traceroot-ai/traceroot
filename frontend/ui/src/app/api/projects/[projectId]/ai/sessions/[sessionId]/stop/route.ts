import { agentRequestHeaders } from "@traceroot/core/agent-service";
import { Role } from "@traceroot/core";
import { demoAgentWriteDenied } from "@/lib/demo-agent";
import type { NextRequest } from "next/server";
import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { requireAuth, requireProjectAccess } from "@/lib/auth-helpers";

const AGENT_SERVICE_URL = process.env.AGENT_SERVICE_URL || "http://localhost:8100";

type RouteParams = { params: Promise<{ projectId: string; sessionId: string }> };

// POST /api/projects/[projectId]/ai/sessions/[sessionId]/stop — end the reply
// the caller has in progress, on the agent service and not just in the browser.
async function handlePOST(_request: NextRequest, { params }: RouteParams) {
  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { user } = authResult;

  const { projectId, sessionId } = await params;

  const accessResult = await requireProjectAccess(user.id, projectId, Role.MEMBER);
  if (accessResult.error) return accessResult.error;
  const denied = demoAgentWriteDenied(
    accessResult.project.workspaceId,
    accessResult.membership.role,
  );
  if (denied) return denied;

  // URL parsers normalize standalone dot segments even after percent-encoding.
  if (sessionId === "." || sessionId === "..") {
    return Response.json({ error: "Invalid session ID" }, { status: 400 });
  }

  const res = await fetch(
    `${AGENT_SERVICE_URL}/api/v1/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/stop`,
    { method: "POST", headers: agentRequestHeaders({ userId: user.id }) },
  );

  return new Response(await res.text(), {
    status: res.status,
    headers: { "Content-Type": "application/json" },
  });
}

export const POST = withImpersonationPolicy(handlePOST);
