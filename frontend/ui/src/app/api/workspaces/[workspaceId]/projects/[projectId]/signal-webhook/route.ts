import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextRequest } from "next/server";
import {
  requireAuth,
  requireWorkspaceMembership,
  errorResponse,
  successResponse,
} from "@/lib/auth-helpers";
import { Role } from "@traceroot/core";
import {
  clearSignalWebhook,
  getSignalWebhook,
  saveSignalWebhook,
} from "@/lib/write-services/signal-webhook";

type RouteParams = { params: Promise<{ workspaceId: string; projectId: string }> };

// The signal webhook settings: one signed endpoint for the project's signal
// digest. ADMIN only for every method, since the URL is an administrative
// setting. Thin adapters over the write service, which owns the tenancy gate,
// the URL checks, the secret and the audit row. No response carries the secret
// except the single PUT that creates it.

// GET /api/workspaces/[workspaceId]/projects/[projectId]/signal-webhook
async function handleGET(_request: NextRequest, { params }: RouteParams) {
  const { workspaceId, projectId } = await params;
  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { user } = authResult;
  const membership = await requireWorkspaceMembership(user.id, workspaceId, Role.ADMIN);
  if (membership.error) return membership.error;
  const target = { actorUserId: user.id, workspaceId, projectId };
  const result = await getSignalWebhook(target);
  if (!result.ok) return errorResponse(result.error, result.status);
  return successResponse(result.data);
}

// PUT .../signal-webhook  { enabled?: boolean, url?: string }
async function handlePUT(request: NextRequest, { params }: RouteParams) {
  const { workspaceId, projectId } = await params;
  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { user } = authResult;
  const membership = await requireWorkspaceMembership(user.id, workspaceId, Role.ADMIN);
  if (membership.error) return membership.error;
  const target = { actorUserId: user.id, workspaceId, projectId };
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse("Invalid JSON", 400);
  }
  const fields = (
    body !== null && typeof body === "object" && !Array.isArray(body) ? body : {}
  ) as Record<string, unknown>;
  if (fields.enabled !== undefined && typeof fields.enabled !== "boolean") {
    return errorResponse("enabled must be true or false", 400);
  }
  if (fields.url !== undefined && typeof fields.url !== "string") {
    return errorResponse("url must be a string", 400);
  }
  const result = await saveSignalWebhook({
    ...target,
    enabled: fields.enabled as boolean | undefined,
    url: fields.url as string | undefined,
    provenance: { transport: "ui" },
  });
  if (!result.ok) return errorResponse(result.error, result.status);
  // `secret` is present only on the save that created it.
  return successResponse({
    ...result.data.config,
    ...(result.data.secret && { secret: result.data.secret }),
  });
}

// DELETE .../signal-webhook - remove the URL, the secret and the switch
async function handleDELETE(_request: NextRequest, { params }: RouteParams) {
  const { workspaceId, projectId } = await params;
  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { user } = authResult;
  const membership = await requireWorkspaceMembership(user.id, workspaceId, Role.ADMIN);
  if (membership.error) return membership.error;
  const target = { actorUserId: user.id, workspaceId, projectId };
  const result = await clearSignalWebhook({ ...target, provenance: { transport: "ui" } });
  if (!result.ok) return errorResponse(result.error, result.status);
  return successResponse(result.data);
}

export const GET = withImpersonationPolicy(handleGET);
export const PUT = withImpersonationPolicy(handlePUT);
export const DELETE = withImpersonationPolicy(handleDELETE);
