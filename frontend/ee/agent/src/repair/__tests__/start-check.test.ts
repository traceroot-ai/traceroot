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

  it("blocks another package manager's lockfile anywhere in the tree, as the runtime does", async () => {
    expect(
      await run({ files: fixtureRepo({ "packages/web/yarn.lock": "# yarn lockfile v1\n" }) })
        .result,
    ).toMatchObject({ status: "blocked", reason: "lockfile_unsupported" });
  });

  it.each([
    ["leaves files out of the archive", "evals/** export-ignore\n"],
    ["hides itself from the archive", ".gitattributes export-ignore\n"],
    ["rewrites a file in the archive", "src/version.mjs export-subst\n"],
    ["sets export-ignore through a macro", "[attr]skip export-ignore\nsrc/** skip\n"],
  ])("blocks a .gitattributes that %s", async (_label, text) => {
    const files = fixtureRepo({ "src/.gitattributes": text });
    expect(await run({ files }).result).toMatchObject({
      status: "blocked",
      reason: "export_attributes",
    });
  });

  it("accepts a .gitattributes that changes nothing in the archive", async () => {
    const text = "* text=auto\n*.png binary\nsrc/** -export-ignore\n";
    expect(await run({ files: fixtureRepo({ ".gitattributes": text }) }).result).toMatchObject({
      status: "ready",
    });
  });

  it.each([
    ["another registry", "registry=https://npm.example.test/\n"],
    ["a quoted scoped registry with a token", '"//npm.example.test/:_authToken"=abc\n'],
    ["another config file", "globalconfig=/tmp/npmrc\n"],
  ])("blocks an .npmrc naming %s, as the runtime does", async (_label, text) => {
    const files = fixtureRepo({ "packages/web/.npmrc": text });
    expect(await run({ files }).result).toMatchObject({
      status: "blocked",
      reason: "private_dependency",
    });
  });

  it("blocks a .gitattributes or .npmrc that is not a regular file", async () => {
    const files = { ...fixtureRepo(), ".npmrc": { symlink: "src/npmrc" } };
    expect(await run({ files }).result).toMatchObject({
      status: "blocked",
      reason: "private_dependency",
    });
  });

  it("blocks a tree GitHub cannot list in one answer", async () => {
    expect(await run({ truncatedTree: true }).result).toMatchObject({
      status: "blocked",
      reason: "repository_too_large",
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

  it("accepts a pair last changed by different commits, recording the later one", async () => {
    const older = "4".repeat(40);
    const runLater = await run({
      lastCommit: { "evals/baseline/run.cases.jsonl": older },
      ancestors: [older],
    }).result;
    expect(runLater).toMatchObject({
      status: "ready",
      reviewedBaseline: { lastChangedCommit: BASELINE_COMMIT },
    });
    const casesLater = await run({
      lastCommit: { "evals/baseline/run.json": older },
      ancestors: [older],
    }).result;
    expect(casesLater).toMatchObject({
      status: "ready",
      reviewedBaseline: { lastChangedCommit: BASELINE_COMMIT },
    });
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

describe("the baseline pair, read the way the gate loads it", () => {
  const runText = fixtureText("evals/baseline/run.json");
  const casesText = fixtureText("evals/baseline/run.cases.jsonl");
  const datasetText = fixtureText("evals/healthy.jsonl");
  const caseLines = () =>
    casesText
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
  const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function withRun(change: (run: Record<string, any>) => void): string {
    const value = JSON.parse(runText);
    change(value);
    return JSON.stringify(value, null, 2);
  }
  const blockedFor = async (files: Record<string, string | null>) =>
    (await run({ files: fixtureRepo(files) }).result) as { status: string; reason?: string };

  it.each([
    ["is not JSON", { "evals/baseline/run.json": "{ not json" }, "baseline_unreadable"],
    [
      "has a case line that is not JSON",
      { "evals/baseline/run.cases.jsonl": casesText + "nope\n" },
      "baseline_unreadable",
    ],
    [
      "is another evaluation's run",
      { "evals/baseline/run.json": withRun((r) => (r.evaluation_name = "my-own-eval")) },
      "baseline_not_comparable",
    ],
    [
      "was sampled",
      { "evals/baseline/run.json": withRun((r) => (r.run_mode = "sample")) },
      "baseline_not_comparable",
    ],
    [
      "was interrupted",
      { "evals/baseline/run.json": withRun((r) => (r.status = "incomplete")) },
      "baseline_not_comparable",
    ],
    [
      "is not final",
      { "evals/baseline/run.json": withRun((r) => (r.is_final = false)) },
      "baseline_not_comparable",
    ],
    [
      "records no dataset revision",
      { "evals/baseline/run.json": withRun((r) => (r.dataset = null)) },
      "baseline_not_comparable",
    ],
    [
      "lists a case twice in its case lines",
      { "evals/baseline/run.cases.jsonl": jsonl([...caseLines(), caseLines()[0]]) },
      "baseline_not_comparable",
    ],
    [
      "pairs a run file with another run's case lines",
      {
        "evals/baseline/run.cases.jsonl": jsonl(
          caseLines().map((l, i) =>
            i === 0 ? { ...l, scores: [{ ...l.scores[0], value: false, passed: false }] } : l,
          ),
        ),
      },
      "baseline_pair_mismatch",
    ],
    [
      "has a run file listing a case its case lines lack",
      { "evals/baseline/run.cases.jsonl": jsonl(caseLines().slice(1)) },
      "baseline_pair_mismatch",
    ],
    [
      "lacks a case the healthy dataset has",
      {
        "evals/healthy.jsonl": datasetText + '{"id":"extra","input":{},"expected":{"tool":"x"}}\n',
      },
      "baseline_dataset_mismatch",
    ],
    [
      "has a case the healthy dataset lacks",
      { "evals/healthy.jsonl": datasetText.trim().split("\n").slice(1).join("\n") + "\n" },
      "baseline_dataset_mismatch",
    ],
    [
      "stores another expected value than the healthy dataset's",
      {
        "evals/healthy.jsonl": datasetText.replace(
          '"expected":{"tool":"small_talk"}',
          '"expected":{"tool":"faq.search"}',
        ),
      },
      "baseline_dataset_mismatch",
    ],
    [
      "records another dataset revision",
      {
        "evals/baseline/run.json": withRun((r) => (r.dataset.revision = "local-4")),
      },
      "baseline_dataset_mismatch",
    ],
    [
      "comes with a healthy dataset the harness cannot read",
      { "evals/healthy.jsonl": datasetText + '{"input":{}}\n' },
      "dataset_invalid",
    ],
    [
      "comes with a healthy dataset holding a number JSON cannot carry exactly",
      {
        "evals/healthy.jsonl":
          datasetText + '{"id":"big","input":{"n":9007199254740993},"expected":{"tool":"x"}}\n',
      },
      "dataset_invalid",
    ],
  ])("blocks a baseline that %s", async (_label, files, reason) => {
    expect(await blockedFor(files)).toMatchObject({ status: "blocked", reason });
  });

  it("reads a healthy dataset holding a very long string without failing", async () => {
    const lines = datasetText
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    // Long enough that a regular-expression scan of the line overflows the stack.
    lines[0].input.text = "a".repeat(20_000_000);
    const dataset = jsonl(lines);
    const cases = jsonl(caseLines().map((l, i) => (i === 0 ? { ...l, input: lines[0].input } : l)));
    expect(
      await blockedFor({ "evals/healthy.jsonl": dataset, "evals/baseline/run.cases.jsonl": cases }),
    ).toMatchObject({ status: "ready" });
  });

  it("accepts a baseline whose dataset revision is a content revision", async () => {
    const run = withRun((r) => (r.dataset.revision = "rev_0123456789abcdef"));
    expect(await blockedFor({ "evals/baseline/run.json": run })).toMatchObject({
      status: "ready",
    });
  });

  // The gate-capable CLI refuses local-<n>: remove this test with inlineRevision.
  it("accepts an inline-case revision only while the harness passes cases inline", async () => {
    // The committed fixture baseline records local-3 for its three inline cases.
    expect(JSON.parse(runText).dataset.revision).toBe("local-3");
    expect(await blockedFor({})).toMatchObject({ status: "ready" });
    const run = withRun((r) => (r.dataset.revision = "local-4"));
    expect(await blockedFor({ "evals/baseline/run.json": run })).toMatchObject({
      status: "blocked",
      reason: "baseline_dataset_mismatch",
    });
  });

  it.each(["rev_XYZ", "ds_inline", "local-03"])(
    "blocks a baseline whose dataset revision is %s",
    async (revision) => {
      const run = withRun((r) => (r.dataset.revision = revision));
      expect(await blockedFor({ "evals/baseline/run.json": run })).toMatchObject({
        status: "blocked",
        reason: "baseline_dataset_mismatch",
      });
    },
  );

  it("accepts the same pair with keys in another order and blank lines", async () => {
    const reordered = jsonl(
      caseLines().map(({ expected, input, ...rest }) => ({ expected, input, ...rest })),
    ).replace("\n", "\n\n");
    expect(await blockedFor({ "evals/baseline/run.cases.jsonl": reordered })).toMatchObject({
      status: "ready",
    });
  });
});

describe("GitHub answers that break after their headers", () => {
  const brokenBody = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"id":'));
          controller.error(new TypeError("terminated"));
        },
      }),
    );

  it("blocks when the workflow answer is not JSON", async () => {
    const check = await run({
      respond: (rest) =>
        rest.startsWith("/actions/workflows/")
          ? new Response("<html>unicorn</html>", { status: 200 })
          : undefined,
    }).result;
    expect(check).toMatchObject({ status: "blocked", reason: "workflow_id_unavailable" });
  });

  it.each([
    ["the repository", (rest: string) => rest === ""],
    ["a blob", (rest: string) => rest.startsWith("/git/blobs/")],
    ["the workflow", (rest: string) => rest.startsWith("/actions/workflows/")],
  ])("blocks when %s answer breaks off", async (_label, which) => {
    const check = await run({ respond: (rest) => (which(rest) ? brokenBody() : undefined) }).result;
    expect(check).toMatchObject({ status: "blocked", reason: "github_unavailable" });
  });

  it("stops reading GitHub at once when its signal is aborted", async () => {
    const github = fakeGithub();
    const stop = new AbortController();
    stop.abort("cancelled");
    const check = await checkRepairStart(
      { repository, baseSha: null, expect: null },
      { tokens: github.tokens, fetch: github.fetch, signal: stop.signal },
    );
    expect(check).toMatchObject({ status: "blocked", reason: "github_unavailable" });
    expect(github.calls).toHaveLength(0);
  });
});
