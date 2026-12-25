import registrySnapshot from "./widget-registry.generated.json";
import { MAX_KEY_LENGTH } from "@/features/filters/predicate";
import { BREAKDOWN_UNSUPPORTED_DISPLAYS, DISPLAY_TYPES } from "./types";
import type { WidgetSpec, WidgetSchemaField } from "./types";

/**
 * Semantic validation of a shape-valid query widget spec against the widget
 * field registry snapshot (widget-registry.generated.json, regenerated with
 * scripts/sync_public_openapi.py). The zod WidgetSpecSchema checks structure;
 * this layer checks vocabulary — that every referenced field actually exists
 * on the view with the referenced capability — mirroring the SQL compiler's
 * registry rules so a widget that creates can never 4xx forever at query time.
 * Every error enumerates the valid options so callers (agent, CLI, API users)
 * can self-correct.
 */

type RegistryView = { fields: Record<string, WidgetSchemaField> };

const REGISTRY = registrySnapshot as Record<string, RegistryView>;

/**
 * Read one entry out of a registry record by a caller-supplied name.
 *
 * Every name here comes from the model or an API client, so a plain index
 * would resolve `__proto__`, `toString`, or `constructor` to something
 * inherited from Object.prototype: truthy, so the "unknown X" branch is
 * skipped, and the next property access on it throws — a 500 rather than the
 * correctable error the caller should get. Own keys only, so an unrecognized
 * name always takes the normal unknown-name path.
 */
function lookup<T>(record: Record<string, T>, name: string): T | undefined {
  return Object.hasOwn(record, name) ? record[name] : undefined;
}

export type VocabularyResult = { ok: true } | { ok: false; error: string };

// The SQL compiler coerces number-field filter values with Python's float():
// numeric strings are accepted — including inf/infinity/nan spellings,
// underscore digit grouping, exponents, and surrounding whitespace — and
// anything else raises. Mirror that acceptance, so create-time validation is
// neither stricter nor looser than the query engine.
const DIGITS = String.raw`\d(?:_?\d)*`;
// Surrounding whitespace as Python strips it, NOT as JS trim() does. JS also
// strips the zero-width no-break space (U+FEFF) and other format characters
// that float() rejects, so trimming with trim() would admit a value the query
// engine then refuses on every render. Trimming a narrower set can only be
// stricter than the compiler, which fails at create rather than at query.
const PY_SPACE = " \t\n\r\f\v";
const COMPILER_FLOAT_RE = new RegExp(
  `^[+-]?(?:inf(?:inity)?|nan|(?:${DIGITS}(?:\\.(?:${DIGITS})?)?|\\.${DIGITS})(?:[eE][+-]?${DIGITS})?)$`,
  "i",
);

// An index scan from each end, linear in the value's length. A regex for the
// trailing run (`[…]+$`) retries from every character of a whitespace run
// that is not at the end, which is quadratic in the run's length.
function stripPySpace(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && PY_SPACE.includes(value[start])) start++;
  while (end > start && PY_SPACE.includes(value[end - 1])) end--;
  return value.slice(start, end);
}

const BREAKDOWN_DISPLAYS = DISPLAY_TYPES.filter(
  (type) => !BREAKDOWN_UNSUPPORTED_DISPLAYS.has(type),
).join(", ");

const names = (
  fields: Record<string, WidgetSchemaField>,
  keep: (f: WidgetSchemaField) => boolean,
) =>
  Object.keys(fields)
    .filter((name) => keep(fields[name]))
    .join(", ");

