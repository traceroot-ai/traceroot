/**
 * Argument checking for the SDK's jsonSchemaValidator hook. The SDK's bundled
 * ajv decides what is valid; this module only rewrites its errors into ones a
 * model can act on: every bad path, the expected type or values, unknown keys
 * by name (with the likely intended one), and the accepted top-level shape. A
 * call whose arguments arrive wrapped in a single `arguments`, `params`,
 * `input` or `args` object is unwrapped when the inner object is valid.
 */
import type { jsonSchemaValidator } from "@modelcontextprotocol/server";
import { Ajv } from "@modelcontextprotocol/server/validators/ajv";
import type { InputSchema, ParamSchema } from "@traceroot-ai/tools";

type AjvError = NonNullable<ReturnType<InstanceType<typeof Ajv>["compile"]>["errors"]>[number];

// `format` is left to the API, which validates again; verbose errors carry the
// value and the schema each one is about. Every call is checked first by a
// validator that stops at the first error, which costs little whatever the
// size of the arguments; only arguments small enough to explain in full are
// then checked again for every error.
const ajvOptions = {
  strict: false,
  verbose: true,
  validateFormats: false,
  validateSchema: false,
} as const;
const firstErrorAjv = new Ajv({ ...ajvOptions, allErrors: false });
const allErrorsAjv = new Ajv({ ...ajvOptions, allErrors: true });

/**
 * Largest arguments (JSON characters) checked for every error. Reporting every
 * error keeps each one with its value and schema, so its cost grows with the
 * input; past this, only the first error is reported.
 */
const MAX_FULLY_EXPLAINED_CHARS = 16 * 1024;

/** Keys a client sometimes wraps the real arguments in. */
const WRAPPER_KEYS = ["arguments", "params", "input", "args"];

/** Enum values listed in the shape summary before it says "…". */
const SHAPE_ENUM_LIMIT = 8;

const BOUND_WORDING: Readonly<Record<string, string>> = {
  ">=": "at least",
  "<=": "at most",
  ">": "more than",
  "<": "less than",
};

export type ArgumentCheck =
  | { ok: true; args: Record<string, unknown>; unwrappedFrom?: string }
  | { ok: false; message: string };

interface Issue {
  path: string;
  message: string;
}

/**
 * Compile `schema` once and return the check for one call's arguments.
 * `hidden` params get their own explanation instead of "unknown argument".
 */
export function argumentChecker(
  toolName: string,
  schema: InputSchema,
  hidden: ReadonlySet<string>,
): (raw: unknown) => ArgumentCheck {
  const firstError = firstErrorAjv.compile(schema);
  const allErrors = allErrorsAjv.compile(schema);
  const issuesOf = (args: unknown): Issue[] => {
    if (firstError(args)) return [];
    if ((JSON.stringify(args) ?? "").length > MAX_FULLY_EXPLAINED_CHARS) {
      return [
        ...explain(firstError.errors ?? [], hidden),
        { path: "", message: "the arguments are too large to list every problem; fix this one" },
      ];
    }
    allErrors(args);
    return explain(allErrors.errors ?? [], hidden);
  };
  return (raw) => {
    const args = raw ?? {};
    const issues = issuesOf(args);
    if (issues.length === 0) {
      return { ok: true, args: args as Record<string, unknown> };
    }
    const wrapper = wrappedArguments(schema, args);
    if (wrapper) {
      const inner = issuesOf(wrapper.inner);
      if (inner.length === 0) {
        return { ok: true, args: wrapper.inner, unwrappedFrom: wrapper.key };
      }
      return { ok: false, message: render(toolName, schema, inner, wrapper.key) };
    }
    return { ok: false, message: render(toolName, schema, issues, undefined) };
  };
}

/**
 * The SDK's validator hook around a check. The SDK reports a refusal itself, as
 * an isError result prefixed "Invalid arguments for tool <name>:".
 */
export function sdkValidator(
  check: (raw: unknown) => ArgumentCheck,
  on: { invalid?: (message: string) => void; unwrapped?: (args: object) => void } = {},
): jsonSchemaValidator {
  return {
    getValidator: <T>() => {
      return (input: unknown) => {
        const checked = check(input);
        if (!checked.ok) {
          on.invalid?.(checked.message);
          return { valid: false, data: undefined, errorMessage: checked.message };
        }
        if (checked.unwrappedFrom) on.unwrapped?.(checked.args);
        // The hook is generic over the caller's type; the schema is what checked it.
        return { valid: true, data: checked.args as T, errorMessage: undefined };
      };
    },
  };
}

