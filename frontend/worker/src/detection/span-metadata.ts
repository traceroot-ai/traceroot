/** A span's metadata as the `key: value` entries its line in the transcript shows. */

import { canonical, compact, SDK_COPY_KEYS } from "./messages.js";
import { parsed, squash } from "./transcript-messages.js";
import type { JsonValue } from "./typesafe-client.js";

/** The characters a long value keeps at each end. */
const KEEP_CHARS = 500;

/** What the SDK records on every span: its path, which the parent numbers give, and its version. */
function isBookkeeping(key: string): boolean {
  return (
    key === "traceroot.span.path" ||
    key === "traceroot.span.ids_path" ||
    key.startsWith("traceroot.sdk.")
  );
}

/**
 * The entries to show for a span, whole (see shortenEntry), and how many
 * values were dropped as bookkeeping or as copies of the input or output. An
 * entry in `shown` is on an earlier span's line, such as the tool schemas
 * every model call records, and is left out; new entries are added to it.
 */
export function metadataEntries(
  span: { metadata: Record<string, JsonValue>; input?: JsonValue; output?: JsonValue },
  shown: Set<string>,
): { entries: string[]; dropped: number } {
  const copies = new Set<string>();
  for (const value of [span.input, span.output])
    if (value !== undefined) copies.add(canonical(value));
  const entries: string[] = [];
  let dropped = 0;
  for (const [key, raw] of Object.entries(span.metadata)) {
    if (raw === null || raw === "") continue;
    const value = parsed(raw);
    if (SDK_COPY_KEYS.has(key) || isBookkeeping(key) || copies.has(canonical(value))) {
      dropped++;
      continue;
    }
    const entry = `${squash(key)}: ${squash(compact(value))}`;
    if (shown.has(entry)) continue;
    shown.add(entry);
    entries.push(entry);
  }
  return { entries, dropped };
}

/** An entry with the middle of a long value cut out. */
export function shortenEntry(entry: string): string {
  const start = entry.indexOf(": ") + 2;
  const removed = entry.length - start - 2 * KEEP_CHARS;
  if (removed <= 0) return entry;
  return `${entry.slice(0, start + KEEP_CHARS)} ... (${removed} chars truncated) ... ${entry.slice(-KEEP_CHARS)}`;
}
