/**
 * Reproduction end to end on the host, with no service: a fake GitHub serves the
 * committed fixture repository, a host shell stands in for the attempt sandbox, and
 * the released pinned toolchain (traceroot-cli 0.10.0, @traceroot-ai/traceroot
 * 0.8.3, tsx 4.21.0) runs the real TraceRoot harness over the supplied case.
 *
 * The sandbox's `npm ci` runs offline: the test seeds its npm cache with exactly
 * the lockfile's tarballs (by integrity) from the host's npm cache, which installing
 * the toolchain fills. The host stands in for the sandbox image, so its Node and
 * npm are pinned in place of the image's in both the runtime and the start check.
 *
 * Needs `npm ci` in repair-toolchain. Skipped without it, unless
 * REPAIR_TOOLCHAIN_TESTS=1 (CI), where a missing prerequisite fails instead.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  originalCaseJsonl,
  repairInputFromCheck,
  RepairEvidenceError,
  type RepairAttemptInputV1,
  type RepairEvidenceKind,
  type RepairOriginalCase,
} from "@traceroot/core/repair-attempts";
import type { ExecOptions, ExecResult } from "../../executors/interface.js";
import { reproduceRepairAttempt, type EvidenceStore, type ReproduceDeps } from "../reproduce.js";
import { checkRepairStart } from "../start-check.js";
import {
  BRANCH,
  fakeGithub,
  fixtureRepo,
  fixtureText,
  ORIGINAL_CASE_FILE,
  OWNER,
  REPO,
  TOKEN,
  type FakeGithub,
} from "./fake-github.js";
import { LocalTestExecutor } from "./local-executor.js";
import { fakeToolchain, hostNpmMajor, timeoutShim, TOOLCHAIN } from "./runtime-fixtures.js";

const spawned: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (command: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
      spawned.push({ command, args, env: { ...options?.env } });
      return actual.spawn(command, args, options as never);
    },
  };
});

const HOST_NODE = process.versions.node;
const REQUIRED = process.env.REPAIR_TOOLCHAIN_TESTS === "1";
const toolchainInstalled = existsSync(
  join(TOOLCHAIN, "node_modules/traceroot-cli/bin/traceroot.mjs"),
);
const SECRETS: Record<string, string> = {
  GITHUB_TOKEN: "ghp_session_token_from_chat_0000",
  TRACEROOT_API_KEY: "tr-live-key-0000",
  OPENAI_API_KEY: "sk-provider-0000",
  ANTHROPIC_API_KEY: "sk-ant-0000",
  INTERNAL_API_SECRET: "internal-secret-0000",
  DAYTONA_API_KEY: "dtn-0000",
};

/** Integrity → tarball file in an npm cache. */
function cachedTarball(cache: string, integrity: string): string {
  const [algo, b64] = integrity.split(/\s+/)[0].split("-");
  const hex = Buffer.from(b64, "base64").toString("hex");
  return join(
    cache,
    "_cacache",
    "content-v2",
    algo,
    hex.slice(0, 2),
    hex.slice(2, 4),
    hex.slice(4),
  );
}

const HOST_CACHE = (() => {
  try {
    return execFileSync("npm", ["config", "get", "cache"]).toString().trim();
  } catch {
    return "";
  }
})();
const LOCK = JSON.parse(fixtureText("package-lock.json")) as {
  packages: Record<string, { integrity?: string; optional?: boolean }>;
};
const REQUIRED_TARBALLS = Object.values(LOCK.packages).filter((m) => m.integrity && !m.optional);
const cacheReady =
  HOST_CACHE !== "" &&
  REQUIRED_TARBALLS.every((m) => existsSync(cachedTarball(HOST_CACHE, m.integrity!)));
const runnable = toolchainInstalled && cacheReady;

/** The host shell as the sandbox, with npm forced offline (its cache is seeded). */
class OfflineExecutor extends LocalTestExecutor {
  exec(command: string, options?: ExecOptions): Promise<ExecResult> {
    return super.exec(command, {
      ...options,
      env: { ...options?.env, npm_config_offline: "true" },
    });
  }
}

