import type { Prisma } from "@prisma/client";
import { seedDefaultDashboard } from "@/lib/dashboard-seed";
import { registeredNotificationEmail } from "@/lib/registered-notification-email";

/** Initialize project-owned settings once, in the project creation transaction. */
export async function createProjectWithDefaults(
  tx: Prisma.TransactionClient,
  input: { workspaceId: string; name: string; traceTtlDays: number | null; actorUserId: string },
) {
  const { actorUserId, ...projectData } = input;
  const email = await registeredNotificationEmail(tx, actorUserId);
  const project = await tx.project.create({
    data: {
      id: crypto.randomUUID(),
      ...projectData,
      alertConfig: email === null ? undefined : { create: { emailAddresses: [email] } },
    },
  });
  await seedDefaultDashboard(tx, { projectId: project.id, actorUserId });
  return project;
}
