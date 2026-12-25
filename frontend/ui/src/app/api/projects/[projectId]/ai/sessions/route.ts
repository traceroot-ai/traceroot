import { agentRequestHeaders } from "@traceroot/core/agent-service";
import { Role } from "@traceroot/core";
import { demoAgentWriteDenied } from "@/lib/demo-agent";
import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextRequest } from "next/server";
import { requireAuth, requireProjectAccess, successResponse } from "@/lib/auth-helpers";

const AGENT_SERVICE_URL = process.env.AGENT_SERVICE_URL || "http://localhost:8100";

type RouteParams = { params: Promise<{ projectId: string }> };

// GET /api/projects/[projectId]/ai/sessions — List sessions
async function handleGET(_request: NextRequest, { params }: RouteParams) {
  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { user } = authResult;

  const { projectId } = await params;

  const accessResult = await requireProjectAccess(user.id, projectId);
  if (accessResult.error) return accessResult.error;

  const res = await fetch(
    `${AGENT_SERVICE_URL}/api/v1/projects/${encodeURIComponent(projectId)}/sessions`,
    {
      headers: agentRequestHeaders({
        userId: user.id,
        workspaceId: accessResult.project.workspaceId,
      }),
    },
  );

  if (!res.ok) {
    return new Response(JSON.stringify({ error: `Agent service error: ${res.status}` }), {
      status: res.status,
      headers: { "Content-Type": "application/json" },
    });
  }

  const data = await res.json();
  return successResponse(data);
}

// POST /api/projects/[projectId]/ai/sessions — Create session
async function handlePOST(request: NextRequest, { params }: RouteParams) {
  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { user } = authResult;

  const { projectId } = await params;

  const accessResult = await requireProjectAccess(user.id, projectId, Role.MEMBER);
  if (accessResult.error) return accessResult.error;
  const denied = demoAgentWriteDenied(
    accessResult.project.workspaceId,
    accessResult.membership.role,
  );
  if (denied) return denied;

  const rawBody = await request.json().catch(() => null);
  if (rawBody === null || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const body = rawBody as Record<string, unknown>;

  const res = await fetch(
    `${AGENT_SERVICE_URL}/api/v1/projects/${encodeURIComponent(projectId)}/sessions`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...agentRequestHeaders({
          userId: user.id,
          workspaceId: accessResult.project.workspaceId,
        }),
      },
      body: JSON.stringify({
        title: body.title,
        traceId: body.traceId,
        traceSessionId: body.traceSessionId,
      }),
    },
  );

  if (!res.ok) {
    return new Response(JSON.stringify({ error: `Agent service error: ${res.status}` }), {
      status: res.status,
      headers: { "Content-Type": "application/json" },
    });
  }

  const data = await res.json();
  return successResponse(data, 201);
}
export const GET = withImpersonationPolicy(handleGET);
export const POST = withImpersonationPolicy(handlePOST);
