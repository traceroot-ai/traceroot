/**
 * Making a candidate for a reproduced attempt, end to end on the host: the
 * fixture repository, an offline `npm ci`, the host shell as the sandbox and a
 * scripted model (no model call).
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFauxCore,
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import {
  originalCaseJsonl,
  parseCandidateManifest,
  repairInputFromCheck,
  repairInputSha256,
  type RepairAttemptInputV1,
} from "@traceroot/core/repair-attempts";
import { createRepairCandidate, type CreateCandidateDeps } from "../create-candidate.js";
import { checkRepairStart } from "../start-check.js";
import {
  cacheReady,
  HOST_NODE,
  hostFixture,
  MemoryEvidence,
  OfflineExecutor,
  ORIGINAL,
  REQUIRED,
  SECRETS,
  seedCache,
} from "./attempt-fixtures.js";
import {
  BRANCH,
  fakeGithub,
  fixtureText,
  OWNER,
  REPO,
  REPOSITORY_ID,
  TOKEN,
  type FakeGithub,
} from "./fake-github.js";
import { fakeToolchain, hostNpmMajor, timeoutShim } from "./runtime-fixtures.js";

const FIXED_ROUTER = fixtureText("src/router.mjs").replace(
  'tool: "refunds.lookup"',
  'tool: "refunds.create"',
);
/** A pin point the test toolchain meets; production has none yet. */
const GATE = { cli: "0.10.0", sdk: "0.8.3" };

let root: string;
let executor: OfflineExecutor;
let evidence: MemoryEvidence;
let created: number;

beforeAll(() => {
  if (REQUIRED && !cacheReady) {
    throw new Error("REPAIR_TOOLCHAIN_TESTS=1 but the npm cache for the fixture is missing");
  }
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "repair-candidate-"));
  executor = new OfflineExecutor({
    workspace: join(root, "sandbox"),
    pathPrefix: timeoutShim(root),
  });
  evidence = new MemoryEvidence();
  created = 0;
  for (const [name, value] of Object.entries(SECRETS)) vi.stubEnv(name, value);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function scripted(steps: FauxResponseStep[]) {
  const faux = createFauxCore({ provider: "faux-repair" });
  faux.setResponses(steps);
  return { faux, model: { model: faux.getModel(), streamFn: faux.streamSimple } };
}

const write = (path: string, content: string) =>
  fauxAssistantMessage(fauxToolCall("write", { label: "edit", path, content }), {
    stopReason: "toolUse",
  });
const bash = (command: string) =>
  fauxAssistantMessage(fauxToolCall("bash", { label: "run", command }), { stopReason: "toolUse" });
const done = fauxAssistantMessage("Done.");

function deps(
  github: FakeGithub,
  steps: FauxResponseStep[],
  overrides: Partial<CreateCandidateDeps> = {},
): CreateCandidateDeps & { faux: ReturnType<typeof scripted>["faux"] } {
  const scratch = join(root, "scratch");
  seedCache(scratch);
  const { faux, model } = scripted(steps);
  return {
    faux,
    check: {
      tokens: github.tokens,
      fetch: github.fetch,
      sandboxNode: HOST_NODE,
      npmMajor: hostNpmMajor,
    },
    runtime: {
      source: { fetch: github.fetch, token: async () => TOKEN },
      env: {
        SANDBOX_PROVIDER: "docker",
        REPAIR_DEPLOYMENT_ID: "repair-candidate-test",
        REPAIR_FIXTURE_REPOSITORY_IDS: String(REPOSITORY_ID),
      },
      toolchainDir: fakeToolchain(root),
      scratchDir: scratch,
      profile: { nodeVersion: HOST_NODE, npmMajor: hostNpmMajor },
      createExecutor: () => (created++, executor),
    },
    evidence,
    model,
    gate: GATE,
    ...overrides,
  };
}

