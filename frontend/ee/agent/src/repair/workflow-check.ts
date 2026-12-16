/**
 * The static check of a repository's repair gate workflow, read at the pinned base.
 *
 * TraceRoot verifies a repair on the host; the customer's required CI check then
 * re-runs the healthy regression gate on the pull request. That rerun means
 * something only if the gate job runs the same workload: the committed harness
 * copy through the repository's own pinned CLI, installed the way the host
 * installs, on the repair sandbox's Node, against the reviewed baseline pair read
 * from the base commit, with no model or provider credential. This check reads
 * the workflow file alone, so it accepts only the job below, step for step, and
 * refuses everything else: another step, shell, container or service; any
 * environment variable but the five below, or one of them with another value; any
 * expression but the base commit's and the runner's; a base checkout over files the
 * repository already has, which would replace the pull request's; and trigger filters
 * that can skip the pull request. It cannot see what the runner image, a repository
 * setting or, when the recipe runs them, install scripts add to the job.
 *
 * Every chat and attempt of an agent shares its thread, and the text here is the
 * repository's. So names are matched without patterns, and patterns run only on the
 * gate job, which may hold at most MAX_GATE_TEXT characters.
 *
 * The gate job has this shape (spellings are the recipe's, documented with it):
 *
 *   on: pull_request            (optionally also merge_group; nothing else, and no
 *                                paths, paths-ignore or narrowed types; branches,
 *                                if set, lists the base branch)
 *   jobs.<id>:
 *     name: <recipe requiredCheck>      literal, no matrix, unique across workflows
 *     runs-on: <a Linux or macOS runner> (timeout-minutes and `defaults: run: shell: bash`
 *                                        allowed; nothing else. Not checked: on Windows there
 *                                        is no /dev/null, so the gate step fails)
 *     permissions: { contents: read }   (or the workflow's, when the job has none)
 *     env:
 *       TRACEROOT_BASE_SHA: ${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}
 *       TRACEROOT_REPAIR_MODE: local
 *       TRACEROOT_REPAIR_CASES: <recipe healthyDataset>
 *       TRACEROOT_REPAIR_ENTRY: <recipe entry>
 *       TSX_TSCONFIG_PATH: /dev/null      an empty config: the repository's own tsconfig could
 *                                        point the harness's SDK import at another file
 *     steps:
 *       - uses: actions/checkout@…           with: { persist-credentials: false }
 *       - run: test -n "$TRACEROOT_BASE_SHA"
 *       - uses: actions/checkout@…           with: { ref: ${{ env.TRACEROOT_BASE_SHA }}, path: <dir>, persist-credentials: false }
 *                                     (<dir> is a new folder: its first part is nothing at the base's root)
 *       - uses: actions/setup-node@…         with: { node-version: <repair sandbox Node> }
 *       - run: npm ci <recipe flags>
 *       - run: node node_modules/traceroot-cli/bin/traceroot.mjs evals run <harness> --gate --baseline <dir>/<recipe baseline run>
 *                                     (optionally --json and --summary-file "$GITHUB_STEP_SUMMARY")
 *
 * Steps may also have a `name`, an `id`, `env` and `timeout-minutes`, and run steps
 * `shell: bash`. The five variables may also be set on the workflow or a step, with
 * the same values.
 */
import { isScalar, parseDocument, visit, type Document } from "yaml";
import { RepairBlocked } from "./blocked.js";
import { npmCiArgs, type RepairRecipeConfig } from "./recipe.js";

export type WorkflowEvent = "pull_request" | "merge_group";

export type WorkflowCheckResult =
  | {
      ok: true;
      jobName: string;
      events: WorkflowEvent[];
      nodeVersion: string;
      npmCiFlags: string[];
    }
  | { ok: false; reason: string; detail: string };

export interface WorkflowFile {
  path: string;
  text: string;
}

export interface WorkflowCheckInput {
  /** The gate workflow named by the recipe. */
  gate: WorkflowFile;
  /** Every other workflow file at the base, for the check-name uniqueness rule. */
  others: WorkflowFile[];
  recipe: RepairRecipeConfig;
  /** The exact Node version of the repair sandbox image. */
  sandboxNode: string;
  /** The branch repairs target; a `branches` trigger filter must list it. */
  baseRef: string;
  /** The names at the root of the base commit; the base checkout needs a folder of its own. */
  rootNames: string[];
}

type Obj = Record<string, unknown>;

function refuse(reason: string, detail: string): never {
  throw new RepairBlocked(reason, detail);
}

