// Shared alert vocabulary: the API routes, the list UI, the New Alert form and
// the evaluation worker all read it, so a rule saved by one is the same rule to
// the others.

import { ALERT_WINDOWS, type AlertWindow } from "./constants.ts";

export const ALERT_VIEWS = ["SPANS"] as const;
export type AlertView = (typeof ALERT_VIEWS)[number];
export const DEFAULT_ALERT_VIEW: AlertView = "SPANS";

export function isAlertView(value: string): value is AlertView {
  return (ALERT_VIEWS as readonly string[]).includes(value);
}

// NO_DATA means the window produced no value to judge, which is not the same as
// a window that measured zero. Whether it notifies is the rule's own choice —
// see ALERT_NO_DATA_MODES.
export const ALERT_SEVERITIES = ["UNKNOWN", "OK", "ALERT", "NO_DATA"] as const;
export type AlertSeverity = (typeof ALERT_SEVERITIES)[number];
export const DEFAULT_ALERT_SEVERITY: AlertSeverity = "UNKNOWN";

export function isAlertSeverity(value: string): value is AlertSeverity {
  return (ALERT_SEVERITIES as readonly string[]).includes(value);
}

/**
 * A breach that has been announced and not yet recovered: in ALERT it is the
 * emission that put the rule there; in NO_DATA it is the one carried across
 * the gap. The worker's state machine reads it to tell a recovery from a
 * first reading, the write services read it to say when an edit or a
 * delete discarded an open page, and the edit form to warn before one does.
 */
export function hasOutstandingAlertPage(state: {
  severity: string;
  /** A string where the row has crossed JSON, as it has for the edit form. */
  alertedAt: Date | string | null;
}): boolean {
  return (state.severity === "ALERT" || state.severity === "NO_DATA") && state.alertedAt !== null;
}

/**
 * Why an open page was closed without a recovery: the write that voided its state.
 * A `deleted` close never sits on the rule as a marker, since the row is gone; the
 * delete sends it itself once it has committed.
 */
export const ALERT_CLOSE_REASONS = ["edited", "resumed", "deleted"] as const;
export type AlertCloseReason = (typeof ALERT_CLOSE_REASONS)[number];

export function isAlertCloseReason(value: string): value is AlertCloseReason {
  return (ALERT_CLOSE_REASONS as readonly string[]).includes(value);
}

/** Destinations that received a page. An empty Slack ID denotes a legacy workspace route. */
export type AlertDeliveryTargets = { email?: string; slack?: string };

export function deliveredAlertTargets(row: {
  pageEmailRecipient: string | null;
  pageSlackChannelId: string | null;
  pageDeliveredAt: Date | null;
}): AlertDeliveryTargets {
  if (!row.pageEmailRecipient && !row.pageSlackChannelId) {
    return row.pageDeliveredAt ? { slack: "" } : {};
  }
  return {
    ...(row.pageEmailRecipient ? { email: row.pageEmailRecipient } : {}),
    ...(row.pageSlackChannelId ? { slack: row.pageSlackChannelId } : {}),
  };
}

/**
 * The marker a state reset leaves when it discards an open page. The write
 * services cannot notify, so this carries the close to the worker, which posts
 * it on the next tick. `at` is an ISO string: the marker is stored as JSON.
 */
export interface AlertPendingClose {
  targets?: AlertDeliveryTargets;
  reason: AlertCloseReason;
  actorUserId: string;
  at: string;
  /**
   * How many delivery cycles this close has already run out of. Absent until the
   * first one does. The worker stops putting the close back at
   * `ALERT_CLOSE_MAX_RESENDS`, so a channel that never accepts it is not retried
   * for as long as the rule exists.
   */
  resends?: number;
}

/**
 * Delivery cycles a close gets after its first. Each is about half an hour of
 * retries, so a close is given up on after roughly two hours of Slack refusing it.
 */
export const ALERT_CLOSE_MAX_RESENDS = 3;

