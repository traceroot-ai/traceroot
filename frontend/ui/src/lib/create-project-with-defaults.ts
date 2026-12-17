import type { Prisma } from "@prisma/client";
import { seedDefaultDashboard } from "@/lib/dashboard-seed";
import { registeredEmailUserFilter } from "@/lib/registered-notification-email";

/** Initialize project-owned settings once, in the project creation transaction. */
export async function createProjectWithDefaults(
  tx: Prisma.TransactionClient,
  input: { workspaceId: string; name: string; traceTtlDays: number | null; actorUserId: string },
) {
  const { actorUserId, ...projectData } = input;
  const creator = await tx.workspaceMember.findFirst({
    where: {
      workspaceId: input.workspaceId,
      userId: actorUserId,
      user: registeredEmailUserFilter,
    },
    select: { id: true, user: { select: { email: true } } },
  });
  const project = await tx.project.create({
    data: {
      id: crypto.randomUUID(),
      ...projectData,
      alertConfig: creator
        ? { create: { autoRecipientMemberId: creator.id, autoRecipientEmail: creator.user.email } }
        : undefined,
    },
  });
  await seedDefaultDashboard(tx, { projectId: project.id, actorUserId });
  return project;
}