function isObj(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether a mapping repeats a key as GitHub compares them: whatever their case. */
function repeatsKey(document: Document): boolean {
  let repeated = false;
  visit(document, {
    Map(_key, map) {
      const keys = map.items.flatMap(({ key }) =>
        isScalar(key) ? [String(key.value).toUpperCase()] : [],
      );
      repeated ||= new Set(keys).size < keys.length;
    },
  });
  return repeated;
}

/** Parse YAML with no aliases or repeated keys; null when it is not a readable mapping. */
export function parseWorkflow(text: string): Obj | null {
  try {
    // The library's own key check compares every pair, so a long mapping would stall the agent.
    const document = parseDocument(text, { uniqueKeys: false });
    if (document.errors.length > 0 || repeatsKey(document)) return null;
    const value: unknown = document.toJS({ maxAliasCount: 0 });
    return isObj(value) ? value : null;
  } catch {
    return null;
  }
}

/** An expression as compared: a run of white space is one space, with none inside the braces. */
const canonical = (text: string) =>
  text.trim().replace(/\s+/g, " ").replace("${{ ", "${{").replace(" }}", "}}");

/** The literal pieces of a text around its `${{ … }}` expressions: one piece when it has none. */
function literalParts(text: string): string[] {
  const parts: string[] = [];
  let from = 0;
  for (;;) {
    const open = text.indexOf("${{", from);
    const close = open === -1 ? -1 : text.indexOf("}}", open);
    parts.push(text.slice(from, close === -1 ? undefined : open));
    if (close === -1) return parts;
    from = close + 2;
  }
}

/** Whether a text has an expression, or an unclosed one, which GitHub rejects. */
const hasExpression = (text: string) => text.includes("${{");

/** Absent, or one value with no expression in it. */
const isLiteral = (value: unknown) =>
  value === undefined ||
  value === null ||
  (typeof value !== "object" && !hasExpression(String(value)));

/**
 * The most text the gate job may hold in all. The documented job needs about a
 * thousand characters, and under half of this with every path at its longest.
 */
const MAX_GATE_TEXT = 8192;

/** Whether the strings in a value hold more than MAX_GATE_TEXT characters together. */
function holdsTooMuchText(value: unknown): boolean {
  const left: unknown[] = [value];
  let size = 0;
  while (left.length > 0 && size <= MAX_GATE_TEXT) {
    const next = left.pop();
    if (typeof next === "string") size += next.length;
    else if (typeof next === "object" && next !== null) {
      for (const item of Object.values(next)) left.push(item);
    }
  }
  return size > MAX_GATE_TEXT;
}

function events(workflow: Obj): string[] {
  const on = workflow.on;
  if (typeof on === "string") return [on];
  if (Array.isArray(on)) return on.map(String);
  if (isObj(on)) return Object.keys(on);
  return [];
}

/** The activity types GitHub runs each trigger on when the workflow names none. */
const DEFAULT_TYPES: Record<WorkflowEvent, string[]> = {
  pull_request: ["opened", "synchronize", "reopened"],
  merge_group: ["checks_requested"],
};

function stringList(value: unknown): string[] | null {
  if (typeof value === "string") return [value];
  return Array.isArray(value) && value.every((v) => typeof v === "string") ? value : null;
}

/**
 * Refuse trigger filters that can keep the gate from running on a repair pull
 * request: `paths` or `paths-ignore` (the repair's files are not known yet), types
 * without GitHub's defaults, `branches` that do not list the base branch,
 * `branches-ignore` that is or may match it, and the two together.
 */
function checkTriggerFilters(workflow: Obj, declared: WorkflowEvent[], baseRef: string) {
  const on = isObj(workflow.on) ? workflow.on : {};
  for (const event of declared) {
    const filters = isObj(on[event]) ? on[event] : {};
    const named = (detail: string) =>
      refuse("workflow_trigger_filter", `The ${event} trigger ${detail}`);
    if (filters.paths !== undefined || filters["paths-ignore"] !== undefined) {
      named("filters by path; the gate must run whatever a repair changes");
    }
    if (filters.types !== undefined) {
      const types = stringList(filters.types);
      if (!types || DEFAULT_TYPES[event].some((t) => !types.includes(t))) {
        named(`must run on ${DEFAULT_TYPES[event].join(", ")}; its types leave some out`);
      }
    }
    if (filters.branches !== undefined) {
      const branches = stringList(filters.branches);
      if (!branches || !branches.includes(baseRef) || branches.some((b) => b.startsWith("!"))) {
        named(`lists branches without ${baseRef}, the branch repairs target`);
      }
    }
    if (filters.branches !== undefined && filters["branches-ignore"] !== undefined) {
      named("sets both branches and branches-ignore, which GitHub does not accept");
    }
    if (filters["branches-ignore"] !== undefined) {
      const ignored = stringList(filters["branches-ignore"]);
      if (!ignored || ignored.some((b) => b === baseRef || /[*?[\]+!]/.test(b))) {
        named(`ignores branches that are or may match ${baseRef}, the branch repairs target`);
      }
    }
  }
}

/** Whether a name starts with the first part, ends with the last and holds the others between, in order. */
function fits(name: string, parts: string[]): boolean {
  if (parts.length === 1) return name === parts[0];
  const last = parts[parts.length - 1];
  if (!name.startsWith(parts[0])) return false;
  let at = parts[0].length;
  for (const part of parts.slice(1, -1)) {
    const found = name.indexOf(part, at);
    if (found === -1) return false;
    at = found + part.length;
  }
  return name.length - last.length >= at && name.endsWith(last);
}

/** Whether a job can report its check under this name: an expression in its own name can be any text. */
function canReport(name: string, jobId: string, job: Obj): boolean {
  const parts = literalParts(
    job.name === undefined || job.name === null ? jobId : String(job.name),
  );
  const followedBy = (text: string) => [...parts.slice(0, -1), `${parts[parts.length - 1]}${text}`];
  if (job.uses !== undefined) return fits(name, [...followedBy(" / "), ""]);
  const matrix = isObj(job.strategy) && job.strategy.matrix !== undefined;
  return fits(name, parts) || (matrix && fits(name, [...followedBy(" ("), ")"]));
}

/** An `env` or a step's `with`: absent, or a mapping. One expression for it all would hide its names. */
function mapping(value: unknown, reason: string, what: string): Obj {
  if (value === undefined) return {};
  if (!isObj(value)) refuse(reason, `${what} must be a mapping`);
  return value;
}

const envOf = (value: unknown, where: string) =>
  mapping(value, "workflow_gate_env", `${where} env`);
const withOf = (step: Obj) => mapping(step.with, "workflow_gate_steps", "A gate job step's `with`");

const BASE_SHA = "TRACEROOT_BASE_SHA";

/**
 * Refuse any environment variable but the documented ones, each with its only value,
 * wherever it is set. Names are compared as written, so an expression that GitHub
 * would turn into another name is refused too.
 */
function checkEnv(env: Obj, where: string, documented: Record<string, string[]>) {
  for (const [name, value] of Object.entries(env)) {
    if (!Object.hasOwn(documented, name)) {
      refuse(
        "workflow_gate_env",
        `${where} sets ${name}; the gate job's environment may hold only ${Object.keys(documented).join(", ")}`,
      );
    }
    const same = (wanted: string) =>
      name === BASE_SHA && typeof value === "string"
        ? canonical(value) === canonical(wanted)
        : value === wanted;
    if (!documented[name].some(same)) {
      refuse(
        name === BASE_SHA ? "workflow_base_ref" : "workflow_wiring",
        `${where} must set ${name} to ${documented[name][0]}`,
      );
    }
  }
}

function stepsOf(job: Obj): Obj[] {
  if (!Array.isArray(job.steps) || job.steps.length === 0) {
    refuse("workflow_gate_steps", "The gate job has no steps");
  }
  return job.steps.map((step, i) => {
    if (!isObj(step))
      refuse("workflow_gate_steps", `Step ${i + 1} of the gate job is not a mapping`);
    return step;
  });
}

function uses(step: Obj, action: string): boolean {
  // GitHub resolves an action's owner and repository case-insensitively.
  return (
    typeof step.uses === "string" && new RegExp(`^${action}@[^\\s]+$`, "i").test(step.uses.trim())
  );
}

/** A run step's script. Only the white space bash ignores is trimmed. */
function runText(step: Obj): string | null {
  return typeof step.run === "string" ? step.run.replace(/^[ \t\n]+|[ \t\n]+$/g, "") : null;
}

/** A command line's words, split where bash splits them: on spaces and tabs only. */
const words = (run: string) => run.split(/[ \t]+/);

function isConditional(step: Obj): boolean {
  return (
    step.if !== undefined ||
    (step["continue-on-error"] !== undefined && step["continue-on-error"] !== false)
  );
}

function inRoot(step: Obj): boolean {
  const dir = step["working-directory"];
  return dir === undefined || dir === "." || dir === "./";
}

const CLI_PREFIXES = [
  ["node", "node_modules/traceroot-cli/bin/traceroot.mjs"],
  ["node", "./node_modules/traceroot-cli/bin/traceroot.mjs"],
  ["node_modules/.bin/traceroot"],
  ["./node_modules/.bin/traceroot"],
];

function cliArgs(run: string): string[] | null {
  if (run.includes("\n")) return null;
  const tokens = words(run);
  for (const prefix of CLI_PREFIXES) {
    if (prefix.every((token, i) => tokens[i] === token)) return tokens.slice(prefix.length);
  }
  return null;
}

function mentionsCli(run: string): boolean {
  return /traceroot-cli\/bin\/traceroot|\.bin\/traceroot|\btraceroot\s+evals\b|\bnpx\b[^\n]*\btraceroot/.test(
    run,
  );
}

const NPM_INSTALL =
  /(^|[;&|\s])npm\s+(ci|clean-install|install|i|add|isntall|in|ins|inst|insta|instal|install-ci-test|cit)(\s|$)/m;
const NPM_UPGRADE =
  /\bnpm\s+(i|install|add|update|up|upgrade)\b[^\n]*(\s-g\b|--global\b|--location[= ]global\b)|\bnpx\s+(-y\s+|--yes\s+)?npm@|\bcorepack\s+(enable|prepare|use|install|up)\b|\bvolta\s+(install|pin)\b/;

/** The base-commit expression the recipe requires for the declared triggers. */
function expectedBaseExpressions(declared: WorkflowEvent[]): string[] {
  const pr = "github.event.pull_request.base.sha";
  const mg = "github.event.merge_group.base_sha";
  return declared.includes("merge_group")
    ? [`\${{ ${pr} || ${mg} }}`, `\${{ ${mg} || ${pr} }}`]
    : [`\${{ ${pr} }}`];
}

/** The top-level keys GitHub accepts; it rejects a workflow with any other. */
const WORKFLOW_KEYS = new Set([
  "name",
  "description",
  "run-name",
  "on",
  "permissions",
  "env",
  "defaults",
  "concurrency",
  "jobs",
]);
/** Job keys the gate job may have; the matrix, reusable and conditional keys have their own reasons. */
const JOB_KEYS = new Set([
  "name",
  "runs-on",
  "permissions",
  "env",
  "defaults",
  "steps",
  "timeout-minutes",
]);
/** Step keys every gate step may have, besides its own kind's. */
const STEP_KEYS = ["name", "id", "env", "timeout-minutes", "if", "continue-on-error"];
const ACTION_STEP_KEYS = new Set([...STEP_KEYS, "uses", "with"]);
const RUN_STEP_KEYS = new Set([...STEP_KEYS, "run", "shell", "working-directory"]);
/** One argument of the install or gate line: nothing the shell would read as syntax. */
const PLAIN_ARG = /^[A-Za-z0-9._/=@+:,-]+$/;
const SUMMARY_FILE = '"$GITHUB_STEP_SUMMARY"';

/** `defaults.run` may set only `shell: bash`; a working directory has its own reason. */
function checkDefaults(scope: Obj, where: string) {
  if (scope.defaults === undefined) return;
  const defaults = isObj(scope.defaults) ? scope.defaults : null;
  const run = defaults && isObj(defaults.run) ? defaults.run : null;
  if (run?.["working-directory"] !== undefined) {
    refuse("workflow_working_directory", "The gate job must run from the repository root");
  }
  if (!run || Object.keys(defaults!).length !== 1 || Object.keys(run).some((k) => k !== "shell")) {
    refuse("workflow_gate_shell", `The ${where} defaults may set only \`run: shell: bash\``);
  }
  if (run.shell !== undefined && run.shell !== "bash") {
    refuse("workflow_gate_shell", `The ${where} default shell must be bash`);
  }
}

interface Step {
  s: Obj;
  i: number;
  run: string | null;
}

function checkGateJob(
  input: WorkflowCheckInput,
  workflow: Obj,
  job: Obj,
  declared: WorkflowEvent[],
) {
  const { recipe } = input;
  if (holdsTooMuchText([workflow.env, workflow.defaults, job])) {
    refuse(
      "workflow_gate_job",
      `The gate job holds more than ${MAX_GATE_TEXT} characters, far more than its documented steps need`,
    );
  }
  if (job.uses !== undefined) {
    refuse(
      "workflow_gate_reusable",
      "The gate job calls a reusable workflow; it must run its own steps",
    );
  }
  if (isObj(job.strategy) && job.strategy.matrix !== undefined) {
    refuse("workflow_gate_matrix", "The gate job uses a matrix; it must be a single job");
  }
  if (isConditional(job)) {
    refuse(
      "workflow_gate_conditional",
      "The gate job has an `if` or `continue-on-error`; a skipped or forgiven job would pass the check",
    );
  }
  const permissions = job.permissions !== undefined ? job.permissions : workflow.permissions;
  if (
    !isObj(permissions) ||
    Object.keys(permissions).length !== 1 ||
    permissions.contents !== "read"
  ) {
    refuse(
      "workflow_permissions",
      "The gate job must declare exactly `permissions: contents: read`",
    );
  }
  checkDefaults(workflow, "workflow's");
  checkDefaults(job, "gate job's");

  // Every environment variable the gate job can see, whatever level sets it. With each
  // value fixed, none can carry a secret or change how the shell, Node or npm runs.
  const steps = stepsOf(job);
  const documented: Record<string, string[]> = {
    [BASE_SHA]: expectedBaseExpressions(declared),
    TRACEROOT_REPAIR_MODE: ["local"],
    TRACEROOT_REPAIR_CASES: [recipe.healthyDataset],
    TRACEROOT_REPAIR_ENTRY: [recipe.entry],
    TSX_TSCONFIG_PATH: ["/dev/null"],
  };
  const workflowEnv = envOf(workflow.env, "The workflow's");
  const jobEnv = envOf(job.env, "The gate job's");
  checkEnv(workflowEnv, "The workflow", documented);
  checkEnv(jobEnv, "The gate job", documented);
  for (const step of steps) {
    checkEnv(envOf(step.env, "A gate job step's"), "A gate job step", documented);
  }
  const extraKey = Object.keys(job).find(
    (key) => !JOB_KEYS.has(key) && !["if", "continue-on-error", "strategy"].includes(key),
  );
  if (extraKey !== undefined || (job.strategy !== undefined && !isObj(job.strategy))) {
    refuse(
      "workflow_gate_job",
      `The gate job sets \`${extraKey ?? "strategy"}\`; it may set only ${[...JOB_KEYS].join(", ")}`,
    );
  }
  if (isObj(job.strategy)) {
    refuse("workflow_gate_job", "The gate job sets `strategy`; it must be a single plain job");
  }

  const all: Step[] = steps.map((s, i) => ({ s, i, run: runText(s) }));

  // Checkouts: the pull request's, and the base commit's in its own folder.
  const checkouts = all.filter(({ s }) => uses(s, "actions/checkout"));
  for (const { s } of checkouts) {
    const withs = withOf(s);
    if (withs["persist-credentials"] !== false && withs["persist-credentials"] !== "false") {
      refuse(
        "workflow_checkout_credentials",
        "Every actions/checkout in the gate job must set `persist-credentials: false`",
      );
    }
  }
  const prCheckouts = checkouts.filter(({ s }) => withOf(s).ref === undefined);
  const baseCheckouts = checkouts.filter(({ s }) => withOf(s).ref !== undefined);
  if (prCheckouts.length !== 1) {
    refuse("workflow_checkout_layout", "The gate job must check out the pull request exactly once");
  }
  const pr = prCheckouts[0];
  const prPath = withOf(pr.s).path;
  if (prPath !== undefined && prPath !== "." && prPath !== "") {
    refuse(
      "workflow_checkout_layout",
      "The pull request must be checked out at the workspace root",
    );
  }
  if (baseCheckouts.length !== 1) {
    refuse(
      "workflow_baseline_not_from_base",
      "The gate job must check out the base commit once, separately, to read the reviewed baseline",
    );
  }
  const base = baseCheckouts[0];
  const baseWith = withOf(base.s);
  if (
    typeof baseWith.ref !== "string" ||
    canonical(baseWith.ref) !== canonical("${{ env.TRACEROOT_BASE_SHA }}")
  ) {
    refuse("workflow_base_ref", "The base checkout's ref must be `${{ env.TRACEROOT_BASE_SHA }}`");
  }
  const basePath = typeof baseWith.path === "string" ? baseWith.path.replace(/\/+$/, "") : "";
  if (
    !/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(basePath) ||
    basePath.split("/").some((s) => s === "." || s === "..")
  ) {
    refuse(
      "workflow_checkout_layout",
      "The base checkout needs its own folder as a plain relative `path`",
    );
  }
  // actions/checkout empties an existing folder first: the base's files would replace the
  // pull request's, or the installed CLI. Some runners' file systems ignore case.
  const folder = basePath.split("/")[0].toLowerCase();
  const taken = ["node_modules", ".git", ...input.rootNames].map((name) => name.toLowerCase());
  if (taken.includes(folder)) {
    refuse(
      "workflow_checkout_layout",
      `The base checkout's folder must be a new one; ${folder} already exists`,
    );
  }
  if (base.i < pr.i) {
    refuse(
      "workflow_checkout_layout",
      "The pull request must be checked out before the base commit, whose folder its checkout would delete",
    );
  }
  const checkoutKeys: Array<[Step, string[]]> = [
    [pr, ["persist-credentials", "path"]],
    [base, ["persist-credentials", "path", "ref"]],
  ];
  for (const [checkout, allowed] of checkoutKeys) {
    const extra = Object.keys(withOf(checkout.s)).find((key) => !allowed.includes(key));
    if (extra !== undefined) {
      refuse(
        "workflow_checkout_layout",
        `A gate job checkout sets \`${extra}\`; it may set only ${allowed.join(", ")}`,
      );
    }
  }
  if (jobEnv[BASE_SHA] === undefined && workflowEnv[BASE_SHA] === undefined) {
    refuse("workflow_base_ref", `The gate job must set ${BASE_SHA} to ${documented[BASE_SHA][0]}`);
  }

  // The base must not be empty: an empty ref would check out the pull request instead.
  const guard = all.find(
    ({ s, i, run }) =>
      (run === 'test -n "$TRACEROOT_BASE_SHA"' || run === '[ -n "$TRACEROOT_BASE_SHA" ]') &&
      i < base.i &&
      !isConditional(s),
  );
  if (!guard) {
    refuse(
      "workflow_empty_base",
      'The gate job must stop on an empty base: run `test -n "$TRACEROOT_BASE_SHA"` before the base checkout',
    );
  }

  // Node: exactly the repair sandbox image's version.
  const setups = all.filter(({ s }) => uses(s, "actions/setup-node"));
  if (setups.length !== 1) {
    refuse(
      "workflow_node_version",
      "The gate job must set up Node exactly once with actions/setup-node",
    );
  }
  const setup = setups[0];
  const nodeWith = withOf(setup.s);
  const nodeVersion = nodeWith["node-version"];
  if (
    Object.keys(nodeWith).some((key) => key !== "node-version") ||
    typeof nodeVersion !== "string" ||
    nodeVersion.replace(/^v/, "") !== input.sandboxNode
  ) {
    refuse(
      "workflow_node_version",
      `actions/setup-node must set only node-version, exactly "${input.sandboxNode}", the repair sandbox's Node`,
    );
  }

  // Install: one `npm ci` with exactly the recipe's flags, and no npm upgrade.
  if (all.some(({ run }) => run !== null && NPM_UPGRADE.test(run))) {
    refuse(
      "workflow_npm_upgrade",
      "The gate job installs a global package or changes npm itself; it must use the image's npm",
    );
  }
  const installs = all.filter(({ run }) => run !== null && NPM_INSTALL.test(run));
  const expectedFlags = npmCiArgs(recipe.install).slice(1);
  if (installs.length !== 1) {
    refuse(
      "workflow_npm_ci",
      "The gate job must install dependencies with exactly one `npm ci` step",
    );
  }
  const install = installs[0];
  const tokens = words(install.run ?? "");
  const flags = tokens.slice(2);
  if (
    install.run!.includes("\n") ||
    tokens[0] !== "npm" ||
    tokens[1] !== "ci" ||
    flags.length !== expectedFlags.length ||
    [...flags].sort().join(" ") !== [...expectedFlags].sort().join(" ") ||
    !flags.every((flag) => PLAIN_ARG.test(flag)) ||
    !inRoot(install.s) ||
    isConditional(install.s)
  ) {
    refuse(
      "workflow_npm_ci",
      `The install step must be exactly \`npm ${npmCiArgs(recipe.install).join(" ")}\` at the repository root`,
    );
  }
  if (install.i < pr.i || install.i < setup.i) {
    refuse("workflow_npm_ci", "`npm ci` must run after the checkout and after setting up Node");
  }

  // The gate: the repository's own CLI bin on the committed harness, against the base's baseline.
  const cliSteps = all.filter(({ run }) => run !== null && mentionsCli(run));
  if (cliSteps.length !== 1) {
    refuse("workflow_gate_command", "The gate job must run the TraceRoot CLI in exactly one step");
  }
  const gate = cliSteps[0];
  const args = cliArgs(gate.run!);
  const harness = recipe.harness;
  if (
    !args ||
    args[0] !== "evals" ||
    args[1] !== "run" ||
    (args[2] !== harness && args[2] !== `./${harness}`)
  ) {
    refuse(
      "workflow_gate_command",
      `The gate step must be \`node node_modules/traceroot-cli/bin/traceroot.mjs evals run ${harness} --gate --baseline <path>\``,
    );
  }
  let gateFlag = false;
  let summary = false;
  let baselinePath: string | null = null;
  for (let i = 3; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--gate" && !gateFlag) gateFlag = true;
    else if (arg === "--baseline" && baselinePath === null && i + 1 < args.length)
      baselinePath = args[++i];
    else if (arg.startsWith("--baseline=") && baselinePath === null) baselinePath = arg.slice(11);
    else if (arg === "--json") continue;
    else if (arg === "--summary-file" && !summary && args[i + 1] === SUMMARY_FILE) {
      summary = true;
      i += 1;
    } else if (arg === `--summary-file=${SUMMARY_FILE}` && !summary) summary = true;
    else
      refuse(
        "workflow_gate_command",
        `The gate step passes ${JSON.stringify(arg)}, which the recipe does not allow`,
      );
  }
  if (!gateFlag || baselinePath === null) {
    refuse("workflow_gate_command", "The gate step must pass `--gate` and `--baseline <path>`");
  }
  const shellSyntax = [args[2], baselinePath].find((arg) => !PLAIN_ARG.test(arg));
  if (shellSyntax !== undefined) {
    refuse(
      "workflow_gate_command",
      `The gate step passes ${JSON.stringify(shellSyntax)}; paths in the gate line must use only letters, digits and . _ / -`,
    );
  }
  const expectedBaseline = `${basePath}/${recipe.baseline.run}`;
  if (baselinePath.replace(/^\.\//, "") !== expectedBaseline) {
    refuse(
      "workflow_baseline_not_from_base",
      `--baseline must be ${expectedBaseline}, the reviewed run in the base checkout, never the pull request's copy`,
    );
  }
  if (isConditional(gate.s) || !inRoot(gate.s)) {
    refuse(
      "workflow_gate_conditional",
      "The gate step must run unconditionally from the repository root, with no `continue-on-error`",
    );
  }
  if (gate.i < install.i || gate.i < base.i) {
    refuse(
      "workflow_gate_command",
      "The gate step must run after `npm ci` and after the base checkout",
    );
  }

  // Wiring: the gate step sees every documented variable; their values are checked above.
  const env = { ...workflowEnv, ...jobEnv, ...envOf(gate.s.env, "The gate step's") };
  const unset = Object.keys(documented).find((name) => env[name] === undefined);
  if (unset !== undefined) {
    refuse("workflow_wiring", `The gate step's ${unset} must be ${documented[unset][0]}`);
  }

  // Nothing else runs: exactly these six steps, each with only its own keys.
  const known = new Map<number, string>([
    [pr.i, "the pull request checkout"],
    [guard.i, "the empty-base guard"],
    [base.i, "the base checkout"],
    [setup.i, "actions/setup-node"],
    [install.i, "npm ci"],
    [gate.i, "the gate step"],
  ]);
  for (const { s, i, run } of all) {
    const label = known.get(i);
    if (label === undefined) {
      refuse(
        "workflow_gate_steps",
        `Step ${i + 1} (${typeof s.name === "string" ? s.name : (run ?? String(s.uses ?? "?")).slice(0, 80)}) is not one of the gate job's steps; the job may run only the documented ones`,
      );
    }
    const allowed = run === null ? ACTION_STEP_KEYS : RUN_STEP_KEYS;
    const extra = Object.keys(s).find((key) => !allowed.has(key));
    if (extra !== undefined) {
      refuse(
        "workflow_gate_steps",
        `${label} sets \`${extra}\`, which the gate job does not allow`,
      );
    }
    if (isConditional(s)) {
      refuse(
        "workflow_gate_conditional",
        `${label} has an \`if\` or \`continue-on-error\`; every gate step must always run`,
      );
    }
    if (s.shell !== undefined && s.shell !== "bash") {
      refuse("workflow_gate_shell", `${label} sets a shell other than bash`);
    }
    if (!inRoot(s)) {
      refuse("workflow_working_directory", `${label} must run from the repository root`);
    }
    // Every other value of a step is fixed above, so these are all an expression could be in.
    if (![s.name, s.id, s["timeout-minutes"]].every(isLiteral)) {
      refuse("workflow_gate_steps", `${label} has an expression in its name, id or timeout`);
    }
  }
  if (!isLiteral(job["timeout-minutes"])) {
    refuse("workflow_gate_job", "The gate job's timeout must be a number, not an expression");
  }
  return expectedFlags;
}

/** Check the gate workflow, and that no workflow job can produce the same check name. */
export function checkGateWorkflow(input: WorkflowCheckInput): WorkflowCheckResult {
  try {
    const workflow = parseWorkflow(input.gate.text);
    if (!workflow) {
      refuse(
        "workflow_unreadable",
        `${input.gate.path} is not a readable workflow (YAML, no aliases or repeated keys)`,
      );
    }
    const unknownKey = Object.keys(workflow).find((key) => !WORKFLOW_KEYS.has(key));
    if (unknownKey !== undefined) {
      refuse(
        "workflow_unreadable",
        `${input.gate.path} sets \`${unknownKey}\`, which GitHub rejects`,
      );
    }
    const triggers = events(workflow);
    const allowed = new Set(["pull_request", "merge_group"]);
    if (!triggers.includes("pull_request") || triggers.some((t) => !allowed.has(t))) {
      refuse(
        "workflow_triggers",
        "The gate workflow must run on pull_request, optionally with merge_group, and nothing else",
      );
    }
    const declared: WorkflowEvent[] = triggers.includes("merge_group")
      ? ["pull_request", "merge_group"]
      : ["pull_request"];
    checkTriggerFilters(workflow, declared, input.baseRef);

    const name = input.recipe.requiredCheck;
    if (!/^[\x20-\x7E]{1,128}$/.test(name) || name.trim() !== name || hasExpression(name)) {
      refuse(
        "workflow_check_name_invalid",
        "The required check name must be printable ASCII, at most 128 characters",
      );
    }
    if (!isObj(workflow.jobs)) refuse("workflow_unreadable", `${input.gate.path} has no jobs`);

    const gateIds: string[] = [];
    const rivals: string[] = [];
    for (const [jobId, job] of Object.entries(workflow.jobs)) {
      if (!isObj(job)) refuse("workflow_unreadable", `Job ${jobId} is not a mapping`);
      const literalName = job.name === undefined || job.name === null ? jobId : String(job.name);
      if (literalName === name) gateIds.push(jobId);
      else if (canReport(name, jobId, job)) rivals.push(jobId);
    }
    if (gateIds.length === 0) {
      refuse(
        rivals.length > 0 ? "workflow_check_name_not_literal" : "workflow_gate_job_missing",
        rivals.length > 0
          ? `The job producing ${JSON.stringify(name)} must name it literally, without an expression`
          : `No job in ${input.gate.path} is named ${JSON.stringify(name)}`,
      );
    }
    if (gateIds.length > 1 || rivals.length > 0) {
      refuse(
        "check_name_not_unique",
        `More than one job can report the check ${JSON.stringify(name)}`,
      );
    }
    for (const other of input.others) {
      const parsed = parseWorkflow(other.text);
      if (!parsed || (parsed.jobs !== undefined && !isObj(parsed.jobs))) {
        refuse(
          "other_workflow_unreadable",
          `${other.path} cannot be read, so the check name cannot be shown to be unique`,
        );
      }
      for (const [jobId, job] of Object.entries(isObj(parsed.jobs) ? parsed.jobs : {})) {
        if (!isObj(job))
          refuse("other_workflow_unreadable", `${other.path} job ${jobId} is not a mapping`);
        if (canReport(name, jobId, job)) {
          refuse(
            "check_name_not_unique",
            `${other.path} job ${jobId} can also report the check ${JSON.stringify(name)}`,
          );
        }
      }
    }

    const job = workflow.jobs[gateIds[0]] as Obj;
    const flags = checkGateJob(input, workflow, job, declared);
    return {
      ok: true,
      jobName: name,
      events: declared,
      nodeVersion: input.sandboxNode,
      npmCiFlags: flags,
    };
  } catch (error) {
    if (error instanceof RepairBlocked) {
      return { ok: false, reason: error.reason, detail: error.message };
    }
    throw error;
  }
}
