import { withImpersonationPolicy } from "@/lib/support/route-guard";
import type { NextRequest } from "next/server";
import { prisma, Role } from "@traceroot/core";
import {
  repairAttemptsEnabledFor,
  requestRepairAttemptCancel,
} from "@traceroot/core/repair-attempts";
import { errorResponse, requireAuth, requireProjectAccess } from "@/lib/auth-helpers";
import { DEMO_VIEWER_FORBIDDEN, isDemoViewer } from "@/lib/demo-workspace";

type RouteParams = { params: Promise<{ projectId: string; attemptId: string }> };

const ATTEMPT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

// POST /api/projects/[projectId]/repair-attempts/[attemptId]/cancel - Cancel an
// attempt. A pending one is blocked at once; a running one is marked, and the
// worker holding its lease stops the sandbox and blocks it (`cancelled`). Finished
// attempts have nothing to cancel (409). MEMBER or above, never a demo viewer, and
// only while repairs are enabled for the project.
async function handlePOST(_req: NextRequest, { params }: RouteParams) {
  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { projectId, attemptId } = await params;
  const access = await requireProjectAccess(authResult.user.id, projectId, Role.MEMBER);
  if (access.error) return access.error;
  if (isDemoViewer(access.project.workspaceId, access.membership.role)) {
    return errorResponse(DEMO_VIEWER_FORBIDDEN, 403);
  }
  if (!repairAttemptsEnabledFor(projectId)) {
    return errorResponse("Repairs are not enabled for this project", 403);
  }
  if (!ATTEMPT_ID.test(attemptId) || attemptId === "." || attemptId === "..") {
    return errorResponse("Invalid repair attempt ID", 400);
  }
  const result = await requestRepairAttemptCancel(prisma, {
    projectId,
    attemptId,
    userId: authResult.user.id,
  });
  if (!result.ok) {
    return result.reason === "not_found"
      ? errorResponse("Repair attempt not found", 404)
      : errorResponse("This repair attempt has nothing to cancel", 409);
  }
  return Response.json({ state: result.state }, { status: 202 });
}

export const POST = withImpersonationPolicy(handlePOST);
