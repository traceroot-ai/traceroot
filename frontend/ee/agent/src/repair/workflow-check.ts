/**
 * The static check of a repository's repair gate workflow, read at the pinned base.
 *
 * TraceRoot verifies a repair on the host; the customer's required CI check then
 * re-runs the healthy regression gate on the pull request. That rerun means
 * something only if the gate job runs the same workload: the committed harness
 * copy through the repository's own pinned CLI, installed the way the host
 * installs, on the repair sandbox's Node, against the reviewed baseline pair read
 * from the base commit, with no model or provider credential. This check proves
 * that from the workflow file alone and fails closed: anything it cannot prove
 * blocks the start with a specific reason.
 *
 * The gate job has this shape (spellings are the recipe's, documented with it):
 *
 *   on: pull_request            (optionally also merge_group; nothing else)
 *   jobs.<id>:
 *     name: <recipe requiredCheck>      literal, no matrix, unique across workflows
 *     permissions: { contents: read }   (or the workflow's, when the job has none)
 *     env:
 *       TRACEROOT_BASE_SHA: ${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}
 *       TRACEROOT_REPAIR_MODE: local
 *       TRACEROOT_REPAIR_CASES: <recipe healthyDataset>
 *       TRACEROOT_REPAIR_ENTRY: <recipe entry>
 *     steps:
 *       - uses: actions/checkout@…           with: { persist-credentials: false }
 *       - run: test -n "$TRACEROOT_BASE_SHA"
 *       - uses: actions/checkout@…           with: { ref: ${{ env.TRACEROOT_BASE_SHA }}, path: <dir>, persist-credentials: false }
 *       - uses: actions/setup-node@…         with: { node-version: <repair sandbox Node> }
 *       - run: npm ci <recipe flags>
 *       - run: node node_modules/traceroot-cli/bin/traceroot.mjs evals run <harness> --gate --baseline <dir>/<recipe baseline run>
 *
 * The TRACEROOT_* variables may also be set on the workflow or on the gate step.
 */
import { parse as parseYaml } from "yaml";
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
}

type Obj = Record<string, unknown>;

class Refusal extends Error {
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message);
  }
}

function refuse(reason: string, detail: string): never {
  throw new Refusal(reason, detail);
}

