/**
 * Rule detectors: deterministic checks over a trace's spans, run without a
 * model call. A rule is a short list of conditions on span fields; the
 * detector flags the trace when at least one span meets them.
 *
 * The write path validates a rule with `validateRuleConfig` and the detection
 * worker runs it with `evaluateRuleConfig`, so both sides read one definition.
 * Dependency-free on purpose, like detector-output-schema.ts.
 *
 * A rule is data, not code: nothing here evaluates user-supplied JavaScript or
 * Python. Running arbitrary code needs a real sandbox, which the worker does
 * not have.
 */

export const DETECTOR_TYPES = ["llm", "rule"] as const;
export type DetectorType = (typeof DETECTOR_TYPES)[number];

export function isDetectorType(value: unknown): value is DetectorType {
  return typeof value === "string" && (DETECTOR_TYPES as readonly string[]).includes(value);
}

/**
 * The span columns a condition can read, as the worker's spans-jsonl download
 * names them. `input`, `output` and `metadata` hold JSON text; a path below
 * them (`metadata.user.id`) reads into the parsed value.
 */
export const RULE_FIELDS = [
  "name",
  "span_kind",
  "status",
  "status_message",
  "error_type",
  "model_name",
  "input",
  "output",
  "metadata",
  "input_tokens",
  "output_tokens",
  "total_tokens",
  "cost",
] as const;

/** Fields whose stored value is JSON text that a nested path can read into. */
const JSON_FIELDS: ReadonlySet<string> = new Set(["input", "output", "metadata"]);

export const RULE_OPS = [
  "is_empty",
  "not_empty",
  "exists",
  "is_missing",
  "equals",
  "not_equals",
  "contains",
  "not_contains",
  "in",
  "not_in",
  "greater_than",
  "less_than",
] as const;
export type RuleOp = (typeof RULE_OPS)[number];

/** Ops that test the field alone and take no value. */
const VALUELESS_OPS: ReadonlySet<string> = new Set([
  "is_empty",
  "not_empty",
  "exists",
  "is_missing",
]);

export interface RuleCondition {
  /** A span field from RULE_FIELDS, or a dot path below input, output or metadata. */
  field: string;
  op: RuleOp;
  value?: unknown;
}

export interface RuleConfig {
  conditions: RuleCondition[];
  /** "any" (default): a span matches when one condition holds. "all": when every one holds. */
  match?: "any" | "all";
  /** Check only spans of these kinds (span_kind, e.g. "LLM"). Omit to check every span. */
  spanKinds?: string[];
}

export const MAX_RULE_CONDITIONS = 20;
export const MAX_RULE_LIST_VALUES = 50;
export const MAX_RULE_SPAN_KINDS = 20;
const MAX_PATH_DEPTH = 8;
const MAX_STRING_VALUE_LENGTH = 1000;
const MAX_SPAN_KIND_LENGTH = 64;
/** A condition's value as shown in summaries and run data; the rule keeps it whole. */
const MAX_RENDERED_VALUE_LENGTH = 120;

/**
 * Path segments that would reach the prototype chain rather than the data. A
 * rule is author input, so it is untrusted; the resolver also reads own
 * properties only, and these are refused up front with a clear message.
 */
const RESERVED_SEGMENTS: ReadonlySet<string> = new Set(["__proto__", "prototype", "constructor"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fieldProblem(field: unknown): string | null {
  if (typeof field !== "string" || field.trim().length === 0) {
    return "field must be a non-empty string";
  }
  const [root, ...rest] = field.split(".");
  if (!(RULE_FIELDS as readonly string[]).includes(root)) {
    return `field "${field}" is not a span field; use one of: ${RULE_FIELDS.join(", ")}`;
  }
  if (rest.length > 0 && !JSON_FIELDS.has(root)) {
    return `field "${field}": only input, output and metadata take a nested path`;
  }
  if (rest.length > MAX_PATH_DEPTH) {
    return `field "${field}" is nested deeper than ${MAX_PATH_DEPTH} levels`;
  }
  for (const segment of rest) {
    if (segment.length === 0) return `field "${field}" has an empty path segment`;
    if (RESERVED_SEGMENTS.has(segment)) return `field "${field}" uses a reserved name`;
  }
  return null;
}

function isScalar(value: unknown): value is string | number | boolean | null {
  return (
    value === null ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value)) ||
    (typeof value === "string" && value.length <= MAX_STRING_VALUE_LENGTH)
  );
}

