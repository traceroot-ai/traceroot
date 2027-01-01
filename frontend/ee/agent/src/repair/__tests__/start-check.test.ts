/**
 * The start check against a fake GitHub serving the committed fixture repository:
 * the pins it records on success, and each specific blocked reason.
 */
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RepairAttemptInputV1Schema, repairInputFromCheck } from "@traceroot/core/repair-attempts";
import { HARNESS_ALLOWLIST, TOOLCHAIN_PINS } from "../harness-allowlist.js";
import { webAppInstallationTokens } from "../github-reader.js";
import { checkRepairStart, publicStartCheck, type StartCheckDeps } from "../start-check.js";
import {
  BASE,
  BASELINE_COMMIT,
  BRANCH,
  fakeGithub,
  fixtureRepo,
  fixtureText,
  HEAD,
  INSTALLATION_ID,
  OWNER,
  REPO,
  REPOSITORY_ID,
  TOKEN,
  WORKFLOW_ID,
  type FakeGithubOptions,
} from "./fake-github.js";

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const repository = { owner: OWNER, name: REPO, baseRef: BRANCH };

function run(
  options: FakeGithubOptions = {},
  request: Partial<Parameters<typeof checkRepairStart>[0]> = {},
) {
  const github = fakeGithub(options);
  const deps: StartCheckDeps = { tokens: github.tokens, fetch: github.fetch };
  return {
    github,
    result: checkRepairStart({ repository, baseSha: null, expect: null, ...request }, deps),
  };
}

function recipeWith(change: (r: Record<string, unknown>) => void): string {
  const recipe = JSON.parse(fixtureText(".traceroot/repair.json"));
  change(recipe);
  return JSON.stringify(recipe);
}