/** Null for no marker, and for a stored value that is not one. */
export function parseAlertPendingClose(value: unknown): AlertPendingClose | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { reason, actorUserId, at } = value as Record<string, unknown>;
  if (typeof reason !== "string" || !isAlertCloseReason(reason)) return null;
  if (typeof actorUserId !== "string" || actorUserId === "") return null;
  if (typeof at !== "string" || Number.isNaN(Date.parse(at))) return null;
  // A count this build cannot read is no count: the close is still owed.
  const { resends, targets } = value as Record<string, unknown>;
  const marker: AlertPendingClose = { reason, actorUserId, at };
  if (targets !== undefined) {
    if (typeof targets !== "object" || targets === null || Array.isArray(targets)) return null;
    const { email, slack } = targets as Record<string, unknown>;
    if (email !== undefined && typeof email !== "string") return null;
    if (slack !== undefined && typeof slack !== "string") return null;
    marker.targets = { ...(email ? { email } : {}), ...(slack !== undefined ? { slack } : {}) };
  }
  return typeof resends === "number" && Number.isInteger(resends) && resends > 0
    ? { ...marker, resends }
    : marker;
}

/**
 * What a window that measured nothing means for this rule. HOLD reads a gap as
 * deciding nothing: the severity reads NO_DATA, nothing pages or clears, and
 * an outstanding page stays open across it. ZERO suits a measure whose absence
 * is itself a number — no rows is a count of zero — and puts that zero to the
 * threshold. NOTIFY is for a source whose silence is the incident: the gap
 * pages, and its return pages again.
 */
export const ALERT_NO_DATA_MODES = ["HOLD", "ZERO", "NOTIFY"] as const;
export type AlertNoDataMode = (typeof ALERT_NO_DATA_MODES)[number];
export const DEFAULT_ALERT_NO_DATA_MODE: AlertNoDataMode = "HOLD";

export function isAlertNoDataMode(value: string): value is AlertNoDataMode {
  return (ALERT_NO_DATA_MODES as readonly string[]).includes(value);
}

/**
 * PARKED is terminal and the evaluator's alone: it means the stored rule cannot
 * be evaluated by the running build at all, so retrying it every minute only
 * burns a claim and leaves the owner reading a severity no run will ever move.
 * It leaves the claim query the same way PAUSED does, and an edit re-arms it.
 */
export const ALERT_STATUSES = ["ACTIVE", "PAUSED", "PARKED"] as const;
export type AlertStatus = (typeof ALERT_STATUSES)[number];
export const DEFAULT_ALERT_STATUS: AlertStatus = "ACTIVE";

export function isAlertStatus(value: string): value is AlertStatus {
  return (ALERT_STATUSES as readonly string[]).includes(value);
}

/**
 * What a client may ask for. Parking is a verdict about the stored rule, not a
 * preference, so it is reached by failing evaluation and left by fixing the rule.
 */
export const SETTABLE_ALERT_STATUSES = ["ACTIVE", "PAUSED"] as const;
export type SettableAlertStatus = (typeof SETTABLE_ALERT_STATUSES)[number];

export function isSettableAlertStatus(value: string): value is SettableAlertStatus {
  return (SETTABLE_ALERT_STATUSES as readonly string[]).includes(value);
}

/** Statuses the scheduler does not claim, and that a resume cold-starts from. */
export const STOPPED_ALERT_STATUSES: readonly AlertStatus[] = ["PAUSED", "PARKED"];

export const ALERT_THRESHOLD_OPERATORS = [">", ">=", "<", "<=", "=", "!="] as const;
export type AlertThresholdOperator = (typeof ALERT_THRESHOLD_OPERATORS)[number];

export function isAlertThresholdOperator(value: string): value is AlertThresholdOperator {
  return (ALERT_THRESHOLD_OPERATORS as readonly string[]).includes(value);
}

// Two spellings on purpose: LABELS read as standalone dropdown options,
// PHRASES read mid-sentence in a notification ("was 12, at or above the 10
// threshold"). One map would make the other surface read badly.
export const ALERT_THRESHOLD_OPERATOR_LABELS: Record<AlertThresholdOperator, string> = {
  ">": ">",
  ">=": "≥",
  "<": "<",
  "<=": "≤",
  "=": "=",
  "!=": "≠",
};

export const ALERT_THRESHOLD_OPERATOR_PHRASES: Record<AlertThresholdOperator, string> = {
  ">": "above",
  ">=": "at or above",
  "<": "below",
  "<=": "at or below",
  "=": "equal to",
  "!=": "not equal to",
};

