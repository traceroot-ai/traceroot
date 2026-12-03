import type { Prisma } from "@prisma/client";
import { AGENTID_PROVIDER_ID } from "@/lib/social-providers";

/** AgentID-only accounts do not establish ownership of their supplied email. */
export async function registeredNotificationEmail(
  db: Pick<Prisma.TransactionClient, "user">,
  userId: string,
) {
  const account = await db.user.findUnique({
    where: {
      id: userId,
      OR: [
        { accounts: { none: {} } },
        { accounts: { some: { providerId: { not: AGENTID_PROVIDER_ID } } } },
      ],
    },
    select: { email: true },
  });
  return account?.email ?? null;
}
