/**
 * Findings a Loop run collects. The agent service only collects them: the
 * worker turns each into a hit of the Loop's hidden detector, and the signals
 * pipeline groups it under `loop:<key>`.
 */
import { Type, type Static } from "@earendil-works/pi-ai";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import {
  LOOP_FINDING_KEY_PATTERN,
  LOOP_FINDING_TEXT_MAX,
  LOOP_LIMITS,
  type LoopFinding,
} from "@traceroot/core/loops/pure";
import { utcInstant } from "../formatters.js";
import { inWindow, type LookbackWindow } from "../query-window.js";
import { RECORD_FINDING_TOOL, SUBMIT_SUMMARY_TOOL, type LoopRunState } from "./budget.js";

export const DRY_RUN_FINDING_REPLY =
  "Dry run: this finding is not recorded. Mention it in your summary.";

/**
 * The trace a get_trace answer returned: a trace this run opened. A finding cites
 * only these, never an id it only saw in a list or a session.
 */
export function openedTraceId(data: unknown): string | undefined {
  const id = ((data ?? {}) as { trace_id?: unknown }).trace_id;
  return typeof id === "string" && id !== "" ? id : undefined;
}

/**
 * Note the trace a successful get_trace call returned, as that call's details.
 * A trace that started outside the run's window, or at no known time, stays readable
 * but is not noted: a finding cannot cite it and loop_read_span refuses it.
 */
export function noteReadTraces(
  state: LoopRunState,
  data: unknown,
  window: LookbackWindow,
): { openedTraceIds: string[] } {
  const id = openedTraceId(data);
  const started = utcInstant((data as { trace_start_time?: unknown } | null)?.trace_start_time);
  if (id === undefined || inWindow(started, window) !== true) return { openedTraceIds: [] };
  state.openedTraceIds.add(id);
  return { openedTraceIds: [id] };
}

/** Plain text: no HTML tags, no links (a markdown link keeps its label), trimmed. */
export function plainFindingText(value: unknown): string {
  return String(value ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\b(?:https?|ftp):\/\/\S+/gi, "")
    .replace(/\bwww\.\S+/gi, "")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .trim();
}

const recordFindingSchema = Type.Object({
  key: Type.String({
    description:
      "Stable kebab-case id of the problem, 2-63 characters of a-z and 0-9 joined by single hyphens, e.g. " +
      '"checkout-payment-timeouts". Reuse this loop\'s existing key when it is the same problem.',
  }),
  title: Type.String({
    description: `What the problem is, in plain words; at most ${LOOP_FINDING_TEXT_MAX.title} characters.`,
  }),
  covers: Type.String({
    description: `What the problem includes, one or two sentences; at most ${LOOP_FINDING_TEXT_MAX.covers} characters.`,
  }),
  summary: Type.String({
    description: `The evidence, with counts (e.g. "14 of 220 traces …"); at most ${LOOP_FINDING_TEXT_MAX.summary} characters.`,
  }),
  traceIds: Type.Array(Type.String(), {
    minItems: 1,
    maxItems: LOOP_LIMITS.tracesPerFinding,
    description: `1-${LOOP_LIMITS.tracesPerFinding} ids of traces that show the problem themselves, each one inside this run's window that you opened with get_trace. These become the signal's examples.`,
  }),
  comparisonTraceIds: Type.Optional(
    Type.Array(Type.String(), {
      maxItems: LOOP_LIMITS.tracesPerFinding,
      description:
        "Ids of traces inside this run's window you opened with get_trace and compared against: healthy or baseline traces " +
        "that do not show the problem. Never put such a trace in traceIds. They support the " +
        "finding but are not its examples, and never count as affected.",
    }),
  ),
});

export interface RecordFindingParams {
  state: LoopRunState;
  /** The finding keys this Loop already has a signal for: reusing one is not a new key. */
  existingFindingKeys: ReadonlySet<string>;
  /**
   * How many keys this run may add beyond the existing ones. Null means no limit: the run
   * records every finding it confirms, past LOOP_LIMITS.findingsPerRun too.
   */
  newKeysPerRun: number | null;
  dryRun: boolean;
}

function text(value: string): AgentToolResult<undefined> {
  return { content: [{ type: "text", text: value }], details: undefined };
}

function notRecorded(reason: string): AgentToolResult<undefined> {
  return text(`Not recorded: ${reason}`);
}

/** Distinct trimmed non-empty ids, in order; none if `raw` is not a list. */
function cleanIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map((id) => String(id ?? "").trim()))].filter(Boolean);
}

function boundedText(
  name: string,
  raw: unknown,
  max: number,
): { value: string } | { error: string } {
  const value = plainFindingText(raw);
  if (!value) return { error: `${name} must be non-empty plain text.` };
  if (value.length > max) {
    return { error: `${name} is ${value.length} characters; at most ${max} are allowed.` };
  }
  return { value };
}

