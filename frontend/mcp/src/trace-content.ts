/**
 * A trace read withholds content unless the caller asks for it. The default
 * "skeleton" projection already leaves per-span input and output out, but the
 * trace's own input, output and metadata still come back; a model reading a
 * trace to find the failing span should not pull user content into its context
 * by default.
 */
import type { Cut } from "./fit.js";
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
  const allowed = new Set(requestedGroups(args).flatMap((group) => CONTENT_GROUPS[group] ?? []));
  const kept: Record<string, unknown> = { ...result };
  for (const field of CONTENT_FIELDS) {
    if (!allowed.has(field)) {
      delete kept[field];
    }
  }
  return kept;
}

/**
 * The spans a get_trace result too long to return whole drops last: each span
 * with status ERROR and every span above it, by parent_span_id, so the path
 * from the root to the failure stays readable. Spans come in start-time order,
 * and without this the ones cut are the last, often the failing one. A parent
 * the trace does not hold (not exported yet) ends the walk.
 */
export function keepFailingSpans(
  array: readonly unknown[],
  path: string,
): ReadonlySet<number> | undefined {
  if (path !== "spans") {
    return undefined;
  }
  const indexOf = new Map<unknown, number>();
  array.forEach((span, index) => {
    if (isPlainObject(span) && typeof span.span_id === "string") indexOf.set(span.span_id, index);
  });
  const kept = new Set<number>();
  array.forEach((span, index) => {
    if (!isPlainObject(span) || span.status !== "ERROR") return;
    // A kept span's ancestors are kept already, and a parent loop stops here too.
    for (let at: number | undefined = index; at !== undefined && !kept.has(at); ) {
      kept.add(at);
      const current: unknown = array[at];
      at = isPlainObject(current) ? indexOf.get(current.parent_span_id) : undefined;
    }
  });
  return kept;
}

/**
 * What a get_trace result too long to return whole tells the caller to do,
 * given what was dropped. A lighter fields value shortens the result only when
 * the call asked for content: the default projection is already the lightest
 * (the API sends the same span fields for core), and get_trace does not page.
 * run_sql reads the dropped spans as compact rows; a literal trace id also lets
 * it read only that trace's spans.
 */
export function traceNarrowing(args: Readonly<Record<string, unknown>>, cut: Cut): string {
  const content = requestedGroups(args).some((group) => Object.hasOwn(CONTENT_GROUPS, group));
  const id = String(args.trace_id ?? "");
  const literal = /^[\w-]+$/.test(id) ? id : "<trace_id>";
  // Latest first: the spans a cut result lacks are the latest, and run_sql
  // returns the first max_rows rows. Backticks mark where the SQL ends: a model
  // copies the query whole, and the backend's parser refuses any prose stuck to
  // it, even a period ("DESC.").
  const select = (where: string) =>
    "`SELECT span_id, parent_span_id, name, span_kind, status, status_message, error_type, " +
    `span_start_time, duration_ms FROM spans WHERE ${where} ORDER BY span_start_time DESC\``;
  const query =
    `${select(`trace_id = '${literal}'`)} ` +
    // 100 is SQL_DEFAULT_ROWS in server.ts, which imports this module.
    "(latest spans first; max_rows is 100 unless raised). For earlier spans, add AND " +
    "span_start_time < the earliest time already read, before ORDER BY.";
  if (!cut.returned) {
    // Nothing of the trace came back, so there is nothing to say about what was kept.
    return content
      ? `Ask for a lighter fields value, or read the trace's spans with run_sql: ${query}`
      : `Read the trace's spans with run_sql: ${query}`;
  }
  if (!cut.dropped.spans) {
    if (content) return "Ask for a lighter fields value and call again.";
    return Object.keys(cut.dropped).length === 0
      ? "No span was dropped; only long values were cut, which a lighter fields value would not shorten."
      : "No span was dropped; the lists counted in _truncated lost items.";
  }
  const read =
    (content
      ? "Ask for a lighter fields value, or read"
      : "A lighter fields value cannot shorten the span list; read") +
    ` the spans that did not fit with run_sql: ${query}`;
  const kept = cut.keptDropped.spans
    ? "Spans with status ERROR and the spans above them are dropped last, but they did not all fit."
    : "Any span with status ERROR, and each span above it that this trace holds, was kept; the " +
      "dropped spans are the latest of the rest, and none has status ERROR.";
  const find = cut.keptDropped.spans
    ? ` To find the failing spans, add AND status = 'ERROR': ${select(`trace_id = '${literal}' AND status = 'ERROR'`)}`
    : "";
  return content ? `${read} ${kept}${find}` : `${kept} ${read}${find}`;
}

/** The field groups a trace read asked for, as the API reads them: case-insensitively. */
function requestedGroups(args: Readonly<Record<string, unknown>>): string[] {
  return String(args.fields ?? "")
    .split(",")
    .map((group) => group.trim().toLowerCase());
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
