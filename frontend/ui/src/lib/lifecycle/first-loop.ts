import {
  prisma,
  Role,
  hasMinRole,
  isBillingEnabled,
  PlanType,
  isLoopRunBlocked,
} from "@traceroot/core";
import {
  LOOP_LIMITS,
  isFirstLookLoop,
  countFreeLoopRunsUsed,
  countProjectLoopRunsSince,
} from "@traceroot/core/loops";
import { userMembershipWhere } from "@/lib/demo-workspace";
import type { FollowUpLinks } from "@/lib/email/follow-up/copy";

export async function firstLoopTarget(
  userId: string,
  now: Date,
  appUrl: string,
): Promise<FollowUpLinks["loop"]> {
  const projects = await prisma.project.findMany({
    where: {
      deleteTime: null,
      workspace: { members: { some: userMembershipWhere(userId, "exclude-demo") } },
    },
    orderBy: [{ firstTraceReceiveTime: "asc" }, { id: "asc" }],
    select: {
      id: true,
      firstTraceReceiveTime: true,
      workspaceId: true,
      workspace: {
        select: { billingPlan: true, members: { where: { userId }, select: { role: true } } },
      },
      loops: {
        select: {
          id: true,
          status: true,
          createdBy: true,
          userTouchTime: true,
          runs: {
            where: { trigger: "first_look" },
            orderBy: { seq: "desc" },
            take: 1,
            select: { id: true, projectId: true, status: true, sessionId: true },
          },
        },
      },
    },
  });
  const projectId = { in: projects.map((p) => p.id) };
  // Only a live, automatic First look is exempt. Sessions can outlive
  // deleted Loops, including First look, and still count as prior activity.
  if (
    (await prisma.loopRun.findFirst({
      where: { projectId, trigger: { not: "first_look" } },
      select: { id: true },
    })) ||
    (await prisma.aISession.findFirst({
      where: {
        projectId,
        messages: { some: { kind: "loop" } },
        OR: [{ metered: true }, { loopRuns: { none: { trigger: "first_look" } } }],
      },
      select: { id: true },
    }))
  )
    return;
  // If First look exists, wait for its result instead of falling back to
  // "Run now" or suggesting a second setup in an unrelated project.
  const allLoops = projects.flatMap((project) => project.loops);
  const hasFirstLook = allLoops.some((loop) => isFirstLookLoop(loop.createdBy));
  if (
    hasFirstLook &&
    allLoops.some((loop) => !isFirstLookLoop(loop.createdBy) || loop.userTouchTime !== null)
  )
    return;

  let fallback: FollowUpLinks["loop"];
  for (const project of projects) {
    const { workspace, loops, id } = project;
    if (
      !project.firstTraceReceiveTime ||
      !workspace.members.some((m) => hasMinRole(m.role, Role.MEMBER))
    )
      continue;
    const active = loops.filter((l) => l.status === "active");
    const firstLook = hasFirstLook ? loops[0] : undefined;
    const run = firstLook?.runs[0];
    if (hasFirstLook) {
      if (
        firstLook?.status !== "paused" ||
        loops.length >= LOOP_LIMITS.loopsPerProject ||
        !run?.sessionId ||
        run.projectId !== id ||
        (run.status !== "succeeded" && run.status !== "quiet")
      )
        continue;
    } else if (loops.length && !active.length) continue;
    if (
      (await countProjectLoopRunsSince(prisma, id, new Date(+now - 86400000))) >=
      LOOP_LIMITS.runsPerProjectPerDay
    )
      continue;
    if (
      isBillingEnabled() &&
      workspace.billingPlan === PlanType.FREE &&
      isLoopRunBlocked(PlanType.FREE, await countFreeLoopRunsUsed(prisma, project.workspaceId))
    )
      continue;
    const url = appUrl + "/projects/" + encodeURIComponent(id) + "/loops";
    const setupUrl = url + "/new?from=next-steps";
    if (firstLook && run) {
      return {
        kind: "first_look",
        url: url + "/" + encodeURIComponent(firstLook.id) + "?run=" + encodeURIComponent(run.id),
        setupUrl,
      };
    }
    if (active.length > 1) return { kind: "list", url };
    if (active.length === 1)
      return { kind: "single", url: url + "/" + encodeURIComponent(active[0].id) };
    fallback ??= { kind: "new", url: setupUrl };
  }
  return fallback;
}