function seedCache(scratch: string): void {
  for (const meta of Object.values(LOCK.packages)) {
    if (!meta.integrity) continue;
    const from = cachedTarball(HOST_CACHE, meta.integrity);
    if (!existsSync(from)) continue; // another platform's optional package
    const to = cachedTarball(join(scratch, "npm-cache"), meta.integrity);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
  }
}

class MemoryEvidence implements EvidenceStore {
  readonly objects = new Map<RepairEvidenceKind, { body: Buffer; exitCode: number | null }>();
  failWrites = false;

  async write(params: { kind: RepairEvidenceKind; body: Uint8Array; exitCode?: number | null }) {
    if (this.failWrites) throw new RepairEvidenceError(503, "storage down");
    const body = Buffer.from(params.body);
    const existing = this.objects.get(params.kind);
    if (existing && !existing.body.equals(body))
      throw new RepairEvidenceError(409, "different bytes");
    this.objects.set(params.kind, { body, exitCode: params.exitCode ?? null });
    return { sha256: createHash("sha256").update(body).digest("hex"), sizeBytes: body.length };
  }

  async read(params: { kind: RepairEvidenceKind; sha256: string }) {
    const object = this.objects.get(params.kind);
    if (!object) throw new RepairEvidenceError(404, "missing");
    if (createHash("sha256").update(object.body).digest("hex") !== params.sha256) {
      throw new RepairEvidenceError(409, "digest");
    }
    return new Uint8Array(object.body);
  }

  text(kind: RepairEvidenceKind): string {
    return this.objects.get(kind)?.body.toString("utf8") ?? "";
  }
}

const ORIGINAL: RepairOriginalCase = JSON.parse(readFileSync(ORIGINAL_CASE_FILE, "utf8"));

/** The fixture with the host's Node and npm standing in for the image's. */
function hostFixture(overrides: Record<string, string | null> = {}) {
  const recipe = JSON.parse(fixtureText(".traceroot/repair.json"));
  recipe.install.npmMajor = hostNpmMajor;
  return fixtureRepo({
    ".traceroot/repair.json": JSON.stringify(recipe, null, 2),
    ".github/workflows/repair-gate.yml": fixtureText(".github/workflows/repair-gate.yml").replace(
      'node-version: "24.23.0"',
      `node-version: "${HOST_NODE}"`,
    ),
    ...overrides,
  });
}

let root: string;
let executor: OfflineExecutor;
let evidence: MemoryEvidence;

beforeAll(() => {
  if (REQUIRED && !runnable) {
    throw new Error(
      `REPAIR_TOOLCHAIN_TESTS=1 but the toolchain (${toolchainInstalled}) or npm cache (${cacheReady}) is missing`,
    );
  }
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "repair-reproduce-"));
  executor = new OfflineExecutor({
    workspace: join(root, "sandbox"),
    pathPrefix: timeoutShim(root),
  });
  evidence = new MemoryEvidence();
  spawned.length = 0;
  for (const [name, value] of Object.entries(SECRETS)) vi.stubEnv(name, value);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function deps(github: FakeGithub, overrides: Partial<ReproduceDeps> = {}): ReproduceDeps {
  const scratch = join(root, "scratch");
  seedCache(scratch);
  return {
    check: {
      tokens: github.tokens,
      fetch: github.fetch,
      sandboxNode: HOST_NODE,
      npmMajor: hostNpmMajor,
    },
    runtime: {
      source: { fetch: github.fetch, token: async () => TOKEN },
      env: { SANDBOX_PROVIDER: "docker", REPAIR_DEPLOYMENT_ID: "repair-reproduce-test" },
      toolchainDir: TOOLCHAIN,
      scratchDir: scratch,
      profile: { nodeVersion: HOST_NODE, npmMajor: hostNpmMajor },
      createExecutor: () => executor,
    },
    evidence,
    harnessTimeoutMs: 120_000,
    ...overrides,
  };
}

/** Start the attempt as the web app would: a ready check, the confirmed input, the case retained. */
async function started(github: FakeGithub, originalCase = ORIGINAL): Promise<RepairAttemptInputV1> {
  const check = await checkRepairStart(
    { repository: { owner: OWNER, name: REPO, baseRef: BRANCH }, baseSha: null, expect: null },
    deps(github).check,
  );
  if (check.status !== "ready") throw new Error(`${check.reason}: ${check.detail}`);
  await evidence.write({ kind: "original_case", body: originalCaseJsonl(originalCase) });
  return repairInputFromCheck({
    source: {
      traceId: "0af7651916cd43dd8448eb211c80319c",
      spanId: null,
      findingId: null,
      signalId: null,
    },
    check,
    originalCase,
  });
}

