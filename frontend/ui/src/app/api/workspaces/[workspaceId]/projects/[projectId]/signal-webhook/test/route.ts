import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextRequest } from "next/server";
import {
  requireAuth,
  requireWorkspaceMembership,
  errorResponse,
  successResponse,
} from "@/lib/auth-helpers";
import { Role } from "@traceroot/core";
import { testSignalWebhook } from "@/lib/write-services/signal-webhook";

type RouteParams = { params: Promise<{ workspaceId: string; projectId: string }> };

// POST .../signal-webhook/test - send one test event to the saved URL (ADMIN).
// The body is ignored: the target is always the saved URL, so this cannot be
// pointed at another host. The answer is the HTTP status or a classified reason.
async function handlePOST(_request: NextRequest, { params }: RouteParams) {
  const { workspaceId, projectId } = await params;
  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { user } = authResult;
  const membership = await requireWorkspaceMembership(user.id, workspaceId, Role.ADMIN);
  if (membership.error) return membership.error;

  const result = await testSignalWebhook({ actorUserId: user.id, workspaceId, projectId });
  if (!result.ok) return errorResponse(result.error, result.status);
  return successResponse(result.data);
}

export const POST = withImpersonationPolicy(handlePOST);
