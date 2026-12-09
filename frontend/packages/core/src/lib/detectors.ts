import type { DetectorAlertConfig, Prisma } from "@prisma/client";

/**
 * The detectors a user manages: every detector but the Loops' hidden ones. The
 * Python REST reader (backend/rest/services/detector_reader.py) filters the same.
 */
export const USER_DETECTOR_WHERE = { owner: "user" } satisfies Prisma.DetectorWhereInput;

type DigestEmailConfig = Pick<
  DetectorAlertConfig,
  "emailAddresses" | "autoRecipientMemberId" | "autoRecipientEmail"
>;

function automaticDigestEmail(config: DigestEmailConfig | null) {
  if (!config?.autoRecipientMemberId || !config.autoRecipientEmail) return null;
  const creator = config.autoRecipientEmail;
  // An explicitly configured copy has its own lifetime.
  return config.emailAddresses.some((email) => email.toLowerCase() === creator.toLowerCase())
    ? null
    : creator;
}

/** The settings form and digest delivery must agree on the active recipients. */
export function digestEmails(config: DigestEmailConfig | null): string[] {
  const emails = config?.emailAddresses ?? [];
  const automatic = automaticDigestEmail(config);
  return automatic ? [automatic, ...emails] : emails;
}

/** Saving the displayed list must not turn an unchanged creator default into an explicit address. */
export function updateDigestEmails(config: DigestEmailConfig | null, emails: string[]) {
  const automatic = automaticDigestEmail(config);
  if (automatic) {
    const manual = emails.filter((email) => email.toLowerCase() !== automatic.toLowerCase());
    if (manual.length < emails.length) return { emailAddresses: manual };
  }
  return { emailAddresses: emails, autoRecipientMemberId: null, autoRecipientEmail: null };
}
