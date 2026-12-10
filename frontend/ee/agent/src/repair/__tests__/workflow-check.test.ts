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
