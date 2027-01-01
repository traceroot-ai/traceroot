import { withImpersonationPolicy } from "@/lib/support/route-guard";
import type { NextRequest } from "next/server";
import { Role } from "@traceroot/core";
import {
  originalCaseSha256,
  PrepareRepairAttemptRequestSchema,
  REPAIR_START_BODY_MAX_BYTES,
  repairAttemptsEnabledFor,
} from "@traceroot/core/repair-attempts";
import { errorResponse, requireAuth, requireProjectAccess } from "@/lib/auth-helpers";
import { DEMO_VIEWER_FORBIDDEN, isDemoViewer } from "@/lib/demo-workspace";
import { readJsonLimited } from "@/lib/read-json-limited";
import { checkRepairSource, checkStartWithAgent } from "@/lib/repairs/start";

type RouteParams = { params: Promise<{ projectId: string }> };

const REPAIRS_DISABLED = "Repairs are not enabled for this project";

// POST /api/projects/[projectId]/repair-attempts/prepare - Check a repair start
// without creating anything. The agent service reads the repository at the
// branch's head and answers either every pin the attempt would hold, with the
// reviewed baseline pair the member must confirm, or the specific reason the start
// is blocked. MEMBER or above, never a demo viewer, and only while repairs are
// enabled for the project.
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
  const parsed = PrepareRepairAttemptRequestSchema.safeParse(body.value);
  if (!parsed.success) {
    return Response.json(
      {
        error: "Invalid repair start",
        issues: parsed.error.issues.slice(0, 20).map((i) => `${i.path.join(".")}: ${i.message}`),
      },
      { status: 400 },
    );
  }
  const { source, repository, originalCase } = parsed.data;
  const sourceCheck = await checkRepairSource(projectId, source);
  if (!sourceCheck.ok) return errorResponse(sourceCheck.error, sourceCheck.status);

  const agent = await checkStartWithAgent({
    projectId,
    userId: authResult.user.id,
    workspaceId: access.project.workspaceId,
    request: { repository, baseSha: null, expect: null },
  });
  if (agent.kind === "unavailable") {
    return Response.json(
      { status: "unavailable", reason: "agent_unsupported", detail: agent.detail },
      { status: 503 },
    );
  }
  const { check } = agent;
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
