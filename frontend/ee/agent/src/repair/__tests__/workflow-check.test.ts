/**
 * The gate workflow static check, rule by rule, on the committed fixture's
 * workflow. Each test changes one thing and expects its specific reason.
 */
import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { parseRecipeConfig } from "../recipe.js";
import { checkGateWorkflow, type WorkflowFile } from "../workflow-check.js";
import { fixtureText } from "./fake-github.js";

const NODE = "24.23.0";
const GATE_PATH = ".github/workflows/repair-gate.yml";
const recipe = parseRecipeConfig(Buffer.from(fixtureText(".traceroot/repair.json")));
const gateText = fixtureText(GATE_PATH);
const ciText = fixtureText(".github/workflows/ci.yml");

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function edit(mutate: (wf: Obj, job: Obj, steps: Obj[]) => void, text = gateText): string {
  const wf = parse(text) as Obj;
  const job = wf.jobs["repair-gate"];
  mutate(wf, job, job.steps);
  return stringify(wf);
}

function check(
  text: string,
  others: WorkflowFile[] = [{ path: ".github/workflows/ci.yml", text: ciText }],
  r = recipe,
) {
  return checkGateWorkflow({
    gate: { path: GATE_PATH, text },
    others,
    recipe: r,
    sandboxNode: NODE,
    baseRef: "main",
  });
}

function stepIndex(steps: Obj[], test: (s: Obj) => boolean): number {
  const i = steps.findIndex(test);
  if (i < 0) throw new Error("step not found");
  return i;
}
const isBaseCheckout = (s: Obj) => s.with?.ref !== undefined;
const isPrCheckout = (s: Obj) =>
  String(s.uses ?? "").startsWith("actions/checkout") && s.with?.ref === undefined;
const isGate = (s: Obj) => String(s.run ?? "").includes("traceroot.mjs");
const isInstall = (s: Obj) => String(s.run ?? "").startsWith("npm ci");
const isGuard = (s: Obj) => String(s.run ?? "").startsWith("test -n");

