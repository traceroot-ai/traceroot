/**
 * The founder-signed product emails: the cloud welcome email, the First look
 * email (sent by the worker), and the monthly newsletter when it gets a
 * template. The follow-ups have their own approved layout
 * (ui/src/lib/email/follow-up/render.ts) and share the greeting, the sign-off
 * and the opt-out label from here, so those cannot drift apart.
 *
 * Laid out as the welcome email in the product's email card: the header with
 * its two lines, "Hi <name>,", the body, the sign-off, the small wordmark, and
 * the opt-out line linking to the unsubscribe page. In a paragraph, `[label](url)` is a link, `backticks`
 * mark code, and a paragraph indented four spaces is a command block; in a
 * command of several lines, every line is indented four spaces.
 */
// Reached as `@traceroot/core/email/founder`, apart from `@traceroot/core/email`
// (server plumbing), and it takes its card parts from the package's main entry
// like the follow-up layout does, so a caller's tests can stand them in.
import {
  EMAIL_BUTTON,
  EMAIL_COLORS,
  EMAIL_FONT_STACK,
  EMAIL_HEADER_HEAD,
  emailLogoImg,
  escapeHtml,
  renderEmailHeaderRow,
  type EmailHeader,
} from "@traceroot/core";

const FIRST_NAME = /^\p{Script=Latin}[\p{Script=Latin}'’-]{0,39}$/u;

// First token, exactly as the user typed it, when it looks like a Latin-script given name; otherwise null and the greeting is "Hi,".
export function displayFirstName(name: string | null | undefined): string | null {
  const token = name?.trim().split(/\s+/)[0] ?? "";
  if (!token || !FIRST_NAME.test(token)) return null;
  return token;
}

/** "Hi <first name>," or "Hi," when there is no name to use. */
export function greeting(firstName: string | null): string {
  return firstName ? `Hi ${firstName},` : "Hi,";
}

/** Inline link style; mail clients keep inline styles but drop stylesheets. */
export const LINK_STYLE = 'style="color:#0B1015;text-decoration:underline"';

/** Shared founder signature for onboarding emails. */
export const FOUNDER_SIGNOFF = ["Best,", "Xinwei He", "traceroot | CEO"];

/** The opt-out under the signature, linked to the unsubscribe page. */
export const PRODUCT_OPT_OUT_LABEL = "Unsubscribe from product emails";

export interface FounderEmailCopy {
  subject: string;
  paragraphs: string[];
  /** At most one; drawn as the teal button, written out in the plain-text part. */
  button?: { label: string; url: string };
  /** Paragraphs after the button. */
  after?: string[];
}

const LINK = /\[([^\]]+)\]\(([^\s)]+)\)/g;
const COMMAND = /^ {4}/;
const COMMAND_LINES = /^ {4}/gm;
const INLINE_CODE = /`([^`]+)`/g;
const CODE_STYLE = "padding:1px 4px;background:#F4F4F6;border-radius:4px;font-size:13px";

const toText = (paragraph: string) => paragraph.replace(LINK, "$1 ($2)");

function toHtml(paragraph: string): string {
  if (COMMAND.test(paragraph)) {
    return `<pre style="margin:0 0 16px;padding:10px 12px;background:#F4F4F6;border-radius:6px;font-size:13px;white-space:pre-wrap"><code>${escapeHtml(paragraph.replace(COMMAND_LINES, ""))}</code></pre>`;
  }
  const html = escapeHtml(paragraph)
    .replace(LINK, `<a href="$2" ${LINK_STYLE}>$1</a>`)
    .replace(INLINE_CODE, `<code style="${CODE_STYLE}">$1</code>`);
  return `<p>${html}</p>`;
}

/** The button of the product's email card. */
function buttonHtml(label: string, url: string): string {
  return [
    '<table cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 20px"><tr>',
    `<td bgcolor="${EMAIL_BUTTON.background}" style="background-color:${EMAIL_BUTTON.background};border:1px solid ${EMAIL_BUTTON.background};border-radius:6px">`,
    `<a href="${escapeHtml(url)}" style="display:inline-block;padding:11px 20px;color:${EMAIL_BUTTON.label};text-decoration:none;font-weight:500;font-size:14px;border-radius:6px">${escapeHtml(label)}</a>`,
    "</td></tr></table>",
  ].join("");
}

export function renderFounderEmail(
  copy: FounderEmailCopy,
  input: { firstName: string | null; unsubscribeUrl: string; header: EmailHeader },
): { subject: string; text: string; html: string } {
  const after = copy.after ?? [];
  const text = [
    greeting(input.firstName),
    "",
    copy.paragraphs.map(toText).join("\n\n"),
    ...(copy.button ? ["", `${copy.button.label}: ${copy.button.url}`] : []),
    ...(after.length ? ["", after.map(toText).join("\n\n")] : []),
    "",
    ...FOUNDER_SIGNOFF,
    "",
    `${PRODUCT_OPT_OUT_LABEL}: ${input.unsubscribeUrl}`,
  ].join("\n");

  const html = [
    "<!doctype html>",
    `<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${EMAIL_HEADER_HEAD}</head>`,
    `<body style="margin:0;padding:24px 16px;background-color:${EMAIL_COLORS.surface};font-family:${EMAIL_FONT_STACK};font-size:15px;line-height:1.6;color:${EMAIL_COLORS.ink}">`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;margin:0 auto;background:#FFFFFF;border:1px solid ${EMAIL_COLORS.border};border-radius:8px;border-collapse:separate;overflow:hidden">`,
    renderEmailHeaderRow(input.header),
    '<tr><td style="padding:24px 32px 28px">',
    `<p>${escapeHtml(greeting(input.firstName))}</p>`,
    ...copy.paragraphs.map(toHtml),
    ...(copy.button ? [buttonHtml(copy.button.label, copy.button.url)] : []),
    ...after.map(toHtml),
    `<p>${FOUNDER_SIGNOFF.map(escapeHtml).join("<br>")}</p>`,
    // The same logo as the self-hosted welcome email (ui welcome/render.ts).
    `<p style="margin:20px 0 0">${emailLogoImg(30)}</p>`,
    `<p style="margin-top:32px;font-size:12px;color:${EMAIL_COLORS.muted}"><a href="${escapeHtml(input.unsubscribeUrl)}" ${LINK_STYLE}>${PRODUCT_OPT_OUT_LABEL}</a></p>`,
    "</td></tr></table>",
    "</body></html>",
  ].join("\n");

  return { subject: copy.subject, text, html };
}