export const ALERT_AGGREGATIONS = [
  "sum",
  "avg",
  "count",
  "max",
  "min",
  "p50",
  "p75",
  "p90",
  "p95",
  "p99",
  "uniq",
] as const;
export type AlertAggregation = (typeof ALERT_AGGREGATIONS)[number];

export function isAlertAggregation(value: string): value is AlertAggregation {
  return (ALERT_AGGREGATIONS as readonly string[]).includes(value);
}

export const ALERT_NAME_MAX: number = 200;

/**
 * Whether a sustained breach keeps speaking. A discriminated union rather than
 * a nullable number so "off" cannot carry a stale interval.
 */
export type AlertRenotify = { mode: "OFF" } | { mode: "EVERY"; intervalMinutes: number };

export const ALERT_RENOTIFY_MIN_MINUTES: number = 1;
export const ALERT_RENOTIFY_MAX_MINUTES: number = 60 * 24 * 7;
export const DEFAULT_ALERT_RENOTIFY_INTERVAL_MINUTES: number = 60;

export const DEFAULT_ALERT_RENOTIFY: AlertRenotify = { mode: "OFF" };

/** Any number — blank, fractional, out of range — lands on a legal interval. */
export function clampRenotifyInterval(minutes: number): number {
  if (!Number.isFinite(minutes)) return DEFAULT_ALERT_RENOTIFY_INTERVAL_MINUTES;
  return Math.min(
    ALERT_RENOTIFY_MAX_MINUTES,
    Math.max(ALERT_RENOTIFY_MIN_MINUTES, Math.trunc(minutes)),
  );
}

/**
 * Every field an alert can filter on is a string dimension, so these two are the
 * whole vocabulary. The evaluator validates the batch against the field
 * registry, so an operator no field declares fails every alert in the request.
 */
export const ALERT_FILTER_OPERATORS = ["=", "contains"] as const;
export type AlertFilterOperator = (typeof ALERT_FILTER_OPERATORS)[number];

export function isAlertFilterOperator(value: string): value is AlertFilterOperator {
  return (ALERT_FILTER_OPERATORS as readonly string[]).includes(value);
}

/**
 * In the order the field dropdown lists them. Widget-engine field names, not
 * alert measure ids, and every one a row-level predicate on `spans`: the
 * trace-list registry's `SPAN_AGGREGATE` fields have no span-grain meaning.
 */
export const ALERT_FILTER_FIELDS = [
  "model_name",
  "environment",
  "status",
  "span_kind",
  "name",
  "is_root",
  "metadata",
] as const;
export type AlertFilterField = (typeof ALERT_FILTER_FIELDS)[number];

export function isAlertFilterField(value: string): value is AlertFilterField {
  return (ALERT_FILTER_FIELDS as readonly string[]).includes(value);
}

/**
 * The alert subset of `filter_ops` in backend/rest/services/widget_registry.py:
 * the engine also offers `in` on string dimensions, which alerts do not store.
 */
export const ALERT_FILTER_OPERATORS_BY_FIELD: Record<
  AlertFilterField,
  readonly AlertFilterOperator[]
> = {
  model_name: ALERT_FILTER_OPERATORS,
  environment: ALERT_FILTER_OPERATORS,
  status: ALERT_FILTER_OPERATORS,
  span_kind: ALERT_FILTER_OPERATORS,
  name: ALERT_FILTER_OPERATORS,
  is_root: ["="],
  metadata: ALERT_FILTER_OPERATORS,
};

/**
 * Fields whose predicate names a map entry, so a row on one is only a predicate
 * once it also carries a key. Mirrors `requiresKey` in the engine's live schema.
 */
export const KEYED_ALERT_FILTER_FIELDS: readonly string[] = ["metadata"];

/** Scalar only: the engine has no set operator, so an array is unevaluable. */
export type AlertFilterValue = string | number;

/** `key` is set only on a keyed field (metadata). */
export interface AlertFilter {
  field: string;
  key?: string;
  op: string;
  value: AlertFilterValue;
}

/**
 * A half-filled row is neither previewed nor saved and a complete one must reach
 * both, or the chart describes a different query from the alert. A keyless
 * metadata row is not "metadata, any key".
 */