function valueProblem(op: RuleOp, value: unknown): string | null {
  if (VALUELESS_OPS.has(op)) {
    return value === undefined ? null : `${op} takes no value`;
  }
  switch (op) {
    case "equals":
    case "not_equals":
      return isScalar(value) ? null : `${op} needs a string, number, boolean or null value`;
    case "contains":
    case "not_contains":
      return typeof value === "string" &&
        value.length > 0 &&
        value.length <= MAX_STRING_VALUE_LENGTH
        ? null
        : `${op} needs a non-empty string value`;
    case "in":
    case "not_in":
      return Array.isArray(value) &&
        value.length > 0 &&
        value.length <= MAX_RULE_LIST_VALUES &&
        value.every((v) => isScalar(v) && v !== null)
        ? null
        : `${op} needs a list of 1 to ${MAX_RULE_LIST_VALUES} strings, numbers or booleans`;
    case "greater_than":
    case "less_than":
      return typeof value === "number" && Number.isFinite(value)
        ? null
        : `${op} needs a number value`;
    default:
      return null;
  }
}

/**
 * Why a rule config is unusable, or null when it is valid. Messages name the
 * offending condition so an API caller can fix it without guessing.
 */
export function validateRuleConfig(value: unknown): string | null {
  if (!isPlainObject(value)) return "ruleConfig must be an object";
  const allowed = new Set(["conditions", "match", "spanKinds"]);
  const unknownKey = Object.keys(value).find((k) => !allowed.has(k));
  if (unknownKey) return `ruleConfig has an unknown key "${unknownKey}"`;

  const { conditions, match, spanKinds } = value;
  if (!Array.isArray(conditions) || conditions.length === 0) {
    return "ruleConfig.conditions must be a non-empty array";
  }
  if (conditions.length > MAX_RULE_CONDITIONS) {
    return `ruleConfig.conditions can hold at most ${MAX_RULE_CONDITIONS} conditions`;
  }
  for (const [i, cond] of conditions.entries()) {
    const where = `ruleConfig.conditions[${i}]`;
    if (!isPlainObject(cond)) return `${where} must be an object`;
    const extra = Object.keys(cond).find((k) => k !== "field" && k !== "op" && k !== "value");
    if (extra) return `${where} has an unknown key "${extra}"`;
    const fieldError = fieldProblem(cond.field);
    if (fieldError) return `${where}: ${fieldError}`;
    if (typeof cond.op !== "string" || !(RULE_OPS as readonly string[]).includes(cond.op)) {
      return `${where}: op must be one of: ${RULE_OPS.join(", ")}`;
    }
    const opError = valueProblem(cond.op as RuleOp, cond.value);
    if (opError) return `${where}: ${opError}`;
  }
  if (match !== undefined && match !== "any" && match !== "all") {
    return 'ruleConfig.match must be "any" or "all"';
  }
  if (spanKinds !== undefined) {
    if (
      !Array.isArray(spanKinds) ||
      spanKinds.length === 0 ||
      spanKinds.length > MAX_RULE_SPAN_KINDS ||
      !spanKinds.every(
        (k) =>
          typeof k === "string" && k.trim().length > 0 && k.trim().length <= MAX_SPAN_KIND_LENGTH,
      )
    ) {
      return `ruleConfig.spanKinds must be a list of 1 to ${MAX_RULE_SPAN_KINDS} span kinds of at most ${MAX_SPAN_KIND_LENGTH} characters`;
    }
  }
  return null;
}

// ── evaluation ──────────────────────────────────────────────────────────

type SpanRow = Record<string, unknown>;

