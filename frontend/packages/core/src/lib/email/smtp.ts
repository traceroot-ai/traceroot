import nodemailer from "nodemailer";

const SMTP_URL = process.env.TRACEROOT_SMTP_URL;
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
  if (!SMTP_URL) return null;
  const url = new URL(SMTP_URL);
  // smtps:// means implicit TLS (default port 465); smtp:// means plaintext /
  // STARTTLS (default 587). An explicit port always wins, and port 465
  // implies implicit TLS regardless of scheme.
  const secureScheme = url.protocol === "smtps:";
  const port = parseInt(url.port) || (secureScheme ? 465 : 587);
  return nodemailer.createTransport({
    ...(timeoutMs === undefined
      ? {}
      : { connectionTimeout: timeoutMs, greetingTimeout: timeoutMs, socketTimeout: timeoutMs }),
    host: url.hostname,
    port,
    secure: secureScheme || port === 465,
    auth: {
      user: decodeURIComponent(url.username),
      pass: decodeURIComponent(url.password),
    },
  });
}
