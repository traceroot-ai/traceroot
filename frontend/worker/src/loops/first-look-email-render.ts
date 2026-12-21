/**
 * The First look email: one message, sent once per project, that carries the
 * First look run's own report (its summary). The report is read with
 * parseReport (@traceroot/core/loops), and every piece of it is cleaned like
 * finding text and HTML-escaped; no link is ever made from it.
 *
 * It is a product email in the product's email card, built from the card's
 * own parts (header row, colours, button, wordmark, the product footer slot):
 * the header, "Hi <name>,", plain paragraphs, the opt-out line. It is signed by
 * no one: First look is a Loop, not a person.
 *
 * Each item shows its title and its text. The report's fix prompts are left
 * out, in both parts: how to deliver them is still open. The email has one
 * button, "View the results", to the run's Loop's signals on the Signals page
 * (or its Loop page when there are none to show).
 *
 * Every link is built from NEXT_PUBLIC_APP_URL, the deployment's public app
 * address.
 */
import { EMAIL_BUTTON, EMAIL_COLORS as C, escapeHtml } from "@traceroot/core";
import {
  FIRST_LOOK_COPY,
  parseReport,
  plainReportText,
  reportItemText,
  reportItemTitle,
  type LoopRunStatus,
  type ReportBlock,
} from "@traceroot/core/loops";

/** The deployment's public app address, read when an email is built. */
export const appBaseUrl = () => process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";

/** The report is asked to stay under 3,000 characters; bound what an email shows. */
const SUMMARY_CAP = 6_000;

/** Which email the run gets: its items, an all-clear, or a plain "here is the scan". */
export type FirstLookEmailVariant = "findings" | "healthy" | "neutral";

export interface FirstLookEmailInput {
  projectId: string;
  projectName: string;
  loopId: string;
  /** The Loop's name, as the Signals page's Loop filter takes it. */
  loopName: string;
  runId: string;
  /** The run's end state: "succeeded" (it recorded findings) or "quiet". */
  status: LoopRunStatus;
  /** How the agent ended: "submitted" when it finished its review. */
  agentStatus: string | null;
  summary: string | null;
  /** Every problem the run recorded (its finding keys), including those the report does not list. */
  findingCount: number;
  /** Whether this deployment turns findings into signals (signalsAvailable). */
  signalsAvailable: boolean;
}

/** The one reader this copy of the email goes to. */
export interface FirstLookReader {
  /** For "Hi <name>,"; null greets with "Hi,". */
  firstName: string | null;
  /** The product-email unsubscribe link for this reader's address. */
  unsubscribeUrl: string;
}

export function firstLookEmailVariant(
  input: Pick<FirstLookEmailInput, "status" | "agentStatus" | "findingCount">,
  /** Numbered items the report lists. */
  listedItems: number,
): FirstLookEmailVariant {
  if (input.findingCount > 0) return "findings";
  // Only a review that ran to its end, recorded nothing and lists nothing to
  // fix may call the setup healthy; anything else gets neutral wording.
  return input.status === "quiet" && input.agentStatus === "submitted" && listedItems === 0
    ? "healthy"
    : "neutral";
}

const projectUrl = (projectId: string) =>
  `${appBaseUrl()}/projects/${encodeURIComponent(projectId)}`;

/** The project's Loops page, where a Loop can keep watching for the same problems. */
export function firstLookLoopsUrl(input: Pick<FirstLookEmailInput, "projectId">): string {
  return `${projectUrl(input.projectId)}/loops`;
}

/** The run's Loop page: its runs and their summaries. */
export function firstLookLoopUrl(input: Pick<FirstLookEmailInput, "projectId" | "loopId">): string {
  return `${firstLookLoopsUrl(input)}/${encodeURIComponent(input.loopId)}`;
}

/**
 * Where "View the results" leads: the Signals page filtered to the run's Loop,
 * the same link the app's Loops table makes (loopSignalsHref in the UI). The
 * Loop page when the run recorded nothing, or when this deployment turns no
 * finding into a signal (signals need their model key).
 */
