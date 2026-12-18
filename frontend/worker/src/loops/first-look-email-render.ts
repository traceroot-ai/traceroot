/**
 * The First look email: one message, sent once per project, that carries the
 * First look run's own report (its summary) to someone who is new to tracing.
 * The summary is model-written plain text in the First look report format: a
 * headline, "What to fix first:" with numbered items (each "[Area] ..." and a
 * "Fix prompt: ..." line), "Looks healthy: ...", and a closing limit sentence.
 * Every piece of it is cleaned like finding text and HTML-escaped; no link is
 * ever made from it.
 *
 * It is a founder-signed product email, laid out by the same renderer as the
 * welcome email (renderFounderEmail in @traceroot/core/email/founder): the card
 * header, "Hi <name>,", plain paragraphs, each fix prompt as a command block,
 * one button, the sign-off, the wordmark and the product-email opt-out line.
 */
import { emailHeaderLines } from "@traceroot/core";
import { renderFounderEmail, type FounderEmailCopy } from "@traceroot/core/email/founder";
import type { LoopRunStatus } from "@traceroot/core/loops";

const APP_BASE_URL = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";

/** The report is asked to stay under 3,000 characters; bound what an email shows. */
const SUMMARY_CAP = 6_000;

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
/** A line led by a short label ("Also recorded: ...", "Main limit: ..."): it ends a fix prompt. */
const LABEL_LINE = /^[A-Z][A-Za-z]*(?: [A-Za-z]+){0,2}:\s/;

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
    if (item && item.fix.length > 0 && LABEL_LINE.test(line)) close();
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

/** Where "See the details" leads: the project's Signals page, or the run's page when signals are off. */
export function firstLookDetailsUrl(
  input: Pick<FirstLookEmailInput, "projectId" | "loopId" | "signalsAvailable">,
): string {
  const project = `${APP_BASE_URL}/projects/${encodeURIComponent(input.projectId)}`;
  return input.signalsAvailable
    ? `${project}/signals`
    : `${project}/loops/${encodeURIComponent(input.loopId)}`;
}

/** The project's Loops page, where a Loop can keep watching for the same problems. */
export function firstLookLoopsUrl(input: Pick<FirstLookEmailInput, "projectId">): string {
  return `${APP_BASE_URL}/projects/${encodeURIComponent(input.projectId)}/loops`;
}

/**
 * The fixed ending of every fix prompt, added here and not by the model, so it
 * is the same in every email and the link is always ours. Loops are on every
 * plan (Free has a monthly run cap), so it names no plan.
 */
export function fixPromptEnding(loopsUrl: string): string {
  return (
    "When you're done, show me a short before and after: what my TraceRoot traces showed " +
    "before this change and what they'll show now. Then tell me in one line how a TraceRoot " +
    `Loop could keep watching for problems like this and suggest the next fix: ${loopsUrl}`
  );
}

/**
 * Text the founder format must show as written: it reads `[label](url)` as a
 * link and backticks as code, so the project's name and everything taken from
 * the report stay plain, whatever plainReportText left (a nested link leaves
 * an outer one behind).
 */
const literal = (text: string) => text.replace(/\]\(/g, "] (").replace(/`/g, "'");

/** A command block of the founder email format: every line indented four spaces. */
const commandBlock = (lines: readonly string[]) => lines.map((line) => `    ${line}`).join("\n");

const COPY: Record<
  FirstLookEmailVariant,
  { subject: (n: number) => string; intro: (project: string) => string }
> = {
  findings: {
    subject: (n) =>
      `Your first TraceRoot review: ${n} ${n === 1 ? "way" : "ways"} to improve your agent`,
    intro: (project) =>
      `We looked at the first traces your app sent to the ${project} project. Here is what to fix first; each fix comes with a prompt you can paste into your coding assistant.`,
  },
  healthy: {
    subject: () => "Your first TraceRoot review: your setup looks good",
    intro: () =>
      "We reviewed your first traces and your setup looks good. Here is what we checked.",
  },
  neutral: {
    subject: () => "Your first TraceRoot review is ready",
    intro: (project) =>
      `We reviewed the first traces your app sent to the ${project} project. Here is what we found.`,
  },
};

/** The run's email as founder email copy, before it is addressed to anyone. */
export function firstLookEmailCopy(input: FirstLookEmailInput): {
  copy: FounderEmailCopy;
  variant: FirstLookEmailVariant;
} {
  let summary = plainReportText(input.summary);
  if (summary.length > SUMMARY_CAP) summary = `${summary.slice(0, SUMMARY_CAP - 1).trimEnd()}…`;
  const blocks = summary ? parseReport(summary) : [];
  const listed = blocks.filter((b) => b.kind === "item").length;
  const variant = firstLookEmailVariant(input, listed);
  const n = input.findingCount;
  const more = variant === "findings" && n > listed ? `+${n - listed} more in TraceRoot.` : null;
  const ending = fixPromptEnding(firstLookLoopsUrl(input));

  const report: string[] = [];
  const lastItem = blocks.map((b) => b.kind).lastIndexOf("item");
  let afterLastItem: number | null = null;
  for (const [index, block] of blocks.entries()) {
    switch (block.kind) {
      case "headline":
        report.push(block.text);
        break;
      case "heading":
        report.push(`${block.text}:`);
        break;
      case "item": {
        const { item } = block;
        const area = item.area ? `${item.area}: ` : "";
        report.push(`${item.number}. ${area}${item.lines.join(" ")}`.trimEnd());
        if (item.fix.length > 0) {
          report.push("Fix prompt:");
          report.push(commandBlock([...item.fix, ending]));
        }
        if (index === lastItem) afterLastItem = report.length;
        break;
      }
      case "labelled":
        report.push(`${block.label}: ${block.text}`);
        break;
      case "paragraph":
        report.push(block.lines.join(" "));
        break;
    }
  }
  // "+K more" goes right after the last numbered item, or after the report.
  if (more) report.splice(afterLastItem ?? report.length, 0, more);

  return {
    variant,
    copy: {
      subject: COPY[variant].subject(n),
      paragraphs: [COPY[variant].intro(literal(input.projectName)), ...report.map(literal)],
      button: { label: "See the details", url: firstLookDetailsUrl(input) },
    },
  };
}

/** Subject, text and HTML of a First look run's email, addressed to one reader. */
export function buildFirstLookEmail(
  input: FirstLookEmailInput,
  reader: FirstLookReader,
): { subject: string; text: string; html: string; variant: FirstLookEmailVariant } {
  const { copy, variant } = firstLookEmailCopy(input);
  const email = renderFounderEmail(copy, {
    firstName: reader.firstName,
    unsubscribeUrl: reader.unsubscribeUrl,
    header: emailHeaderLines.firstLook(variant, input.findingCount),
  });
  return { ...email, variant };
}
