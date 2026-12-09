import { REGISTRY } from "@traceroot-ai/tools";
import { utcInstant } from "./formatters.js";

/**
 * The window a dashboard read is answered for, as the messages route accepts
 * it from the page: the site's selected range for the project (a preset id)
 * or, for the picker's custom option, explicit bounds. Travels with each
 * message because the picker can change between two messages in one session.
 */
export interface QueryWindow {
  range?: string;
  start_time?: string;
  end_time?: string;
}

// The registry entry's enum is the server's preset table as generated into
// the tool schema — the same list the model sees, so a mirror would drift.
const RANGE_ENUM = (
  REGISTRY.find((entry) => entry.name === "run_widget_query")?.inputSchema.properties.range as
    | { enum?: string[] }
    | undefined
)?.enum;
if (RANGE_ENUM === undefined || RANGE_ENUM.length === 0) {
  // Loud at load, like requireEntry: a silent empty set would turn every
  // page window into a 400 and look like a client bug.
  throw new Error("registry entry run_widget_query carries no range enum");
}
const RANGE_IDS: ReadonlySet<string> = new Set(RANGE_ENUM);
// The panel sends Date#toISOString; anything looser is a caller bug, and
// "malformed is a 400" only holds if a lenient Date.parse cannot let it by.
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Whether the date part names a day that exists: Date.parse would roll Feb 30 into March. */
function realCalendarDate(instant: string): boolean {
  const [year, month, day] = instant.slice(0, 10).split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/** Whether a page-supplied window is well-formed: one preset id, or both bounds as ISO dates. */
export function parseQueryWindow(input: unknown): QueryWindow | undefined | Error {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== "object") return new Error("window must be an object");
  const { range, start_time, end_time } = input as Record<string, unknown>;
  const hasRange = range !== undefined && range !== null;
  const hasBounds = (start_time ?? null) !== null || (end_time ?? null) !== null;
  if (hasRange && hasBounds) return new Error("give either range or start_time/end_time, not both");
  if (hasRange) {
    if (typeof range !== "string" || !RANGE_IDS.has(range)) {
      return new Error(`unknown range: ${String(range)}`);
    }
    return { range };
  }
  if (hasBounds) {
    if (typeof start_time !== "string" || typeof end_time !== "string") {
      return new Error("both start_time and end_time are required together");
    }
    if (!ISO_INSTANT.test(start_time) || !ISO_INSTANT.test(end_time)) {
      return new Error("start_time/end_time must be ISO-8601 instants");
    }
    if (!realCalendarDate(start_time) || !realCalendarDate(end_time)) {
      return new Error("start_time/end_time must name real calendar dates");
    }
    const start = Date.parse(start_time);
    const end = Date.parse(end_time);
    if (Number.isNaN(start) || Number.isNaN(end))
      return new Error("start_time/end_time must be ISO dates");
    if (end <= start) return new Error("end_time must be after start_time");
    return { start_time, end_time };
  }
  return undefined;
}

/** Bounds for the reads that take `start_after`/`end_before` (traces, sessions). */
export interface LookbackWindow {
  start_after: string;
  end_before: string;
}

/**
 * A run's fixed window: the `hours` before `now`, clamped to 1..maxHours.
 * The Loop agent's list reads stay inside it (see narrowWindow).
 */
export function lookbackWindow(hours: number, now: Date, maxHours: number): LookbackWindow {
  const clamped = Math.min(Math.max(Math.floor(hours) || 1, 1), maxHours);
  return {
    start_after: new Date(now.getTime() - clamped * 3_600_000).toISOString(),
    end_before: now.toISOString(),
  };
}

/** The run's window as the prompt, the kickoff and the tools name it: [start, end) in UTC. */
export function describeLoopWindow(window: LookbackWindow): string {
  return `[${window.start_after}, ${window.end_before}) UTC`;
}

/** Whether a UTC instant falls in the run's window, [start_after, end_before). */
export function inWindow(instant: string, window: LookbackWindow): boolean | null {
  const at = Date.parse(instant);
  if (!Number.isFinite(at)) return null;
  return at >= Date.parse(window.start_after) && at < Date.parse(window.end_before);
}

/**
 * The part of `window` a call names with its own `start_after`/`end_before`, each cut to the
 * window: a call may narrow it, never widen it. Null when a bound is not a time, or when
 * nothing of the window is left.
 */
export function narrowWindow(
  supplied: Readonly<Record<string, unknown>>,
  window: LookbackWindow,
): LookbackWindow | null {
  const start = Date.parse(utcInstant(supplied.start_after ?? window.start_after));
  const end = Date.parse(utcInstant(supplied.end_before ?? window.end_before));
  const from = Math.max(start, Date.parse(window.start_after));
  const to = Math.min(end, Date.parse(window.end_before));
  if (!(from < to)) return null;
  return { start_after: new Date(from).toISOString(), end_before: new Date(to).toISOString() };
}

/**
 * The per-call defaults for a dashboard read tool: the page's window, unless
 * the model named one itself. Any window param from the model — a range or
 * either bound — means the user asked, and the page's picker stands down;
 * merging the two would be a request the server rightly rejects.
 */
export function windowDefaults(window: QueryWindow | undefined) {
  return (supplied: Readonly<Record<string, unknown>>): Record<string, unknown> => {
    if (window === undefined) return {};
    if ("range" in supplied || "start_time" in supplied || "end_time" in supplied) return {};
    return { ...window };
  };
}
