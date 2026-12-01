import { prisma, Role } from "@traceroot/core";
import { getAlertSlackConfig, resolveAlertSlackConfig } from "@traceroot/slack";
import { requireAuth, requireProjectAccess, successResponse } from "@/lib/auth-helpers";
import { isDemoViewer } from "@/lib/demo-workspace";
import { AGENTID_PROVIDER_ID } from "@/lib/social-providers";
import { withImpersonationPolicy } from "@/lib/support/route-guard";

async function handleGET(_req: Request, { params }: { params: Promise<{ projectId: string }> }) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const { projectId } = await params;
  const access = await requireProjectAccess(auth.user.id, projectId);
  if (access.error) return access.error;

  const { role, workspaceId } = access.membership;
  if (role === Role.VIEWER || isDemoViewer(workspaceId, role))
    return successResponse({ readOnly: true });

  const [account, config] = await Promise.all([
    prisma.user.findUnique({
      where: {
        id: auth.user.id,
        OR: [
          { accounts: { none: {} } },
          { accounts: { some: { providerId: { not: AGENTID_PROVIDER_ID } } } },
        ],
      },
      select: { email: true },
    }),
    getAlertSlackConfig(projectId),
  ]);
  const resolution = resolveAlertSlackConfig(config);
  const slack = config?.workspace?.slackIntegration;
  const channelName = config?.alertConfig?.slackChannelId
    ? (config.alertConfig.slackChannelName ?? config.alertConfig.slackChannelId)
    : (slack?.channelName ?? slack?.channelId);
  return successResponse({
    userId: auth.user.id,
    workspaceId: access.project.workspaceId,
    defaultEmail: account?.email ?? null,
    emailAvailable: Boolean(process.env.TRACEROOT_SMTP_URL?.trim()),
    slack: {
      available: resolution.ok,
      entitled: resolution.ok || !resolution.reason.startsWith("no-entitlement"),
      connected: Boolean(slack),
      teamName: slack?.teamName ?? null,
      channelName: channelName ?? null,
      canManage: access.membership.role === Role.ADMIN,
    },
  });
}

export const GET = withImpersonationPolicy(handleGET);