describe("checking a repair start at the base commit", () => {
  it("records every pin of the fixture repository", async () => {
    const { result, github } = run();
    const check = await result;
    if (check.status !== "ready") throw new Error(`${check.reason}: ${check.detail}`);
    const files = github.files as Record<string, Buffer>;
    expect(check.repository).toEqual({
      provider: "github",
      installationId: INSTALLATION_ID,
      repositoryId: REPOSITORY_ID,
      owner: OWNER,
      name: REPO,
      baseRef: BRANCH,
      baseSha: BASE,
    });
    expect(check.recipe).toEqual({
      configPath: ".traceroot/repair.json",
      configSha256: sha256(files[".traceroot/repair.json"]),
      harness: {
        version: "1",
        path: "evals/repair-harness-v1.eval.ts",
        sha256: HARNESS_ALLOWLIST["1"].sha256,
      },
      entry: "repair/adapter.mjs",
      sourceRoots: ["src"],
      healthyDataset: { path: "evals/healthy.jsonl", sha256: sha256(files["evals/healthy.jsonl"]) },
      lockfile: { path: "package-lock.json", sha256: sha256(files["package-lock.json"]) },
      toolchain: {
        cli: TOOLCHAIN_PINS["traceroot-cli"],
        sdk: TOOLCHAIN_PINS["@traceroot-ai/traceroot"],
        tsx: TOOLCHAIN_PINS.tsx,
      },
      workflow: {
        path: ".github/workflows/repair-gate.yml",
        workflowId: WORKFLOW_ID,
        jobName: "TraceRoot repair gate",
        events: ["pull_request", "merge_group"],
        nodeVersion: "24.23.0",
        npmCiFlags: ["--ignore-scripts"],
      },
    });
    expect(check.reviewedBaseline).toEqual({
      runPath: "evals/baseline/run.json",
      runSha256: sha256(files["evals/baseline/run.json"]),
      casesPath: "evals/baseline/run.cases.jsonl",
      casesSha256: sha256(files["evals/baseline/run.cases.jsonl"]),
      lastChangedCommit: BASELINE_COMMIT,
    });
    // The baseline bytes stay on the host; the public answer has only digests.
    expect(check.baselineFiles.run.equals(files["evals/baseline/run.json"])).toBe(true);
    expect(publicStartCheck(check)).not.toHaveProperty("baselineFiles");
    // Every GitHub call carried the host token, and nothing else was called.
    expect(github.calls.every((c) => c.authorization === `Bearer ${TOKEN}`)).toBe(true);
    // The pins make a valid attempt input.
    const input = repairInputFromCheck({
      source: { traceId: "t1", spanId: null, findingId: null, signalId: null },
      check,
      originalCase: { id: "c1", input: {}, expected: { tool: "x" } },
    });
    expect(RepairAttemptInputV1Schema.safeParse(input).success).toBe(true);
  });

  it("checks a confirmed commit behind the branch head", async () => {
    const check = await run({ head: HEAD, ancestors: [BASE] }, { baseSha: BASE }).result;
    expect(check).toMatchObject({ status: "ready", repository: { baseSha: BASE } });
  });

  it("blocks a commit that is not on the branch", async () => {
    const check = await run({ head: HEAD }, { baseSha: BASE }).result;
    expect(check).toMatchObject({ status: "blocked", reason: "base_not_on_branch" });
  });

  it("blocks when the installation or repository is not the pinned one", async () => {
    const expect_ = { installationId: INSTALLATION_ID, repositoryId: REPOSITORY_ID };
    expect(await run({ installationId: 1 }, { expect: expect_ }).result).toMatchObject({
      reason: "wrong_installation",
    });
    expect(await run({ repositoryId: 2 }, { expect: expect_ }).result).toMatchObject({
      reason: "wrong_repository",
    });
    expect(await run({ tokenStatus: 404 }).result).toMatchObject({
      reason: "installation_missing",
    });
  });

  it("blocks a harness copy that is not on the allowlist", async () => {
    const harness = fixtureText("evals/repair-harness-v1.eval.ts").replace(
      "const MAX_DEPTH = 32;",
      "const MAX_DEPTH = 33;",
    );
    const check = await run({
      files: fixtureRepo({ "evals/repair-harness-v1.eval.ts": harness }),
    }).result;
    expect(check).toMatchObject({ status: "blocked", reason: "harness_not_allowlisted" });
  });

  it("hashes the committed blob, and refuses bytes that are not that blob", async () => {
    const check = await run({ tamperBlobs: ["evals/repair-harness-v1.eval.ts"] }).result;
    expect(check).toMatchObject({ status: "blocked", reason: "blob_mismatch" });
  });

  it.each([
    ["the CLI", "traceroot-cli", "0.9.0"],
    ["the SDK", "@traceroot-ai/traceroot", "0.8.4"],
    ["tsx", "tsx", "4.20.0"],
  ])("blocks a lockfile pinning another version of %s", async (_label, name, version) => {
    const lock = JSON.parse(fixtureText("package-lock.json"));
    lock.packages[`node_modules/${name}`].version = version;
    const check = await run({
      files: fixtureRepo({ "package-lock.json": JSON.stringify(lock) }),
    }).result;
    expect(check).toMatchObject({ status: "blocked", reason: "toolchain_pin_mismatch" });
  });

  it("blocks another package manager's lockfile and a missing npm lockfile", async () => {
    expect(
      await run({ files: fixtureRepo({ "pnpm-lock.yaml": "lockfileVersion: 9\n" }) }).result,
    ).toMatchObject({
      reason: "lockfile_unsupported",
    });
    expect(await run({ files: fixtureRepo({ "package-lock.json": null }) }).result).toMatchObject({
      reason: "lockfile_unsupported",
    });
  });

  it.each(["env", "environment", "secrets"])(
    "blocks a recipe config that declares %s",
    async (key) => {
      const recipe = recipeWith((r) => (r[key] = { OPENAI_API_KEY: "${OPENAI_API_KEY}" }));
      const check = await run({ files: fixtureRepo({ ".traceroot/repair.json": recipe }) }).result;
      expect(check).toMatchObject({ status: "blocked", reason: "recipe_declares_env" });
    },
  );

  it("blocks a missing or invalid recipe config", async () => {
    expect(
      await run({ files: fixtureRepo({ ".traceroot/repair.json": null }) }).result,
    ).toMatchObject({
      reason: "recipe_missing",
    });
    const unknown = recipeWith((r) => (r.extra = true));
    expect(
      await run({ files: fixtureRepo({ ".traceroot/repair.json": unknown }) }).result,
    ).toMatchObject({
      reason: "recipe_invalid",
    });
  });

  it("blocks a recipe whose npm major is not the sandbox image's", async () => {
    const recipe = recipeWith((r) => ((r.install as Record<string, unknown>).npmMajor = 10));
    const check = await run({ files: fixtureRepo({ ".traceroot/repair.json": recipe }) }).result;
    expect(check).toMatchObject({ status: "blocked", reason: "npm_major_mismatch" });
  });

  it("blocks a missing entry, source root, dataset or baseline file", async () => {
    expect(await run({ files: fixtureRepo({ "repair/adapter.mjs": null }) }).result).toMatchObject({
      reason: "recipe_entry_missing",
    });
    expect(await run({ files: fixtureRepo({ "src/router.mjs": null }) }).result).toMatchObject({
      reason: "recipe_source_root_missing",
    });
    expect(await run({ files: fixtureRepo({ "evals/healthy.jsonl": null }) }).result).toMatchObject(
      {
        reason: "dataset_missing",
      },
    );
    expect(
      await run({ files: fixtureRepo({ "evals/baseline/run.cases.jsonl": null }) }).result,
    ).toMatchObject({ reason: "baseline_missing" });
  });

  it("blocks a baseline pair last changed by different commits", async () => {
    const check = await run({
      lastCommit: { "evals/baseline/run.json": "4".repeat(40) },
    }).result;
    expect(check).toMatchObject({ status: "blocked", reason: "baseline_pair_split" });
  });

  it("blocks a gate workflow that fails the static check", async () => {
    const workflow = fixtureText(".github/workflows/repair-gate.yml").replace(
      "--baseline base/evals/baseline/run.json",
      "--baseline evals/baseline/run.json",
    );
    const check = await run({
      files: fixtureRepo({ ".github/workflows/repair-gate.yml": workflow }),
    }).result;
    expect(check).toMatchObject({ status: "blocked", reason: "workflow_baseline_not_from_base" });
  });

  it("blocks when the gate workflow is missing, disabled or its id is unreadable", async () => {
    expect(
      await run({ files: fixtureRepo({ ".github/workflows/repair-gate.yml": null }) }).result,
    ).toMatchObject({ reason: "workflow_missing" });
    expect(await run({ workflow: { state: "disabled_manually" } }).result).toMatchObject({
      reason: "workflow_disabled",
    });
    expect(await run({ workflow: { status: 403 } }).result).toMatchObject({
      reason: "workflow_id_unavailable",
    });
  });
});