export function isCompleteAlertFilter(filter: AlertFilter): boolean {
  if (filter.field === "" || filter.op === "" || String(filter.value) === "") return false;
  if (!KEYED_ALERT_FILTER_FIELDS.includes(filter.field)) return true;
  return (filter.key ?? "").trim() !== "";
}

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

/**
 * Filters are stored canonicalized so two rules expressing the same predicate
 * set serialize identically; otherwise a fingerprint over the stored JSON would
 * differ purely by the order the user added rows in.
 */
export function canonicalizeAlertFilters(filters: readonly AlertFilter[]): AlertFilter[] {
  const canonical = filters.map((filter): AlertFilter => {
    // Fixed key order so JSON.stringify of the result is itself canonical.
    return filter.key === undefined
      ? { field: filter.field, op: filter.op, value: filter.value }
      : { field: filter.field, key: filter.key, op: filter.op, value: filter.value };
  });

  return canonical.sort(
    (a, b) =>
      compareText(a.field, b.field) ||
      compareText(a.op, b.op) ||
      compareText(a.key ?? "", b.key ?? "") ||
      compareText(JSON.stringify(a.value), JSON.stringify(b.value)),
  );
}

// "count" is the row-count pseudo-measure: it reads no column, so `count` is
// the only aggregation that means anything on it.
export type AlertMeasureType = "number" | "string" | "count";

/** Rendered around a number: `$` before a cost, `ms` after a latency. */
export interface AlertMeasureUnit {
  prefix?: string;
  suffix?: string;
}

export interface AlertMeasure {
  id: string;
  label: string;
  type: AlertMeasureType;
  // Only where the bare number would mislead: a token count names itself, and
  // the id measures have no unit to state.
  unit?: AlertMeasureUnit;
  // A reading that can go below zero. None can today: each is a count, a
  // distinct count, a duration, money or tokens.
  signed?: boolean;
}

export const ALERT_MEASURES_BY_VIEW: Record<AlertView, readonly AlertMeasure[]> = {
  SPANS: [
    { id: "count", label: "Count", type: "count" },
    { id: "trace_id", label: "Trace ID", type: "string" },
    { id: "latency", label: "Latency", type: "number", unit: { suffix: "ms" } },
    { id: "cost", label: "Cost", type: "number", unit: { prefix: "$" } },
    { id: "input_tokens", label: "Input tokens", type: "number" },
    { id: "output_tokens", label: "Output tokens", type: "number" },
    { id: "total_tokens", label: "Total tokens", type: "number" },
    {
      id: "total_tokens_per_second",
      label: "Total tokens per second",
      type: "number",
      unit: { suffix: "tok/s" },
    },
    { id: "unique_user_ids", label: "Unique user ids", type: "string" },
    { id: "unique_session_ids", label: "Unique session ids", type: "string" },
  ],
};

export function getMeasure(view: AlertView, measureId: string): AlertMeasure | undefined {
  return ALERT_MEASURES_BY_VIEW[view].find((m) => m.id === measureId);
}

/**
 * Why this condition can never decide anything on the measure, or null when it
 * can. Against a reading that is never below zero, a negative threshold makes
 * every operator always or never true: `> -5` fires on every window with data.
 * At zero the same holds for `>= 0`, which fires on every window with data.
 * `< 0` stays: on a measure that can be empty, under NOTIFY it is a gap-only
 * rule, paging when data stops and again when it returns. So do `= 0`, `<= 0`,
 * `!= 0` and `> 0`, the no-traffic and any-traffic rules. The one check the
 * write service and the form share, so the form refuses exactly what the API
 * would.
 */
export function alertThresholdProblem(
  measure: AlertMeasure,
  operator: AlertThresholdOperator,
  threshold: number,
): string | null {
  if (measure.signed) return null;
  const label = measure.label.toLowerCase();
  if (threshold < 0) return `Threshold must be zero or more: ${label} can never be negative`;
  if (threshold === 0 && operator === ">=") {
    return `This alert would fire on every window with data: ${label} can never be negative`;
  }
  return null;
}

// These count rows or distinct values, so the column's unit does not survive them.
const UNITLESS_AGGREGATIONS: readonly string[] = ["count", "uniq"];

