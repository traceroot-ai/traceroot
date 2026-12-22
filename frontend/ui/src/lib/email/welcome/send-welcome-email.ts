// Sends the welcome once per user through sendOnce, which owns the claim, the
// config refusals (sender, reply-to, topic) and the stamp. Never throws.
import { emailHeaderLines, prisma } from "@traceroot/core";
import {
  resendConfig,
  sendOnce,
  signUnsubscribeToken,
  unsubscribeHeaders,
  UNSUBSCRIBE_PATH,
  type EmailSendClient,
  type SendOnceResult,
} from "@traceroot/core/email";
import { env } from "@/env";
import { clientEnv } from "@/env.client";
import { isCloud } from "@/lib/server/cloud";
import { userMembershipWhere } from "@/lib/demo-workspace";
import { followUpMode } from "@/lib/lifecycle/follow-up-job";
import { demoProjectUrl } from "../demo-link";
import { renderFounderEmail } from "../founder-email";
import { founderWelcomeCopy, type WelcomeVariant } from "./founder-copy";
import { slackInviteLineFor } from "./slack-invite-line";
import { displayFirstName, renderWelcome } from "./render";

// A CLI signup skips the connect screen. The timed welcome can also arrive
// before a workspace exists, in which case there's no settings link to offer.
async function welcomeIntegrations(userId: string) {
  const workspace = await prisma.workspace.findFirst({
    where: {
      createdBy: userId,
      members: { some: { ...userMembershipWhere(userId, "exclude-demo"), role: "ADMIN" } },
    },
    orderBy: { createTime: "asc" },
    select: {
      id: true,
      slackIntegration: { select: { channelId: true } },
      _count: { select: { githubInstallations: true } },
    },
  });
  if (!workspace) return;
  return {
    url: `${env.NEXT_PUBLIC_APP_URL}/workspaces/${workspace.id}/settings/integrations`,
    needsSlack: !workspace.slackIntegration?.channelId,
    needsGitHub: workspace._count.githubInstallations === 0,
  };
}

export async function sendWelcomeEmail(
  input: {
    userId: string;
    email: string;
    name: string | null;
    /** The cloud version; the self-hosted welcome has one. */
    variant?: WelcomeVariant;
  },
  options: { db?: EmailSendClient; fetchImpl?: typeof fetch } = {},
): Promise<SendOnceResult> {
  const { userId, email } = input;
  // The cloud service's welcome is the founder's; a self-hosted install keeps
  // the original one, signed by the team.
  const cloud = isCloud();
  // Neither optional link should block the welcome.
  const [demoUrl, integrations] = cloud
    ? await Promise.all([
        demoProjectUrl(env.NEXT_PUBLIC_APP_URL).catch(() => env.NEXT_PUBLIC_APP_URL),
        welcomeIntegrations(userId).catch(() => undefined),
      ])
    : (["", undefined] as const);
  return sendOnce(
    options.db ?? prisma,
    { userId, campaign: "welcome", kind: "product" },
    () => {
      const { replyTo } = resendConfig();
      const token = signUnsubscribeToken(email);
      const unsubscribeUrl = `${env.NEXT_PUBLIC_APP_URL}${UNSUBSCRIBE_PATH}?t=${token}`;
      const firstName = displayFirstName(input.name);
      const message = cloud
        ? renderFounderEmail(
            founderWelcomeCopy({
              variant: input.variant ?? "generic",
              appUrl: env.NEXT_PUBLIC_APP_URL,
              demoUrl,
              integrations,
              bookingUrl: clientEnv.NEXT_PUBLIC_FOUNDERS_CAL_URL,
              githubUrl: clientEnv.NEXT_PUBLIC_GITHUB_REPO_URL,
              // Promised only while the follow-ups are actually being sent.
              followUpLine: followUpMode() === "send",
              slackInviteLine: slackInviteLineFor(email),
            }),
            {
              firstName,
              unsubscribeUrl,
              header: emailHeaderLines.welcome(input.variant ?? "generic"),
            },
          )
        : renderWelcome({ firstName, appUrl: env.NEXT_PUBLIC_APP_URL, unsubscribeUrl });
      return {
        to: email,
        ...message,
        kind: "product",
        replyTo,
        idempotencyKey: `welcome/${userId}`,
        tags: { category: "product", template: "welcome" },
        headers: unsubscribeHeaders({ url: unsubscribeUrl, mailto: replyTo ?? "" }),
      };
    },
    { fetchImpl: options.fetchImpl },
  );
}
