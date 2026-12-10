import { withImpersonationPolicy } from "@/lib/support/route-guard";
import type { NextRequest } from "next/server";
import { prisma, Role } from "@traceroot/core";
import {
  confirmationMatches,
  createRepairAttempt,
  originalCaseJsonl,
  REPAIR_START_BODY_MAX_BYTES,
  repairAttemptLink,
  repairAttemptsEnabledFor,
  repairInputFromCheck,
  StartRepairAttemptRequestSchema,
  writeRepairEvidence,
} from "@traceroot/core/repair-attempts";
import { errorResponse, requireAuth, requireProjectAccess } from "@/lib/auth-helpers";
import { DEMO_VIEWER_FORBIDDEN, isDemoViewer } from "@/lib/demo-workspace";
import { readJsonLimited } from "@/lib/read-json-limited";
import { checkRepairSource, checkStartWithAgent } from "@/lib/repairs/start";

type RouteParams = { params: Promise<{ projectId: string }> };

const REPAIRS_DISABLED = "Repairs are not enabled for this project";

const CREATE_FAILURES: Record<string, [string, number]> = {
  project_not_found: ["Project not found", 404],
  forbidden: ["Forbidden", 403],
  session_not_found: ["Session not found", 404],
  signal_not_found: ["Signal not found", 404],
  idempotency_conflict: ["This idempotency key was used for a different start", 409],
};

// POST /api/projects/[projectId]/repair-attempts - Start a repair attempt.
//
// The member sends what prepare showed them and confirms it: the base commit and
// the reviewed baseline pair. The agent service checks the start again at exactly
// that commit; anything blocked, or any change to what was confirmed, refuses the
// start. Then the attempt is created (pending, pinned, with the member as the
// baseline's confirmer) and the supplied original case is retained. A worker tick
// dispatches pending attempts, so nothing here talks to a queue. Repeating a start
// with the same idempotency key returns the same attempt.
async function handlePOST(req: NextRequest, { params }: RouteParams) {
  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { projectId } = await params;
  const access = await requireProjectAccess(authResult.user.id, projectId, Role.MEMBER);
  if (access.error) return access.error;
  if (isDemoViewer(access.project.workspaceId, access.membership.role)) {
    return errorResponse(DEMO_VIEWER_FORBIDDEN, 403);
  }
  if (!repairAttemptsEnabledFor(projectId)) return errorResponse(REPAIRS_DISABLED, 403);

  const body = await readJsonLimited(req, REPAIR_START_BODY_MAX_BYTES);
  if (!body.ok) return errorResponse(body.error, body.status);
  const parsed = StartRepairAttemptRequestSchema.safeParse(body.value);
  if (!parsed.success) {
    return Response.json(
      {
        error: "Invalid repair start",
        issues: parsed.error.issues.slice(0, 20).map((i) => `${i.path.join(".")}: ${i.message}`),
      },
      { status: 400 },
    );
  }
  const { source, repository, originalCase, confirm, idempotencyKey, sessionId } = parsed.data;
  const sourceCheck = await checkRepairSource(projectId, source);
  if (!sourceCheck.ok) return errorResponse(sourceCheck.error, sourceCheck.status);

  const agent = await checkStartWithAgent({
    projectId,
    userId: authResult.user.id,
    workspaceId: access.project.workspaceId,
    request: { repository, baseSha: confirm.baseSha, expect: null },
  });
  if (agent.kind === "unavailable") {
    return Response.json(
      { status: "unavailable", reason: "agent_unsupported", detail: agent.detail },
      { status: 503 },
    );
  }
  const { check } = agent;
  if (check.status === "blocked") return Response.json(check, { status: 422 });
  if (!confirmationMatches(check, confirm)) {
    return Response.json(
      {
        error: "The reviewed baseline changed since it was confirmed; prepare and confirm again",
        reason: "confirmation_stale",
      },
      { status: 409 },
    );
  }

  const created = await createRepairAttempt(prisma, {
    projectId,
    initiatorUserId: authResult.user.id,
    request: {
      idempotencyKey,
      sessionId,
      input: repairInputFromCheck({ source, check, originalCase }),
    },
  });
  if (!created.ok) {
    if (created.reason === "invalid_request") {
      return Response.json(
        { error: "Invalid repair start", issues: created.issues },
        { status: 400 },
      );
    }
    const [message, status] = CREATE_FAILURES[created.reason];
    return errorResponse(message, status);
  }
  const link = repairAttemptLink(created.attempt);
  try {
    // Written once; a repeated start writes the same bytes again, which is a no-op.
    await writeRepairEvidence({
      projectId,
      attemptId: created.attempt.id,
      kind: "original_case",
      body: originalCaseJsonl(originalCase),
    });
  } catch (error) {
    console.error(`Repair attempt ${created.attempt.id}: original case not retained`, error);
    return Response.json(
      {
        error: "The attempt was created but its original case was not stored; start it again",
        attempt: link,
      },
      { status: 502 },
    );
  }
  return Response.json({ attempt: link, created: created.created }, { status: 202 });
}

export const POST = withImpersonationPolicy(handlePOST);
