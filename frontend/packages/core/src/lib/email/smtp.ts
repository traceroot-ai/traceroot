import nodemailer from "nodemailer";
import type { EmailHeader } from "../email-header.ts";
import { prepareEmailHeader } from "./prepare-header.ts";
import { emailRecipientsAllowed } from "./recipient-policy.ts";

export { emailRecipientsAllowed, prepareEmailHeader };

export const SMTP_FROM = process.env.TRACEROOT_SMTP_MAIL_FROM || "noreply@traceroot.ai";

interface SmtpEmail {
  to: string[];
  subject: string;
  text: string;
  html: string;
  header?: EmailHeader;
}

/** Alert delivery rechecks its live recipient between preparation and dispatch. */
export async function prepareSmtpEmail(
  params: SmtpEmail,
  timeoutMs?: number,
): Promise<() => Promise<boolean | "email-policy-blocked">> {
  const delivery = createTransport(params.to, timeoutMs);
  if (!delivery) {
    const reason = emailRecipientsAllowed(params.to) ? false : "email-policy-blocked";
    return async () => reason;
  }
  const { transport, to } = delivery;
  const { subject, text } = params;
  const prepared = await prepareEmailHeader(params, undefined, timeoutMs);
  return async () => {
    await transport.sendMail({ from: SMTP_FROM, to, subject, text, ...prepared });
    return true;
  };
}

/** Returns false without SMTP or when the recipient list is empty or blocked. */
export async function sendEmail(params: SmtpEmail, timeoutMs?: number): Promise<boolean> {
  const dispatch = await prepareSmtpEmail(params, timeoutMs);
  return (await dispatch()) === true;
}

export function createTransport(recipients: readonly string[], timeoutMs?: number) {
  // Check each address before joining the envelope. Never partially deliver a mixed batch.
  if (!recipients.length || !emailRecipientsAllowed(recipients)) return null;
  const smtpUrl = process.env.TRACEROOT_SMTP_URL?.trim();
  if (!smtpUrl) return null;
  const url = new URL(smtpUrl);
  // smtps:// means implicit TLS (default port 465); smtp:// means plaintext /
  // STARTTLS (default 587). An explicit port always wins, and port 465
  // implies implicit TLS regardless of scheme.
  const secureScheme = url.protocol === "smtps:";
  const port = url.port ? Number(url.port) : secureScheme ? 465 : 587;
  if (port === 0) throw new Error("SMTP port must be between 1 and 65535");
  const transport = nodemailer.createTransport({
    ...(timeoutMs === undefined
      ? {}
      : { connectionTimeout: timeoutMs, greetingTimeout: timeoutMs, socketTimeout: timeoutMs }),
    host: url.hostname,
    port,
    secure: secureScheme || port === 465,
    ...(url.username || url.password
      ? { auth: { user: decodeURIComponent(url.username), pass: decodeURIComponent(url.password) } }
      : {}),
  });
  return { transport, to: recipients.join(", ") };
}
