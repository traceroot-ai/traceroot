import nodemailer from "nodemailer";
import type { EmailHeader } from "../email-header.ts";
import { prepareEmailHeader } from "./prepare-header.ts";

export { prepareEmailHeader };

export const SMTP_FROM = process.env.TRACEROOT_SMTP_MAIL_FROM || "noreply@traceroot.ai";

interface SmtpEmail {
  to: string[];
  subject: string;
  text: string;
  html: string;
  header?: EmailHeader;
  headers?: Record<string, string>;
}

/** Alert delivery rechecks its live recipient between preparation and dispatch. */
export async function prepareSmtpEmail(
  params: SmtpEmail,
  timeoutMs?: number,
): Promise<() => Promise<boolean>> {
  const transport = createTransport(timeoutMs);
  if (!transport || params.to.length === 0) return async () => false;
  const { subject, text } = params;
  const to = params.to.join(", ");
  const prepared = await prepareEmailHeader(params, undefined, timeoutMs);
  return async () => {
    await transport.sendMail({
      from: SMTP_FROM,
      to,
      subject,
      text,
      ...(params.headers && { headers: params.headers }),
      ...prepared,
    });
    return true;
  };
}

/** Returns false if self-hosted without SMTP or there are no recipients. */
export async function sendEmail(params: SmtpEmail, timeoutMs?: number): Promise<boolean> {
  const dispatch = await prepareSmtpEmail(params, timeoutMs);
  return dispatch();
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
