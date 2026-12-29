/** Pure First look report parsing and storage, shared by the worker and the app. */
import { z } from "zod";
import type { LoopRunDto } from "./contracts.ts";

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
      // Require a tag name followed by a close or an attribute assignment. Preserve x<limit && y>0.
      .replace(/<\/?[a-z][\w:-]*(?:[ \t]+[a-z_:][\w:.-]*[ \t]*=[^<>\n]*)?\/?>/gi, " ")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      // A URL ends at whitespace, a quote, a bracket or a parenthesis, so the
      // text around it survives. Bare "www." hosts go too: mail clients link
      // them, and the text comes from traces anyone can write to.
      .replace(/\b(?:https?|ftp):\/\/[^\s"'<>()[\]]+/gi, "")
      .replace(/\bwww\.[^\s"'<>()[\]]+/gi, "")
      .replace(/\*\*|`/g, "")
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

const PROMPT_MARKER = /\bfix[\s_-]*prompts?\b/i;
// An unlabelled scope note may follow a prompt without the usual healthy section.
const SCOPE_NOTE =
  /^(?:only (?:\d+|one|a few|a single)\b|(?:this|the) (?:review|sample|scope|window|coverage|evidence)\b)/i;

/** Split the cleaned report into the blocks the email lays out. */
export function parseReport(summary: string): ReportBlock[] {
  const blocks: ReportBlock[] = [];
  let item: ReportItem | null = null;
  let paragraph: string[] | null = null;
  /** Items whose "Fix prompt:" ended its line: the prompt starts on the next one. */
  const fixOpened = new WeakSet<ReportItem>();
  const inFixPrompt = (target: ReportItem) => target.fix.length > 0 || fixOpened.has(target);
  const close = () => {
    if (item) blocks.push({ kind: "item", item });
    if (paragraph) blocks.push({ kind: "paragraph", lines: paragraph });
    item = null;
    paragraph = null;
  };
  const addToItem = (target: ReportItem, line: string) => {
    if (inFixPrompt(target)) {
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
    else fixOpened.add(target);
  };

  let blankAfterItem = false;
  for (const raw of summary.split("\n")) {
    const line = raw.trim();
    if (!line) {
      // A prompt can start or continue after a blank line.
      if (item) blankAfterItem = !inFixPrompt(item);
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
      if (item && inFixPrompt(item) && !area) {
        // A numbered instruction must not become a finding in the display summary.
        item.fix.push(line);
        continue;
      }
      close();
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
    if (item && inFixPrompt(item) && REPORT_FOOTER.test(line)) close();
    if (item) {
      addToItem(item, line);
      continue;
    }
    paragraph ??= [];
    paragraph.push(line);
  }
  close();
  for (const block of blocks) {
    if (block.kind !== "item") continue;
    const { lines, fix } = block.item;
    if (
      !lines.length ||
      fix.some(
        (line, index) =>
          PROMPT_MARKER.test(line) || ITEM_START.test(line) || (index > 0 && SCOPE_NOTE.test(line)),
      )
    ) {
      block.item.fix = [];
    }
  }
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
