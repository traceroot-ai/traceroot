import { withImpersonationPolicy } from "@/lib/support/route-guard";
import type { NextRequest } from "next/server";
import { prisma, Role } from "@traceroot/core";
import {
  confirmationMatches,
  createRepairAttempt,
  findRepairAttemptByKey,
  originalCaseJsonl,
  repairAttemptLink,
  RepairEvidenceError,
  repairInputFromCheck,
  type RepairOriginalCase,
  startRepeatsAttempt,
  StartRepairAttemptRequestSchema,
  TERMINAL_REPAIR_STATES,
  writeRepairEvidence,
} from "@traceroot/core/repair-attempts";
import { errorResponse } from "@/lib/auth-helpers";
import {
  forwardRepairStartCheck,
  readRepairStartBody,
  requireRepairWriteRoute,
} from "@/lib/repairs/write-route";

type RouteParams = { params: Promise<{ projectId: string }> };

const CREATE_FAILURES: Record<string, [string, number]> = {
  project_not_found: ["Project not found", 404],
  forbidden: ["Forbidden", 403],
  session_not_found: ["Session not found", 404],
  signal_not_found: ["Signal not found", 404],
  idempotency_conflict: ["This idempotency key was used for a different start", 409],
};

const createFailure = (reason: string) => errorResponse(...CREATE_FAILURES[reason]);

/**
 * Retain the attempt's original case and answer it, or say how it ended. The case is
 * written once; a repeated start writes the same bytes again, which is a no-op.
 */
async function answerStart(
  attempt: { id: string; projectId: string; state: string },
  originalCase: RepairOriginalCase,
  created: boolean,
): Promise<Response> {
  const link = repairAttemptLink(attempt);
  const conflict = (reason: string, what: string) =>
    Response.json(
      {
        error: `This start's attempt ${what}; start a new attempt to try again`,
        reason,
        attempt: link,
      },
      { status: 409 },
    );
  if ((TERMINAL_REPAIR_STATES as readonly string[]).includes(attempt.state)) {
    return conflict("attempt_ended", `is ${attempt.state}`);
  }
  try {
    await writeRepairEvidence({
      projectId: attempt.projectId,
      attemptId: attempt.id,
      kind: "original_case",
      body: originalCaseJsonl(originalCase),
    });
  } catch (error) {
    const status = error instanceof RepairEvidenceError ? error.status : null;
    if (status === 410) return conflict("attempt_ended", "is expired");
    if (status === 409) {
      return conflict("original_case_conflict", "already holds a different original case");
    }
    console.error(`Repair attempt ${attempt.id}: original case not retained`, error);
    return Response.json(
      {
        error: "The attempt was created but its original case was not stored; start it again",
        attempt: link,
      },
      { status: 502 },
    );
  }
  return Response.json({ attempt: link, created }, { status: 202 });
}

// POST /api/projects/[projectId]/repair-attempts - Start a repair attempt.
//
// The member sends what prepare showed them and confirms it: the base commit and
// the reviewed baseline pair. The agent service checks the start again at exactly
// that commit; anything blocked, or any change to what was confirmed, refuses the
// start. Then the attempt is created (pending, pinned, with the member as the
// baseline's confirmer, and the source trace's start that its copy ages from) and the
// supplied original case is retained. A worker tick dispatches pending attempts, so
// nothing here talks to a queue. Repeating a start with the same idempotency key is
// answered from the stored attempt, without checking anything again; once that attempt
// has ended, the answer says so and a new start is needed.
async function handlePOST(req: NextRequest, { params }: RouteParams) {
  const writer = await requireRepairWriteRoute(params, Role.MEMBER);
  if (writer.error) return writer.error;
  const { projectId } = writer.params;
  const body = await readRepairStartBody(req, StartRepairAttemptRequestSchema);
  if (body.error) return body.error;
  const { source, originalCase, confirm, idempotencyKey, sessionId } = body.value;
  const existing = await findRepairAttemptByKey(prisma, {
    projectId,
    initiatorUserId: writer.userId,
    idempotencyKey,
  });
  if (existing) {
    return startRepeatsAttempt(body.value, existing)
      ? answerStart(existing, originalCase, false)
      : createFailure("idempotency_conflict");
  }
  const started = await forwardRepairStartCheck(writer, body.value, confirm.baseSha);
  if (started.error) return started.error;
  const { check } = started;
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
    initiatorUserId: writer.userId,
    sourceTraceStartTime: started.sourceTraceStartTime,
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
    return createFailure(created.reason);
  }
  return answerStart(created.attempt, originalCase, created.created);
}

export const POST = withImpersonationPolicy(handlePOST);