/** The run files a reproduction retains, with the harness scorer's value. */
function reproductionFiles(value: unknown) {
  const scores = [
    {
      scorer_name: "repair_subset_match",
      scorer_version: "1",
      value,
      passed: value === true,
      explanation: null,
    },
  ];
  const line = {
    schema_version: "1",
    case_id: ORIGINAL.id,
    status: "not_scored",
    input: ORIGINAL.input,
    output: { tool: "refunds.lookup" },
    expected: ORIGINAL.expected,
    scores,
    scorer_errors: [],
    task_error: null,
    trace_id: null,
    duration_ms: 1,
  };
  const run = {
    schema_version: "1",
    kind: "eval_run",
    status: "completed",
    run_mode: "full",
    is_final: true,
    scorers: [{ name: "repair_subset_match", version: "1" }],
    counts: { cases: 1, errored: 0, task_errors: 0, scorer_errors: 0, not_scored: 1 },
    artifact: { run: "r", cases: "c", payloads: "complete" },
    cases: [{ case_id: ORIGINAL.id, scores }],
  };
  return {
    run: Buffer.from(JSON.stringify(run)),
    cases: Buffer.from(`${JSON.stringify(line)}\n`),
  };
}

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** An attempt as the worker holds it after claiming it from reproduced. */
async function reproduced(github: FakeGithub, value: unknown = false, state = "verifying") {
  const check = await checkRepairStart(
    { repository: { owner: OWNER, name: REPO, baseRef: BRANCH }, baseSha: null, expect: null },
    { tokens: github.tokens, fetch: github.fetch, sandboxNode: HOST_NODE, npmMajor: hostNpmMajor },
  );
  if (check.status !== "ready") throw new Error(`${check.reason}: ${check.detail}`);
  await evidence.write({ kind: "original_case", body: originalCaseJsonl(ORIGINAL) });
  const input: RepairAttemptInputV1 = repairInputFromCheck({
    source: {
      traceId: "0af7651916cd43dd8448eb211c80319c",
      spanId: null,
      findingId: null,
      signalId: null,
    },
    check,
    originalCase: ORIGINAL,
  });
  const files = reproductionFiles(value);
  await evidence.write({ kind: "reproduction_run", body: files.run });
  await evidence.write({ kind: "reproduction_cases", body: files.cases });
  return {
    projectId: "proj_1",
    attemptId: "att_1",
    state,
    input,
    reproduction: { runSha256: sha(files.run), casesSha256: sha(files.cases) },
  };
}

const held = async () => null;

describe("refusals before any sandbox or model call", () => {
  it.each(["reproducing", "reproduced", "not_reproduced", "blocked"])(
    "makes no candidate for an attempt in %s",
    async (state) => {
      const github = fakeGithub({ files: hostFixture() });
      const d = deps(github, [write("src/router.mjs", FIXED_ROUTER), done]);
      const result = await createRepairCandidate(await reproduced(github, false, state), d, {
        deadlineMs: 60_000,
        authority: held,
      });
      expect(result).toMatchObject({ outcome: "blocked", reason: "not_verifying" });
      expect(created).toBe(0);
      expect(d.faux.state.callCount).toBe(0);
    },
  );

  it("makes none when the retained reproduction shows the case passing", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const d = deps(github, [done]);
    const result = await createRepairCandidate(await reproduced(github, true), d, {
      deadlineMs: 60_000,
      authority: held,
    });
    expect(result).toMatchObject({ outcome: "blocked", reason: "not_reproduced" });
    expect(created).toBe(0);
  });

  it("makes none when the reproduction is not retained with its digest", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const attempt = await reproduced(github);
    attempt.reproduction.runSha256 = "0".repeat(64);
    const result = await createRepairCandidate(attempt, deps(github, [done]), {
      deadlineMs: 60_000,
      authority: held,
    });
    expect(result).toMatchObject({ outcome: "blocked", reason: "reproduction_missing" });
    expect(created).toBe(0);
  });

  it("waits on a released strict gate: production has no pin point yet", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const d = deps(github, [done], { gate: undefined });
    const result = await createRepairCandidate(await reproduced(github), d, {
      deadlineMs: 60_000,
      authority: held,
    });
    expect(result).toMatchObject({ outcome: "blocked", reason: "gate_unreleased" });
    expect(created).toBe(0);
    expect(d.faux.state.callCount).toBe(0);
  });

  it("is blocked for a real repository while the sandbox can reach GitHub", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const d = deps(github, [done]);
    d.runtime.env = { SANDBOX_PROVIDER: "docker", REPAIR_DEPLOYMENT_ID: "repair-candidate-test" };
    const result = await createRepairCandidate(await reproduced(github), d, {
      deadlineMs: 60_000,
      authority: held,
    });
    expect(result).toMatchObject({ outcome: "blocked", reason: "egress_unrestricted" });
    expect(created).toBe(0);
    expect(d.faux.state.callCount).toBe(0);
  });

  it("is blocked when the model's provider has no key", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const d = deps(github, [done]);
    d.model = { ...d.model!, getApiKey: () => undefined };
    const result = await createRepairCandidate(await reproduced(github), d, {
      deadlineMs: 60_000,
      authority: held,
    });
    expect(result).toMatchObject({ outcome: "blocked", reason: "controller_unavailable" });
    expect(created).toBe(0);
  });

  it("is blocked when the pins at the base changed", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const attempt = await reproduced(github);
    attempt.input.recipe.configSha256 = "0".repeat(64);
    const result = await createRepairCandidate(attempt, deps(github, [done]), {
      deadlineMs: 60_000,
      authority: held,
    });
    expect(result).toMatchObject({ outcome: "blocked", reason: "pins_changed" });
    expect(created).toBe(0);
  });

  it("is blocked when the lease is already gone", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const result = await createRepairCandidate(await reproduced(github), deps(github, [done]), {
      deadlineMs: 60_000,
      authority: async () => "lease_lost",
    });
    expect(result).toMatchObject({ outcome: "blocked", reason: "lease_lost" });
    expect(created).toBe(0);
  });
});

