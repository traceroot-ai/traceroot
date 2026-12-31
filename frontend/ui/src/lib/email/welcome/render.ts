// Renders the self-hosted welcome as text and HTML: a short note of a few
// paragraphs, one list and links, in the product's email card under the header,
// signed with the wordmark under the sign-off.
import { PRODUCT_FOOTER_SLOT } from "@traceroot/core/email";
import {
  EMAIL_COLORS,
  EMAIL_FONT_STACK,
  EMAIL_HEADER_HEAD,
  type EmailHeader,
  emailHeaderLines,
  emailLogoImg,
  escapeHtml,
  renderEmailHeaderRow,
} from "@traceroot/core";
import { runtimeConfig } from "@/lib/runtime-config";
import {
  WELCOME_SUBJECT,
  greeting,
  optOutLine,
  optOutLineHtml,
  welcomeBody,
  WELCOME_SIGNOFF,
  LINK_STYLE,
} from "./copy";

const FIRST_NAME = /^\p{Script=Latin}[\p{Script=Latin}'’-]{0,39}$/u;
const LINK = /\[([^\]]+)\]\(([^\s]+)\)/g;
const toText = (paragraph: string) => paragraph.replace(LINK, "$1 ($2)");

// First token, exactly as the user typed it, when it looks like a Latin-script given name; otherwise null and the greeting is "Hi,".
export function displayFirstName(name: string | null | undefined): string | null {
  const token = name?.trim().split(/\s+/)[0] ?? "";
  if (!token || !FIRST_NAME.test(token)) return null;
  return token;
}

export interface RenderWelcomeInput {
  firstName: string | null;
  appUrl: string;
  unsubscribeUrl: string;
}

export function renderWelcome(input: RenderWelcomeInput): {
  subject: string;
  text: string;
  html: string;
  header: EmailHeader;
} {
  const config = runtimeConfig();
  const body = welcomeBody({
    appUrl: input.appUrl,
    docsUrl: config.docsUrl,
    githubUrl: config.githubRepoUrl,
  });
  const textLines = [
    greeting(input.firstName),
    "",
    body.map(toText).join("\n\n"),
    "",
    ...WELCOME_SIGNOFF,
    "",
    optOutLine(input.unsubscribeUrl),
  ];

  const inline = (s: string) =>
    escapeHtml(s)
      .replace(LINK, `<a href="$2" ${LINK_STYLE}>$1</a>`)
      .replace(/`([^`]+)`/g, "<code>$1</code>");
  // Lines after the first that start with "- " become a list under the lead line.
  const toHtml = (paragraph: string) => {
    const [lead, ...items] = paragraph.split("\n- ");
    const list = items.map((item) => `<li>${inline(item)}</li>`).join("");
    return `<p>${inline(lead)}</p>` + (list ? `<ul>${list}</ul>` : "");
  };

  const htmlParts = [
    `<p>${escapeHtml(greeting(input.firstName))}</p>`,
    ...body.map(toHtml),
    `<p>${WELCOME_SIGNOFF.map(escapeHtml).join("<br>")}</p>`,
    // The wordmark inside the logo's plate comes out 106x20, as before the plate.
    `<p style="margin:20px 0 0">${emailLogoImg(30)}</p>`,
    `<p style="margin-top:32px;font-size:12px;color:${EMAIL_COLORS.muted}">${optOutLineHtml(escapeHtml(input.unsubscribeUrl))}</p>`,
  ];

  const header = emailHeaderLines.selfHostedWelcome();
  const html = [
    "<!doctype html>",
    `<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${EMAIL_HEADER_HEAD}</head>`,
    `<body style="margin:0;padding:24px 16px;background-color:${EMAIL_COLORS.surface};font-family:${EMAIL_FONT_STACK};font-size:15px;line-height:1.6;color:${EMAIL_COLORS.ink}">`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;margin:0 auto;background:#FFFFFF;border:1px solid ${EMAIL_COLORS.border};border-radius:8px;border-collapse:separate;overflow:hidden;word-break:break-word;overflow-wrap:anywhere">`,
    renderEmailHeaderRow(header),
    '<tr><td style="padding:24px 32px 28px">',
    ...htmlParts,
    `<p style="margin:8px 0 0;font-size:12px;color:${EMAIL_COLORS.muted}">${PRODUCT_FOOTER_SLOT}</p>`,
    "</td></tr></table>",
    "</body></html>",
  ].join("\n");

  return { subject: WELCOME_SUBJECT, text: textLines.join("\n"), html, header };
}
