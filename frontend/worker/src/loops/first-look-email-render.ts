/** The First look email uses the run's display blocks. Fix prompts stay in the report. */
import {
  EMAIL_BUTTON,
  EMAIL_COLORS as C,
  EMAIL_FONT_STACK,
  EMAIL_HEADER_HEAD,
  emailHeaderLines,
  emailLogoImg,
  escapeHtml,
  renderEmailHeaderRow,
} from "@traceroot/core";
import { PRODUCT_FOOTER_SLOT, withProductFooter } from "@traceroot/core/email";
import {
  FIRST_LOOK_COPY,
  readFirstLookReport,
  LOOP_LIMITS,
  type FirstLookCopyVariant,
  plainReportText,
  reportItemText,
  reportItemTitle,
  type LoopRunStatus,
  type ReportBlock,
} from "@traceroot/core/loops/pure";

/** The deployment's public app address, read when an email is built. */
export const appBaseUrl = () =>
  (process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000").replace(/\/$/, "");

/** The report is asked to stay under 3,000 characters; bound what an email shows. */
const SUMMARY_CAP = 3_000;

/** Which email the run gets: its items, an all-clear, or a plain "here is the scan". */
export type FirstLookEmailVariant = FirstLookCopyVariant;

export interface FirstLookEmailInput {
  projectId: string;
  projectName: string;
  loopId: string;
  runId: string;
  /** The run's end state: "succeeded" (it recorded findings) or "quiet". */
  status: LoopRunStatus;
  /** How the agent ended: "submitted" when it finished its review. */
  agentStatus: string | null;
  summary: string | null;
  /** Every problem the run recorded (its finding keys), including those the report does not list. */
  findingCount: number;
  metadata: Record<string, unknown> | null;
  tracesRead: number;
}

/** The one reader this copy of the email goes to. */
export interface FirstLookReader {
  /** For "Hi <name>,"; null greets with "Hi,". */
  firstName: string | null;
  /** The product-email unsubscribe link for this reader's address. */
  unsubscribeUrl: string;
}

// The summary template asks for a list of healthy areas. Extra prose can
// qualify or negate a check ("insufficient evidence for cost or speed").
function allAreasHealthy(scope: string): boolean {
  const areas = new Set(
    scope
      .toLowerCase()
      .replace(/\btracing setup\b/g, "setup")
      .replace(/\b(?:bugs?|errors?)\b/g, "bugs")
      .split(/[\s,;/&.]+|\band\b/)
      .filter(Boolean),
  );
  return (
    areas.size === 5 && ["setup", "cost", "speed", "noise", "bugs"].every((area) => areas.has(area))
  );
}

function firstLookEmailVariant(
  input: FirstLookEmailInput,
  blocks: ReportBlock[],
): FirstLookEmailVariant {
  if (input.findingCount > 0) return "findings";
  // Capped runs can still submit summaries. Require an explicit conclusion,
  // evidence of review and both budgets below their limits before an all-clear.
  const calls = input.metadata?.toolCalls;
  const headline = blocks.find((b) => b.kind === "headline")?.text;
  const healthy = blocks.find((b) => b.kind === "labelled" && b.label === "Looks healthy");
  const scope = healthy?.kind === "labelled" ? healthy.text : "";
  return input.status === "quiet" &&
    input.agentStatus === "submitted" &&
    typeof calls === "number" &&
    calls > 0 &&
    calls < LOOP_LIMITS.toolCalls &&
    input.tracesRead > 0 &&
    input.tracesRead < LOOP_LIMITS.traceReads &&
    headline &&
    /^your app looks healthy(?:[.:] we (?:checked [a-z ,&]+ and )?found nothing worth fixing(?: yet)?)?\.?$/i.test(
      headline,
    ) &&
    allAreasHealthy(scope) &&
    !blocks.some((b) => b.kind === "item")
    ? "healthy"
    : "neutral";
}

const projectUrl = (projectId: string) =>
  `${appBaseUrl()}/projects/${encodeURIComponent(projectId)}`;

/** The project's Loops page, where a Loop can keep watching for the same problems. */
export function firstLookLoopsUrl(input: Pick<FirstLookEmailInput, "projectId">): string {
  return `${projectUrl(input.projectId)}/loops`;
}

export function firstLookResultsUrl(
  input: Pick<FirstLookEmailInput, "projectId" | "loopId" | "runId">,
): string {
  return `${firstLookLoopsUrl(input)}/${encodeURIComponent(input.loopId)}?report=${encodeURIComponent(input.runId)}`;
}

// Mail clients can turn a bare host in model prose into a clickable link,
// even in plain text. Break it in both parts, leaving trusted URLs alone.
function reportText(text: string | undefined): string {
  return plainReportText(text).replace(/\.(?=\p{L})/gu, ".\u200b");
}

const COPY = FIRST_LOOK_COPY.email;
const MONO = "ui-monospace,SFMono-Regular,Menlo,Consolas,monospace";

const TEXT = "font-size:15px;line-height:24px";
const paragraph = (html: string, margin = 16) =>
  `<p style="margin:${margin}px 0 0;${TEXT};color:${C.ink}">${html}</p>`;

/** The teal button of the product's email card. */
function buttonHtml(label: string, url: string): string {
  const fill = EMAIL_BUTTON.background;
  return [
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:20px 0 0;border-collapse:separate"><tr>`,
    `<td bgcolor="${fill}" style="background-color:${fill};border:1px solid ${fill};border-radius:6px">`,
    `<a href="${escapeHtml(url)}" style="display:inline-block;padding:11px 20px;color:${EMAIL_BUTTON.label};text-decoration:none;font-weight:500;font-size:14px;border-radius:6px">${escapeHtml(label)}</a>`,
    "</td></tr></table>",
  ].join("");
}

interface Built {
  variant: FirstLookEmailVariant;
  subject: string;
  /** Whether the email names every problem the run recorded (no "+N more"). */
  namesEveryFinding: boolean;
  /** The body between the greeting and the wordmark, as HTML and as text. */
  html: string[];
  text: string[];
}

/** The run's email body, before it is addressed to anyone. */
export function firstLookEmailBody(input: FirstLookEmailInput): Built {
  const blocks = readFirstLookReport(input);
  const variant = firstLookEmailVariant(input, blocks);
  const opening = COPY.opening[variant](input.projectName);
  const html = [paragraph(escapeHtml(opening), 0)];
  const text = [opening];
  let namesEveryFinding = false;
  if (variant === "findings") namesEveryFinding = pushReport(input, blocks, html, text);
  if (variant === "neutral") {
    html.push(paragraph(escapeHtml(COPY.neutralLine)));
    text.push(COPY.neutralLine);
  }
  if (blocks.length) {
    const resultsUrl = firstLookResultsUrl(input);
    html.push(buttonHtml(COPY.viewResultsButton, resultsUrl));
    text.push(`${COPY.viewResultsButton}: ${resultsUrl}`);
  }
  const { before, command, after } = COPY.closing;
  html.push(
    paragraph(
      `${escapeHtml(before)}<code style="font-family:${MONO};font-size:13px;background-color:${C.surface};border-radius:4px;padding:1px 4px">${escapeHtml(command)}</code>${escapeHtml(after)}`,
      24,
    ),
  );
  const loopsUrl = firstLookLoopsUrl(input);
  html.push(
    paragraph(
      `<a href="${escapeHtml(loopsUrl)}" style="color:${C.ink};font-weight:500;text-decoration:underline">${escapeHtml(COPY.setUpLoopLink)}</a>`,
      8,
    ),
  );
  text.push(`${before}${command}${after}\n${COPY.setUpLoopLink}: ${loopsUrl}`);
  return {
    variant,
    subject: COPY.subject[variant],
    namesEveryFinding,
    html,
    text,
  };
}

/** A findings email's report: its first line, then each item's title and text, no fix prompt. */
function pushReport(
  input: FirstLookEmailInput,
  blocks: ReportBlock[],
  html: string[],
  text: string[],
): boolean {
  const headline = reportText(blocks.find((b) => b.kind === "headline")?.text);
  // Omit oversized blocks whole. Clipping an item could change its meaning
  // or incorrectly suppress a later digest that covers it in full.
  let remaining = SUMMARY_CAP;
  if (headline && headline.length <= 160) {
    html.push(paragraph(`<strong>${escapeHtml(headline)}</strong>`));
    text.push(headline);
    remaining -= headline.length;
  }
  const items = blocks.filter((b) => b.kind === "item");
  let listed = 0;
  for (const { item } of items.slice(0, 5)) {
    const title = reportText(reportItemTitle(item));
    const body = reportText(reportItemText(item));
    const line = `${title}\n${body}`;
    if (!body || line.length > 550 || line.length > remaining) break;
    html.push(
      `<p style="margin:24px 0 0;${TEXT};color:${C.ink}"><strong>${escapeHtml(title)}</strong></p>`,
      paragraph(escapeHtml(body), 4),
    );
    text.push(line);
    remaining -= line.length;
    listed++;
  }
  if (input.findingCount > listed) {
    const more = COPY.more(input.findingCount - listed);
    html.push(paragraph(escapeHtml(more)));
    text.push(more);
  }
  return items.length === listed && listed === input.findingCount;
}

/** Subject, text and HTML of a First look run's email, addressed to one reader. */
export function buildFirstLookEmail(
  input: FirstLookEmailInput,
  reader: FirstLookReader,
  transport: "smtp" | "product" = "smtp",
) {
  const body = firstLookEmailBody(input);
  const hello = COPY.greeting(reader.firstName);
  const optOut = COPY.optOut;

  const text = [hello, "", body.text.join("\n\n"), "", `${optOut}: ${reader.unsubscribeUrl}`].join(
    "\n",
  );

  const header = emailHeaderLines.firstLook(body.variant, input.findingCount);
  const footer = `font-size:12px;line-height:18px;color:${C.muted}`;
  const html = [
    "<!doctype html>",
    `<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${EMAIL_HEADER_HEAD}</head>`,
    `<body style="margin:0;padding:24px 16px;background-color:${C.surface}">`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;margin:0 auto;color:${C.ink};background:#FFFFFF;border:1px solid ${C.border};border-radius:8px;border-collapse:separate;overflow:hidden;word-break:break-word;overflow-wrap:anywhere">`,
    renderEmailHeaderRow(header),
    `<tr><td style="padding:28px 32px;font-family:${EMAIL_FONT_STACK};${TEXT};color:${C.ink}">`,
    `<p style="margin:0 0 12px;${TEXT}">${escapeHtml(hello)}</p>`,
    ...body.html,
    `<p style="margin:32px 0 0">${emailLogoImg(30)}</p>`,
    `<p style="margin:24px 0 0;${footer}"><a href="${escapeHtml(reader.unsubscribeUrl)}" style="color:${C.muted};text-decoration:underline">${optOut}</a></p>`,
    // The provider puts the postal address here, in the opt-out line's style.
    `<p style="margin:4px 0 0;${footer}">${PRODUCT_FOOTER_SLOT}</p>`,
    "</td></tr></table>",
    "</body></html>",
  ].join("\n");

  // Product delivery fills the slot itself. SMTP bypasses that sender.
  const parts = transport === "smtp" ? withProductFooter({ text, html }) : { text, html };
  return { subject: body.subject, ...parts, header, variant: body.variant };
}
