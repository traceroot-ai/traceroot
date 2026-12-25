// Demo membership and the attributed webhook belong to account creation.
// For sign-ups that need verification, wait for the mailbox owner before
// adding a contact, scheduling a welcome or notifying Slack.
import { prisma } from "@traceroot/core";
import { ensureContact, isProductMailConfigured } from "@traceroot/core/email";
import { env } from "@/env";
import { sendWelcomeEmail } from "@/lib/email/welcome/send-welcome-email";
import { scheduleWelcome } from "@/lib/email/welcome/welcome-schedule";
import { isCloud } from "@/lib/server/cloud";
import { ensureDemoMembership } from "@/lib/demo-workspace";
import { AGENTID_PROVIDER_ID, PASSWORD_PROVIDER_ID } from "@/lib/social-providers";
import { findPostHogPerson } from "./posthog-person";
import { notifySignupSlack } from "./notify-slack";
import { buildSignupWebhookEvent, sendSignupWebhook } from "./signup-webhook";
import { isSelfSignup } from "./attribution";

export interface CreatedUser {
  id: string;
  email: string;
  name: string | null;
  createdAt: Date;
}

// What the follow-ups read about the sign-up request: better-auth's matched
// route, the provider from the OAuth callback's `:id` route param, and the
// campaign attribution the request carried.
export interface SignupContext {
  path?: string;
  /** The OAuth callback's `:id` route param; better-auth's path is the pattern. */
  provider?: string;
  attribution?: Record<string, string>;
}

export function signupProvider(context: SignupContext | null | undefined): string {
  if (context?.provider) return context.provider.toLowerCase();
  return context?.path?.includes("/sign-up/email") ? "email" : "unknown";
}

async function arm<T>(
  label: string,
  userId: string,
  run: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await run();
  } catch (error) {
    console.error(`[signup] ${label} failed for user ${userId}:`, error);
    return undefined;
  }
}

export async function onUserCreated(
  user: CreatedUser,
  context: SignupContext | null,
  options: { awaitingVerification?: boolean } = {},
): Promise<void> {
  // Every account can look at the demo workspace, however it was created.
  const demo = ensureDemoMembership(user.id);

  // Staff-provisioned users are not sign-ups; agents sign up in bulk, so they
  // get no welcome email or Slack post.
  if (!isSelfSignup(context) || signupProvider(context) === AGENTID_PROVIDER_ID) {
    await demo;
    return;
  }

  await Promise.all([
    demo,
    runSignupFollowUps(
      user,
      context,
      options.awaitingVerification ? "awaiting-verification" : "created",
    ),
  ]);
}

// Verification is not only the tail of a fresh sign-up: an account that was
// unverified before verification became required (the grandfather migration
// skips @traceroot.ai, and self-hosts may turn mail on later) is sent a link on
// its next sign-in. Those were never held back, so only an account young
// enough to be a new sign-up is announced. The links themselves expire in 24h.
export const ANNOUNCE_ON_VERIFY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export async function onEmailVerified(user: CreatedUser, now: Date = new Date()): Promise<void> {
  if (now.getTime() - user.createdAt.getTime() > ANNOUNCE_ON_VERIFY_MAX_AGE_MS) return;

  // AgentID users can also request a verification link. Only a password
  // identity qualifies for the follow-ups deferred at email sign-up.
  const passwordAccount = await prisma.account.findFirst({
    where: { userId: user.id, providerId: PASSWORD_PROVIDER_ID },
    select: { id: true },
  });
  if (!passwordAccount) return;

  await runSignupFollowUps(user, { path: "/sign-up/email" }, "verified");
}

async function runSignupFollowUps(
  user: CreatedUser,
  context: SignupContext | null,
  phase: "created" | "awaiting-verification" | "verified",
): Promise<void> {
  const announce = phase !== "awaiting-verification";
  const welcome =
    announce && isProductMailConfigured()
      ? arm("welcome email", user.id, async () => {
          const contact = await arm("resend contact", user.id, () =>
            ensureContact({ email: user.email, name: user.name }),
          );
          // The cloud welcome waits for the sign-up questions, 15 minutes at
          // most (lib/email/welcome/welcome-schedule.ts).
          if (isCloud()) return scheduleWelcome(user.id);
          if (!contact?.ok) {
            console.warn(
              `[signup] welcome email skipped for user ${user.id}: contact not recorded`,
            );
            return;
          }
          return sendWelcomeEmail({ userId: user.id, email: user.email, name: user.name });
        })
      : undefined;

  const slackOn = announce && Boolean(env.TRACEROOT_SIGNUP_SLACK_WEBHOOK_URL?.trim());
  const webhookOn =
    phase !== "verified" &&
    Boolean(
      env.TRACEROOT_SIGNUP_WEBHOOK_URL?.trim() && env.TRACEROOT_SIGNUP_WEBHOOK_SECRET?.trim(),
    );

  // The Slack post and the webhook both say whether the user was invited.
  const invited =
    slackOn || webhookOn
      ? arm("invite lookup", user.id, () =>
          prisma.invite.findFirst({
            where: { email: { equals: user.email, mode: "insensitive" } },
            select: { id: true },
          }),
        ).then((invite) => invite != null)
      : Promise.resolve(false);

  const slack = slackOn
    ? arm("slack", user.id, async () => {
        const [viaInvite, facts, totalUsers] = await Promise.all([
          invited,
          findPostHogPerson(user.id),
          arm("user count", user.id, () => prisma.user.count()),
        ]);
        return notifySignupSlack({
          name: user.name,
          email: user.email,
          provider: signupProvider(context),
          viaInvite,
          facts,
          supportConsoleUrl: `${env.NEXT_PUBLIC_APP_URL}/admin`,
          totalUsers,
        });
      })
    : undefined;

  const webhook = webhookOn
    ? arm("signup webhook", user.id, async () =>
        sendSignupWebhook(
          buildSignupWebhookEvent({
            user,
            provider: signupProvider(context),
            viaInvite: await invited,
            attribution: context?.attribution,
          }),
        ),
      )
    : undefined;

  await Promise.all([welcome, slack, webhook]);
}