/** JSON text parsed when it is JSON; any other string is kept as written. */
function parseJsonText(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (trimmed === "") return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

/**
 * input/output/metadata parsed once per span, however many conditions read
 * them: a rule may have 20 conditions over a large payload.
 */
type ParsedFields = Map<string, unknown>;

/** The value a field names on a span; undefined when the path does not exist. */
function resolveField(span: SpanRow, field: string, parsed: ParsedFields): unknown {
  const [root, ...rest] = field.split(".");
  if (!Object.hasOwn(span, root)) return undefined;
  const raw = span[root];
  if (!JSON_FIELDS.has(root)) return raw;
  if (!parsed.has(root)) parsed.set(root, parseJsonText(raw));
  let current = parsed.get(root);
  for (const segment of rest) {
    if (Array.isArray(current) && /^\d+$/.test(segment)) {
      current = current[Number(segment)];
      continue;
    }
    if (!isPlainObject(current) || !Object.hasOwn(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
}

/**
 * Empty in the sense a data-quality check means: nothing, blank text, or an
 * empty container. Instrumentation often writes an empty value as JSON text
 * ("null", "\"\"", "{}", "[]"), which the field resolver has already parsed.
 */
function isEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  if (isPlainObject(value)) return Object.keys(value).length === 0;
  return false;
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function scalarEquals(actual: unknown, expected: unknown): boolean {
  if (actual === expected) return true;
  // ClickHouse integers and decimals can arrive as numbers or numeric text.
  if (typeof expected === "number") return asNumber(actual) === expected;
  // A JSON field holding "42" or "true" parses to a number or boolean; the
  // text a user types in the rule should still match it.
  if (typeof expected === "string" && (typeof actual === "number" || typeof actual === "boolean")) {
    return String(actual) === expected;
  }
  return false;
}

function containsValue(actual: unknown, needle: string): boolean {
  if (typeof actual === "string") return actual.includes(needle);
  // Items are searched like the value itself, so text inside a message
  // object in a list (input.messages) is found.
  if (Array.isArray(actual)) {
    return actual.some((item) => {
      if (typeof item === "string") return item.includes(needle);
      if (item !== null && typeof item === "object") return JSON.stringify(item).includes(needle);
      return String(item).includes(needle);
    });
  }
  if (isPlainObject(actual)) return JSON.stringify(actual).includes(needle);
  if (typeof actual === "number" || typeof actual === "boolean") {
    return String(actual).includes(needle);
  }
  return false;
}

/**
 * contains on a whole input/output/metadata field also searches the stored
 * text as written, so a snippet copied from the trace view (with its spacing)
 * matches even though the parsed value re-serializes differently.
 */
function fieldContains(span: SpanRow, field: string, actual: unknown, needle: string): boolean {
  if (containsValue(actual, needle)) return true;
  if (JSON_FIELDS.has(field) && Object.hasOwn(span, field)) {
    const raw = span[field];
    return typeof raw === "string" && raw.includes(needle);
  }
  return false;
}

function conditionHolds(span: SpanRow, cond: RuleCondition, parsed: ParsedFields): boolean {
  const actual = resolveField(span, cond.field, parsed);
  switch (cond.op) {
    case "is_empty":
      return isEmptyValue(actual);
    case "not_empty":
      return !isEmptyValue(actual);
    case "exists":
      return actual !== undefined && actual !== null;
    case "is_missing":
      return actual === undefined || actual === null;
    case "equals":
      return scalarEquals(actual, cond.value);
    // Negative ops hold only on a value that is there: "model_name not_in
    // [...]" should not flag every span that has no model at all. A missing
    // or empty field is what is_empty is for.
    case "not_equals":
      return !isEmptyValue(actual) && !scalarEquals(actual, cond.value);
    case "contains":
      return fieldContains(span, cond.field, actual, cond.value as string);
    case "not_contains":
      return (
        !isEmptyValue(actual) && !fieldContains(span, cond.field, actual, cond.value as string)
      );
    case "in":
      return (cond.value as unknown[]).some((v) => scalarEquals(actual, v));
    case "not_in":
      return (
        !isEmptyValue(actual) && !(cond.value as unknown[]).some((v) => scalarEquals(actual, v))
      );
    case "greater_than": {
      const n = asNumber(actual);
      return n !== null && n > (cond.value as number);
    }
    case "less_than": {
      const n = asNumber(actual);
      return n !== null && n < (cond.value as number);
    }
    default:
      return false;
  }
}

export function describeCondition(cond: RuleCondition): string {
  const label: Record<RuleOp, string> = {
    is_empty: "is empty",
    not_empty: "is not empty",
    exists: "exists",
    is_missing: "is missing",
    equals: "=",
    not_equals: "!=",
    contains: "contains",
    not_contains: "does not contain",
    in: "is one of",
    not_in: "is not one of",
    greater_than: ">",
    less_than: "<",
  };
  if (VALUELESS_OPS.has(cond.op)) return `${cond.field} ${label[cond.op]}`;
  // Bounded: this text is repeated per matched span in the summary and run data.
  const value = JSON.stringify(cond.value);
  const shown =
    value.length > MAX_RENDERED_VALUE_LENGTH
      ? `${value.slice(0, MAX_RENDERED_VALUE_LENGTH)}…`
      : value;
  return `${cond.field} ${label[cond.op]} ${shown}`;
}

/** Matched spans listed on a finding; the count covers the rest. */
export const MAX_REPORTED_SPANS = 20;

export interface RuleMatchedSpan {
  span_id: string;
  name: string;
  span_kind: string;
  matched_conditions: string[];
}

export interface RuleEvalResult {
  identified: boolean;
  summary: string;
  data: {
    matched_span_count: number;
    checked_span_count: number;
    matched_spans: RuleMatchedSpan[];
    /** Lines of the spans download that were not JSON objects and were not checked. */
    unreadable_span_lines: number;
  };
  error?: string;
}

/**
 * A trace's spans read once for every rule detector that checks it: the JSONL
 * lines are parsed here, and each span's input/output/metadata the first time
 * any rule reads them. The worker builds one per trace and shares it.
 */
export interface RuleTrace {
  spans: SpanRow[];
  unreadable: number;
  fields: WeakMap<SpanRow, ParsedFields>;
}

export function readRuleTrace(spansJsonl: string): RuleTrace {
  return { ...readSpans(spansJsonl), fields: new WeakMap() };
}

function readSpans(spansJsonl: string): { spans: SpanRow[]; unreadable: number } {
  const spans: SpanRow[] = [];
  let unreadable = 0;
  for (const line of spansJsonl.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isPlainObject(parsed)) spans.push(parsed);
      else unreadable++;
    } catch {
      unreadable++;
    }
  }
  return { spans, unreadable };
}

function spanLabel(span: RuleMatchedSpan): string {
  return `"${span.name || span.span_id}" (${span.span_kind || "span"})`;
}

/**
 * Run a rule over a trace's spans (one JSON object per line, as the worker
 * downloads them). Pure and synchronous: no network, no model, so the same
 * trace and rule always give the same result.
 *
 * A config that no longer validates (stored before a rule changed, or written
 * around the API) is reported as an error result rather than evaluated, so a
 * broken detector shows up as failed runs instead of silently never firing.
 */
export function evaluateRuleConfig(trace: string | RuleTrace, config: unknown): RuleEvalResult {
  const empty = {
    matched_span_count: 0,
    checked_span_count: 0,
    matched_spans: [],
    unreadable_span_lines: 0,
  };
  const problem = validateRuleConfig(config);
  if (problem) {
    return { identified: false, summary: "", data: empty, error: `Invalid rule: ${problem}` };
  }
  const rule = config as RuleConfig;
  const match = rule.match ?? "any";
  const kinds = rule.spanKinds ? new Set(rule.spanKinds.map((k) => k.trim().toUpperCase())) : null;

  const { spans, unreadable, fields } = typeof trace === "string" ? readRuleTrace(trace) : trace;
  let checked = 0;
  let matchedCount = 0;
  const matched: RuleMatchedSpan[] = [];
  for (const span of spans) {
    if (kinds && !kinds.has(String(span.span_kind ?? "").toUpperCase())) continue;
    checked++;
    const parsed: ParsedFields = fields.get(span) ?? new Map();
    fields.set(span, parsed);
    const holding = rule.conditions.filter((c) => conditionHolds(span, c, parsed));
    const hit = match === "all" ? holding.length === rule.conditions.length : holding.length > 0;
    if (!hit) continue;
    matchedCount++;
    if (matched.length < MAX_REPORTED_SPANS) {
      matched.push({
        span_id: String(span.span_id ?? ""),
        name: String(span.name ?? ""),
        span_kind: String(span.span_kind ?? ""),
        matched_conditions: holding.map(describeCondition),
      });
    }
  }

  const data = {
    matched_span_count: matchedCount,
    checked_span_count: checked,
    matched_spans: matched,
    unreadable_span_lines: unreadable,
  };
  if (matchedCount === 0) return { identified: false, summary: "", data };

  const shown = matched
    .slice(0, 3)
    .map((s) => `${spanLabel(s)}: ${s.matched_conditions.join(", ")}`)
    .join("; ");
  const more = matchedCount > 3 ? `; and ${matchedCount - 3} more` : "";
  return {
    identified: true,
    // What matched comes first: tables truncate summaries, and the span name is
    // what a reader needs; the count is context.
    summary: `${shown}${more} (${matchedCount} of ${checked} checked spans matched)`,
    data,
  };
}