describe.skipIf(!cacheReady && !REQUIRED)("making a candidate in the attempt's sandbox", () => {
  it("retains the controller's edit as a manifest, a diff and a transcript", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const attempt = await reproduced(github);
    const d = deps(github, [
      fauxAssistantMessage(fauxToolCall("read", { label: "router", path: "src/router.mjs" }), {
        stopReason: "toolUse",
      }),
      write("src/router.mjs", FIXED_ROUTER),
      done,
    ]);
    const result = await createRepairCandidate(attempt, d, {
      deadlineMs: 120_000,
      authority: held,
    });
    if (result.outcome !== "candidate") throw new Error(JSON.stringify(result));
    expect(result.manifest.files.map((f) => [f.path, f.change])).toEqual([
      ["src/router.mjs", "modified"],
    ]);
    expect(Buffer.from(result.manifest.files[0].content!, "base64").toString()).toBe(FIXED_ROUTER);
    // Retained, and the manifest parses back under the attempt's own rules.
    const bytes = evidence.objects.get("candidate_manifest")!.body;
    expect(sha(bytes)).toBe(result.evidence.candidate_manifest.sha256);
    const parsed = parseCandidateManifest(bytes, {
      baseSha: attempt.input.repository.baseSha,
      inputSha256: repairInputSha256(attempt.input),
      rules: { sourceRoots: ["src"], protectedPaths: new Set() },
    });
    expect(parsed.ok).toBe(true);
    expect(evidence.text("candidate_diff")).toContain('+      return { tool: "refunds.create"');
    expect(evidence.text("controller_transcript")).toContain("untrusted_data");
    expect(executor.destroyCalls).toBeGreaterThan(0);
    // No host secret reached the model, the sandbox or the evidence.
    const everything = [
      ...executor.envs.map((e) => JSON.stringify(e)),
      ...[...evidence.objects.values()].map((o) => o.body.toString("utf8")),
    ].join("\n");
    for (const secret of [...Object.values(SECRETS), TOKEN])
      expect(everything).not.toContain(secret);
  }, 120_000);

  it("makes a candidate for a real repository when the sandbox has no network", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const d = deps(github, [write("src/router.mjs", FIXED_ROUTER), done]);
    d.runtime.env = { SANDBOX_PROVIDER: "docker", REPAIR_DEPLOYMENT_ID: "repair-candidate-test" };
    d.runtime.profile = { ...d.runtime.profile, network: "none" };
    const result = await createRepairCandidate(await reproduced(github), d, {
      deadlineMs: 120_000,
      authority: held,
    });
    expect(result.outcome).toBe("candidate");
  }, 120_000);

  it("rejects an unchanged candidate: a failing case cannot pass by doing nothing", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const result = await createRepairCandidate(
      await reproduced(github),
      deps(github, [bash("node repair/adapter.mjs /dev/null || true"), done]),
      { deadlineMs: 120_000, authority: held },
    );
    expect(result).toMatchObject({
      outcome: "blocked",
      reason: "candidate_rejected",
      problems: [expect.objectContaining({ code: "empty" })],
    });
    expect(evidence.objects.has("candidate_manifest")).toBe(false);
    expect(evidence.objects.has("controller_transcript")).toBe(true);
  }, 120_000);

  it.each([
    ["the lockfile", "package-lock.json"],
    ["the workflow", ".github/workflows/repair-gate.yml"],
    ["the healthy cases", "evals/healthy.jsonl"],
    ["the baseline", "evals/baseline/run.cases.jsonl"],
    ["the adapter", "repair/adapter.mjs"],
  ])(
    "rejects an edit to %s, keeping only the transcript",
    async (_label, path) => {
      const github = fakeGithub({ files: hostFixture() });
      const result = await createRepairCandidate(
        await reproduced(github),
        deps(github, [write("src/router.mjs", FIXED_ROUTER), write(path, "{}\n"), done]),
        { deadlineMs: 120_000, authority: held },
      );
      expect(result).toMatchObject({ outcome: "blocked", reason: "candidate_rejected" });
      if (result.outcome === "blocked") {
        expect(result.problems).toContainEqual(
          expect.objectContaining({ code: "protected_path", path }),
        );
      }
      expect(evidence.objects.has("candidate_manifest")).toBe(false);
      expect(evidence.objects.has("candidate_diff")).toBe(false);
    },
    120_000,
  );

  it("stops when the lease is lost mid-turn", async () => {
    const github = fakeGithub({ files: hostFixture() });
    let lost = false;
    const result = await createRepairCandidate(
      await reproduced(github),
      deps(github, [
        bash("echo one"),
        () => {
          lost = true;
          return write("src/router.mjs", FIXED_ROUTER);
        },
        done,
      ]),
      { deadlineMs: 120_000, authority: async () => (lost ? "lease_lost" : null) },
    );
    expect(result).toMatchObject({ outcome: "blocked", reason: "lease_lost" });
    expect(evidence.objects.has("candidate_manifest")).toBe(false);
    expect(executor.destroyCalls).toBeGreaterThan(0);
  }, 120_000);

  it("stops when the lease is lost after the controller finished, before the capture", async () => {
    const github = fakeGithub({ files: hostFixture() });
    let lost = false;
    const result = await createRepairCandidate(
      await reproduced(github),
      deps(github, [
        write("src/router.mjs", FIXED_ROUTER),
        () => {
          lost = true;
          return done;
        },
      ]),
      { deadlineMs: 120_000, authority: async () => (lost ? "lease_lost" : null) },
    );
    expect(result).toMatchObject({ outcome: "blocked", reason: "lease_lost" });
    expect(evidence.objects.has("candidate_manifest")).toBe(false);
  }, 120_000);

  it("stops on a cancel while the controller runs", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const stop = new AbortController();
    const result = await createRepairCandidate(
      await reproduced(github),
      deps(github, [
        bash("echo one"),
        () => {
          stop.abort("cancelled");
          return write("src/router.mjs", FIXED_ROUTER);
        },
        done,
      ]),
      { deadlineMs: 120_000, authority: held, signal: stop.signal },
    );
    expect(result).toMatchObject({ outcome: "blocked", reason: "cancelled" });
    expect(evidence.objects.has("candidate_manifest")).toBe(false);
  }, 120_000);

  it("stops at the controller's own time limit", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const result = await createRepairCandidate(
      await reproduced(github),
      deps(
        github,
        [
          async () => {
            await new Promise((resolve) => setTimeout(resolve, 300));
            return write("src/router.mjs", FIXED_ROUTER);
          },
          done,
        ],
        { controllerLimits: { wallClockMs: 50 } },
      ),
      { deadlineMs: 120_000, authority: held },
    );
    expect(result).toMatchObject({ outcome: "blocked", reason: "deadline" });
    expect(evidence.objects.has("candidate_manifest")).toBe(false);
  }, 120_000);

  it("tells the controller the time the candidate has left, not its own longer limit", async () => {
    const github = fakeGithub({ files: hostFixture() });
    let prompt = "";
    const result = await createRepairCandidate(
      await reproduced(github),
      deps(github, [
        (context) => {
          prompt = context.systemPrompt ?? "";
          return write("src/router.mjs", FIXED_ROUTER);
        },
        done,
      ]),
      { deadlineMs: 10 * 60_000, authority: held },
    );
    expect(result.outcome).toBe("candidate");
    const minutes = Number(prompt.match(/tool calls and (\d+) minutes/)?.[1]);
    expect(minutes).toBeGreaterThanOrEqual(1);
    expect(minutes).toBeLessThanOrEqual(10);
  }, 120_000);

  it("stops at its tool-call cap", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const result = await createRepairCandidate(
      await reproduced(github),
      deps(github, [bash("echo 1"), bash("echo 2"), bash("echo 3"), done], {
        controllerLimits: { toolCalls: 2 },
      }),
      { deadlineMs: 120_000, authority: held },
    );
    expect(result).toMatchObject({ outcome: "blocked", reason: "controller_limit" });
  }, 120_000);

  it("fails when something left running keeps changing the tree after the snapshot", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const loop =
      '(for i in $(seq 1 1500); do echo "export const t = $i;" > src/clock.mjs || exit 0; sleep 0.01; done) >/dev/null 2>&1 &';
    const result = await createRepairCandidate(
      await reproduced(github),
      deps(github, [write("src/router.mjs", FIXED_ROUTER), bash(loop), done]),
      { deadlineMs: 120_000, authority: held },
    );
    expect(result).toMatchObject({ outcome: "blocked", reason: "candidate_unstable" });
    expect(evidence.objects.has("candidate_manifest")).toBe(false);
  }, 120_000);
});