function reproduce(
  github: FakeGithub,
  input: RepairAttemptInputV1,
  signal?: AbortSignal,
  extra: Partial<ReproduceDeps> = {},
) {
  return reproduceRepairAttempt(
    { projectId: "proj_1", attemptId: "att_1", input },
    deps(github, extra),
    { deadlineMs: 180_000, signal },
  );
}

describe.skipIf(!runnable && !REQUIRED)("reproducing with the released SDK runner", () => {
  it("reproduces the fixture's failing original case and retains its run", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const input = await started(github);
    const result = await reproduce(github, input);

    expect(result).toMatchObject({ outcome: "reproduced", reason: null });
    // The expected value is the fixture's own assertion, set independently of any output.
    expect(ORIGINAL.expected).toEqual({ tool: "refunds.create", args: { orderId: "o-77" } });

    // Exact artifacts, with their digests in the answer.
    for (const kind of ["reproduction_run", "reproduction_cases", "reproduction_output"] as const) {
      const ref = result.evidence[kind];
      const stored = evidence.objects.get(kind)!.body;
      expect(ref).toEqual({
        sha256: createHash("sha256").update(stored).digest("hex"),
        sizeBytes: stored.length,
      });
    }
    expect(evidence.objects.get("reproduction_output")!.exitCode).toBe(0);
    const run = JSON.parse(evidence.text("reproduction_run"));
    expect(run).toMatchObject({
      status: "completed",
      run_mode: "full",
      is_final: true,
      artifact: { payloads: "complete" },
    });
    // Full payloads: the input, the member's expected value and the adapter's real output.
    const line = JSON.parse(evidence.text("reproduction_cases").trim());
    expect(line).toMatchObject({
      case_id: "refund-create",
      input: ORIGINAL.input,
      expected: ORIGINAL.expected,
      output: { tool: "refunds.lookup", args: { orderId: "o-77" } },
      scores: [{ scorer_name: "repair_subset_match", value: false }],
    });
    // The reviewed baseline pair is retained byte for byte.
    const files = github.files as Record<string, Buffer>;
    expect(
      evidence.objects.get("baseline_run")!.body.equals(files["evals/baseline/run.json"]),
    ).toBe(true);
    expect(
      evidence.objects.get("baseline_cases")!.body.equals(files["evals/baseline/run.cases.jsonl"]),
    ).toBe(true);
    expect(JSON.parse(evidence.text("setup_output"))).toMatchObject({ status: "ready" });

    // The sandbox is gone; the evidence is not.
    expect(executor.destroyCalls).toBeGreaterThan(0);
    expect(executor.isReady()).toBe(false);
    expect(evidence.objects.size).toBe(7);

    // No credential anywhere: the harness's environment, sandbox commands or retained bytes.
    const cli = spawned.find((s) => s.args.some((a) => a.endsWith("traceroot.mjs")));
    expect(cli?.args).not.toContain("--upload");
    expect(Object.keys(cli!.env).sort()).toEqual([
      "HOME",
      "NO_COLOR",
      "PATH",
      "TMPDIR",
      "TRACEROOT_ENABLED",
      "TRACEROOT_REPAIR_BRIDGE_DIR",
      "TRACEROOT_REPAIR_CASES",
      "TRACEROOT_REPAIR_CASE_TIMEOUT_MS",
      "TRACEROOT_REPAIR_MODE",
      "TSX_TSCONFIG_PATH",
    ]);
    const everything = [
      ...executor.commands,
      ...executor.envs.map((e) => JSON.stringify(e)),
      ...spawned.map((s) => JSON.stringify(s.env)),
      ...[...evidence.objects.values()].map((o) => o.body.toString("utf8")),
    ].join("\n");
    for (const secret of [...Object.values(SECRETS), TOKEN]) {
      expect(everything).not.toContain(secret);
    }
  }, 240_000);

  it("is not reproduced when the original case already passes at the base", async () => {
    const fixed = fixtureText("src/router.mjs").replace(
      'tool: "refunds.lookup"',
      'tool: "refunds.create"',
    );
    const github = fakeGithub({ files: hostFixture({ "src/router.mjs": fixed }) });
    const result = await reproduce(github, await started(github));
    expect(result).toMatchObject({ outcome: "not_reproduced", reason: "original_case_passed" });
    expect(JSON.parse(evidence.text("reproduction_cases").trim()).scores[0].value).toBe(true);
  }, 240_000);

  it("is blocked, never reproduced, when the adapter needs a provider key", async () => {
    const adapter = `import { readFileSync } from "node:fs";
if (!process.env.OPENAI_API_KEY) { console.error("OPENAI_API_KEY is not set"); process.exit(1); }
process.stdout.write(JSON.stringify({ tool: "faq.search" }));
`;
    const github = fakeGithub({ files: hostFixture({ "repair/adapter.mjs": adapter }) });
    const result = await reproduce(github, await started(github));
    expect(result).toMatchObject({ outcome: "blocked", reason: "task_error" });
    // The failed run is still retained.
    expect(evidence.objects.has("reproduction_cases")).toBe(true);
  }, 240_000);

  it("is blocked as cancelled when the worker goes away mid-run", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const input = await started(github);
    const stop = new AbortController();
    const running = reproduce(github, input, stop.signal);
    setTimeout(() => stop.abort("cancelled"), 300);
    const result = await running;
    expect(result).toMatchObject({ outcome: "blocked", reason: "cancelled" });
    expect(executor.destroyCalls).toBeGreaterThan(0);
  }, 240_000);
});

