import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@traceroot/core";
import { getLoopRun, listLoopRuns, runToPublic } from "@traceroot/core/loops";
import { LOOP_RUN_STATUSES } from "@traceroot/core/loops/pure";
import { verifyInternalSecret } from "@/lib/auth-helpers";
import { LOOPS_DISABLED, isLoopsEnabled } from "@/lib/loops-enabled";
import { MAX_PAGE } from "@/lib/route-helpers";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

const projectLoopRunsSchema = z.object({
  projectId: z.string("projectId is required").min(1, "projectId is required"),
  loopId: z.string("loopId is required").min(1, "loopId is required"),
  runId: z.string("runId must be a string").min(1, "runId must be a string").optional(),
  limit: z.number().int().optional(),
  page: z.number().int().optional(),
  status: z
    .enum(LOOP_RUN_STATUSES, `status must be one of: ${LOOP_RUN_STATUSES.join(", ")}`)
    .optional(),
  signalId: z.string().optional(),
});

// POST /api/internal/project-loop-runs — list a Loop's runs, or fetch one by runId.
export async function POST(request: NextRequest) {
  if (!verifyInternalSecret(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!isLoopsEnabled()) {
    return NextResponse.json({ error: LOOPS_DISABLED }, { status: 404 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const result = projectLoopRunsSchema.safeParse(body);
  if (!result.success) {
    return NextResponse.json({ error: result.error.issues[0].message }, { status: 400 });
  }

  const { projectId, loopId, runId, status } = result.data;

  const loop = await prisma.loop.findFirst({
    where: { id: loopId, projectId },
    select: { id: true, detectorId: true },
  });
  if (!loop) {
    return NextResponse.json({ error: "Loop not found" }, { status: 404 });
  }

  if (runId !== undefined) {
    const run = await getLoopRun(prisma, loop.id, runId);
    if (!run) {
      return NextResponse.json({ error: "Run not found" }, { status: 404 });
    }
    return NextResponse.json({ run: runToPublic(run) });
  }

  const limit = Math.min(Math.max(result.data.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
  const page = Math.min(Math.max(result.data.page ?? 0, 0), MAX_PAGE);

  const { data, meta } = await listLoopRuns(prisma, {
    projectId,
    loop,
    page,
    limit,
    status: status ?? null,
    signalId: result.data.signalId || null,
  });
  return NextResponse.json({ runs: data.map(runToPublic), meta });
}
