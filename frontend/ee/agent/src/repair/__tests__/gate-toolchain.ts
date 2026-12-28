/**
 * A test toolchain whose CLI stands in for a gate-capable TraceRoot CLI, which
 * is not released yet. Like the real one it runs each case through the host's
 * file bridge, so every output comes from the adapter in the attempt's sandbox,
 * scores it with the harness's subset match, and saves the run as
 * `.traceroot/eval/runs/<id>.json` and `<id>.cases.jsonl`. With `--gate
 * --baseline <path>` it answers with the gate's `--json` document and exit
 * codes: 0 passed, 18 regressed, 4 no baseline file. A scenario file makes it
 * misbehave as a CLI might: too old for `--gate`, or saving other cases than it
 * ran.
 */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeToolchain } from "./runtime-fixtures.js";

export interface GateScenario {
  /** Answer `--gate` as CLI 0.10.0 does: a usage error, exit 2, nothing on stdout. */
  tooOld?: boolean;
  /** Under `--gate`, leave this case out of the saved run files. */
  dropCase?: string;
  /** Under `--gate`, print a passed gate whatever the cases scored. */
  alwaysPass?: boolean;
}

export function gateToolchain(root: string, scenario: GateScenario = {}): string {
  const dir = fakeToolchain(root);
  const bin = join(dir, "node_modules/traceroot-cli/bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(dir, "scenario.json"), JSON.stringify(scenario));
  writeFileSync(join(bin, "traceroot.mjs"), GATE_CLI);
  chmodSync(join(bin, "traceroot.mjs"), 0o755);
  return dir;
}

const GATE_CLI = String.raw`import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const toolchain = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const s = JSON.parse(readFileSync(join(toolchain, "scenario.json"), "utf8"));
const args = process.argv.slice(2);
const gate = args.includes("--gate");
const baselinePath = args.includes("--baseline") ? args[args.indexOf("--baseline") + 1] : null;
const fail = (code, message, exit) => {
  process.stderr.write(JSON.stringify({ error: { code, message } }));
  process.exit(exit);
};
if (gate && s.tooOld) fail("usage", "unknown option '--gate'", 2);
if (gate && (!baselinePath || !existsSync(baselinePath))) fail("not_found", "no baseline run file", 4);
const cases = readFileSync(process.env.TRACEROOT_REPAIR_CASES, "utf8")
  .split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l));
const bridge = process.env.TRACEROOT_REPAIR_BRIDGE_DIR;
let sequence = 0;
async function ask(input) {
  sequence += 1;
  const id = String(sequence).padStart(6, "0");
  const request = join(bridge, "requests", id + ".json");
  writeFileSync(request + ".tmp", JSON.stringify({ version: 1, id, input }));
  renameSync(request + ".tmp", request);
  const response = join(bridge, "responses", id + ".json");
  while (!existsSync(response)) await new Promise((r) => setTimeout(r, 20));
  return JSON.parse(readFileSync(response, "utf8"));
}
const subset = (expected, output) =>
  expected !== null && typeof expected === "object" && !Array.isArray(expected)
    ? output !== null && typeof output === "object" && !Array.isArray(output) &&
      Object.entries(expected).every(([k, v]) => subset(v, output[k]))
    : JSON.stringify(expected) === JSON.stringify(output);
const lines = [];
for (const c of cases) {
  const answer = await ask(c.input);
  const value = answer.ok === true && subset(c.expected, answer.output);
  const scores = [{ scorer_name: "repair_subset_match", scorer_version: "1", value, passed: value, explanation: null }];
  lines.push({ schema_version: "1", case_id: c.id, status: "not_scored", input: c.input,
    output: answer.ok === true ? answer.output : null, expected: c.expected, scores, scorer_errors: [],
    task_error: answer.ok === true ? null : String(answer.error), trace_id: null, duration_ms: 1 });
}
const saved = gate && s.dropCase ? lines.filter((l) => l.case_id !== s.dropCase) : lines;
const template = baselinePath
  ? JSON.parse(readFileSync(baselinePath, "utf8"))
  : { schema_version: "1", kind: "eval_run", status: "completed", run_mode: "full", is_final: true,
      scorers: [{ name: "repair_subset_match", version: "1" }], artifact: { run: "r", cases: "c", payloads: "complete" } };
const run = { ...template, local_run_id: "run_fake",
  counts: { cases: saved.length, errored: 0, task_errors: saved.filter((l) => l.task_error).length, scorer_errors: 0, not_scored: saved.length },
  cases: saved.map(({ case_id, status, scores, task_error, scorer_errors, trace_id, duration_ms }) =>
    ({ case_id, status, scores, task_error, scorer_errors, trace_id, duration_ms })) };
mkdirSync(".traceroot/eval/runs", { recursive: true });
// As the SDK writes it: one document over many lines.
writeFileSync(".traceroot/eval/runs/run_fake.json", JSON.stringify(run, null, 2));
writeFileSync(".traceroot/eval/runs/run_fake.cases.jsonl", saved.map((l) => JSON.stringify(l)).join("\n") + "\n");
if (!gate) {
  process.stdout.write(JSON.stringify({ schema_version: 1, outcome: "ok", runs: [{ local_run_id: "run_fake" }] }));
  process.exit(0);
}
const failing = s.alwaysPass ? [] : lines.filter((l) => l.scores[0].value !== true).map((l) => ({
  case_id: l.case_id, scorer: "repair_subset_match", metric: "repair_subset_match", reason: "failed", value: l.scores[0].value, error: null }));
const pass = failing.length === 0;
process.stdout.write(JSON.stringify({
  schema_version: 1, outcome: pass ? "ok" : "regressed", file: "harness", sdk: null, project_id: null,
  runs: [{ local_run_id: "run_fake" }], baseline: { local_run_id: template.local_run_id }, verdict: null, failure: null,
  gate: { decision: pass ? "pass" : "fail",
    reasons: pass ? [] : [{ effect: "failed", code: "failing_checks", message: failing.length + " required checks fail" }],
    failing, required: [], notes: [], baseline: { local_run_id: template.local_run_id }, candidate: { local_run_id: "run_fake" } },
}));
process.exit(pass ? 0 : 18);
`;
