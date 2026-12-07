import type { Prisma } from "@prisma/client";
import { AGENTID_PROVIDER_ID } from "@/lib/social-providers";

/** AgentID-only accounts do not establish ownership of their supplied email. */
export const registeredEmailUserFilter = {
  OR: [
    { accounts: { none: {} } },
    { accounts: { some: { providerId: { not: AGENTID_PROVIDER_ID } } } },
  ],
} satisfies Prisma.UserWhereInput;
