import { withImpersonationPolicy } from "@/lib/support/route-guard";
import type { NextRequest } from "next/server";
import { prisma, Role } from "@traceroot/core";
import { isRepairId, requestRepairAttemptCancel } from "@traceroot/core/repair-attempts";
import { errorResponse } from "@/lib/auth-helpers";
import { requireRepairWriteRoute } from "@/lib/repairs/write-route";

type RouteParams = { params: Promise<{ projectId: string; attemptId: string }> };

// POST /api/projects/[projectId]/repair-attempts/[attemptId]/cancel - Cancel an
// attempt. A pending one is blocked at once; a running one is marked, and the
// worker holding its lease stops the sandbox and blocks it (`cancelled`), however
// late in the run the cancel lands. If no worker holds the lease any more, it ends
// `interrupted` instead. Finished attempts have nothing to cancel (409). Any member of
// the project (MEMBER or above) can cancel it, not only the one who started it; never
// a demo viewer, and only while repairs are enabled for the project.
async function handlePOST(_req: NextRequest, { params }: RouteParams) {
  const writer = await requireRepairWriteRoute(params, Role.MEMBER);
  if (writer.error) return writer.error;
  const { projectId, attemptId } = writer.params;
  if (!isRepairId(attemptId)) return errorResponse("Invalid repair attempt ID", 400);
  const result = await requestRepairAttemptCancel(prisma, {
    projectId,
    attemptId,
    userId: writer.userId,
  });
  if (!result.ok) {
    return result.reason === "not_found"
      ? errorResponse("Repair attempt not found", 404)
      : errorResponse("This repair attempt has nothing to cancel", 409);
  }
  return Response.json({ state: result.state }, { status: 202 });
}

export const POST = withImpersonationPolicy(handlePOST);
