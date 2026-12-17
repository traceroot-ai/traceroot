/**
 * The First look email: one message, sent once per project, that carries the
 * First look run's own report (its summary) to someone who is new to tracing.
 * The summary is model-written plain text in the First look report format: a
 * headline, "What to fix first:" with numbered items (each "[Area] ..." and a
 * "Fix prompt: ..." line), "Looks healthy: ...", and a closing limit sentence.
 * Every piece of it is cleaned like finding text and HTML-escaped; no link is
 * ever made from it.
 */
import { EMAIL_COLORS as C, emailHeaderLines, escapeHtml, renderEmailCard } from "@traceroot/core";
import type { LoopRunStatus } from "@traceroot/core/loops";

const APP_BASE_URL = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";

/** The report is asked to stay under 3,000 characters; bound what an email shows. */
const SUMMARY_CAP = 6_000;
const MONO = "'Geist Mono', SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace";

/** Which email the run gets: its items, an all-clear, or a plain "here is the review". */
export type FirstLookEmailVariant = "findings" | "healthy" | "neutral";

export interface FirstLookEmailInput {
  projectId: string;
  projectName: string;
  loopId: string;
  /** The run's end state: "succeeded" (it recorded findings) or "quiet". */
  status: LoopRunStatus;
  /** How the agent ended: "submitted" when it finished its review. */
  agentStatus: string | null;
  summary: string | null;
  /** Every problem the run recorded (its finding keys), including those the report does not list. */
  findingCount: number;
  /** Whether the project's Signals page has something to show; else the button opens the run's page. */
  signalsAvailable: boolean;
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

/**
 * Plain text: no HTML tags, no links (a markdown link keeps its label), no
 * bold or code marks, trimmed. The cleaning finding text gets when a Loop
 * records it (plainFindingText in the agent's loop tools), except that a tag
 * must look like one, so "a < b" and "step -> step" in a long report survive,
 * and bare "www." hosts are kept.
 */
export function plainReportText(value: unknown): string {
  return (
    String(value ?? "")
      .replace(/\r\n?/g, "\n")
      // Tags only: a bare "<" or "->" in the text stays, and is escaped later.
      .replace(/<\/?[A-Za-z!][^<>\n]*>/g, " ")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      // A scheme URL ends at whitespace, a quote, a bracket or a parenthesis,
      // so the text around it survives. A bare host ("www.site.com") stays:
      // it is often the point of the sentence, and is escaped like the rest.
      .replace(/\b(?:https?|ftp):\/\/[^\s"'<>()[\]]+/gi, "")
      .replace(/\*\*|`/g, "")
      .replace(/^#{1,6}[ \t]+/gm, "")
      .replace(/[ \t]+/g, " ")
      .replace(/ *\n */g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );
}

interface ReportItem {
  number: string;
  area: string | null;
  /** What they saw and what they get, one entry per line. */
  lines: string[];
  /** The ready-to-paste prompt, one entry per line; empty when the item has none. */
  fix: string[];
}

type ReportBlock =
  | { kind: "headline"; text: string }
  | { kind: "heading"; text: string }
  | { kind: "item"; item: ReportItem }
  | { kind: "labelled"; label: string; text: string }
  | { kind: "paragraph"; lines: string[] };

const ITEM_START = /^(\d{1,2})[.)]\s+(.*)$/;
const FIX_PROMPT = /\bfix prompt:\s*/i;
const AREA = /^\[([A-Za-z][A-Za-z /&-]{0,23})\]\s*/;
const HEADING = /^what to fix first:?$/i;
const LABELLED = /^(looks healthy):\s*(.*)$/i;

/** Split the cleaned report into the blocks the email lays out. */
export function parseReport(summary: string): ReportBlock[] {
  const blocks: ReportBlock[] = [];
  let item: ReportItem | null = null;
  let paragraph: string[] | null = null;
  const close = () => {
    if (item) blocks.push({ kind: "item", item });
    if (paragraph) blocks.push({ kind: "paragraph", lines: paragraph });
    item = null;
    paragraph = null;
  };
  const addToItem = (target: ReportItem, line: string) => {
    if (target.fix.length > 0) {
      target.fix.push(line);
      return;
    }
    const at = line.search(FIX_PROMPT);
    if (at === -1) {
      target.lines.push(line);
      return;
    }
    const before = line.slice(0, at).trim();
    const after = line.slice(at).replace(FIX_PROMPT, "").trim();
    if (before) target.lines.push(before);
    if (after) target.fix.push(after);
  };

  for (const raw of summary.split("\n")) {
    const line = raw.trim();
    if (!line) {
      close();
      continue;
    }
    if (blocks.length === 0 && !item && !paragraph) {
      blocks.push({ kind: "headline", text: line });
      continue;
    }
    if (HEADING.test(line)) {
      close();
      blocks.push({ kind: "heading", text: "What to fix first" });
      continue;
    }
    const labelled = LABELLED.exec(line);
    if (labelled) {
      close();
      blocks.push({ kind: "labelled", label: "Looks healthy", text: labelled[2]! });
      continue;
    }
    const start = ITEM_START.exec(line);
    if (start) {
      close();
      const rest = start[2]!;
      const area = AREA.exec(rest);
      const next: ReportItem = {
        number: start[1]!,
        area: area ? area[1]! : null,
        lines: [],
        fix: [],
      };
      addToItem(next, area ? rest.slice(area[0].length) : rest);
      item = next;
      continue;
    }
    if (item) {
      addToItem(item, line);
      continue;
    }
    paragraph ??= [];
    paragraph.push(line);
  }
  close();
  return blocks;
}

const lines = (parts: readonly string[]) => parts.map(escapeHtml).join("<br/>");

function itemHtml(item: ReportItem): string {
  const area = item.area
    ? `<span style="display: inline-block; padding: 0 6px; margin-right: 6px; border: 1px solid ${C.border}; border-radius: 4px; color: ${C.muted}; font-size: 12px; font-weight: 600; letter-spacing: 0.2px;">${escapeHtml(item.area)}</span>`
    : "";
  const fix =
    item.fix.length === 0
      ? ""
      : `
            <p style="margin: 10px 0 4px 0; color: ${C.muted}; font-size: 12px; font-weight: 600;">Fix prompt (paste it into your coding assistant)</p>
            <table cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color: ${C.surface}; border-left: 3px solid ${C.accent};">
              <tr><td class="mono" style="padding: 10px 12px; font-family: ${MONO}; font-size: 13px; line-height: 1.55; color: ${C.ink};">${lines(item.fix)}</td></tr>
            </table>`;
  return `
      <tr>
        <td style="padding: 0 40px 20px 40px;">
          <table cellpadding="0" cellspacing="0" border="0" width="100%">
            <tr>
              <td valign="top" width="28" style="width: 28px; padding: 0; color: ${C.ink}; font-size: 15px; font-weight: 600; line-height: 1.6;">${escapeHtml(item.number)}.</td>
              <td valign="top" style="padding: 0;">
            <p style="margin: 0; color: ${C.ink}; font-size: 14px; line-height: 1.6;">${area}${lines(item.lines)}</p>${fix}
              </td>
            </tr>
          </table>
        </td>
      </tr>`;
}

function blockHtml(block: ReportBlock): string {
  const row = (inner: string, bottom = 16) =>
    `
      <tr>
        <td style="padding: 0 40px ${bottom}px 40px;">${inner}</td>
      </tr>`;
  switch (block.kind) {
    case "headline":
      return row(
        `<p style="margin: 0; color: ${C.ink}; font-size: 15px; font-weight: 600; line-height: 1.6;">${escapeHtml(block.text)}</p>`,
        20,
      );
    case "heading":
      return row(
        `<p style="margin: 4px 0 0 0; color: ${C.ink}; font-size: 13px; font-weight: 600; letter-spacing: 0.3px; text-transform: uppercase;">${escapeHtml(block.text)}</p>`,
        12,
      );
    case "item":
      return itemHtml(block.item);
    case "labelled":
      return row(
        `<p style="margin: 0; color: ${C.ink}; font-size: 14px; line-height: 1.6;"><strong>${escapeHtml(block.label)}:</strong> ${escapeHtml(block.text)}</p>`,
      );
    case "paragraph":
      return row(
        `<p style="margin: 0; color: ${C.muted}; font-size: 14px; line-height: 1.6;">${lines(block.lines)}</p>`,
      );
  }
}

/** Where "See the details" leads: the project's Signals page, or the run's page when signals are off. */
export function firstLookDetailsUrl(
  input: Pick<FirstLookEmailInput, "projectId" | "loopId" | "signalsAvailable">,
): string {
  const project = `${APP_BASE_URL}/projects/${encodeURIComponent(input.projectId)}`;
  return input.signalsAvailable
    ? `${project}/signals`
    : `${project}/loops/${encodeURIComponent(input.loopId)}`;
}

const COPY: Record<
  FirstLookEmailVariant,
  {
    subject: (n: number) => string;
    title: (n: number) => string;
    intro: (project: string) => string;
  }
> = {
  findings: {
    subject: (n) =>
      `Your first TraceRoot review: ${n} ${n === 1 ? "way" : "ways"} to improve your agent`,
    title: (n) => `${n} ${n === 1 ? "way" : "ways"} to improve your agent`,
    intro: (project) =>
      `We looked at the first traces your app sent to the ${project} project. Here is what to fix first; each fix comes with a prompt you can paste into your coding assistant.`,
  },
  healthy: {
    subject: () => "Your first TraceRoot review: your setup looks good",
    title: () => "Your setup looks good",
    intro: () =>
      "We reviewed your first traces and your setup looks good. Here is what we checked.",
  },
  neutral: {
    subject: () => "Your first TraceRoot review is ready",
    title: () => "Your first review is ready",
    intro: (project) =>
      `We reviewed the first traces your app sent to the ${project} project. Here is what we found.`,
  },
};

/** Subject, text and HTML of a First look run's email. */
export function buildFirstLookEmail(input: FirstLookEmailInput): {
  subject: string;
  text: string;
  html: string;
  variant: FirstLookEmailVariant;
} {
  let summary = plainReportText(input.summary);
  if (summary.length > SUMMARY_CAP) summary = `${summary.slice(0, SUMMARY_CAP - 1).trimEnd()}…`;
  const blocks = summary ? parseReport(summary) : [];
  const listed = blocks.filter((b) => b.kind === "item").length;
  const variant = firstLookEmailVariant(input, listed);
  const n = input.findingCount;
  const copy = COPY[variant];
  const more = variant === "findings" && n > listed ? `+${n - listed} more in TraceRoot.` : null;
  const detailsUrl = firstLookDetailsUrl(input);
  const intro = copy.intro(input.projectName);
  const footerSentence = `You are receiving this one-time review because email notifications are on for the ${input.projectName} project on TraceRoot.`;
  const manageUrl = `${APP_BASE_URL}/projects/${encodeURIComponent(input.projectId)}/settings/notifications`;

  // "+K more" goes right after the last numbered item, or after the report.
  const lastItem = blocks.map((b) => b.kind).lastIndexOf("item");
  const moreHtml = more
    ? `
      <tr>
        <td style="padding: 0 40px 16px 68px;">
          <p style="margin: 0; color: ${C.muted}; font-size: 14px;">${escapeHtml(more)}</p>
        </td>
      </tr>`
    : "";
  const body = blocks.map(blockHtml);
  body.splice(lastItem === -1 ? body.length : lastItem + 1, 0, moreHtml);

  const text = [
    intro,
    "",
    summary,
    ...(more ? ["", more] : []),
    "",
    `See the details: ${detailsUrl}`,
  ];
  text.push("", footerSentence, `Manage notifications: ${manageUrl}`);

  const html = renderEmailCard({
    header: emailHeaderLines.firstLook(variant, n),
    title: escapeHtml(copy.title(n)),
    bodyHtml: `
      <tr>
        <td style="padding: 0 40px 20px 40px;">
          <p style="margin: 0; color: ${C.ink}; font-size: 15px; line-height: 1.6;">${escapeHtml(intro)}</p>
        </td>
      </tr>${body.join("")}
      <tr><td style="padding: 0 0 12px 0;"></td></tr>`,
    buttonLabel: "See the details",
    buttonUrl: escapeHtml(detailsUrl),
    footerText: `${escapeHtml(footerSentence)} <a href="${escapeHtml(manageUrl)}" style="color: ${C.muted}; text-decoration: underline;">Manage notifications</a>`,
  });
  return { subject: copy.subject(n), text: text.join("\n"), html, variant };
}