describe("more blocked starts", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("uses the web app's token answer, whose installation id is a decimal string", async () => {
    vi.stubEnv("TRACEROOT_UI_URL", "http://web.test:3000");
    vi.stubEnv("INTERNAL_API_SECRET", "start-check-test-secret-0123456789");
    const github = fakeGithub();
    const tokens = webAppInstallationTokens("ws_1", (async () =>
      Response.json({ token: TOKEN, installation_id: String(INSTALLATION_ID) })) as never);
    const check = await checkRepairStart(
      {
        repository,
        baseSha: null,
        expect: { installationId: INSTALLATION_ID, repositoryId: REPOSITORY_ID },
      },
      { tokens, fetch: github.fetch },
    );
    expect(check).toMatchObject({
      status: "ready",
      repository: { installationId: INSTALLATION_ID },
    });
  });

  it.each([
    [
      "a branch that does not exist",
      {},
      { repository: { ...repository, baseRef: "release" } },
      "base_ref_missing",
    ],
    ["a repository the App cannot see", { repositoryStatus: 404 }, {}, "repository_missing"],
    ["GitHub failing", { failPaths: [/^\/git\/ref\//] }, {}, "github_unavailable"],
    [
      "a missing harness copy",
      { files: fixtureRepo({ "evals/repair-harness-v1.eval.ts": null }) },
      {},
      "harness_missing",
    ],
    [
      "no commit history for the baseline pair",
      { lastCommit: { "evals/baseline/run.json": null, "evals/baseline/run.cases.jsonl": null } },
      {},
      "baseline_history_missing",
    ],
    [
      "a recipe config over its size limit",
      {
        files: fixtureRepo({
          ".traceroot/repair.json": `${fixtureText(".traceroot/repair.json")}${" ".repeat(70 * 1024)}`,
        }),
      },
      {},
      "file_too_large",
    ],
    [
      "a lockfile of version 1",
      {
        files: fixtureRepo({
          "package-lock.json": JSON.stringify({
            ...JSON.parse(fixtureText("package-lock.json")),
            lockfileVersion: 1,
          }),
        }),
      },
      {},
      "lockfile_unsupported",
    ],
    [
      "GitHub naming another file for the workflow",
      { workflow: { path: ".github/workflows/other.yml" } },
      {},
      "workflow_id_unavailable",
    ],
    [
      "another workflow that cannot be read",
      { files: fixtureRepo({ ".github/workflows/broken.yml": "jobs: [unclosed\n" }) },
      {},
      "other_workflow_unreadable",
    ],
  ] as Array<[string, FakeGithubOptions, Partial<Parameters<typeof checkRepairStart>[0]>, string]>)(
    "blocks %s",
    async (_label, options, request, reason) => {
      expect(await run(options, request).result).toMatchObject({ status: "blocked", reason });
    },
  );

  it.each(["provider", "providers"])("blocks a recipe config that declares %s", async (key) => {
    const recipe = recipeWith((r) => (r[key] = { name: "openai", apiKey: "${OPENAI_API_KEY}" }));
    const check = await run({ files: fixtureRepo({ ".traceroot/repair.json": recipe }) }).result;
    expect(check).toMatchObject({ status: "blocked", reason: "recipe_declares_env" });
  });
});