describe("reproduction refusals that need no toolchain", () => {
  it("blocks before any sandbox when the pins at the base changed", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const input = await started(github);
    input.recipe.configSha256 = "0".repeat(64);
    let created = 0;
    const result = await reproduce(github, input, undefined, {
      runtime: { ...deps(github).runtime, createExecutor: () => (created++, executor) },
    });
    expect(result).toMatchObject({ outcome: "blocked", reason: "pins_changed" });
    expect(created).toBe(0);
    expect(evidence.objects.has("baseline_run")).toBe(false);
  });

  it("blocks when the start check now fails at the base (a matrix gate job)", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const input = await started(github);
    const matrix = fixtureText(".github/workflows/repair-gate.yml")
      .replace('node-version: "24.23.0"', `node-version: "${HOST_NODE}"`)
      .replace(
        "    timeout-minutes: 15\n",
        "    timeout-minutes: 15\n    strategy:\n      matrix:\n        n: [1]\n",
      );
    const later = fakeGithub({
      files: hostFixture({ ".github/workflows/repair-gate.yml": matrix }),
    });
    const result = await reproduce(later, input);
    expect(result).toMatchObject({ outcome: "blocked", reason: "workflow_gate_matrix" });
  });

  it("blocks when the original case was never retained", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const input = await started(github);
    evidence.objects.delete("original_case");
    expect(await reproduce(github, input)).toMatchObject({
      outcome: "blocked",
      reason: "original_case_missing",
    });
  });

  it("blocks when the retained case is not the canonical pinned case", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const input = await started(github);
    const raw = Buffer.from(`${JSON.stringify(ORIGINAL)}\n`); // not canonical
    evidence.objects.set("original_case", { body: raw, exitCode: null });
    input.originalAssertion.casesSha256 = createHash("sha256").update(raw).digest("hex");
    expect(await reproduce(github, input)).toMatchObject({
      outcome: "blocked",
      reason: "original_case_invalid",
    });
  });

  it("blocks when evidence storage is down, and runs nothing", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const input = await started(github);
    evidence.failWrites = true;
    let created = 0;
    const result = await reproduce(github, input, undefined, {
      runtime: { ...deps(github).runtime, createExecutor: () => (created++, executor) },
    });
    expect(result).toMatchObject({ outcome: "blocked", reason: "evidence_unavailable" });
    expect(created).toBe(0);
  });

  it("blocks with the setup's reason when the sandbox image is not the pinned one", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const input = await started(github);
    const base = deps(github);
    const result = await reproduce(github, input, undefined, {
      runtime: {
        ...base.runtime,
        toolchainDir: fakeToolchain(root),
        profile: { nodeVersion: "1.2.3", npmMajor: hostNpmMajor },
      },
    });
    expect(result).toMatchObject({ outcome: "blocked", reason: "preflight_failed" });
    expect(JSON.parse(evidence.text("setup_output"))).toMatchObject({
      status: "blocked",
      reason: "preflight_failed",
    });
    expect(executor.destroyCalls).toBeGreaterThan(0);
  });
});

