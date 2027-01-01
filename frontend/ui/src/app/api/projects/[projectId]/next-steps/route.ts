import { isDemoViewer } from "@/lib/demo-workspace";
import { NextRequest, NextResponse } from "next/server";
import { isLoopsEnabled } from "@/lib/loops-enabled";
import type { ProjectNextSteps } from "@/lib/api/projects";
import {
  ACTIVE_RUN_STATUSES,
  LOOP_LIMITS,
  countFreeLoopRunsUsed,
  countProjectLoopRunsSince,
  isFirstLookLoop,
} from "@traceroot/core/loops";
import {
  prisma,
  Role,
  hasMinRole,
  isBillingEnabled,
  PlanType,
  isLoopRunBlocked,
} from "@traceroot/core";
import { USER_DETECTOR_WHERE } from "@traceroot/core/detectors";
import { errorResponse, requireAuth, requireProjectAccess } from "@/lib/auth-helpers";
import { resolveFirstTraceReceiveTime } from "@/lib/first-trace-backfill";
import { withImpersonationPolicy } from "@/lib/support/route-guard";

type RouteParams = { params: Promise<{ projectId: string }> };

// GET /api/projects/[projectId]/next-steps
//
// Which of the project home's next steps the project has done, each read from
// data it already has: a first trace (its first-trace time, filled from the trace
// store for a project whose traces predate it — lib/first-trace-backfill.ts), a
// detector, a signal, an evaluation run and, when available, a successful manual
// Loop run. Skipping and hiding are the browser's.
async function handleGET(_req: NextRequest, { params }: RouteParams) {
  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;

  const { projectId } = await params;
  const accessResult = await requireProjectAccess(authResult.user.id, projectId);
  if (accessResult.error) return accessResult.error;

  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { id: true, workspaceId: true, firstTraceReceiveTime: true },
  });
  if (!project) return errorResponse("Project not found", 404);

  const exists = { where: { projectId }, select: { id: true } } as const;
  let firstTrace: Date | null;
  let detector: unknown;
  let signal: unknown;
  let evalRun: unknown;
  try {
    [firstTrace, detector, signal, evalRun] = await Promise.all([
      resolveFirstTraceReceiveTime(project),
      prisma.detector.findFirst({ ...exists, where: { projectId, ...USER_DETECTOR_WHERE } }),
      prisma.signal.findFirst(exists),
      prisma.evaluationRun.findFirst(exists),
    ]);
  } catch (err) {
    // Not knowing whether a step is done is not the same as it not being done.
    console.error("[next-steps] lookup failed:", err);
    return errorResponse("Failed to read the project's next steps", 502);
  }

  const loop =
    firstTrace &&
    isLoopsEnabled() &&
    !isDemoViewer(project.workspaceId, accessResult.membership.role) &&
    hasMinRole(accessResult.membership.role, Role.MEMBER)
      ? await loopProgress(projectId, project.workspaceId).catch((error) => {
          console.error("[next-steps] Loop lookup failed for project", projectId, error);
          return null;
        })
      : undefined;
  return NextResponse.json({
    loop,
    first_trace: firstTrace !== null,
    detector: detector !== null,
    signal: signal !== null,
    eval_run: evalRun !== null,
  });
}

export const GET = withImpersonationPolicy(handleGET);

async function loopProgress(
  projectId: string,
  workspaceId: string,
): Promise<ProjectNextSteps["loop"]> {
  // Read active runs first. A run finishing between reads must either earn
  // credit below or keep Home polling until it sees the outcome.
  const loops = await prisma.loop.findMany({
    where: { projectId },
    select: {
      id: true,
      status: true,
      createdBy: true,
      userTouchTime: true,
      runs: {
        where: { status: { in: [...ACTIVE_RUN_STATUSES] } },
        select: { id: true },
        take: 1,
      },
    },
  });
  const success = await prisma.loopRun.findFirst({
    where: { projectId, trigger: "manual", status: { in: ["succeeded", "quiet"] } },
    select: { id: true },
  });
  const progress = {
    done: !!success,
    active: loops.some((loop) => loop.runs.length > 0),
    target: null,
  };
  // Ignore an untouched, paused First look Loop so a new project still sees Create.
  const memberLoops = loops.filter(
    (loop) => !(isFirstLookLoop(loop.createdBy) && loop.status === "paused" && !loop.userTouchTime),
  );
  const available = memberLoops.filter((loop) => loop.status === "active" && !loop.runs.length);
  if (success || (memberLoops.length && !available.length)) return progress;

  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  if (
    (await countProjectLoopRunsSince(prisma, projectId, since)) >= LOOP_LIMITS.runsPerProjectPerDay
  )
    return progress;
  if (isBillingEnabled()) {
    const workspace = await prisma.workspace.findUniqueOrThrow({
      where: { id: workspaceId },
      select: { billingPlan: true },
    });
    if (
      workspace.billingPlan === PlanType.FREE &&
      isLoopRunBlocked(PlanType.FREE, await countFreeLoopRunsUsed(prisma, workspaceId))
    )
      return progress;
  }
  return {
    ...progress,
    target: !memberLoops.length ? "new" : available.length === 1 ? { id: available[0].id } : "list",
  };
}