function isObj(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse YAML with no aliases and unique keys; null when it is not a readable mapping. */
export function parseWorkflow(text: string): Obj | null {
  try {
    const value: unknown = parseYaml(text, { maxAliasCount: 0, uniqueKeys: true });
    return isObj(value) ? value : null;
  } catch {
    return null;
  }
}

/** `${{ a  ||  b }}` → `${{ a || b }}`, so expressions compare as written, not as spaced. */
function normalizeExpression(value: string): string {
  return value
    .trim()
    .replace(
      /\$\{\{\s*([\s\S]*?)\s*\}\}/g,
      (_m, inner: string) => `\${{ ${inner.replace(/\s+/g, " ")} }}`,
    );
}

const EXPRESSION = /\$\{\{[\s\S]*?\}\}/;

function events(workflow: Obj): string[] {
  const on = workflow.on;
  if (typeof on === "string") return [on];
  if (Array.isArray(on)) return on.map(String);
  if (isObj(on)) return Object.keys(on);
  return [];
}

/** The check run name pattern(s) a job can produce, as regular expressions. */
function checkNamePatterns(jobId: string, job: Obj): RegExp[] {
  const raw = job.name === undefined || job.name === null ? jobId : String(job.name);
  const literal = raw
    .split(/(\$\{\{[\s\S]*?\}\})/)
    .map((part) =>
      EXPRESSION.test(part) ? "[\\s\\S]*" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    )
    .join("");
  const patterns = [new RegExp(`^${literal}$`)];
  if (job.uses !== undefined) return [new RegExp(`^${literal} / [\\s\\S]*$`)];
  if (isObj(job.strategy) && job.strategy.matrix !== undefined) {
    patterns.push(new RegExp(`^${literal} \\([\\s\\S]*\\)$`));
  }
  return patterns;
}

const PROVIDER_ENV =
  /(^|_)(OPENAI|ANTHROPIC|AZURE_OPENAI|GEMINI|GOOGLE_API|GOOGLE_GENERATIVE_AI|VERTEX|MISTRAL|COHERE|GROQ|TOGETHER|FIREWORKS|DEEPSEEK|XAI|OPENROUTER|PERPLEXITY|HUGGINGFACE|HF|REPLICATE|BEDROCK|AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|GOOGLE_APPLICATION_CREDENTIALS)(_|$)|_API_KEY$|_API_TOKEN$/i;
const SECRETS_REFERENCE = /\bsecrets\s*(\.|\[)/;
/** `vars.NAME` or `vars['NAME']` in an expression: a repository or organisation variable. */
const VARS_REFERENCE = /\bvars\s*(?:\.\s*([A-Za-z_][A-Za-z0-9_-]*)|\[\s*['"]([^'"]+)['"]\s*\])/g;
/** A run script that sets later steps' environment or outputs. */
const STEP_ENV_FILE = /\bGITHUB_(ENV|OUTPUT)\b/;

function envOf(value: unknown): Obj {
  return isObj(value) ? value : {};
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
  return typeof step.uses === "string" && new RegExp(`^${action}@[^\\s]+$`).test(step.uses.trim());
}

function runText(step: Obj): string | null {
  return typeof step.run === "string" ? step.run.trim() : null;
}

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
  const tokens = run.split(/\s+/).filter(Boolean);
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
  /\bnpm\s+(i|install|add|update|up|upgrade)\b[^\n]*(\s-g\b|--global\b|--location[= ]global\b)[^\n]*\bnpm\b|\bnpx\s+(-y\s+|--yes\s+)?npm@|\bcorepack\s+(enable|prepare|use|install|up)\b|\bvolta\s+(install|pin)\b/;

/** The base-commit expression the recipe requires for the declared triggers. */
function expectedBaseExpressions(declared: WorkflowEvent[]): string[] {
  const pr = "github.event.pull_request.base.sha";
  const mg = "github.event.merge_group.base_sha";
  return declared.includes("merge_group")
    ? [`\${{ ${pr} || ${mg} }}`, `\${{ ${mg} || ${pr} }}`]
    : [`\${{ ${pr} }}`];
}

function checkGateJob(
  input: WorkflowCheckInput,
  workflow: Obj,
  job: Obj,
  declared: WorkflowEvent[],
) {
  const { recipe } = input;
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
  for (const scope of [workflow, job]) {
    const defaults = isObj(scope.defaults) ? scope.defaults : {};
    if (isObj(defaults.run) && defaults.run["working-directory"] !== undefined) {
      refuse("workflow_working_directory", "The gate job must run from the repository root");
    }
  }

  // No secret and no model-provider credential anywhere the gate job can see:
  // - no `secrets` expression anywhere in the job (its env, every step's env,
  //   `with` inputs and `run` scripts) or in the workflow's env;
  // - no environment variable with a provider key's name on the workflow, the
  //   job or a step;
  // - no repository variable with a provider key's name (`vars.OPENAI_API_KEY`);
  // - no step writing a provider key's name to $GITHUB_ENV or $GITHUB_OUTPUT,
  //   which would hand it to later steps without an `env` entry.
  // A key typed into the workflow as a literal, or read from a file, cannot be
  // recognised from the file alone; the recipe docs forbid it.
  const visible = [JSON.stringify(workflow.env ?? {}), JSON.stringify(job)];
  if (visible.some((text) => SECRETS_REFERENCE.test(text))) {
    refuse("workflow_provider_key", "The gate job references a secret; it must run with none");
  }
  const steps = stepsOf(job);
  const envNames = [workflow.env, job.env, ...steps.map((s) => s.env)].flatMap((env) =>
    Object.keys(envOf(env)),
  );
  const providerName = envNames.find((name) => PROVIDER_ENV.test(name));
  if (providerName) {
    refuse(
      "workflow_provider_key",
      `The gate job sets ${providerName}; the adapter must run with no model or provider key`,
    );
  }
  for (const text of visible) {
    for (const match of text.matchAll(VARS_REFERENCE)) {
      const name = match[1] ?? match[2] ?? "";
      if (PROVIDER_ENV.test(name)) {
        refuse(
          "workflow_provider_key",
          `The gate job reads the variable ${name}; the adapter must run with no model or provider key`,
        );
      }
    }
  }
  for (const step of steps) {
    const run = runText(step);
    if (run === null || !STEP_ENV_FILE.test(run)) continue;
    const written = (run.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []).find((word) =>
      PROVIDER_ENV.test(word),
    );
    if (written) {
      refuse(
        "workflow_provider_key",
        `A gate job step passes ${written} on through $GITHUB_ENV or $GITHUB_OUTPUT; the adapter must run with no model or provider key`,
      );
    }
  }

  // Checkouts: the pull request's, and the base commit's in its own folder.
  const checkouts = steps.map((s, i) => ({ s, i })).filter(({ s }) => uses(s, "actions/checkout"));
  for (const { s } of checkouts) {
    const withs = envOf(s.with);
    if (withs["persist-credentials"] !== false && withs["persist-credentials"] !== "false") {
      refuse(
        "workflow_checkout_credentials",
        "Every actions/checkout in the gate job must set `persist-credentials: false`",
      );
    }
  }
  const prCheckouts = checkouts.filter(({ s }) => envOf(s.with).ref === undefined);
  const baseCheckouts = checkouts.filter(({ s }) => envOf(s.with).ref !== undefined);
  if (prCheckouts.length !== 1) {
    refuse("workflow_checkout_layout", "The gate job must check out the pull request exactly once");
  }
  const prPath = envOf(prCheckouts[0].s.with).path;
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
  const baseWith = envOf(base.s.with);
  if (
    typeof baseWith.ref !== "string" ||
    normalizeExpression(baseWith.ref) !== "${{ env.TRACEROOT_BASE_SHA }}"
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
  if (envOf(base.s.env).TRACEROOT_BASE_SHA !== undefined) {
    refuse(
      "workflow_base_ref",
      "TRACEROOT_BASE_SHA must be set on the job, not redefined on a step",
    );
  }
  const baseSha = envOf(job.env).TRACEROOT_BASE_SHA ?? envOf(workflow.env).TRACEROOT_BASE_SHA;
  if (
    typeof baseSha !== "string" ||
    !expectedBaseExpressions(declared).includes(normalizeExpression(baseSha))
  ) {
    refuse(
      "workflow_base_ref",
      `TRACEROOT_BASE_SHA must be ${expectedBaseExpressions(declared)[0]} for the declared triggers`,
    );
  }

  // The base must not be empty: an empty ref would check out the pull request instead.
  const guards = steps
    .map((s, i) => ({ s, i }))
    .filter(({ s }) => {
      const run = runText(s);
      return run === 'test -n "$TRACEROOT_BASE_SHA"' || run === '[ -n "$TRACEROOT_BASE_SHA" ]';
    });
  if (
    !guards.some(
      ({ s, i }) =>
        i < base.i && !isConditional(s) && envOf(s.env).TRACEROOT_BASE_SHA === undefined,
    )
  ) {
    refuse(
      "workflow_empty_base",
      'The gate job must stop on an empty base: run `test -n "$TRACEROOT_BASE_SHA"` before the base checkout',
    );
  }

  // Node: exactly the repair sandbox image's version.
  const setups = steps.map((s, i) => ({ s, i })).filter(({ s }) => uses(s, "actions/setup-node"));
  if (setups.length !== 1) {
    refuse(
      "workflow_node_version",
      "The gate job must set up Node exactly once with actions/setup-node",
    );
  }
  const nodeWith = envOf(setups[0].s.with);
  if (
    nodeWith["node-version-file"] !== undefined ||
    nodeWith["node-version"] !== input.sandboxNode
  ) {
    refuse(
      "workflow_node_version",
      `The gate job's node-version must be exactly "${input.sandboxNode}", the repair sandbox's Node`,
    );
  }

  // Install: one `npm ci` with exactly the recipe's flags, and no npm upgrade.
  const upgrade = steps.find((s) => {
    const run = runText(s);
    return run !== null && NPM_UPGRADE.test(run);
  });
  if (upgrade) {
    refuse(
      "workflow_npm_upgrade",
      "The gate job changes npm itself; the install must use the image's npm",
    );
  }
  const installs = steps
    .map((s, i) => ({ s, i, run: runText(s) }))
    .filter(({ run }) => run !== null && NPM_INSTALL.test(run));
  const expectedFlags = npmCiArgs(recipe.install).slice(1);
  if (installs.length !== 1) {
    refuse(
      "workflow_npm_ci",
      "The gate job must install dependencies with exactly one `npm ci` step",
    );
  }
  const install = installs[0];
  const tokens = (install.run ?? "").split(/\s+/);
  const flags = tokens.slice(2);
  if (
    install.run!.includes("\n") ||
    tokens[0] !== "npm" ||
    tokens[1] !== "ci" ||
    flags.length !== expectedFlags.length ||
    [...flags].sort().join(" ") !== [...expectedFlags].sort().join(" ") ||
    !inRoot(install.s) ||
    isConditional(install.s)
  ) {
    refuse(
      "workflow_npm_ci",
      `The install step must be exactly \`npm ${npmCiArgs(recipe.install).join(" ")}\` at the repository root`,
    );
  }
  if (install.i < prCheckouts[0].i || install.i < setups[0].i) {
    refuse("workflow_npm_ci", "`npm ci` must run after the checkout and after setting up Node");
  }

  // The gate: the repository's own CLI bin on the committed harness, against the base's baseline.
  const cliSteps = steps
    .map((s, i) => ({ s, i, run: runText(s) }))
    .filter(({ run }) => run !== null && mentionsCli(run));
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
  let baselinePath: string | null = null;
  for (let i = 3; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--gate" && !gateFlag) gateFlag = true;
    else if (arg === "--baseline" && baselinePath === null && i + 1 < args.length)
      baselinePath = args[++i];
    else if (arg.startsWith("--baseline=") && baselinePath === null) baselinePath = arg.slice(11);
    else if (arg === "--json") continue;
    else
      refuse(
        "workflow_gate_command",
        `The gate step passes ${JSON.stringify(arg)}, which the recipe does not allow`,
      );
  }
  if (!gateFlag || baselinePath === null) {
    refuse("workflow_gate_command", "The gate step must pass `--gate` and `--baseline <path>`");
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

  // Wiring: the harness mode, healthy dataset and adapter entry the recipe declares.
  const env = { ...envOf(workflow.env), ...envOf(job.env), ...envOf(gate.s.env) };
  const wanted: Record<string, string> = {
    TRACEROOT_REPAIR_MODE: "local",
    TRACEROOT_REPAIR_CASES: recipe.healthyDataset,
    TRACEROOT_REPAIR_ENTRY: recipe.entry,
  };
  for (const [name, value] of Object.entries(wanted)) {
    if (env[name] !== value) {
      refuse("workflow_wiring", `The gate step's ${name} must be ${JSON.stringify(value)}`);
    }
  }
  if (env.TRACEROOT_REPAIR_BRIDGE_DIR !== undefined) {
    refuse("workflow_wiring", "The gate step must not set TRACEROOT_REPAIR_BRIDGE_DIR");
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
        `${input.gate.path} is not a readable workflow (YAML, no aliases)`,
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

    const name = input.recipe.requiredCheck;
    if (!/^[\x20-\x7E]{1,128}$/.test(name) || name.trim() !== name || EXPRESSION.test(name)) {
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
      else if (checkNamePatterns(jobId, job).some((p) => p.test(name))) rivals.push(jobId);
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
        if (checkNamePatterns(jobId, job).some((p) => p.test(name))) {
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
    if (error instanceof Refusal) return { ok: false, reason: error.reason, detail: error.message };
    throw error;
  }
}
