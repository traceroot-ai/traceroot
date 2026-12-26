/**
 * The words of a candidate's output that changed against a reference (the baseline's
 * output, or the expected one), for the comparison table to mark. Words are compared as
 * the trace panel compares a changed line (`markChangedWords`), on the text as the table
 * shows it, so the marks land on the words shown.
 */
import { markChangedWords, normalizeForDiff, TOKEN, type DiffSegment } from "@/lib/eval/line-diff";

/** How much of an output is compared: its first words, runs of space and punctuation marks
 *  (`TOKEN`). A cell is one clipped line of at most 320 px, which fewer of them fill; the rest
 *  help line up the ones that show. Marking a whole output froze the page on runs of a
 *  thousand long ones, and drew an element per changed word. */
const SHOWN_TOKENS = 120;
/** How much of the reference the output is compared with: more than its own length, so one
 *  that drops or shortens the reference's start still lines up with the rest. */
const REFERENCE_TOKENS = 500;

/** The first `count` tokens of `text`, as it is, so it lays out like the cell's own text. */
function firstTokens(text: string, count: number): string {
  let tokens = 0;
  let end = 0;
  for (const [token] of text.matchAll(TOKEN)) {
    if (tokens++ === count) break;
    end += token.length;
  }
  return text.slice(0, end);
}

/** The start of `text` a cell can show (`SHOWN_TOKENS`) in segments, the changed ones marked;
 *  null when there is nothing to mark: no output, no reference, the two read the same once
 *  normalized (`normalizeForDiff`, so a reformat or another key order is no change), or they
 *  only differ further on. An output with no word in common with the reference is marked
 *  whole. */
export function changedWords(
  text: string,
  reference: string | null | undefined,
): DiffSegment[] | null {
  const output = text.trim();
  if (!output || reference == null) return null;
  const ref = reference.trim();
  const shown = firstTokens(output, SHOWN_TOKENS);
  const [, after] = markChangedWords([
    { type: "remove", text: firstTokens(ref, REFERENCE_TOKENS) },
    { type: "add", text: shown },
  ]);
  const segments = after.segments ?? [{ text: shown, changed: true }];
  if (!segments.some((s) => s.changed)) return null;
  // Last, as it reads both values whole.
  return normalizeForDiff(output) === normalizeForDiff(ref) ? null : segments;
}
