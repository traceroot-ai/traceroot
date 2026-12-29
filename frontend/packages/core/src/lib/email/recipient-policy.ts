/** This is a server-side deployment setting, independent of NODE_ENV (production in both clouds). */
export function isStagingMail(env: NodeJS.ProcessEnv = process.env): boolean {
  // Compose scopes the deployment flag to mail to preserve self-hosted authentication.
  return env.TRACEROOT_CLOUD_ENV === "staging" || env.TRACEROOT_MAIL_ENV === "staging";
}

// Match a single bare mailbox. A display name, list or header must never expand the envelope.
const internalMailbox = /^[a-z0-9._+-]+@traceroot\.ai$/i;

export function emailRecipientsAllowed(
  recipients: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!isStagingMail(env)) return true;
  const allowed = new Set(
    env.TRACEROOT_STAGING_EMAIL_ALLOWLIST?.split(",").map((item) => item.trim().toLowerCase()),
  );
  return (
    recipients.length > 0 &&
    recipients.every(
      (mailbox) => internalMailbox.test(mailbox) && allowed.has(mailbox.toLowerCase()),
    )
  );
}
