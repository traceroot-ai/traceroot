/** Pure First look report parsing and storage, shared by the worker and the app. */
import { z } from "zod";
import type { LoopRunDto } from "./contracts.ts";

// Markup is a known HTML element, or any tag that carries an attribute. A bare
// <void> or <order_id> is not: generics and placeholders are code the reader needs.
const HTML_ELEMENTS =
  "a|abbr|address|area|article|aside|audio|b|base|bdi|bdo|blockquote|body|br|button|canvas|" +
  "caption|cite|code|col|colgroup|data|datalist|dd|del|details|dfn|dialog|div|dl|dt|em|embed|" +
  "fieldset|figcaption|figure|footer|form|h[1-6]|head|header|hgroup|hr|html|i|iframe|img|input|" +
  "ins|kbd|label|legend|li|link|main|map|mark|menu|meta|meter|nav|noscript|object|ol|optgroup|" +
  "option|output|p|picture|pre|progress|q|rp|rt|ruby|s|samp|script|search|section|select|slot|" +
  "small|source|span|strong|style|sub|summary|sup|svg|table|tbody|td|template|textarea|tfoot|" +
  "th|thead|time|title|tr|track|u|ul|var|video|wbr";
const MARKUP = new RegExp(
  `</?(?:${HTML_ELEMENTS})(?![\\w:-])\\s*/?>|</?[a-zA-Z][\\w:-]*\\s+[a-zA-Z_:][\\w:.-]*\\s*=[^<>]*>`,
  "g",
);

/**
 * Unlike plainFindingText, this matches tags narrowly so comparisons
 * such as "a < b" survive. URL removal stops before quotes, brackets and
 * parentheses. We also strip heading prefixes, bold markers (**) and
 * backticks, and normalize line breaks.
 * Renderers still need to escape the resulting text.
 */
