/**
 * The First look report, read the same way by its email (worker) and by its
 * review on the Loop page (UI): the run's summary is model-written plain text
 * in the First look report format, a headline, "What to fix first:" with
 * numbered items (each "[Area] ..." and a "Fix prompt: ..." line), "Looks
 * healthy: ...", and a closing limit sentence. Pure: safe for client code.
 */
import { FIRST_LOOK_COPY } from "./first-look-copy.ts";

/**
 * Plain text: no HTML tags, no links (a markdown link keeps its label), no
 * bold or code marks, trimmed. The cleaning finding text gets when a Loop
 * records it (plainFindingText in the agent's loop tools), except that a tag
 * must look like one, so "a < b" and "step -> step" in a long report survive.
 */
export function plainReportText(value: unknown): string {
  return (
    String(value ?? "")
      .replace(/\r\n?/g, "\n")
      // Tags only: a bare "<" or "->" in the text stays, and is escaped later.
      .replace(/<\/?[A-Za-z!][^<>\n]*>/g, " ")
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

export interface ReportItem {
  number: string;
  area: string | null;
  /** What they saw and what they get, one entry per line. */
  lines: string[];
  /** The ready-to-paste prompt, one entry per line; empty when the item has none. */
  fix: string[];
}

export type ReportBlock =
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
  /** Items whose "Fix prompt:" ended its line: the prompt starts on the next one. */
  const fixOpened = new WeakSet<ReportItem>();
  const close = () => {
    if (item) blocks.push({ kind: "item", item });
    if (paragraph) blocks.push({ kind: "paragraph", lines: paragraph });
    item = null;
    paragraph = null;
  };
  const addToItem = (target: ReportItem, line: string) => {
    if (target.fix.length > 0 || fixOpened.has(target)) {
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

/** "1. Cost": the number and area that head an item. */
export function reportItemTitle(item: ReportItem): string {
  return item.area ? `${item.number}. ${item.area}` : `${item.number}.`;
}

/** The item's text, one line. */
export function reportItemText(item: ReportItem): string {
  return item.lines.join(" ").trim();
}

const SENTENCE_END = /(?<=[.!?])\s+(?=[A-Z0-9"'(])/;

/** The first `count` sentences of `text`: what the email shows of an item. */
export function leadSentences(text: string, count = 2): string {
  return text.split(SENTENCE_END).slice(0, count).join(" ").trim();
}

/**
 * The fixed ending of every fix prompt, added by code and not by the model, so
 * it is the same everywhere and the link is always ours. Loops are on every
 * plan (Free has a monthly run cap), so it names no plan.
 */
export function fixPromptEnding(loopsUrl: string): string {
  return FIRST_LOOK_COPY.fixPromptEnding(loopsUrl);
}

/**
 * The prompt a person pastes into their coding assistant: the model's fix
 * prompt, then the fixed ending with the project's Loops page. The email's
 * plain-text part and the Loop page give the same text for the same item.
 */
export function firstLookFixPrompt(item: ReportItem, loopsUrl: string): string {
  return [...item.fix, fixPromptEnding(loopsUrl)].join("\n");
}
