import { withImpersonationPolicy } from "@/lib/support/route-guard";
import type { NextRequest } from "next/server";
import { prisma } from "@traceroot/core";
import { getRepairAttempt } from "@traceroot/core/repair-attempts";
import {
  errorResponse,
  requireAuth,
  requireProjectAccess,
  successResponse,
} from "@/lib/auth-helpers";
import { DEMO_VIEWER_FORBIDDEN, isDemoViewer } from "@/lib/demo-workspace";

type RouteParams = { params: Promise<{ projectId: string; attemptId: string }> };

const ATTEMPT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

// GET /api/projects/[projectId]/repair-attempts/[attemptId] - One repair attempt
// with its evidence receipts (digests, sizes and exit codes, never the evidence or
// where it is stored) and whether it can be approved. Any member of the project can
// read it; demo viewers cannot, since it names the connected repository. Reading
// never depends on the repair rollout switch, so turning repairs off keeps every
// attempt readable.
async function handleGET(_req: NextRequest, { params }: RouteParams) {
  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { projectId, attemptId } = await params;

  const access = await requireProjectAccess(authResult.user.id, projectId);
  if (access.error) return access.error;
  if (isDemoViewer(access.project.workspaceId, access.membership.role)) {
    return errorResponse(DEMO_VIEWER_FORBIDDEN, 403);
  }
  if (!ATTEMPT_ID.test(attemptId) || attemptId === "." || attemptId === "..") {
    return errorResponse("Invalid repair attempt ID", 400);
  }

  // Scoped to this project and filtered on its deleteTime: another project's
  // attempt, or a soft-deleted project's, reads as missing.
  const attempt = await getRepairAttempt(prisma, { projectId, attemptId });
  if (!attempt) return errorResponse("Repair attempt not found", 404);
  return successResponse({ attempt });
}

export const GET = withImpersonationPolicy(handleGET);
