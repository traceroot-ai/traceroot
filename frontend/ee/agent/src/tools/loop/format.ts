/** Presentation for the Loop agent's reads that the chat agent does not offer. */
import { utcInstant } from "../formatters.js";
import { inWindow, type LookbackWindow } from "../query-window.js";
import { truncateHead } from "../truncate.js";

const OUTSIDE_WINDOW = "(outside this run's window)";
/** get_trace's mark for such a trace: read to compare, never cited (see noteReadTraces). */
const OUTSIDE_WINDOW_TRACE = "(outside this run's window: not citable)";

/** A start time in UTC, marked when it lies outside the run's window. */
export function startTime(value: unknown, window: LookbackWindow): string {
  const instant = utcInstant(value);
  return inWindow(instant, window) === false ? `${instant} ${OUTSIDE_WINDOW}` : instant;
}

/** How long before `now` a note was written, in whole hours or, past two days, whole days. */
export function noteAge(updateTime: string, now: Date): string {
  const hours = Math.max(0, Math.floor((now.getTime() - Date.parse(updateTime)) / 3_600_000));
  if (!Number.isFinite(hours)) return "age unknown";
  if (hours < 1) return "less than an hour before this run";
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"} before this run`;
  return `${Math.floor(hours / 24)} days before this run`;
}

/** Spans shown per trace; a longer trace says how many were left out. */
export const TRACE_SPAN_CAP = 200;
/** Characters kept of each span's input, output and status message. */
const SPAN_TEXT_CHARS = 400;
/** The whole rendering stays within this, whatever the trace holds. */
const TRACE_TEXT_BYTES = 40 * 1024;

interface SpanRow {
  span_id?: string;
  parent_span_id?: string | null;
  name?: string;
  span_kind?: string;
  span_start_time?: string;
  span_end_time?: string | null;
  status?: string;
  status_message?: string | null;
  error_type?: string;
  model_name?: string | null;
  cost?: number | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
  input?: string | null;
  output?: string | null;
}

