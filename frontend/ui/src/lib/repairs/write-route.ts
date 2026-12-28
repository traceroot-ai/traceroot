/**
 * The gate every repair write route (prepare, start, cancel) passes first, like
 * requireLoopRoute for Loops: requireProjectAuth at the route's role (MEMBER),
 * never a demo viewer, and only while repairs are enabled for the project. Then,
 * for prepare and start, the bounded body and the start check at a base commit.
 * Impersonating staff never get this far: the support route guard refuses every
 * repair write while impersonating.
 */
import type { NextRequest, NextResponse } from "next/server";
import type { z } from "zod";
import { prisma } from "@traceroot/core";
import {
  REPAIR_START_BODY_MAX_BYTES,
  REPAIR_START_MIN_RETENTION_MS,
  repairAttemptsEnabledFor,
  repairEvidenceExpiresAt,
  type RepairAttemptInputV1,
  type RepairRepositoryRequest,
  type RepairStartCheck,
} from "@traceroot/core/repair-attempts";
import { errorResponse, type Role } from "@/lib/auth-helpers";
import { DEMO_VIEWER_FORBIDDEN, isDemoViewer } from "@/lib/demo-workspace";
import { readJsonLimited } from "@/lib/read-json-limited";
import { requireProjectAuth } from "@/lib/route-helpers";
import { checkRepairSource, checkStartWithAgent } from "@/lib/repairs/start";

type Refused = { error: Response | NextResponse };

export interface RepairWriter<P> {
  error?: never;
  params: P;
  userId: string;
  workspaceId: string;
}

export async function requireRepairWriteRoute<P extends { projectId: string }>(
  params: Promise<P>,
  minRole: Role,
): Promise<Refused | RepairWriter<P>> {
  const auth = await requireProjectAuth(params, minRole);
  if (auth.error) return { error: auth.error };
  const { workspaceId, role } = auth.membership;
  if (isDemoViewer(workspaceId, role)) return { error: errorResponse(DEMO_VIEWER_FORBIDDEN, 403) };
  if (!repairAttemptsEnabledFor(auth.params.projectId)) {
    return { error: errorResponse("Repairs are not enabled for this project", 403) };
  }
  return { params: auth.params, userId: auth.user.id, workspaceId };
}

/** A prepare or start body, or a 400 naming the first 20 issues. */
export async function readRepairStartBody<T>(
  req: NextRequest,
  schema: z.ZodType<T>,
): Promise<Refused | { error?: never; value: T }> {
  const body = await readJsonLimited(req, REPAIR_START_BODY_MAX_BYTES);
  if (!body.ok) return { error: errorResponse(body.error, body.status) };
  const parsed = schema.safeParse(body.value);
  if (parsed.success) return { value: parsed.data };
  const issues = parsed.error.issues.slice(0, 20).map((i) => `${i.path.join(".")}: ${i.message}`);
  return { error: Response.json({ error: "Invalid repair start", issues }, { status: 400 }) };
}

/**
 * The failure exists in this project, and the attempt's copy of its case, which ages
 * from the trace's start under the project's trace retention, would be kept for as
 * long as a reproduction can take. Then the agent checks the start at `baseSha`
 * (null: the branch's head).
 */
export async function forwardRepairStartCheck(
  writer: RepairWriter<{ projectId: string }>,
  start: { source: RepairAttemptInputV1["source"]; repository: RepairRepositoryRequest },
  baseSha: string | null,
): Promise<Refused | { error?: never; check: RepairStartCheck; sourceTraceStartTime: Date }> {
  const { projectId } = writer.params;
  const source = await checkRepairSource(projectId, start.source);
  if (!source.ok) return { error: errorResponse(source.error, source.status) };
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { traceTtlDays: true },
  });
  const now = new Date();
  const expiresAt = repairEvidenceExpiresAt({
    lastStateChangeAt: now,
    sourceTraceStartTime: source.traceStartTime,
    traceTtlDays: project?.traceTtlDays,
  });
  if (expiresAt.getTime() - now.getTime() < REPAIR_START_MIN_RETENTION_MS) {
    const error =
      "This trace is past the project's trace retention, or too close to its end for a repair to finish";
    return { error: Response.json({ error, reason: "trace_expired" }, { status: 410 }) };
  }
  const agent = await checkStartWithAgent({
    projectId,
    userId: writer.userId,
    workspaceId: writer.workspaceId,
    request: { repository: start.repository, baseSha, expect: null },
  });
  if (agent.kind === "check") {
    return { check: agent.check, sourceTraceStartTime: source.traceStartTime };
  }
  const answer = { status: "unavailable", reason: agent.reason, detail: agent.detail };
  return { error: Response.json(answer, { status: 503 }) };
}
