import { withImpersonationPolicy } from "@/lib/support/route-guard";
import type { NextRequest } from "next/server";
import { Role } from "@traceroot/core";
import {
  originalCaseSha256,
  PrepareRepairAttemptRequestSchema,
} from "@traceroot/core/repair-attempts";
import {
  forwardRepairStartCheck,
  readRepairStartBody,
  requireRepairWriteRoute,
} from "@/lib/repairs/write-route";

type RouteParams = { params: Promise<{ projectId: string }> };

// POST /api/projects/[projectId]/repair-attempts/prepare - Check a repair start
// without creating anything. The agent service reads the repository at the
// branch's head and answers either every pin the attempt would hold, with the
// reviewed baseline pair the member must confirm, or the specific reason the start
// is blocked. MEMBER or above, never a demo viewer, and only while repairs are
// enabled for the project.
async function handlePOST(req: NextRequest, { params }: RouteParams) {
  const writer = await requireRepairWriteRoute(params, Role.MEMBER);
  if (writer.error) return writer.error;
  const body = await readRepairStartBody(req, PrepareRepairAttemptRequestSchema);
  if (body.error) return body.error;
  const { originalCase } = body.value;
  const started = await forwardRepairStartCheck(writer, body.value, null);
  if (started.error) return started.error;
  const { check } = started;
  if (check.status === "blocked") return Response.json(check);
  return Response.json({
    status: "ready",
    repository: check.repository,
    recipe: check.recipe,
    reviewedBaseline: check.reviewedBaseline,
    originalCase: { caseId: originalCase.id, casesSha256: originalCaseSha256(originalCase) },
    // What the member confirms; start re-checks at this commit and refuses any change.
    confirm: {
      baseSha: check.repository.baseSha,
      baselineRunSha256: check.reviewedBaseline.runSha256,
      baselineCasesSha256: check.reviewedBaseline.casesSha256,
      lastChangedCommit: check.reviewedBaseline.lastChangedCommit,
    },
  });
}

export const POST = withImpersonationPolicy(handlePOST);