export function firstLookResultsUrl(
  input: Pick<
    FirstLookEmailInput,
    "projectId" | "loopId" | "loopName" | "findingCount" | "signalsAvailable"
  >,
): string {
  if (input.findingCount === 0 || !input.signalsAvailable) return firstLookLoopUrl(input);
  const params = new URLSearchParams({
    filters: JSON.stringify([{ field: "loop", op: "in", value: [input.loopName] }]),
  });
  return `${projectUrl(input.projectId)}/signals?${params}`;
}

/**
 * Model-written text for the HTML part: escaped, and with a zero-width space
 * after each dot that leads into letters, so mail clients do not turn a host
 * in it ("site.example/login") into a link. The report's text comes from
 * traces anyone can write to. The break is invisible; the HTML part carries
 * no prompt to paste, and the plain-text part keeps the text as written.
 */
function reportHtml(text: string): string {
  return escapeHtml(text).replace(/\.(?=[A-Za-z])/g, ".&#8203;");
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
  let summary = plainReportText(input.summary);
  if (summary.length > SUMMARY_CAP) summary = `${summary.slice(0, SUMMARY_CAP - 1).trimEnd()}…`;
  const blocks: ReportBlock[] = summary ? parseReport(summary) : [];
  const listed = blocks.filter((b) => b.kind === "item").length;
  const variant = firstLookEmailVariant(input, listed);
  const opening = COPY.opening[variant](input.projectName);

  const html = [paragraph(escapeHtml(opening), 0)];
  const text = [opening];
  if (variant === "findings") pushReport(input, blocks, listed, html, text);
  if (variant === "neutral") {
    html.push(paragraph(escapeHtml(COPY.neutralLine)));
    text.push(COPY.neutralLine);
  }
  // The one button; an all-clear has nothing to look at.
  if (variant !== "healthy") {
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
      `<a href="${escapeHtml(loopsUrl)}" style="color:${EMAIL_BUTTON.background};font-weight:500">${escapeHtml(COPY.setUpLoopLink)}</a>`,
      8,
    ),
  );
  text.push(`${before}${command}${after}\n${COPY.setUpLoopLink}: ${loopsUrl}`);
  return {
    variant,
    subject: COPY.subject[variant],
    namesEveryFinding: variant === "findings" && listed >= input.findingCount,
    html,
    text,
  };
}

/** A findings email's report: its first line, then each item's title and text, no fix prompt. */
function pushReport(
  input: FirstLookEmailInput,
  blocks: ReportBlock[],
  listed: number,
  html: string[],
  text: string[],
): void {
  const n = input.findingCount;
  const more = n > listed ? COPY.more(n - listed) : null;
  const lastItem = blocks.map((b) => b.kind).lastIndexOf("item");
  for (const [index, block] of blocks.entries()) {
    switch (block.kind) {
      case "headline":
        html.push(paragraph(`<strong>${reportHtml(block.text)}</strong>`));
        text.push(block.text);
        break;
      case "heading":
        // The items follow the first line directly, in both parts.
        break;
      case "item": {
        const { item } = block;
        const title = reportItemTitle(item);
        const body = reportItemText(item);
        html.push(
          `<p style="margin:24px 0 0;${TEXT};color:${C.ink}"><strong>${reportHtml(title)}</strong></p>`,
          paragraph(reportHtml(body), 4),
        );
        text.push([title, body].filter(Boolean).join("\n"));
        if (index === lastItem && more) {
          html.push(paragraph(escapeHtml(more), 20));
          text.push(more);
        }
        break;
      }
      case "labelled":
        html.push(
          paragraph(`<strong>${escapeHtml(block.label)}:</strong> ${reportHtml(block.text)}`, 24),
        );
        text.push(`${block.label}: ${block.text}`);
        break;
      case "paragraph":
        html.push(
          `<p style="margin:16px 0 0;${TEXT};color:${C.muted}">${reportHtml(block.lines.join(" "))}</p>`,
        );
        text.push(block.lines.join(" "));
        break;
    }
  }
  if (more && lastItem === -1) {
    html.push(paragraph(escapeHtml(more)));
    text.push(more);
  }
}
