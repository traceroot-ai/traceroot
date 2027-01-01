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
  // Deleted projects are read for their history only; a run there was still a run.
  const all = await prisma.project.findMany({
    where: { workspace: { members: { some: userMembershipWhere(userId, "exclude-demo") } } },
    orderBy: [{ firstTraceReceiveTime: "asc" }, { id: "asc" }],
    select: {
      id: true,
      deleteTime: true,
      firstTraceReceiveTime: true,
      workspaceId: true,
      workspace: {
        select: { billingPlan: true, members: { where: { userId }, select: { role: true } } },
      },
      loops: { select: { status: true, id: true } },
    },
  });
  const projects = all.filter((p) => !p.deleteTime);
  const projectId = { in: all.map((p) => p.id) };
  // Read live runs and the deletion marker together so a concurrent delete
  // cannot slip between the two checks. Older deletions may have only a session.
  if (
    (await prisma.project.findFirst({
      where: {
        id: projectId,
        OR: [{ hasDeletedLoopRuns: true }, { loopRuns: { some: {} } }],
      },
      select: { id: true },
    })) ||
    (await prisma.aISession.findFirst({
      where: { projectId, messages: { some: { kind: "loop" } } },
      select: { id: true },
    }))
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
    if (loops.length && !active.length) continue;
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
    if (active.length > 1) return { kind: "list", url };
    if (active.length === 1)
      return { kind: "single", url: url + "/" + encodeURIComponent(active[0].id) };
    fallback ??= { kind: "new", url: url + "/new?from=next-steps" };
  }
  return fallback;
}