/**
 * The unit a rule's threshold and reading are stated in, or undefined when the
 * number is bare. The one copy the form, the preview, the assistant cards and
 * the Slack message read. Takes plain strings because a stored rule is not
 * typed by the registry.
 */
export function getAlertUnit(
  measureId: string,
  aggregation: string,
  view: AlertView = DEFAULT_ALERT_VIEW,
): AlertMeasureUnit | undefined {
  if (UNITLESS_AGGREGATIONS.includes(aggregation)) return undefined;
  return getMeasure(view, measureId)?.unit;
}

/**
 * A prefix sits tight and a suffix takes a space: "$5", "500 ms". The same
 * shape the dashboard renderers print, so a number reads alike everywhere.
 */
export function withAlertUnit(text: string, unit: AlertMeasureUnit | undefined): string {
  if (!unit) return text;
  return `${unit.prefix ?? ""}${text}${unit.suffix ? ` ${unit.suffix}` : ""}`;
}

/** The query-engine view and field that compute a measure. */
export interface AlertMetricSource {
  readonly view: "spans" | "traces";
  readonly field: string;
}

// Counterpart of `_WIDGET_SOURCE_BY_ALERT_MEASURE` in
// backend/rest/services/alert_evaluation.py: the evaluated number must be the
// previewed number, so the two tables move together. The unique-id measures
// read `traces`, where their columns live; an unfiltered distinct count is the
// same number at either grain.
const SOURCE_BY_ALERT_MEASURE: Record<string, AlertMetricSource> = {
  count: { view: "spans", field: "count" },
  trace_id: { view: "spans", field: "trace_id" },
  latency: { view: "spans", field: "duration_ms" },
  cost: { view: "spans", field: "cost" },
  input_tokens: { view: "spans", field: "input_tokens" },
  output_tokens: { view: "spans", field: "output_tokens" },
  total_tokens: { view: "spans", field: "total_tokens" },
  total_tokens_per_second: { view: "spans", field: "tokens_per_second" },
  unique_user_ids: { view: "traces", field: "user_id" },
  unique_session_ids: { view: "traces", field: "session_id" },
};

/**
 * The unit of a number the engine already computed, looked up from the source
 * it was computed on. For a chart drawing a returned result, which may be a
 * query older than the rule now on screen.
 */
export function getAlertUnitForSource(
  source: AlertMetricSource,
  aggregation: string,
  view: AlertView = DEFAULT_ALERT_VIEW,
): AlertMeasureUnit | undefined {
  const measureId = Object.keys(SOURCE_BY_ALERT_MEASURE).find((id) => {
    const candidate = SOURCE_BY_ALERT_MEASURE[id];
    return candidate.view === source.view && candidate.field === source.field;
  });
  return measureId === undefined ? undefined : getAlertUnit(measureId, aggregation, view);
}

// The engine's AGGS_NUMBER. `count` is absent because the engine reserves it
// for the count(*) sentinel, and count(column) is not that query.
const ENGINE_NUMBER_AGGREGATIONS: readonly AlertAggregation[] = [
  "sum",
  "avg",
  "min",
  "max",
  "p50",
  "p75",
  "p90",
  "p95",
  "p99",
  "uniq",
];

function isRunnableAggregation(type: AlertMeasureType, aggregation: AlertAggregation): boolean {
  if (type === "count") return aggregation === "count";
  // Not count: count(user_id) tallies rows carrying the id, which reads as
  // "unique users" on a measure labelled that way. Row counting is the count measure's job.
  if (type === "string") return aggregation === "uniq";
  return ENGINE_NUMBER_AGGREGATIONS.includes(aggregation);
}

/**
 * Where this rule's number comes from, or null when the engine cannot express
 * it exactly: a `traces`-routed measure cannot carry span-grain filters, for
 * the reason stated on SOURCE_BY_ALERT_MEASURE above.
 */
export function resolveAlertMetricSource(
  view: AlertView,
  measureId: string,
  aggregation: AlertAggregation,
  filters: readonly AlertFilter[] = [],
): AlertMetricSource | null {
  if (view !== "SPANS") return null;
  const source = SOURCE_BY_ALERT_MEASURE[measureId];
  const measure = getMeasure(view, measureId);
  if (!source || !measure) return null;
  if (!isRunnableAggregation(measure.type, aggregation)) return null;
  if (source.view !== "spans" && filters.some(isCompleteAlertFilter)) return null;
  return source;
}

