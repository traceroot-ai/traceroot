import { withImpersonationPolicy } from "@/lib/support/route-guard";
import type { NextRequest } from "next/server";
import { prisma, Role } from "@traceroot/core";
import {
  confirmationMatches,
  createRepairAttempt,
  originalCaseJsonl,
  repairAttemptLink,
  RepairEvidenceError,
  repairInputFromCheck,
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

// POST /api/projects/[projectId]/repair-attempts - Start a repair attempt.
//
// The member sends what prepare showed them and confirms it: the base commit and
// the reviewed baseline pair. The agent service checks the start again at exactly
// that commit; anything blocked, or any change to what was confirmed, refuses the
// start. Then the attempt is created (pending, pinned, with the member as the
// baseline's confirmer, and the source trace's start so its copy never outlives the
// trace) and the supplied original case is retained. A worker tick dispatches
// pending attempts, so nothing here talks to a queue. Repeating a start with the
// same idempotency key returns the same attempt; once that attempt has ended, the
// answer says so and a new start is needed.
async function handlePOST(req: NextRequest, { params }: RouteParams) {
  const writer = await requireRepairWriteRoute(params, Role.MEMBER);
  if (writer.error) return writer.error;
  const { projectId } = writer.params;
  const body = await readRepairStartBody(req, StartRepairAttemptRequestSchema);
  if (body.error) return body.error;
  const { source, originalCase, confirm, idempotencyKey, sessionId } = body.value;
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
    const [message, status] = CREATE_FAILURES[created.reason];
    return errorResponse(message, status);
  }
  const link = repairAttemptLink(created.attempt);
  const ended = (state: string) =>
    Response.json(
      {
        error: `This start's attempt is ${state}; start a new attempt to try again`,
        reason: "attempt_ended",
        attempt: link,
      },
      { status: 409 },
    );
  if (
    !created.created &&
    (TERMINAL_REPAIR_STATES as readonly string[]).includes(created.attempt.state)
  ) {
    return ended(created.attempt.state);
  }
  try {
    // Written once; a repeated start writes the same bytes again, which is a no-op.
    await writeRepairEvidence({
      projectId,
      attemptId: created.attempt.id,
      kind: "original_case",
      body: originalCaseJsonl(originalCase),
    });
  } catch (error) {
    // The attempt expired before its case was stored: no later write can succeed.
    if (error instanceof RepairEvidenceError && (error.status === 409 || error.status === 410)) {
      return ended("expired");
    }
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