export function plainReportText(value: unknown): string {
  return (
    String(value ?? "")
      .replace(/\r\n?/g, "\n")
      // Preserves x<limit && y>0, Array<User> and <order_id>.
      .replace(MARKUP, " ")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      // A URL ends at whitespace, a quote, a bracket or a parenthesis, so the
      // text around it survives. Bare "www." hosts go too: mail clients link
      // them, and the text comes from traces anyone can write to.
      .replace(/\b(?:https?|ftp):\/\/[^\s"'<>()[\]]+/gi, "")
      .replace(/\bwww\.[^\s"'<>()[\]]+/gi, "")
      // Strip paired bold marks without deleting exponentiation in a fix.
      .replace(/(?<!\w)\*\*(?!\s)([^*\n]+)(?<!\s)\*\*(?!\w)|`/g, "$1")
      .replace(/^#{1,6}[ \t]+/gm, "")
      .replace(/[ \t]+/g, " ")
      .replace(/ *\n */g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );
}

const reportItem = z.object({
  number: z.string(),
  area: z.string().nullable(),
  lines: z.array(z.string()),
  /** Empty when the prompt is absent or its boundaries are unclear. */
  fix: z.array(z.string()),
});
export type ReportItem = z.infer<typeof reportItem>;

const reportBlock = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("headline"), text: z.string() }),
  z.object({ kind: z.literal("heading"), text: z.string() }),
  z.object({ kind: z.literal("item"), item: reportItem }),
  z.object({ kind: z.literal("labelled"), label: z.string(), text: z.string() }),
  z.object({ kind: z.literal("paragraph"), lines: z.array(z.string()) }),
]);
export type ReportBlock = z.infer<typeof reportBlock>;

const savedReport = z.object({ version: z.literal(1), blocks: z.array(reportBlock).min(1) });

const ITEM_START = /^(\d{1,2})[.)]\s(.*)$/;
const FIX_PROMPT = /\bfix prompt\s*:\s*/i;
const AREA = /^\[([A-Za-z][A-Za-z /&-]{0,23})\]\s*/;
const HEADING = /^what to fix first:?$/i;
const LABELLED = /^looks healthy:(.*)$/i;
/** A prompt itself may contain labels such as "Verify:" or numbered steps. */
const REPORT_FOOTER = /^(?:also recorded|main limit|limitations?):/i;

// Only label-shaped markers should truncate a report.
const PROMPT_MARKER = /\bfix[\s_-]*prompts?\s*[:：–—-]|^fix[\s_-]*prompts?$/im;
// An unlabelled scope note may follow a prompt without the usual healthy section.
const SCOPE_NOTE =
  /^(?:only (?:\d+|one|a few|a single)\b|(?:this|the) (?:review|sample|scope|window|coverage|evidence)\b)/i;
const ambiguousPromptLine = (line: string, index: number) =>
  PROMPT_MARKER.test(line) || ITEM_START.test(line) || (index > 0 && SCOPE_NOTE.test(line));

/** Split the cleaned report into the blocks the email lays out. */
export function parseReport(summary: string): ReportBlock[] {
  const blocks: ReportBlock[] = [];
  let item: ReportItem | null = null;
  let paragraph: string[] | null = null;
  let inPrompt = false;
  const close = () => {
    if (item) {
      if (!item.lines.length || item.fix.some(ambiguousPromptLine)) item.fix = [];
      blocks.push({ kind: "item", item });
    }
    if (paragraph) blocks.push({ kind: "paragraph", lines: paragraph });
    item = null;
    paragraph = null;
    inPrompt = false;
  };
  const addToItem = (target: ReportItem, line: string) => {
    if (inPrompt) {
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
    inPrompt = true;
    if (before) target.lines.push(before);
    if (after) target.fix.push(after);
  };

  const lines = summary.split("\n").map((line) => line.trim());
  const hasOwnPrompt = (start: number) => {
    for (let i = start; i < lines.length; i++) {
      const line = lines[i]!;
      if (i > start && (ITEM_START.test(line) || LABELLED.test(line) || HEADING.test(line))) break;
      if (FIX_PROMPT.test(line)) return true;
    }
    return false;
  };
  let blankAfterItem = false;
  for (const [index, line] of lines.entries()) {
    if (!line) {
      // A prompt can start or continue after a blank line.
      if (item) blankAfterItem = !inPrompt;
      else close();
      continue;
    }
    if (blankAfterItem && line.search(FIX_PROMPT) !== 0) close();
    blankAfterItem = false;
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
      blocks.push({ kind: "labelled", label: "Looks healthy", text: labelled[1]!.trimStart() });
      continue;
    }
    const start = ITEM_START.exec(line);
    if (start) {
      const rest = start[2]!.trimStart();
      const area = AREA.exec(rest);
      if (item && inPrompt) {
        // Numbered steps can have bracketed labels too. Resume only at a clear next finding.
        const consecutive = Number(start[1]) === Number(item.number) + 1;
        const ambiguous = !area || !item.fix.length || item.fix.some(ambiguousPromptLine);
        if (!consecutive || (ambiguous && !hasOwnPrompt(index))) {
          item.fix.push(line);
          continue;
        }
      }
      close();
      item = { number: start[1]!, area: area?.[1] ?? null, lines: [], fix: [] };
      addToItem(item, area ? rest.slice(area[0].length) : rest);
      continue;
    }
    if (item && inPrompt && REPORT_FOOTER.test(line)) close();
    if (item) {
      addToItem(item, line);
      continue;
    }
    paragraph ??= [];
    paragraph.push(line);
  }
  close();
  // On a malformed marker keep only the safe prefix. Never fall back to the raw summary.
  const unbound = blocks.findIndex((block) => PROMPT_MARKER.test(displayText(block)));
  if (unbound !== -1) blocks.length = unbound;
  return blocks;
}

/** "1. Cost": the number and area that head an item. */
export function reportItemTitle(item: ReportItem): string {
  return item.area ? `${item.number}. ${item.area}` : `${item.number}.`;
}

/** The item's text, one line. */
export function reportItemText(item: ReportItem): string {
  return item.lines.join(" ").trim();
}

/** Keep the numbered plain-text format for existing summary readers, without prompt lines. */
function displayText(block: ReportBlock): string {
  switch (block.kind) {
    case "headline":
      return block.text;
    case "heading":
      return `${block.text}:`;
    case "item": {
      const { number, area, lines } = block.item;
      return `${number}. ${area ? `[${area}] ` : ""}${lines.join("\n")}`.trimEnd();
    }
    case "labelled":
      return `${block.label}: ${block.text}`;
    case "paragraph":
      return block.lines.join("\n");
  }
}

/** A prompt outside a finding must never become a headline or ordinary email paragraph. */
export function buildFirstLookReport(summary: string): {
  summary: string;
  reportV1: z.infer<typeof savedReport>;
} {
  const blocks = parseReport(plainReportText(summary));
  if (!blocks.length) blocks.push({ kind: "headline", text: "First look finished." });
  return {
    summary: blocks.map(displayText).join("\n"),
    reportV1: { version: 1, blocks },
  };
}

/** Older runs have only the agent's original summary. Never rewrite them on read. */
export function readFirstLookReport(run: Pick<LoopRunDto, "metadata" | "summary">): ReportBlock[] {
  const saved = savedReport.safeParse(run.metadata?.reportV1);
  if (saved.success) return saved.data.blocks;
  return run.summary?.trim() ? buildFirstLookReport(run.summary).reportV1.blocks : [];
}
