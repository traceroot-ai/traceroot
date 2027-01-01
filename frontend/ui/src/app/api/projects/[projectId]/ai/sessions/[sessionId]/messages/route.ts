import { agentRequestHeaders } from "@traceroot/core/agent-service";
import { demoAgentWriteDenied } from "@/lib/demo-agent";
import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextRequest } from "next/server";
import { prisma, ModelSource, PlanType, Role, isBillingEnabled } from "@traceroot/core";
import { requireAuth, requireProjectAccess, successResponse } from "@/lib/auth-helpers";

const AGENT_SERVICE_URL = process.env.AGENT_SERVICE_URL || "http://localhost:8100";

type RouteParams = { params: Promise<{ projectId: string; sessionId: string }> };

// GET /api/projects/[projectId]/ai/sessions/[sessionId]/messages — Load message history
async function handleGET(_request: NextRequest, { params }: RouteParams) {
  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { user } = authResult;

  const { projectId, sessionId } = await params;

  const accessResult = await requireProjectAccess(user.id, projectId);
  if (accessResult.error) return accessResult.error;

  // URL parsers normalize standalone dot segments even after percent-encoding.
  if (sessionId === "." || sessionId === "..") {
    return Response.json({ error: "Invalid session ID" }, { status: 400 });
  }

  const res = await fetch(
    `${AGENT_SERVICE_URL}/api/v1/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/messages`,
    {
      headers: agentRequestHeaders({ userId: user.id }),
    },
  );

  if (!res.ok) {
    return new Response(JSON.stringify({ error: "Failed to load messages" }), {
      status: res.status,
      headers: { "Content-Type": "application/json" },
    });
  }

  const data = await res.json();
  return successResponse(data);
}

// POST /api/projects/[projectId]/ai/sessions/[sessionId]/messages — SSE passthrough
async function handlePOST(request: NextRequest, { params }: RouteParams) {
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

  const rawBody = await request.json().catch(() => null);
  if (rawBody === null || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const body = rawBody as Record<string, unknown>;

  // Validate BYOK source: verify workspace actually has a configured provider
  if (body.source === ModelSource.BYOK) {
    const hasConfiguredByok = await prisma.modelProvider.findFirst({
      where: { workspaceId: accessResult.project.workspaceId },
    });
    if (!hasConfiguredByok) {
      return new Response(JSON.stringify({ error: "No BYOK provider configured." }), {
        status: 403,
        headers: { "Content-Type": "application/json" },
      });
    }
  }

  // Check if AI runs are blocked (free plan hard cap — paid plans are never blocked)
  const workspace = await prisma.workspace.findUnique({
    where: { id: accessResult.project.workspaceId },
    select: { aiBlocked: true, billingPlan: true },
  });
  if (isBillingEnabled() && workspace?.aiBlocked && workspace.billingPlan === PlanType.FREE) {
    return new Response(
      JSON.stringify({
        error: "AI run limit reached. Upgrade your plan to continue.",
      }),
      { status: 403, headers: { "Content-Type": "application/json" } },
    );
  }

  // Proxy to agent service, passthrough SSE stream
  const agentRes = await fetch(
    `${AGENT_SERVICE_URL}/api/v1/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/messages`,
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
        message: body.message,
        model: body.model,
        providerName: body.providerName,
        source: body.source,
        traceId: body.traceId,
        traceSessionId: body.traceSessionId,
        // The window the page is showing: the default for the agent's
        // dashboard reads. Forwarded as sent; the service validates it.
        range: body.range,
        start_time: body.start_time,
        end_time: body.end_time,
      }),
    },
  );

  if (!agentRes.ok || !agentRes.body) {
    // Surface the service's own reason when it gives one (e.g. a 409 because
    // a run is already in flight for this session); the panel shows this text.
    const upstream = (await agentRes.json().catch(() => null)) as { error?: unknown } | null;
    const error =
      typeof upstream?.error === "string" && upstream.error
        ? upstream.error
        : "Agent service error";
    return new Response(JSON.stringify({ error }), {
      status: agentRes.status,
      headers: { "Content-Type": "application/json" },
    });
  }

  // Passthrough the SSE stream
  return new Response(agentRes.body, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}
export const GET = withImpersonationPolicy(handleGET);
export const POST = withImpersonationPolicy(handlePOST);