/** Cut to at most `max` UTF-16 units without splitting a surrogate pair. */
export function clip(value: string, max: number): string {
  if (value.length <= max) return value;
  let cut = value.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut}… (${value.length - cut.length} more chars)`;
}

function durationMs(span: SpanRow): string {
  if (!span.span_start_time || !span.span_end_time) return "?";
  const ms = Date.parse(span.span_end_time) - Date.parse(span.span_start_time);
  return Number.isFinite(ms) ? `${Math.round(ms)}ms` : "?";
}

/**
 * One trace as an indented span tree: status, timing, model and errors per span.
 * Its start is in UTC and, given the run's window, says whether it lies inside it:
 * a trace read by id may come from any time.
 */
export function formatTraceDetail(data: unknown, window?: LookbackWindow): string {
  const body = (data ?? {}) as {
    trace_id?: string;
    name?: string;
    trace_start_time?: string;
    session_id?: string | null;
    user_id?: string | null;
    input?: string | null;
    output?: string | null;
    spans?: SpanRow[];
  };
  const spans = Array.isArray(body.spans) ? body.spans : [];
  const started = utcInstant(body.trace_start_time);
  const placed = window ? inWindow(started, window) : null;
  const where =
    placed === null ? "" : placed ? " (inside this run's window)" : ` ${OUTSIDE_WINDOW_TRACE}`;
  const lines = [
    `Trace ${body.trace_id} — ${body.name || "(unnamed)"} | started ${started}${where}` +
      ` | session ${body.session_id ?? "none"} | user ${body.user_id ?? "none"} | ${spans.length} spans`,
  ];
  if (body.input) lines.push(`Input: ${clip(body.input, SPAN_TEXT_CHARS)}`);
  if (body.output) lines.push(`Output: ${clip(body.output, SPAN_TEXT_CHARS)}`);

  const ids = new Set(spans.map((s) => s.span_id));
  const children = new Map<string | null, SpanRow[]>();
  for (const span of spans) {
    // A parent outside the trace (or missing) makes the span a root.
    const parent = span.parent_span_id && ids.has(span.parent_span_id) ? span.parent_span_id : null;
    const list = children.get(parent) ?? [];
    list.push(span);
    children.set(parent, list);
  }
  for (const list of children.values()) {
    list.sort((a, b) => (a.span_start_time ?? "").localeCompare(b.span_start_time ?? ""));
  }

  let shown = 0;
  const seen = new Set<SpanRow>();
  const walk = (parent: string | null, depth: number) => {
    for (const span of children.get(parent) ?? []) {
      if (shown >= TRACE_SPAN_CAP) return;
      if (seen.has(span)) continue;
      seen.add(span);
      shown += 1;
      const pad = "  ".repeat(depth);
      const parts = [
        `${pad}- ${span.name || "(unnamed)"} [${span.span_kind ?? "?"}]`,
        span.status ?? "?",
        durationMs(span),
      ];
      if (span.model_name) parts.push(span.model_name);
      if (span.input_tokens != null || span.output_tokens != null) {
        parts.push(`${span.input_tokens ?? 0} in / ${span.output_tokens ?? 0} out tokens`);
      }
      if (span.error_type) parts.push(`error ${span.error_type}`);
      if (span.span_id) parts.push(`span_id ${span.span_id}`);
      lines.push(parts.join(" | "));
      if (span.status_message) {
        lines.push(`${pad}  status: ${clip(span.status_message, SPAN_TEXT_CHARS)}`);
      }
      if (span.input) lines.push(`${pad}  in: ${clip(span.input, SPAN_TEXT_CHARS)}`);
      if (span.output) lines.push(`${pad}  out: ${clip(span.output, SPAN_TEXT_CHARS)}`);
      if (span.span_id) walk(span.span_id, depth + 1);
    }
  };
  walk(null, 0);
  if (shown < spans.length) {
    lines.push(`(${spans.length - shown} more spans not shown)`);
  }
  const out = truncateHead(lines.join("\n"), { maxBytes: TRACE_TEXT_BYTES });
  return out.truncated ? `${out.content}\n(trace text truncated)` : out.content;
}

/** Characters kept of each SQL cell; full span text comes from loop_read_span. */
const SQL_CELL_CHARS = 1_000;

/** A run_sql result: one line per row, every cell as text, within the trace text budget. */
export function formatSqlResult(data: unknown): string {
  const body = (data ?? {}) as {
    columns?: Array<{ name?: string; type?: string }>;
    rows?: unknown[][];
    row_count?: number;
    truncated?: boolean;
  };
  const columns = Array.isArray(body.columns) ? body.columns : [];
  const rows = Array.isArray(body.rows) ? body.rows : [];
  const cell = (value: unknown) =>
    clip(
      typeof value === "string" ? value : (JSON.stringify(value) ?? "null"),
      SQL_CELL_CHARS,
    ).replace(/\r?\n/g, "\\n");
  const lines = [
    `row_count ${body.row_count ?? rows.length} | truncated ${body.truncated === true}` +
      (body.truncated === true ? " (more rows matched: aggregate to count them)" : ""),
    columns.map((c) => `${c.name ?? "?"} (${c.type ?? "?"})`).join(" | "),
    ...rows.map((row) => (Array.isArray(row) ? row.map(cell).join(" | ") : cell(row))),
  ];
  const out = truncateHead(lines.join("\n"), { maxBytes: TRACE_TEXT_BYTES });
  return out.truncated ? `${out.content}\n(result text truncated)` : out.content;
}

/** get_sql_schema: each table with its columns and types. */
export function formatSqlSchema(data: unknown): string {
  const tables = (
    (data ?? {}) as {
      tables?: Array<{ name?: string; columns?: Array<{ name?: string; type?: string }> }>;
    }
  ).tables;
  if (!Array.isArray(tables) || tables.length === 0) return "No tables.";
  return tables
    .map((t) => `${t.name}: ${(t.columns ?? []).map((c) => `${c.name} ${c.type}`).join(", ")}`)
    .join("\n");
}

/** Characters kept of a span's input, output and metadata in loop_read_span. */
export const SPAN_READ_CHARS = 8_000;

/** loop_read_span: one span's full texts, each clipped. */
export function formatSpanIo(data: unknown): string {
  const body = (data ?? {}) as Record<string, unknown>;
  const field = (name: string) => {
    const value = body[name];
    if (value === null || value === undefined || value === "") return `${name}: (none)`;
    return `${name}:\n${clip(typeof value === "string" ? value : JSON.stringify(value), SPAN_READ_CHARS)}`;
  };
  return [
    `Span ${body.span_id ?? "?"} of trace ${body.trace_id ?? "?"}`,
    field("input"),
    field("output"),
    field("metadata"),
  ].join("\n");
}
