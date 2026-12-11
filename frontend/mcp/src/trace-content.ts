/**
 * A trace read withholds content unless the caller asks for it. The default
 * "skeleton" projection already leaves per-span input and output out, but the
 * trace's own input, output and metadata still come back; a model reading a
 * trace to find the failing span should not pull user content into its context
 * by default.
 */
import { isPlainObject } from "./validate.js";

/** Trace-level fields that carry user content. */
const CONTENT_FIELDS = ["input", "output", "metadata"] as const;

/** Field groups, as the API names them, that opt a caller in to content. */
const CONTENT_GROUPS: Readonly<Record<string, readonly (typeof CONTENT_FIELDS)[number][]>> = {
  io: ["input", "output"],
  metadata: ["metadata"],
  full: CONTENT_FIELDS,
};

/** Drop the trace-level content fields the requested `fields` groups do not include. */
export function withholdTraceContent(
  result: unknown,
  args: Readonly<Record<string, unknown>>,
): unknown {
  if (!isPlainObject(result)) {
    return result;
  }
  const requested = String(args.fields ?? "")
    .split(",")
    // The API reads group names case-insensitively.
    .map((group) => group.trim().toLowerCase());
  const allowed = new Set(requested.flatMap((group) => CONTENT_GROUPS[group] ?? []));
  const kept: Record<string, unknown> = { ...result };
  for (const field of CONTENT_FIELDS) {
    if (!allowed.has(field)) {
      delete kept[field];
    }
  }
  return kept;
}

/** Most traces a list_traces call returns when it names no limit. */
export const LIST_TRACES_DEFAULT_LIMIT = 20;

/**
 * Drop `fields` from each row of the result's `key` list, keeping the rest of
 * the row (ids, names, times, counts, cost, link) so the list stays small
 * enough to scan; the content of one trace comes from get_trace.
 */
export function dropFields(key: string, fields: readonly string[]): (result: unknown) => unknown {
  return (result) => {
    if (!isPlainObject(result) || !Array.isArray(result[key])) {
      return result;
    }
    const rows = result[key].map((row: unknown) => {
      if (!isPlainObject(row)) return row;
      const kept = { ...row };
      for (const field of fields) delete kept[field];
      return kept;
    });
    return { ...result, [key]: rows };
  };
}