/**
 * A combination the engine refuses raises on every tick and never records a
 * severity, which is why the write gate refuses it and the form never offers it.
 */
export function isEvaluableAlertMetric(
  view: AlertView,
  measureId: string,
  aggregation: AlertAggregation,
  filters: readonly AlertFilter[] = [],
): boolean {
  return resolveAlertMetricSource(view, measureId, aggregation, filters) !== null;
}

/** The aggregations the dropdown offers: engine-runnable, not merely typable. */
export function getValidAggregations(
  measure: AlertMeasure,
  view: AlertView = DEFAULT_ALERT_VIEW,
): readonly AlertAggregation[] {
  return ALERT_AGGREGATIONS.filter((aggregation) =>
    isEvaluableAlertMetric(view, measure.id, aggregation),
  );
}

// Evaluated windows end this far behind the tick so a window is not judged
// while its spans are still arriving.
export const ALERT_EVALUATION_OFFSET_MS: number = 30_000;

export function windowToMs(window: AlertWindow): number {
  return ALERT_WINDOWS[window];
}

/**
 * The trace-list predicate a Slack deep link carries (`?filters=` on /traces).
 * Mirrors the list's `Predicate` IR without importing the UI package.
 */
export type TraceListPredicate =
  | { field: string; op: "in"; value: string[] }
  | { field: string; key: string; op: "eq" | "contains"; value: string };

/**
 * Alert filter fields the trace list can also filter on, so a notification's
 * deep link can carry them. The list lowers these as "trace has >=1 span
 * where ...", which is looser than the span-grain predicate the alert
 * evaluated, and each is a categorical `in`, so only `=` maps: a `contains`
 * on them stays in the message prose but not in the link. `is_root` has no
 * list counterpart.
 */
export const TRACE_LIST_ALERT_FILTER_FIELDS: readonly string[] = [
  "model_name",
  "environment",
  "status",
  "span_kind",
  "name",
];

/**
 * `metadata[key]` maps too, one notch wider than the fields above: the alert
 * matched the pair on spans only, while the trace list also accepts it on the
 * trace row, so the link can include a trace tagged only at trace scope. It
 * still describes the rule's tenant/user/flag, which beats an unfiltered list;
 * a span-grain drill-down is the fix for both widenings.
 */
export function alertFiltersToTracePredicates(
  filters: readonly AlertFilter[],
): TraceListPredicate[] {
  const predicates: TraceListPredicate[] = [];
  for (const filter of filters) {
    if (!isCompleteAlertFilter(filter)) continue;
    const value = String(filter.value);
    if (KEYED_ALERT_FILTER_FIELDS.includes(filter.field)) {
      if (filter.op !== "=" && filter.op !== "contains") continue;
      predicates.push({
        field: filter.field,
        key: (filter.key ?? "").trim(),
        op: filter.op === "=" ? "eq" : "contains",
        value,
      });
      continue;
    }
    if (filter.op !== "=" || !TRACE_LIST_ALERT_FILTER_FIELDS.includes(filter.field)) continue;
    predicates.push({ field: filter.field, op: "in", value: [value] });
  }
  return predicates;
}

/** `span_kind = LLM`, `metadata[tenant] contains acme` — one clause per filter. */
export function describeAlertFilter(filter: AlertFilter): string {
  const subject =
    filter.key !== undefined && filter.key !== "" ? `${filter.field}[${filter.key}]` : filter.field;
  return `${subject} ${filter.op} ${String(filter.value)}`;
}

// Delivery-reason vocabulary lives in `./alert-delivery.ts`, a leaf module
// with no imports: the alerts UI reads it through the
// `@traceroot/core/alert-delivery` subpath so the client bundle never
// evaluates this file's `./constants.ts` import chain (which reaches
// `@prisma/client`). Server consumers use the barrel re-export below.
export {
  ALERT_PARTIAL_SMTP_NOT_CONFIGURED,
  PERMANENT_SLACK_ERROR,
  RETRIES_EXHAUSTED,
  SLACK_CONFIGURATION_FAILURES,
} from "./alert-delivery.ts";