describe("the gate workflow static check", () => {
  it("passes the committed fixture workflow and returns what the attempt pins", () => {
    expect(check(gateText)).toEqual({
      ok: true,
      jobName: "TraceRoot repair gate",
      events: ["pull_request", "merge_group"],
      nodeVersion: NODE,
      npmCiFlags: ["--ignore-scripts"],
    });
  });

  it("accepts pull_request alone, with the pull-request-only base expression", () => {
    const text = edit((wf, job) => {
      wf.on = { pull_request: { branches: ["main"] } };
      job.env.TRACEROOT_BASE_SHA = "${{ github.event.pull_request.base.sha }}";
    });
    expect(check(text)).toMatchObject({ ok: true, events: ["pull_request"] });
  });

  it("blocks a workflow that reads the baseline from the pull request checkout", () => {
    const text = edit((_wf, _job, steps) => {
      steps[stepIndex(steps, isGate)].run =
        "node node_modules/traceroot-cli/bin/traceroot.mjs evals run evals/repair-harness-v1.eval.ts --gate --baseline evals/baseline/run.json";
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_baseline_not_from_base" });
  });

  it("blocks a workflow with no separate base checkout", () => {
    const text = edit((_wf, _job, steps) => {
      steps.splice(stepIndex(steps, isBaseCheckout), 1);
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_baseline_not_from_base" });
  });

  it("blocks a matrix gate job", () => {
    const text = edit((_wf, job) => {
      job.strategy = { matrix: { node: ["24.23.0"] } };
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_gate_matrix" });
  });

  it("blocks a gate job whose name is an expression", () => {
    const text = edit((_wf, job) => {
      job.name = "${{ github.workflow }}";
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_check_name_not_literal" });
  });

  it("blocks when no job is named for the required check", () => {
    const text = edit((_wf, job) => {
      job.name = "Something else";
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_gate_job_missing" });
  });

  it("blocks a check name another job in the same workflow also reports", () => {
    const text = edit((wf) => {
      wf.jobs.copy = {
        name: "TraceRoot repair gate",
        "runs-on": "ubuntu-24.04",
        steps: [{ run: "true" }],
      };
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "check_name_not_unique" });
  });

  it.each([
    ["a literal name", "name: TraceRoot repair gate"],
    ["an expression name that can produce it", "name: ${{ matrix.check }}"],
    ["a job id equal to it", null],
  ])("blocks a check name another workflow's job can report (%s)", (_label, nameLine) => {
    const other = nameLine
      ? `on: push\njobs:\n  other:\n    ${nameLine}\n    runs-on: ubuntu-24.04\n    steps:\n      - run: "true"\n`
      : `on: push\njobs:\n  TraceRoot repair gate:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: "true"\n`;
    expect(check(gateText, [{ path: ".github/workflows/other.yml", text: other }])).toMatchObject({
      ok: false,
      reason: "check_name_not_unique",
    });
  });

  it("allows another workflow's matrix job whose names cannot collide", () => {
    expect(check(gateText)).toMatchObject({ ok: true });
  });

  it("blocks when another workflow cannot be read", () => {
    expect(
      check(gateText, [{ path: ".github/workflows/broken.yml", text: "jobs: [unclosed\n" }]),
    ).toMatchObject({ ok: false, reason: "other_workflow_unreadable" });
  });

  it("blocks a reusable-workflow gate job", () => {
    const text = edit((wf) => {
      wf.jobs["repair-gate"] = {
        name: "TraceRoot repair gate",
        uses: "acme/ci/.github/workflows/gate.yml@main",
      };
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_gate_reusable" });
  });

  it.each([
    ["an if on the job", (job: Obj) => (job.if = "github.actor != 'bot'")],
    ["continue-on-error on the job", (job: Obj) => (job["continue-on-error"] = true)],
    [
      "an if on the gate step",
      (_job: Obj, steps: Obj[]) => (steps[stepIndex(steps, isGate)].if = "always()"),
    ],
    [
      "continue-on-error on the gate step",
      (_job: Obj, steps: Obj[]) => (steps[stepIndex(steps, isGate)]["continue-on-error"] = true),
    ],
  ])("blocks %s", (_label, mutate) => {
    const text = edit((_wf, job, steps) => mutate(job, steps));
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_gate_conditional" });
  });

  it.each([
    ["no permissions", (wf: Obj) => delete wf.permissions],
    ["write permissions", (wf: Obj) => (wf.permissions = { contents: "write" })],
    ["an extra scope", (wf: Obj) => (wf.permissions = { contents: "read", checks: "write" })],
    ["read-all", (wf: Obj) => (wf.permissions = "read-all")],
    ["a job that widens them", (_wf: Obj, job: Obj) => (job.permissions = "write-all")],
  ])("blocks %s", (_label, mutate) => {
    const text = edit((wf, job) => mutate(wf, job));
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_permissions" });
  });

  it("accepts the permissions on the job instead of the workflow", () => {
    const text = edit((wf, job) => {
      delete wf.permissions;
      job.permissions = { contents: "read" };
    });
    expect(check(text)).toMatchObject({ ok: true });
  });

  it.each([
    ["the pull request checkout", isPrCheckout],
    ["the base checkout", isBaseCheckout],
  ])("blocks %s without persist-credentials: false", (_label, which) => {
    const text = edit((_wf, _job, steps) => {
      delete steps[stepIndex(steps, which)].with["persist-credentials"];
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_checkout_credentials" });
  });

  it("blocks a base checkout of anything but TRACEROOT_BASE_SHA", () => {
    const text = edit((_wf, _job, steps) => {
      steps[stepIndex(steps, isBaseCheckout)].with.ref =
        "${{ github.event.pull_request.head.sha }}";
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_base_ref" });
  });

  it.each([
    ["the head commit", "${{ github.event.pull_request.head.sha }}"],
    ["no merge queue base while merge_group triggers", "${{ github.event.pull_request.base.sha }}"],
    ["a branch name", "${{ github.base_ref }}"],
  ])("blocks TRACEROOT_BASE_SHA set to %s", (_label, value) => {
    const text = edit((_wf, job) => {
      job.env.TRACEROOT_BASE_SHA = value;
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_base_ref" });
  });

  it("blocks a workflow that does not stop on an empty base", () => {
    const text = edit((_wf, _job, steps) => {
      steps.splice(stepIndex(steps, isGuard), 1);
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_empty_base" });
  });

  it("blocks a guard that runs only after the base checkout", () => {
    const text = edit((_wf, _job, steps) => {
      const [guard] = steps.splice(stepIndex(steps, isGuard), 1);
      steps.splice(stepIndex(steps, isBaseCheckout) + 1, 0, guard);
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_empty_base" });
  });

  it.each([
    ["a major version only", 24],
    ["another exact version", "24.11.1"],
    ["an alias", "lts/*"],
  ])("blocks node-version as %s", (_label, version) => {
    const text = edit((_wf, _job, steps) => {
      steps[stepIndex(steps, (s) => String(s.uses ?? "").startsWith("actions/setup-node"))].with[
        "node-version"
      ] = version;
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_node_version" });
  });

  it("blocks a gate job without actions/setup-node", () => {
    const text = edit((_wf, _job, steps) => {
      steps.splice(
        stepIndex(steps, (s) => String(s.uses ?? "").startsWith("actions/setup-node")),
        1,
      );
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_node_version" });
  });

  it.each([
    ["npm install", "npm install"],
    ["npm ci without the recipe's flags", "npm ci"],
    ["npm ci with an extra flag", "npm ci --ignore-scripts --legacy-peer-deps"],
    ["npm ci chained with another command", "npm ci --ignore-scripts && npm run build"],
  ])("blocks %s", (_label, run) => {
    const text = edit((_wf, _job, steps) => {
      steps[stepIndex(steps, isInstall)].run = run;
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_npm_ci" });
  });

  it("blocks npm ci run outside the repository root", () => {
    const text = edit((_wf, _job, steps) => {
      steps[stepIndex(steps, isInstall)]["working-directory"] = "packages/app";
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_npm_ci" });
  });

  it.each([
    "npm install -g npm@11.6.0",
    "npm i --global npm",
    "npx -y npm@10 ci",
    "corepack enable",
  ])("blocks an npm self-upgrade (%s)", (run) => {
    const text = edit((_wf, _job, steps) => {
      steps.splice(stepIndex(steps, isInstall), 0, { run });
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_npm_upgrade" });
  });

  it.each([
    [
      "no --gate",
      "node node_modules/traceroot-cli/bin/traceroot.mjs evals run evals/repair-harness-v1.eval.ts --baseline base/evals/baseline/run.json",
    ],
    [
      "a global CLI",
      "traceroot evals run evals/repair-harness-v1.eval.ts --gate --baseline base/evals/baseline/run.json",
    ],
    [
      "npx",
      "npx traceroot-cli evals run evals/repair-harness-v1.eval.ts --gate --baseline base/evals/baseline/run.json",
    ],
    [
      "another eval file",
      "node node_modules/traceroot-cli/bin/traceroot.mjs evals run evals/own.eval.ts --gate --baseline base/evals/baseline/run.json",
    ],
    [
      "--upload",
      "node node_modules/traceroot-cli/bin/traceroot.mjs evals run evals/repair-harness-v1.eval.ts --gate --baseline base/evals/baseline/run.json --upload",
    ],
    [
      "a baseline id",
      "node node_modules/traceroot-cli/bin/traceroot.mjs evals run evals/repair-harness-v1.eval.ts --gate --baseline",
    ],
  ])("blocks a gate step with %s", (_label, run) => {
    const text = edit((_wf, _job, steps) => {
      steps[stepIndex(steps, isGate)].run = run;
    });
    const result = check(text);
    expect(result.ok).toBe(false);
    expect(["workflow_gate_command", "workflow_baseline_not_from_base"]).toContain(
      (result as { reason: string }).reason,
    );
  });

  it("accepts the bin link and --baseline=", () => {
    const text = edit((_wf, _job, steps) => {
      steps[stepIndex(steps, isGate)].run =
        "./node_modules/.bin/traceroot evals run evals/repair-harness-v1.eval.ts --json --gate --baseline=base/evals/baseline/run.json";
    });
    expect(check(text)).toMatchObject({ ok: true });
  });

  it.each([
    ["mode", "TRACEROOT_REPAIR_MODE", "bridge"],
    ["dataset", "TRACEROOT_REPAIR_CASES", "evals/other.jsonl"],
    ["entry", "TRACEROOT_REPAIR_ENTRY", "src/index.mjs"],
  ])("blocks the wrong %s wiring", (_label, name, value) => {
    const text = edit((_wf, job) => {
      job.env[name] = value;
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_wiring" });
  });

  it("accepts the wiring on the gate step instead of the job", () => {
    const text = edit((_wf, job, steps) => {
      const env = { ...job.env };
      delete job.env.TRACEROOT_REPAIR_MODE;
      steps[stepIndex(steps, isGate)].env = { TRACEROOT_REPAIR_MODE: env.TRACEROOT_REPAIR_MODE };
    });
    expect(check(text)).toMatchObject({ ok: true });
  });

  it.each([
    [
      "a secret in the job env",
      (_wf: Obj, job: Obj) => (job.env.TOKEN_X = "${{ secrets.ANYTHING }}"),
    ],
    ["a provider key name", (_wf: Obj, job: Obj) => (job.env.OPENAI_API_KEY = "sk-test")],
    [
      "an Anthropic key on the gate step",
      (_wf: Obj, _job: Obj, steps: Obj[]) =>
        (steps[stepIndex(steps, isGate)].env = { ANTHROPIC_API_KEY: "x" }),
    ],
    ["a secret in the workflow env", (wf: Obj) => (wf.env = { X: "${{ secrets.KEY }}" })],
    [
      "a secret passed to an action",
      (_wf: Obj, _job: Obj, steps: Obj[]) =>
        (steps[stepIndex(steps, isPrCheckout)].with.token = "${{ secrets.PAT }}"),
    ],
  ])("blocks %s", (_label, mutate) => {
    const text = edit((wf, job, steps) => mutate(wf, job, steps));
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_provider_key" });
  });

  it.each([
    ["push", { push: null, pull_request: null }],
    ["pull_request_target", { pull_request_target: null }],
    ["workflow_dispatch", ["pull_request", "workflow_dispatch"]],
  ])("blocks a %s trigger", (_label, on) => {
    const text = edit((wf) => {
      wf.on = on;
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_triggers" });
  });

  it.each([
    ["not YAML", "jobs: [\n"],
    ["an alias", "on: pull_request\nx: &a 1\ny: *a\njobs: {}\n"],
    ["a duplicate key", "on: pull_request\non: push\njobs: {}\n"],
  ])("blocks a gate workflow that is %s", (_label, text) => {
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_unreadable" });
  });

  it("blocks a working-directory default", () => {
    const text = edit((_wf, job) => {
      job.defaults = { run: { "working-directory": "app" } };
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_working_directory" });
  });
});

const isSetupNode = (s: Obj) => String(s.uses ?? "").startsWith("actions/setup-node");

/** Move the step `which` picks to just before the step `before` picks. */
function moveBefore(steps: Obj[], which: (s: Obj) => boolean, before: (s: Obj) => boolean) {
  const [step] = steps.splice(stepIndex(steps, which), 1);
  steps.splice(stepIndex(steps, before), 0, step);
}

describe("the gate job's model-provider keys", () => {
  it.each([
    [
      "a secret in a run script",
      (steps: Obj[]) =>
        steps.splice(stepIndex(steps, isInstall), 0, {
          run: 'echo "${{ secrets.OPENAI_API_KEY }}" > .key',
        }),
    ],
    [
      "a provider key variable under another env name",
      (steps: Obj[]) =>
        (steps[stepIndex(steps, isGate)].env = { MODEL_TOKEN: "${{ vars.OPENAI_API_KEY }}" }),
    ],
    [
      "a provider key variable passed to an action",
      (steps: Obj[]) =>
        (steps[stepIndex(steps, isPrCheckout)].with.token = "${{ vars['GEMINI_API_KEY'] }}"),
    ],
  ])("blocks %s", (_label, mutate) => {
    const text = edit((_wf, _job, steps) => {
      mutate(steps);
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_provider_key" });
  });

  it.each([
    ["every secret as JSON", "${{ toJSON(secrets) }}"],
    ["every secret, spaced and in another case", "${{ toJson( secrets ) }}"],
    ["an upper-case secrets context", "${{ SECRETS.OPENAI_API_KEY }}"],
    ["a mixed-case vars context", "${{ Vars.OPENAI_API_KEY }}"],
    ["every repository variable as JSON", "${{ toJSON(vars) }}"],
    ["a variable picked by an expression", "${{ vars[github.head_ref] }}"],
  ])("blocks %s", (_label, value) => {
    const text = edit((_wf, job) => {
      job.env.CFG = value;
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_provider_key" });
  });

  it("blocks another job's outputs passed into the gate job", () => {
    const text = edit((wf, job) => {
      wf.jobs.prep = {
        "runs-on": "ubuntu-24.04",
        outputs: { k: "${{ steps.k.outputs.k }}" },
        steps: [{ id: "k", run: 'echo "k=${{ secrets.OPENAI_API_KEY }}" >> "$GITHUB_OUTPUT"' }],
      };
      job.env.K = "${{ needs.prep.outputs.k }}";
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_gate_job" });
  });

  it("allows other named variables, a cache path among them, and a quoted word", () => {
    const text = edit((_wf, job) => {
      job.env.REGION = "${{ vars.DEPLOY_REGION }}";
      job.env.HF_HOME = "${{ vars.HF_HOME }}";
      job.env.LABEL = "${{ format('{0} secrets vars needs', github.head_ref) }}";
    });
    expect(check(text)).toMatchObject({ ok: true });
  });

  it.each(["HF_TOKEN", "HUGGING_FACE_HUB_TOKEN", "hf_hub_token"])(
    "still blocks the provider token %s",
    (name) => {
      const text = edit((_wf, job) => {
        job.env[name] = "x";
      });
      expect(check(text)).toMatchObject({ ok: false, reason: "workflow_provider_key" });
    },
  );
});

describe("the gate job runs only its documented steps", () => {
  const GATE_LINE =
    "node node_modules/traceroot-cli/bin/traceroot.mjs evals run evals/repair-harness-v1.eval.ts --gate --baseline base/evals/baseline/run.json";

  it.each([
    [
      "copying the pull request's baseline over the base's",
      "cp evals/baseline/* base/evals/baseline/",
    ],
    [
      "linking the base's baseline to the pull request's",
      "ln -sf ../../../evals/baseline/run.json base/evals/baseline/run.json",
    ],
    [
      "rewiring the cases through $GITHUB_ENV",
      'echo "TRACEROOT_REPAIR_CASES=evals/other.jsonl" >> "$GITHUB_ENV"',
    ],
    ["writing a provider key to $GITHUB_ENV", 'echo "OPENAI_API_KEY=$(cat .key)" >> "$GITHUB_ENV"'],
    [
      "writing a provider key to $GITHUB_OUTPUT",
      "echo ANTHROPIC_API_KEY=$(cat .key) >> ${GITHUB_OUTPUT}",
    ],
    ["reinstalling with another npm", "npm exec --yes npm@10 -- ci --ignore-scripts"],
    ["changing node_modules with another package manager", "pnpm add left-pad"],
  ])("blocks an extra step %s", (_label, run) => {
    const text = edit((_wf, _job, steps) => {
      steps.splice(stepIndex(steps, isGate), 0, { run });
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_gate_steps" });
  });

  it("blocks an extra action step", () => {
    const text = edit((_wf, _job, steps) => {
      steps.push({ uses: "actions/cache@v4", with: { path: "node_modules", key: "k" } });
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_gate_steps" });
  });

  it.each([
    ["the gate step", isGate, "true {0}"],
    ["npm ci", isInstall, "sh"],
  ])("blocks a custom shell on %s", (_label, which, shell) => {
    const text = edit((_wf, _job, steps) => {
      steps[stepIndex(steps, which)].shell = shell;
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_gate_shell" });
  });

  it.each([
    ["the job", (_wf: Obj, job: Obj) => (job.defaults = { run: { shell: "echo {0}" } })],
    ["the workflow", (wf: Obj) => (wf.defaults = { run: { shell: "true {0}" } })],
  ])("blocks a default shell on %s", (_label, mutate) => {
    const text = edit((wf, job) => mutate(wf, job));
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_gate_shell" });
  });

  it("accepts bash, on a step or as the default", () => {
    const text = edit((wf, _job, steps) => {
      wf.defaults = { run: { shell: "bash" } };
      steps[stepIndex(steps, isGate)].shell = "bash";
    });
    expect(check(text)).toMatchObject({ ok: true });
  });

  it.each([
    ["container", "node:18-bookworm"],
    ["services", { db: { image: "postgres:17" } }],
    ["needs", "build"],
    ["environment", "production"],
    ["outputs", { x: "y" }],
    ["strategy", { "fail-fast": false }],
  ])("blocks the job key %s", (key, value) => {
    const text = edit((wf, job) => {
      if (key === "needs") wf.jobs.build = { "runs-on": "ubuntu-24.04", steps: [{ run: "true" }] };
      job[key] = value;
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_gate_job" });
  });

  it.each([
    [
      "NODE_OPTIONS on the job",
      (_wf: Obj, job: Obj) => (job.env.NODE_OPTIONS = "--require ./src/x.cjs"),
    ],
    ["NODE_ENV on the workflow", (wf: Obj) => (wf.env = { NODE_ENV: "production" })],
    [
      "npm_config_ on the job",
      (_wf: Obj, job: Obj) => (job.env.npm_config_ignore_scripts = "true"),
    ],
    [
      "NPM_CONFIG_ on the install step",
      (_wf: Obj, _job: Obj, steps: Obj[]) =>
        (steps[stepIndex(steps, isInstall)].env = { NPM_CONFIG_LEGACY_PEER_DEPS: "true" }),
    ],
  ])("blocks %s", (_label, mutate) => {
    const text = edit((wf, job, steps) => mutate(wf, job, steps));
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_gate_env" });
  });

  it("recognises actions whatever their case, so a second checkout is refused", () => {
    const checkout = edit((_wf, _job, steps) => {
      steps.splice(stepIndex(steps, isGate), 0, {
        uses: "Actions/Checkout@v4",
        with: {
          ref: "${{ github.event.pull_request.head.sha }}",
          path: "base",
          "persist-credentials": false,
        },
      });
    });
    expect(check(checkout)).toMatchObject({ ok: false, reason: "workflow_baseline_not_from_base" });
    const setup = edit((_wf, _job, steps) => {
      steps.splice(stepIndex(steps, isInstall) + 1, 0, {
        uses: "Actions/Setup-Node@v4",
        with: { "node-version": "18" },
      });
    });
    expect(check(setup)).toMatchObject({ ok: false, reason: "workflow_node_version" });
  });

  it.each([
    [
      "registry-url on setup-node",
      isSetupNode,
      "registry-url",
      "https://npm.example.test",
      "workflow_node_version",
    ],
    ["cache on setup-node", isSetupNode, "cache", "npm", "workflow_node_version"],
    [
      "submodules on the pull request checkout",
      isPrCheckout,
      "submodules",
      true,
      "workflow_checkout_layout",
    ],
    ["lfs on the base checkout", isBaseCheckout, "lfs", true, "workflow_checkout_layout"],
    [
      "another repository on the base checkout",
      isBaseCheckout,
      "repository",
      "acme/other",
      "workflow_checkout_layout",
    ],
  ])("blocks %s", (_label, which, key, value, reason) => {
    const text = edit((_wf, _job, steps) => {
      steps[stepIndex(steps, which)].with[key] = value;
    });
    expect(check(text)).toMatchObject({ ok: false, reason });
  });

  it.each([
    ["the pull request checkout", isPrCheckout],
    ["actions/setup-node", isSetupNode],
  ])("blocks an if on %s", (_label, which) => {
    const text = edit((_wf, _job, steps) => {
      steps[stepIndex(steps, which)].if = "false";
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_gate_conditional" });
  });

  it("blocks a working directory on the guard", () => {
    const text = edit((_wf, _job, steps) => {
      steps[stepIndex(steps, isGuard)]["working-directory"] = "app";
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_working_directory" });
  });

  it.each([
    ['--summary-file "$GITHUB_STEP_SUMMARY"', `${GATE_LINE} --summary-file "$GITHUB_STEP_SUMMARY"`],
    ['--summary-file="$GITHUB_STEP_SUMMARY"', `${GATE_LINE} --summary-file="$GITHUB_STEP_SUMMARY"`],
  ])("accepts %s on the gate step", (_label, run) => {
    const text = edit((_wf, _job, steps) => {
      steps[stepIndex(steps, isGate)].run = run;
    });
    expect(check(text)).toMatchObject({ ok: true });
  });

  it("blocks a summary file anywhere else", () => {
    const text = edit((_wf, _job, steps) => {
      steps[stepIndex(steps, isGate)].run = `${GATE_LINE} --summary-file evals/summary.md`;
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_gate_command" });
  });

  it("accepts node-version with a leading v", () => {
    const text = edit((_wf, _job, steps) => {
      steps[stepIndex(steps, isSetupNode)].with["node-version"] = `v${NODE}`;
    });
    expect(check(text)).toMatchObject({ ok: true });
  });

  it.each([
    ["harness", "evals/repair-harness-v1.eval.ts||true", null],
    ["baseline run", null, "evals/baseline/run.json|true"],
  ])("blocks shell syntax in the recipe's %s path", (_label, harness, run) => {
    const r = {
      ...recipe,
      harness: harness ?? recipe.harness,
      baseline: run ? { ...recipe.baseline, run } : recipe.baseline,
    };
    const text = edit((_wf, _job, steps) => {
      steps[stepIndex(steps, isGate)].run =
        `node node_modules/traceroot-cli/bin/traceroot.mjs evals run ${r.harness} --gate --baseline base/${r.baseline.run}`;
    });
    expect(check(text, undefined, r)).toMatchObject({ ok: false, reason: "workflow_gate_command" });
  });
});

describe("the gate workflow's trigger filters", () => {
  it.each([
    ["branches without the base branch", { pull_request: { branches: ["release"] } }],
    ["branches with a negated base", { pull_request: { branches: ["main", "!main"] } }],
    ["paths", { pull_request: { paths: ["src/**"] } }],
    ["paths-ignore", { pull_request: { "paths-ignore": ["src/**"] } }],
    ["types without the defaults", { pull_request: { types: ["labeled"] } }],
    ["branches-ignore naming the base", { pull_request: { "branches-ignore": ["main"] } }],
    ["branches-ignore with a pattern", { pull_request: { "branches-ignore": ["ma*"] } }],
    [
      "merge_group types without checks_requested",
      { pull_request: null, merge_group: { types: [] } },
    ],
  ])("blocks %s", (_label, on) => {
    const text = edit((wf, job) => {
      wf.on = on;
      if (!("merge_group" in on)) {
        job.env.TRACEROOT_BASE_SHA = "${{ github.event.pull_request.base.sha }}";
      }
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_trigger_filter" });
  });

  it("accepts filters that still run on every repair pull request", () => {
    const text = edit((wf) => {
      wf.on = {
        pull_request: {
          branches: ["main", "release/*"],
          types: ["opened", "synchronize", "reopened", "labeled"],
        },
        merge_group: { types: ["checks_requested"] },
      };
    });
    expect(check(text)).toMatchObject({ ok: true });
    const ignoring = edit((wf, job) => {
      wf.on = { pull_request: { "branches-ignore": ["gh-pages"] } };
      job.env.TRACEROOT_BASE_SHA = "${{ github.event.pull_request.base.sha }}";
    });
    expect(check(ignoring)).toMatchObject({ ok: true });
  });
});

describe("the gate job's layout and order", () => {
  it.each([
    [
      "the pull request checked out into a folder",
      (steps: Obj[]) => (steps[stepIndex(steps, isPrCheckout)].with.path = "app"),
    ],
    [
      "the pull request checked out twice",
      (steps: Obj[]) =>
        steps.splice(0, 0, { uses: "actions/checkout@v4", with: { "persist-credentials": false } }),
    ],
    [
      "the base checked out with no folder",
      (steps: Obj[]) => delete steps[stepIndex(steps, isBaseCheckout)].with.path,
    ],
    [
      "the base checked out above the workspace",
      (steps: Obj[]) => (steps[stepIndex(steps, isBaseCheckout)].with.path = "../base"),
    ],
  ])("blocks %s", (_label, mutate) => {
    const text = edit((_wf, _job, steps) => {
      mutate(steps);
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_checkout_layout" });
  });

  it.each([
    ["a gate job with no steps", (job: Obj) => (job.steps = [])],
    ["a gate job whose step is not a mapping", (job: Obj) => job.steps.push("run: true")],
  ])("blocks %s", (_label, mutate) => {
    const text = edit((_wf, job) => {
      mutate(job);
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_gate_steps" });
  });

  it.each([
    ["characters outside printable ASCII", "TraceRoot repair gate ✓"],
    ["more than 128 characters", "g".repeat(129)],
    ["a leading space", " TraceRoot repair gate"],
  ])("blocks a required check name with %s", (_label, name) => {
    const text = edit((_wf, job) => {
      job.name = name;
    });
    expect(check(text, undefined, { ...recipe, requiredCheck: name })).toMatchObject({
      ok: false,
      reason: "workflow_check_name_invalid",
    });
  });

  it.each([
    ["npm ci before the pull request checkout", isInstall, isPrCheckout, "workflow_npm_ci"],
    ["npm ci before setting up Node", isInstall, isSetupNode, "workflow_npm_ci"],
    ["the gate before npm ci", isGate, isInstall, "workflow_gate_command"],
  ])("blocks %s", (_label, which, before, reason) => {
    const text = edit((_wf, _job, steps) => moveBefore(steps, which, before));
    expect(check(text)).toMatchObject({ ok: false, reason });
  });

  it("blocks the gate before the base checkout", () => {
    const text = edit((_wf, _job, steps) => {
      const [base] = steps.splice(stepIndex(steps, isBaseCheckout), 1);
      steps.push(base);
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_gate_command" });
  });

  it.each([
    ["an if on the empty-base guard", isGuard, "if", "always()", "workflow_empty_base"],
    [
      "continue-on-error on the empty-base guard",
      isGuard,
      "continue-on-error",
      true,
      "workflow_empty_base",
    ],
    ["an if on npm ci", isInstall, "if", "always()", "workflow_npm_ci"],
    ["continue-on-error on npm ci", isInstall, "continue-on-error", true, "workflow_npm_ci"],
  ])("blocks %s", (_label, which, key, value, reason) => {
    const text = edit((_wf, _job, steps) => {
      steps[stepIndex(steps, which)][key] = value;
    });
    expect(check(text)).toMatchObject({ ok: false, reason });
  });

  it("blocks TRACEROOT_BASE_SHA redefined on the base checkout or the guard", () => {
    const onCheckout = edit((_wf, _job, steps) => {
      steps[stepIndex(steps, isBaseCheckout)].env = { TRACEROOT_BASE_SHA: "${{ github.sha }}" };
    });
    expect(check(onCheckout)).toMatchObject({ ok: false, reason: "workflow_base_ref" });
    const onGuard = edit((_wf, _job, steps) => {
      steps[stepIndex(steps, isGuard)].env = { TRACEROOT_BASE_SHA: "x" };
    });
    expect(check(onGuard)).toMatchObject({ ok: false, reason: "workflow_empty_base" });
  });

  it("blocks a node-version-file", () => {
    const text = edit((_wf, _job, steps) => {
      steps[stepIndex(steps, isSetupNode)].with["node-version-file"] = ".nvmrc";
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_node_version" });
  });

  it("blocks TRACEROOT_REPAIR_BRIDGE_DIR on the gate step", () => {
    const text = edit((_wf, _job, steps) => {
      steps[stepIndex(steps, isGate)].env = { TRACEROOT_REPAIR_BRIDGE_DIR: "/tmp/bridge" };
    });
    expect(check(text)).toMatchObject({ ok: false, reason: "workflow_wiring" });
  });
});
