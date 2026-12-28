import { withImpersonationPolicy } from "@/lib/support/route-guard";
import type { NextRequest } from "next/server";
import { hasMinRole, Role } from "@traceroot/core";
import { repairAttemptsEnabledFor } from "@traceroot/core/repair-attempts";
import { successResponse } from "@/lib/auth-helpers";
import { isDemoViewer } from "@/lib/demo-workspace";
import {
  checkAgentOperations,
  REPAIR_APPROVE_OPERATIONS,
  REPAIR_START_OPERATIONS,
} from "@/lib/repairs/agent";
import { requireProjectAuth } from "@/lib/route-helpers";
import { supportRequest } from "@/lib/support/request-context";

type RouteParams = { params: Promise<{ projectId: string }> };

/** Why a member's repair actions are hidden, or null when every one is offered. */
type Unavailable =
  | "repairs_disabled"
  | "read_only"
  | "agent_unsupported"
  | "agent_unavailable"
  | null;

// GET /api/projects/[projectId]/repair-attempts/availability - Which repair actions
// the page may offer this member: start, approve and cancel. Each needs repairs
// enabled for the project and a member who can write (MEMBER or above, not a demo
// viewer, not a staff member impersonating); start also needs an agent service
// that supports every stage, and approve one that can publish. Any member can ask,
// and the answer only hides or shows actions: each write route checks the same
// things again and refuses what it does not allow.
async function handleGET(_req: NextRequest, { params }: RouteParams) {
  const auth = await requireProjectAuth(params);
  if (auth.error) return auth.error;
  const { workspaceId, role } = auth.membership;
  const impersonating = !!supportRequest.getStore()?.impersonation;
  const write = hasMinRole(role, Role.MEMBER) && !isDemoViewer(workspaceId, role) && !impersonating;
  const enabled = repairAttemptsEnabledFor(auth.params.projectId);

  const answer = (actions: { start: boolean; approve: boolean }, reason: Unavailable) =>
    successResponse({
      enabled,
      write,
      actions: { ...actions, cancel: enabled && write },
      reason,
    });
  if (!enabled) return answer({ start: false, approve: false }, "repairs_disabled");
  if (!write) return answer({ start: false, approve: false }, "read_only");

  const identity = { userId: auth.user.id, workspaceId };
  const start = await checkAgentOperations(identity, REPAIR_START_OPERATIONS);
  const approve = start.ok
    ? start
    : await checkAgentOperations(identity, REPAIR_APPROVE_OPERATIONS);
  const reason = start.ok ? null : start.reason;
  return answer({ start: start.ok, approve: approve.ok }, reason);
}

export const GET = withImpersonationPolicy(handleGET);
