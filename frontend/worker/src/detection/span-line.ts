/**
 * Reads the rows of a trace's spans.jsonl (one ClickHouse `spans` row per
 * line) and describes a span on one line, for the detector inputs.
 */

import { isObject } from "./messages.js";

/**
 * Calls `visit` with each row, in file order, and returns how many lines hold
 * no JSON object. One row at a time, so a caller that projects each row never
 * holds the whole parsed trace.
 */
export function forEachSpanRow(
  spansJsonl: string,
  visit: (row: Record<string, unknown>) => void,
): number {
  let skippedLines = 0;
  for (const line of spansJsonl.split("\n")) {
    if (!line.trim()) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      skippedLines++;
      continue;
    }
    if (isObject(row)) visit(row);
    else skippedLines++;
  }
  return skippedLines;
}

/** One line break, including the ones only some readers, such as a model, take for one. */
export const LINE_BREAK = /\r\n|[\r\n\v\f\u0085\u2028\u2029]/;
const LINE_BREAKS = new RegExp(`(?:${LINE_BREAK.source})+`, "g");

export function oneLine(text: string): string {
  return text.replace(LINE_BREAKS, " ");
}

/** What a span's header line shows. */
export interface SpanLine {
  /** The span's number in start order, from 1. */
  index: number;
  name: string;
  kind: string;
  model?: string;
  status: string;
  duration?: string;
  tokens?: number;
  cost?: number;
  /** Number of the parent span. */
  parent?: number;
  status_message?: string;
  git_source_file?: string;
  git_source_line?: string;
  git_source_function?: string;
  environment?: string;
  /** One `key: value` entry each. */
  metadata?: string[];
}

export function present(value: unknown): value is string | number {
  return (typeof value === "string" && value !== "") || typeof value === "number";
}

function text(value: unknown): string | undefined {
  return present(value) ? String(value) : undefined;
}

/** A row's timestamp in epoch ms; a time without a zone is UTC. NaN when absent or unparsable. */
export function timeMs(value: unknown): number {
  if (typeof value !== "string" || !value) return NaN;
  const iso = value.replace(" ", "T");
  return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : `${iso}Z`);
}

function durationText(row: Record<string, unknown>): string | undefined {
  const ms = timeMs(row.span_end_time) - timeMs(row.span_start_time);
  if (!Number.isFinite(ms) || ms < 0) return undefined;
  return ms < 1_000 ? `${Math.round(ms)}ms` : `${(ms / 1_000).toFixed(ms < 10_000 ? 2 : 1)}s`;
}

/** Builds a span's line from its row; `indexById` numbers the trace's spans by span id. */
export function spanLine(
  row: Record<string, unknown>,
  index: number,
  indexById: Map<string, number>,
): SpanLine {
  const tokens = present(row.total_tokens) ? Number(row.total_tokens) : 0;
  const cost = present(row.cost) ? Number(row.cost) : 0;
  return {
    index,
    name: present(row.name) ? String(row.name) : "(unnamed)",
    kind: present(row.span_kind) ? String(row.span_kind) : "SPAN",
    model: text(row.model_name),
    status: present(row.status) ? String(row.status) : "OK",
    duration: durationText(row),
    tokens: tokens > 0 ? tokens : undefined,
    cost: cost > 0 ? cost : undefined,
    parent: typeof row.parent_span_id === "string" ? indexById.get(row.parent_span_id) : undefined,
    status_message: text(row.status_message),
    git_source_file: text(row.git_source_file),
    git_source_line: text(row.git_source_line),
    git_source_function: text(row.git_source_function),
    environment: text(row.environment)?.replace(/\s+/g, " ").trim() || undefined,
  };
}

/** `[n] name · KIND · model · STATUS · duration · tokens · $cost · parent [m]`, less absent parts. */
export function formatSpanHeader(line: SpanLine): string {
  const parts = [`[${line.index}] ${line.name}`, line.kind];
  if (line.model !== undefined) parts.push(line.model);
  parts.push(line.status);
  if (line.duration !== undefined) parts.push(line.duration);
  if (line.tokens !== undefined) parts.push(`${line.tokens} tokens`);
  if (line.cost !== undefined) parts.push(`$${line.cost}`);
  if (line.parent !== undefined) parts.push(`parent [${line.parent}]`);
  return parts.join(" · ");
}

/** The header, then the status message, source and environment, all on one line. */
export function formatSpanLine(line: SpanLine): string {
  const parts = [formatSpanHeader(line)];
  if (line.status_message !== undefined)
    parts.push(`status message: ${line.status_message.replace(/\s+/g, " ").trim()}`);
  const source = [line.git_source_file, line.git_source_line].filter(Boolean).join(":");
  const fn = line.git_source_function;
  if (source || fn) parts.push(`source: ${[source, fn && `(${fn})`].filter(Boolean).join(" ")}`);
  if (line.environment !== undefined) parts.push(`environment: ${line.environment}`);
  return parts.join(" · ");
}
