import { prisma } from "@traceroot/core";
import { digestEmails } from "@traceroot/core/detectors";

export interface DigestRecipients {
  projectName: string;
  workspaceId: string;
  slackChannelId: string | null;
  encryptedBotToken: string | null;
  emailAddresses: string[];
  /** The project's signal webhook, when it is switched on and complete. */
  webhook: { url: string; encryptedSecret: string } | null;
  billingPlan: string;
  rcaBlocked: boolean;
  rcaModel: string | null;
  rcaProvider: string | null;
  rcaSource: string | null;
}

/**
 * Resolve the project's alert channels once, up front. Returns null when the
 * project is gone (or soft-deleted) or has nothing configured (no Slack channel + bot token, no
 * email recipients, no enabled webhook), so the caller can skip the rest of the flush for a digest
 * that would fan out to nowhere.
 */
export async function resolveRecipients(projectId: string): Promise<DigestRecipients | null> {
  const project = await prisma.project.findFirst({
    where: { id: projectId, deleteTime: null },
    select: {
      name: true,
      rcaModel: true,
      rcaProvider: true,
      rcaSource: true,
      alertConfig: {
        select: {
          emailAddresses: true,
          autoRecipientMemberId: true,
          autoRecipientEmail: true,
          slackChannelId: true,
          webhookEnabled: true,
          webhookUrl: true,
          webhookSecretEncrypted: true,
        },
      },
      workspace: {
        select: {
          id: true,
          billingPlan: true,
          rcaBlocked: true,
          slackIntegration: { select: { channelId: true, botToken: true } },
        },
      },
    },
  });
  if (!project) return null;

  const slack = project.workspace?.slackIntegration ?? null;
  const slackChannelId = project.alertConfig?.slackChannelId ?? slack?.channelId ?? null;
  const slackReady = Boolean(slackChannelId && slack?.botToken);
  const emailAddresses = digestEmails(project.alertConfig);
  const config = project.alertConfig;
  const webhook =
    config?.webhookEnabled && config.webhookUrl && config.webhookSecretEncrypted
      ? { url: config.webhookUrl, encryptedSecret: config.webhookSecretEncrypted }
      : null;
  if (!slackReady && emailAddresses.length === 0 && !webhook) return null; // nowhere to send

  return {
    projectName: project.name,
    workspaceId: project.workspace!.id,
    slackChannelId: slackReady ? slackChannelId : null,
    encryptedBotToken: slackReady ? slack!.botToken : null,
    emailAddresses,
    webhook,
    billingPlan: (project.workspace?.billingPlan as string) ?? "free",
    rcaBlocked: project.workspace?.rcaBlocked ?? false,
    rcaModel: project.rcaModel,
    rcaProvider: project.rcaProvider,
    rcaSource: project.rcaSource,
  };
}