/** The inner object when `args` is a lone wrapper key the schema does not declare. */
function wrappedArguments(
  schema: InputSchema,
  args: unknown,
): { key: string; inner: Record<string, unknown> } | undefined {
  if (!isPlainObject(args)) return undefined;
  const keys = Object.keys(args);
  const key = keys[0];
  if (keys.length !== 1 || !WRAPPER_KEYS.includes(key!) || Object.hasOwn(schema.properties, key!)) {
    return undefined;
  }
  const inner = args[key!];
  return isPlainObject(inner) ? { key: key!, inner } : undefined;
}

/**
 * The most places (a top-level argument, or one item of an argument's list)
 * whose errors are explained. Explaining is not linear in the number of errors
 * (each union looks through the rest), so a few kilobytes of bad list items
 * would otherwise take seconds; a model fixes the first few and calls again.
 */
const MAX_EXPLAINED_PLACES = 20;

/** Most problems listed in one refusal. */
const MAX_LISTED_ISSUES = 20;

function explain(errors: readonly AjvError[], hidden: ReadonlySet<string>): Issue[] {
  const { kept, more } = firstPlaces(errors);
  const issues = pickUnionBranches(dropTypeFollowUps(kept)).map((error) =>
    "keyword" in error ? issueOf(error, hidden) : error,
  );
  const listed = issues.slice(0, MAX_LISTED_ISSUES);
  const unlisted = issues.length - listed.length;
  if (unlisted > 0) listed.push({ path: "", message: `and ${plural(unlisted, "more problem")}` });
  if (more > 0) {
    listed.push({ path: "", message: `and problems in ${plural(more, "more place")}, not listed` });
  }
  return listed;
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/**
 * The errors in the first MAX_EXPLAINED_PLACES places, in ajv's order, and how
 * many places were left out. A place is the path up to the first list index,
 * wherever it is (`/filters/5`, `/spec/filters/5`), so each list item is one
 * place and a union and all its branches' errors stay together.
 */
function firstPlaces(errors: readonly AjvError[]): { kept: AjvError[]; more: number } {
  const places = new Set<string>();
  const skipped = new Set<string>();
  const kept: AjvError[] = [];
  for (const error of errors) {
    const place = placeOf(error.instancePath);
    if (!places.has(place)) {
      if (places.size >= MAX_EXPLAINED_PLACES) {
        skipped.add(place);
        continue;
      }
      places.add(place);
    }
    kept.push(error);
  }
  return { kept, more: skipped.size };
}

/** `/spec/filters/5/value` -> `/spec/filters/5`; a path with no list index is its own place. */
function placeOf(instancePath: string): string {
  const segments = instancePath.split("/");
  const index = segments.findIndex((segment, i) => i > 0 && /^\d+$/.test(segment));
  return index === -1 ? instancePath : segments.slice(0, index + 1).join("/");
}

/** A value of the wrong type also fails its enum and the like; the type error says it all. */
function dropTypeFollowUps(errors: readonly AjvError[]): AjvError[] {
  const typed = errors
    .filter((error) => error.keyword === "type")
    .map((error) => ({ at: error.instancePath, under: error.schemaPath.replace(/\/type$/, "/") }));
  return errors.filter(
    (error) =>
      error.keyword === "type" ||
      !typed.some(
        ({ at, under }) => error.instancePath === at && error.schemaPath.startsWith(under),
      ),
  );
}

/**
 * Ajv reports every branch of a failed union. Keep one explanation per union,
 * innermost first: the branch whose `const` fields the value already matches (a
 * discriminated union); when none matches and every branch is told apart by
 * one `const` field, that field's accepted values; otherwise the branch with
 * the fewest problems.
 */
function pickUnionBranches(errors: AjvError[]): (AjvError | Issue)[] {
  let remaining: (AjvError | Issue)[] = errors;
  const unions = errors
    .filter((error) => error.keyword === "anyOf")
    .sort((a, b) => b.schemaPath.length - a.schemaPath.length);
  for (const union of unions) {
    const prefix = `${union.schemaPath}/`;
    const inUnion = (error: AjvError | Issue): error is AjvError =>
      "keyword" in error &&
      error.schemaPath.startsWith(prefix) &&
      (error.instancePath === union.instancePath ||
        error.instancePath.startsWith(`${union.instancePath}/`));
    const branches = new Map<number, AjvError[]>();
    for (const error of remaining.filter(inUnion)) {
      const index = Number(error.schemaPath.slice(prefix.length).split("/")[0]);
      branches.set(index, [...(branches.get(index) ?? []), error]);
    }
    const schemas = (union.parentSchema as ParamSchema | undefined)?.anyOf as ParamSchema[];
    const explanation = explainUnion(schemas ?? [], union.data, branches, union.instancePath);
    remaining = [
      ...remaining.filter((error) => error !== union && !inUnion(error)),
      ...explanation,
    ];
  }
  return remaining;
}

function explainUnion(
  schemas: ParamSchema[],
  value: unknown,
  branches: ReadonlyMap<number, AjvError[]>,
  instancePath: string,
): (AjvError | Issue)[] {
  let best: AjvError[] | undefined;
  let bestScore = -Infinity;
  let anyDiscriminated = false;
  for (const [index, found] of branches) {
    const matches = discriminatorMatches(schemas[index], value);
    anyDiscriminated ||= matches > 0;
    const score = matches * 1000 - found.length;
    if (score > bestScore) {
      best = found;
      bestScore = score;
    }
  }
  const tag = anyDiscriminated ? undefined : discriminatorIssue(schemas, value, instancePath);
  if (tag) return [tag];
  return (
    best ?? [{ path: readablePath(instancePath), message: "does not match any accepted shape" }]
  );
}

/**
 * For a union whose branches all fix the same field to a `const` string (a
 * `field` or `type` tag), the issue for a value whose tag is none of them.
 */
function discriminatorIssue(
  schemas: ParamSchema[],
  value: unknown,
  instancePath: string,
): Issue | undefined {
  if (!isPlainObject(value)) return undefined;
  const propertiesOf = (schema: ParamSchema | undefined) =>
    (schema?.properties ?? {}) as Record<string, ParamSchema>;
  for (const name of Object.keys(propertiesOf(schemas[0]))) {
    const values = schemas.map((schema) => propertiesOf(schema)[name]?.const);
    if (!values.every((v): v is string => typeof v === "string")) continue;
    if (!(name in value)) return undefined;
    const accepted = [...new Set(values)];
    const guess = typeof value[name] === "string" ? closest(value[name], accepted) : undefined;
    return {
      path: readablePath(`${instancePath}/${name}`),
      message:
        `must be one of ${accepted.map((v) => JSON.stringify(v)).join(", ")}, ` +
        `got ${JSON.stringify(value[name])}` +
        (guess ? `; did you mean ${JSON.stringify(guess)}?` : ""),
    };
  }
  return undefined;
}

function discriminatorMatches(schema: ParamSchema | undefined, value: unknown): number {
  if (!isPlainObject(value) || !isPlainObject(schema?.properties)) return 0;
  let matches = 0;
  for (const [name, property] of Object.entries(schema.properties as Record<string, ParamSchema>)) {
    if (
      property.const !== undefined &&
      JSON.stringify(property.const) === JSON.stringify(value[name])
    ) {
      matches++;
    }
  }
  return matches;
}

/** One ajv error as a model-readable issue. */
function issueOf(error: AjvError, hidden: ReadonlySet<string>): Issue {
  const path = readablePath(error.instancePath);
  const { params, data } = error;
  const at = (message: string): Issue => ({ path, message });
  switch (error.keyword) {
    case "required":
      return at(`missing required ${path ? "field" : "argument"} "${params.missingProperty}"`);
    case "additionalProperties": {
      const name = String(params.additionalProperty);
      if (!path && hidden.has(name)) {
        return at(
          `argument "${name}" is not accepted here; leave it out (the connection already decides it)`,
        );
      }
      const known = Object.keys((error.parentSchema as ParamSchema | undefined)?.properties ?? {});
      const guess = closest(name, known);
      return at(
        `unknown ${path ? "field" : "argument"} "${name}"${guess ? ` (did you mean "${guess}"?)` : ""}`,
      );
    }
    case "type":
      if (!path) return at(`the arguments must be a JSON object, got ${describe(data)}`);
      return at(`expected ${String(params.type).split(",").join(" or ")}, got ${describe(data)}`);
    case "enum":
      return at(
        `expected one of ${(params.allowedValues as unknown[]).map((v) => JSON.stringify(v)).join(", ")}, got ${describe(data)}`,
      );
    case "const":
      return at(`expected ${JSON.stringify(params.allowedValue)}, got ${describe(data)}`);
    case "minimum":
    case "maximum":
    case "exclusiveMinimum":
    case "exclusiveMaximum":
      return at(`must be ${BOUND_WORDING[params.comparison]} ${params.limit}, got ${data}`);
    case "minLength":
      return at(`must be at least ${params.limit} characters long`);
    case "maxLength":
      return at(`must be at most ${params.limit} characters long, got ${String(data).length}`);
    case "minItems":
      return at(`needs at least ${params.limit} item(s), got ${(data as unknown[]).length}`);
    case "maxItems":
      return at(`takes at most ${params.limit} item(s), got ${(data as unknown[]).length}`);
    case "maxProperties":
      return at(`takes at most ${params.limit} field(s)`);
    default:
      return at(error.message ?? "is not valid");
  }
}

/** "/filters/0/value" -> "filters[0].value". */
function readablePath(instancePath: string): string {
  return instancePath
    .split("/")
    .slice(1)
    .map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"))
    .reduce(
      (path, segment) =>
        /^\d+$/.test(segment) ? `${path}[${segment}]` : path ? `${path}.${segment}` : segment,
      "",
    );
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A short description of a value the caller sent: its type, and for a scalar the value. */
function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  if (typeof value === "object") return "an object";
  if (typeof value === "string") {
    const shown = value.length > 40 ? `${value.slice(0, 40)}…` : value;
    return `string ${JSON.stringify(shown)}`;
  }
  return `${typeof value} ${String(value)}`;
}

/** The known name the caller most likely meant, if one is close. */
function closest(name: string, known: readonly string[]): string | undefined {
  const squash = (text: string) => text.toLowerCase().replace(/[_\-\s]/g, "");
  const exact = known.find((candidate) => squash(candidate) === squash(name));
  if (exact) return exact;
  let best: string | undefined;
  let bestDistance = 3;
  const squashed = squash(name);
  for (const candidate of known) {
    const other = squash(candidate);
    // Lengths this far apart are at least this many edits apart; skipping them
    // keeps a long name from costing its length times every candidate's.
    if (Math.abs(squashed.length - other.length) >= bestDistance) continue;
    const distance = editDistance(squashed, other);
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length]!;
}

/** The accepted top-level shape, one entry per argument. */
export function describeShape(schema: InputSchema): string {
  const required = new Set(schema.required);
  const fields = Object.entries(schema.properties).map(([name, property]) => {
    const suffix = required.has(name) ? " (required)" : "";
    return `"${name}": ${typeLabel(property)}${suffix}`;
  });
  return `{${fields.join(", ")}}`;
}

function typeLabel(schema: ParamSchema): string {
  if (Array.isArray(schema.enum)) {
    const shown = schema.enum.slice(0, SHAPE_ENUM_LIMIT).map((option) => JSON.stringify(option));
    return shown.join(" | ") + (schema.enum.length > SHAPE_ENUM_LIMIT ? " | …" : "");
  }
  if (Array.isArray(schema.anyOf)) return "object (one of several shapes; see the schema)";
  const types = schema.type === undefined ? ["any"] : [schema.type].flat();
  return types
    .map((type) =>
      type === "array" && isPlainObject(schema.items)
        ? `array of ${typeLabel(schema.items as ParamSchema)}`
        : type,
    )
    .join(" | ");
}

/** The SDK prefixes this with "Invalid arguments for tool <name>:". */
function render(
  toolName: string,
  schema: InputSchema,
  issues: Issue[],
  wrapperKey: string | undefined,
): string {
  const lines = [issues.length === 1 ? "1 problem:" : `${issues.length} problems:`];
  for (const issue of issues) {
    lines.push(issue.path ? `- ${issue.path}: ${issue.message}` : `- ${issue.message}`);
  }
  if (wrapperKey) {
    lines.push(
      `The arguments were read from inside "${wrapperKey}"; send them at the top level instead.`,
    );
  }
  lines.push(
    `${toolName} takes one flat JSON object: ${describeShape(schema)}. Fix the arguments above and call again.`,
  );
  return lines.join("\n");
}
