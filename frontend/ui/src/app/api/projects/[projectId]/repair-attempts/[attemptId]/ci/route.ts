import { withImpersonationPolicy } from "@/lib/support/route-guard";
import type { NextRequest } from "next/server";
import { prisma } from "@traceroot/core";
import { getRepairAttempt, isRepairId } from "@traceroot/core/repair-attempts";
import { errorResponse, successResponse } from "@/lib/auth-helpers";
import { DEMO_VIEWER_FORBIDDEN, isDemoViewer } from "@/lib/demo-workspace";
import { readCiStatusFromAgent } from "@/lib/repairs/ci-status";
import { requireProjectAuth } from "@/lib/route-helpers";

type RouteParams = { params: Promise<{ projectId: string; attemptId: string }> };

// GET /api/projects/[projectId]/repair-attempts/[attemptId]/ci - The required CI
// check of a published repair's pull request, as the agent service reads it from
// GitHub: passed, pending, failed, blocked, missing, stale, base_moved or
// unavailable, whether a ruleset requires it, and whether it may show as green
// (only a passed, required check on the pull request's current head is). Any
// member of the project can read it; demo viewers cannot. Reading never depends on
// the repair rollout switch. An attempt without a recorded pull request answers 409.
async function handleGET(_req: NextRequest, { params }: RouteParams) {
  const auth = await requireProjectAuth(params);
  if (auth.error) return auth.error;
  const { projectId, attemptId } = auth.params;
  if (isDemoViewer(auth.membership.workspaceId, auth.membership.role)) {
    return errorResponse(DEMO_VIEWER_FORBIDDEN, 403);
  }
  if (!isRepairId(attemptId)) return errorResponse("Invalid repair attempt ID", 400);

  const attempt = await getRepairAttempt(prisma, { projectId, attemptId });
  if (!attempt) return errorResponse("Repair attempt not found", 404);
  const { publication, input } = attempt;
  if (!publication?.pullRequest || !publication.commitSha || !input) {
    return Response.json(
      { error: "This repair attempt has no pull request yet", reason: "not_published" },
      { status: 409 },
    );
  }
  const status = await readCiStatusFromAgent({
    projectId,
    attemptId,
    userId: auth.user.id,
    workspaceId: auth.membership.workspaceId,
    input,
    commitSha: publication.commitSha,
    pullRequest: { number: publication.pullRequest.number, url: publication.pullRequest.url },
  });
  return successResponse({ status });
}

export const GET = withImpersonationPolicy(handleGET);