export function createRecordFindingTool(
  params: RecordFindingParams,
): AgentTool<typeof recordFindingSchema> {
  const { state, existingFindingKeys, newKeysPerRun, dryRun } = params;
  const limit =
    newKeysPerRun === null
      ? "Record each problem you confirm, with no limit on how many. "
      : `At most ${LOOP_LIMITS.findingsPerRun} findings per run, of them at most ` +
        `${newKeysPerRun} new keys; the others reuse existing keys of this loop. `;
  return {
    name: RECORD_FINDING_TOOL,
    label: "Record finding",
    description:
      "Record a recurring problem this run confirmed, so it becomes (or adds to) this loop's " +
      `signal. ${limit}` +
      "Recording a key again in this run merges its traces and keeps the " +
      `latest text. Call it before ${SUBMIT_SUMMARY_TOOL}.`,
    parameters: recordFindingSchema,
    execute: async (_id, args: Static<typeof recordFindingSchema>) => {
      const key = String(args.key ?? "").trim();
      if (!LOOP_FINDING_KEY_PATTERN.test(key)) {
        return notRecorded(
          `key ${JSON.stringify(key)} must be kebab-case: 2-63 characters of a-z and 0-9 joined by single hyphens, with no hyphen at either end.`,
        );
      }
      const fields: Record<"title" | "covers" | "summary", string> = {
        title: "",
        covers: "",
        summary: "",
      };
      for (const name of ["title", "covers", "summary"] as const) {
        const checked = boundedText(name, args[name], LOOP_FINDING_TEXT_MAX[name]);
        if ("error" in checked) return notRecorded(checked.error);
        fields[name] = checked.value;
      }

      const traceIds = cleanIds(args.traceIds);
      if (traceIds.length === 0) return notRecorded("traceIds must list at least one trace id.");
      if (traceIds.length > LOOP_LIMITS.tracesPerFinding) {
        return notRecorded(
          `traceIds lists ${traceIds.length} traces; at most ${LOOP_LIMITS.tracesPerFinding} are allowed.`,
        );
      }
      const unread = traceIds.filter((id) => !state.openedTraceIds.has(id));
      if (unread.length > 0) {
        return notRecorded(
          `these traces were not opened inside this run's window: ${unread.join(", ")}. ` +
            "Cite only traces inside this run's window that you opened with get_trace.",
        );
      }
      const comparisons = cleanIds(args.comparisonTraceIds);
      const unreadComparisons = comparisons.filter((id) => !state.openedTraceIds.has(id));
      if (unreadComparisons.length > 0) {
        return notRecorded(
          `these comparison traces were not opened inside this run's window: ${unreadComparisons.join(", ")}. ` +
            "Compare only against traces inside this run's window that you opened with get_trace.",
        );
      }

      const previous = state.findings.get(key);
      // A run with no key cap (null) skips both caps: it records every finding it confirms.
      const capped = newKeysPerRun !== null;
      if (capped && !previous && state.findings.size >= LOOP_LIMITS.findingsPerRun) {
        return notRecorded(
          `this run already recorded ${state.findings.size} findings, the most allowed. ` +
            "Add traces to one of those, or mention the problem in the summary.",
        );
      }
      if (capped && !previous && !existingFindingKeys.has(key)) {
        const newKeys = [...state.findings.keys()].filter((k) => !existingFindingKeys.has(k));
        if (newKeys.length >= newKeysPerRun) {
          return notRecorded(
            `this run already recorded ${newKeys.length} new keys (${newKeys.join(", ")}), the most ` +
              `allowed. Reuse one of those or an existing key of this loop, or mention the problem in the summary.`,
          );
        }
      }
      const merged = previous ? [...new Set([...previous.traceIds, ...traceIds])] : traceIds;
      if (merged.length > LOOP_LIMITS.tracesPerFinding) {
        return notRecorded(
          `"${key}" would hold ${merged.length} traces with the ones already recorded this run; ` +
            `at most ${LOOP_LIMITS.tracesPerFinding} are allowed.`,
        );
      }
      // Across this run's calls for the key: a trace either shows the problem or was
      // compared against it, never both.
      const mergedComparisons = [
        ...new Set([...(state.comparisonTraceIds.get(key) ?? []), ...comparisons]),
      ];
      const both = merged.filter((id) => mergedComparisons.includes(id));
      if (both.length > 0) {
        return notRecorded(
          `these traces are listed both as showing the problem and as comparisons: ${both.join(", ")}. ` +
            "Put a trace in traceIds only if it shows the problem itself; a healthy or baseline trace goes in comparisonTraceIds.",
        );
      }
      if (mergedComparisons.length > LOOP_LIMITS.tracesPerFinding) {
        return notRecorded(
          `"${key}" would hold ${mergedComparisons.length} comparison traces; ` +
            `at most ${LOOP_LIMITS.tracesPerFinding} are allowed.`,
        );
      }
      const finding: LoopFinding = { key, ...fields, traceIds: merged };
      // A dry run keeps the finding too, so its later calls meet the same caps;
      // the route answers no findings for it.
      state.findings.set(key, finding);
      if (mergedComparisons.length > 0) state.comparisonTraceIds.set(key, mergedComparisons);
      if (dryRun) return text(DRY_RUN_FINDING_REPLY);
      const kind = previous
        ? "updated"
        : existingFindingKeys.has(key)
          ? "recorded (existing key)"
          : "recorded (new key)";
      const compared =
        mergedComparisons.length > 0
          ? ` and ${mergedComparisons.length} comparison traces (not examples)`
          : "";
      return text(`Finding "${key}" ${kind} with ${merged.length} traces${compared}.`);
    },
  };
}