export function validateWidgetSpecVocabulary(spec: WidgetSpec): VocabularyResult {
  const view = lookup(REGISTRY, spec.view);
  if (!view) {
    // WidgetSpecSchema pins the view enum already; fail closed if they drift.
    return {
      ok: false,
      error: `unknown view "${spec.view}" — valid views: ${Object.keys(REGISTRY).join(", ")}`,
    };
  }
  const fields = view.fields;

  const measure = lookup(fields, spec.metric.measure);
  if (!measure || measure.aggs.length === 0) {
    return {
      ok: false,
      error:
        `unknown measure "${spec.metric.measure}" for view "${spec.view}" — ` +
        `valid measures: ${names(fields, (f) => f.aggs.length > 0)}`,
    };
  }
  if (!measure.aggs.includes(spec.metric.agg)) {
    return {
      ok: false,
      error:
        `agg "${spec.metric.agg}" not allowed for measure "${spec.metric.measure}" on view ` +
        `"${spec.view}" — valid aggs: ${measure.aggs.join(", ")}`,
    };
  }

  if (spec.breakdown !== null) {
    // The compiler settles the display/breakdown pairing before it resolves
    // the breakdown field, so this precedes the vocabulary checks below.
    if (BREAKDOWN_UNSUPPORTED_DISPLAYS.has(spec.display.type)) {
      return {
        ok: false,
        error:
          `display "${spec.display.type}" does not support a breakdown dimension — ` +
          `displays that support a breakdown: ${BREAKDOWN_DISPLAYS}`,
      };
    }
    const breakdown = lookup(fields, spec.breakdown);
    const valid = `valid breakdowns: ${names(fields, (f) => f.groupable)}`;
    if (!breakdown) {
      return {
        ok: false,
        error: `unknown breakdown "${spec.breakdown}" for view "${spec.view}" — ${valid}`,
      };
    }
    if (!breakdown.groupable) {
      return {
        ok: false,
        error: `breakdown "${spec.breakdown}" is not groupable on view "${spec.view}" — ${valid}`,
      };
    }
  }

  for (const filter of spec.filters) {
    const field = lookup(fields, filter.field);
    if (!field || field.filterOps.length === 0) {
      return {
        ok: false,
        error:
          `unknown filter field "${filter.field}" for view "${spec.view}" — ` +
          `valid filter fields: ${names(fields, (f) => f.filterOps.length > 0)}`,
      };
    }
    if (!field.filterOps.includes(filter.op)) {
      return {
        ok: false,
        error:
          `filter op "${filter.op}" not allowed for field "${filter.field}" on view ` +
          `"${spec.view}" — valid ops: ${field.filterOps.join(", ")}`,
      };
    }
    // The compiler's keyed-filter rules (widget_query.py): a field that reads a map
    // needs a key, any other field refuses one, and a key is capped in characters.
    if (field.requiresKey && filter.key === undefined) {
      return {
        ok: false,
        error: `filter on field "${filter.field}" on view "${spec.view}" requires a key`,
      };
    }
    if (!field.requiresKey && filter.key !== undefined) {
      return {
        ok: false,
        error: `field "${filter.field}" on view "${spec.view}" does not take a key`,
      };
    }
    // Spread counts code points, as Python's len() does; .length counts UTF-16 units.
    if (filter.key !== undefined && [...filter.key].length > MAX_KEY_LENGTH) {
      return {
        ok: false,
        error:
          `key on field "${filter.field}" on view "${spec.view}" exceeds ` +
          `${MAX_KEY_LENGTH} characters`,
      };
    }
    if (
      field.type === "number" &&
      typeof filter.value === "string" &&
      !COMPILER_FLOAT_RE.test(stripPySpace(filter.value))
    ) {
      return {
        ok: false,
        error:
          `filter value "${filter.value}" for field "${filter.field}" on view ` +
          `"${spec.view}" must be numeric`,
      };
    }
  }

  // Absent flag means histogrammable (older cached schemas), matching the
  // WidgetSchemaField contract; the generated snapshot always carries it.
  if (spec.display.type === "histogram" && measure.histogrammable === false) {
    return {
      ok: false,
      error:
        `measure "${spec.metric.measure}" cannot be histogrammed on view "${spec.view}" — ` +
        `histogrammable measures: ${names(fields, (f) => f.histogrammable !== false)}`,
    };
  }

  return { ok: true };
}
