import nodemailer from "nodemailer";

export const SMTP_FROM = process.env.TRACEROOT_SMTP_MAIL_FROM || "noreply@traceroot.ai";

/**
 * Send one email through the configured SMTP transport. Returns false when no
 * transport is configured (self-hosted without SMTP), so the caller can log it.
 */
export async function sendEmail(
  params: {
    to: string[];
    subject: string;
    text: string;
    html: string;
  },
  timeoutMs?: number,
): Promise<boolean> {
  const transport = createTransport(timeoutMs);
  if (!transport || params.to.length === 0) return false;
  await transport.sendMail({ from: SMTP_FROM, ...params, to: params.to.join(", ") });
  return true;
}

export function createTransport(timeoutMs?: number) {
  const smtpUrl = process.env.TRACEROOT_SMTP_URL?.trim();
  if (!smtpUrl) return null;
  const url = new URL(smtpUrl);
  // smtps:// means implicit TLS (default port 465); smtp:// means plaintext /
  // STARTTLS (default 587). An explicit port always wins, and port 465
  // implies implicit TLS regardless of scheme.
  const secureScheme = url.protocol === "smtps:";
  const port = url.port ? Number(url.port) : secureScheme ? 465 : 587;
  if (port === 0) throw new Error("SMTP port must be between 1 and 65535");
  return nodemailer.createTransport({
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
}