/**
 * A toolchain whose CLI is a stand-in that writes the run files a scenario asks
 * for, so the proof's integration can be shown without the real runner.
 */
function scenarioToolchain(scenario: Record<string, unknown>): string {
  const dir = fakeToolchain(root);
  const bin = join(dir, "node_modules/traceroot-cli/bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(dir, "scenario.json"), JSON.stringify(scenario));
  writeFileSync(join(bin, "traceroot.mjs"), FAKE_CLI);
  chmodSync(join(bin, "traceroot.mjs"), 0o755);
  return dir;
}

const FAKE_CLI = `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const toolchain = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const s = JSON.parse(readFileSync(join(toolchain, "scenario.json"), "utf8"));
const c = JSON.parse(readFileSync(process.env.TRACEROOT_REPAIR_CASES, "utf8").trim());
const caseId = s.caseId ?? c.id;
const scores = s.noScore ? [] : [{ scorer_name: "repair_subset_match", scorer_version: "1", value: s.value, passed: s.value === true, explanation: null }];
const line = { schema_version: "1", case_id: caseId, status: "not_scored", input: c.input, output: {}, expected: c.expected, scores, scorer_errors: [], task_error: null, trace_id: null, duration_ms: 1 };
const run = { schema_version: "1", kind: "eval_run", status: s.status ?? "completed", run_mode: "full", is_final: true,
  scorers: [{ name: "repair_subset_match", version: "1" }], counts: { cases: 1, errored: 0, task_errors: 0, scorer_errors: 0, not_scored: 1 },
  artifact: { run: "r", cases: "c", payloads: "complete" }, cases: [{ case_id: caseId, scores }] };
mkdirSync(".traceroot/eval/runs", { recursive: true });
writeFileSync(".traceroot/eval/runs/run_fake.json", JSON.stringify(run));
writeFileSync(".traceroot/eval/runs/run_fake.cases.jsonl", JSON.stringify(line) + "\\n");
process.stdout.write(JSON.stringify({ schema_version: 1, outcome: "ok" }));
process.exit(s.exitCode ?? 0);
`;

describe.skipIf(!cacheReady && !REQUIRED)("reproduction verdicts read from the run files", () => {
  it.each([
    ["the CLI exits non-zero", { value: false, exitCode: 1 }, "harness_error"],
    ["the score is null", { value: null }, "score_not_boolean"],
    ['the score is "NaN"', { value: "NaN" }, "score_not_boolean"],
    ["the score is a number", { value: 0 }, "score_not_boolean"],
    ["the run is of another case", { value: false, caseId: "healthy-1" }, "wrong_case"],
    ["the harness scorer is missing", { noScore: true }, "scorer_missing"],
    ["the run is incomplete", { value: false, status: "incomplete" }, "run_incomplete"],
  ])(
    "is blocked when %s, and still retains the run",
    async (_label, scenario, reason) => {
      const github = fakeGithub({ files: hostFixture() });
      const input = await started(github);
      const base = deps(github);
      const result = await reproduce(github, input, undefined, {
        runtime: { ...base.runtime, toolchainDir: scenarioToolchain(scenario) },
      });
      expect(result).toMatchObject({ outcome: "blocked", reason });
      expect(evidence.objects.has("reproduction_output")).toBe(true);
      expect(evidence.objects.has("reproduction_run")).toBe(true);
    },
    120_000,
  );

  it("exits 0 with a false score: reproduced only because the file says false", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const input = await started(github);
    const base = deps(github);
    const result = await reproduce(github, input, undefined, {
      runtime: { ...base.runtime, toolchainDir: scenarioToolchain({ value: false }) },
    });
    expect(result).toMatchObject({ outcome: "reproduced" });
  }, 120_000);
});
