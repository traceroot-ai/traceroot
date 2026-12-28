import { withImpersonationPolicy } from "@/lib/support/route-guard";
import type { NextRequest } from "next/server";
import { prisma, Role } from "@traceroot/core";
import {
  approveRepairAttempt,
  isRepairId,
  repairAttemptLink,
  REPAIR_APPROVE_BODY_MAX_BYTES,
} from "@traceroot/core/repair-attempts";
import { errorResponse } from "@/lib/auth-helpers";
import { readJsonLimited } from "@/lib/read-json-limited";
import {
  agentUnavailableResponse,
  checkAgentOperations,
  REPAIR_APPROVE_OPERATIONS,
} from "@/lib/repairs/agent";
import { requireRepairWriteRoute } from "@/lib/repairs/write-route";

type RouteParams = { params: Promise<{ projectId: string; attemptId: string }> };

const CONFLICTS: Record<string, string> = {
  already_approved: "This repair attempt is already approved",
  not_awaiting_approval: "This repair attempt is not waiting for an approval",
  stale: "This repair attempt changed since it was read; read it again before approving",
  proof_changed: "The verified result changed since it was read; read it again before approving",
  not_ready: "This repair attempt cannot be approved",
};

// POST /api/projects/[projectId]/repair-attempts/[attemptId]/approve - Approve the
// verified result a member's page shows: { rowVersion, seal, sessionId }.
//
// The approval is stored on the attempt and binds the exact result: its seal, base
// commit, candidate manifest, pinned input and repository, with the member as its
// actor. A worker then publishes it. A stale tab (another row version), a changed
// proof (another seal), a second click or a concurrent approve each get 409 and
// write nothing; 409 and 404 mean what they mean for a chat's confirmation card
// (already decided, not found). Any member of the project (MEMBER or above) can
// approve, and only as a signed-in person: never a demo viewer, a staff member
// impersonating, a system session or another member's chat, and only while repairs
// are enabled for the project and the agent service can publish the approval (503
// otherwise, with nothing written).
async function handlePOST(req: NextRequest, { params }: RouteParams) {
  const writer = await requireRepairWriteRoute(params, Role.MEMBER);
  if (writer.error) return writer.error;
  const { projectId, attemptId } = writer.params;
  if (!isRepairId(attemptId)) return errorResponse("Invalid repair attempt ID", 400);
  const body = await readJsonLimited(req, REPAIR_APPROVE_BODY_MAX_BYTES);
  if (!body.ok) return errorResponse(body.error, body.status);
  const agent = await checkAgentOperations(writer, REPAIR_APPROVE_OPERATIONS);
  if (!agent.ok) return agentUnavailableResponse(agent);

  const result = await approveRepairAttempt(prisma, {
    projectId,
    attemptId,
    actorUserId: writer.userId,
    request: body.value,
  });
  if (result.ok) {
    const attempt = repairAttemptLink({ id: attemptId, projectId, state: "awaiting_approval" });
    return Response.json({ attempt, approval: result.approval, rowVersion: result.rowVersion });
  }
  switch (result.reason) {
    case "invalid_request":
      return Response.json(
        { error: "Invalid repair approval", issues: result.issues },
        { status: 400 },
      );
    case "not_found":
      return errorResponse("Repair attempt not found", 404);
    case "session_not_found":
      return errorResponse("Session not found", 404);
    case "forbidden":
      return errorResponse("Forbidden", 403);
    case "not_ready":
      return Response.json(
        { error: CONFLICTS.not_ready, reason: result.reason, blockers: result.blockers },
        { status: 409 },
      );
    default:
      return Response.json(
        { error: CONFLICTS[result.reason], reason: result.reason },
        { status: 409 },
      );
  }
}

export const POST = withImpersonationPolicy(handlePOST);
