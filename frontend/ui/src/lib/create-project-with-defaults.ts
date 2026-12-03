import type { Prisma } from "@prisma/client";
import { seedDefaultDashboard } from "@/lib/dashboard-seed";
import { AGENTID_PROVIDER_ID } from "@/lib/social-providers";

/** Initialize project-owned settings once, in the project creation transaction. */
export async function createProjectWithDefaults(
  tx: Prisma.TransactionClient,
  input: { workspaceId: string; name: string; traceTtlDays: number | null; actorUserId: string },
) {
  const { actorUserId, ...projectData } = input;
  // AgentID-only identities do not establish ownership of the email they supply.
  const creator = await tx.workspaceMember.findFirst({
    where: {
      workspaceId: input.workspaceId,
      userId: actorUserId,
      user: {
        OR: [
          { accounts: { none: {} } },
          { accounts: { some: { providerId: { not: AGENTID_PROVIDER_ID } } } },
        ],
      },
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
