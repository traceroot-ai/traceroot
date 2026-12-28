/**
 * Reading a published repair's required CI check against a fake GitHub
 * (fake-github-ci.ts). Only a passing job-level binding on the pull request's
 * current head, required by a ruleset, on a base that still checks out to the
 * pins, is green; every other case says what it is and is never green.
 */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import {
  repairInputFromCheck,
  RepairCiStatusSchema,
  type RepairAttemptInputV1,
  type RepairOriginalCase,
} from "@traceroot/core/repair-attempts";
import { BaseDriftCache, readRepairCiStatus, type CiStatusDeps } from "../ci-status.js";
import { checkRepairStart } from "../start-check.js";
import { GithubReadError } from "../github-reader.js";
import {
  BASE,
  BASELINE_COMMIT,
  BRANCH,
  HEAD,
  INSTALLATION_ID,
  ORIGINAL_CASE_FILE,
  OWNER,
  REPO,
  REPOSITORY_ID,
} from "./fake-github.js";
import {
  ACTIONS_APP,
  checkRun,
  CI_TOKEN,
  COMMIT,
  fakeGithubCi,
  job,
  PR_NUMBER,
  requiredRule,
  run,
  type CiRead,
  type FakeCi,
} from "./fake-github-ci.js";
import { type RateLimit } from "./fake-github-git.js";

const ORIGINAL: RepairOriginalCase = JSON.parse(readFileSync(ORIGINAL_CASE_FILE, "utf8"));
const NAME = "TraceRoot repair gate";
const PR_URL = `https://github.com/${OWNER}/${REPO}/pull/${PR_NUMBER}`;

let github: FakeCi;
let input: RepairAttemptInputV1;

async function pinnedInput(ci: FakeCi): Promise<RepairAttemptInputV1> {
  const check = await checkRepairStart(
    { repository: { owner: OWNER, name: REPO, baseRef: BRANCH }, baseSha: BASE, expect: null },
    { tokens: ci.tokens, fetch: ci.fetch },
  );
  if (check.status !== "ready") throw new Error(`${check.reason}: ${check.detail}`);
  return repairInputFromCheck({
    source: { traceId: "trace_1", spanId: null, findingId: null, signalId: null },
    check,
    originalCase: ORIGINAL,
  });
}

function deps(over: Partial<CiStatusDeps> = {}): CiStatusDeps {
  return {
    check: { tokens: github.tokens, fetch: github.fetch },
    tokens: github.ciTokens,
    fetch: github.fetch,
    now: () => new Date("2026-12-27T12:00:00.000Z"),
    ...over,
  };
}

async function status(over: Partial<CiStatusDeps> = {}) {
  const answer = await readRepairCiStatus(
    {
      projectId: "proj_1",
      attemptId: "att_1",
      input,
      commitSha: COMMIT,
      pullRequest: { number: PR_NUMBER, url: PR_URL },
    },
    deps(over),
  );
  // Every answer is one the web app accepts.
  expect(RepairCiStatusSchema.safeParse(answer).success).toBe(true);
  return answer;
}

beforeEach(async () => {
  // The base branch has moved on to HEAD since the attempt pinned BASE.
  github = fakeGithubCi({ head: HEAD, ancestors: [BASE] });
  input = await pinnedInput(github);
});

describe("the job-level binding", () => {
  it("is green for a passing, required gate job on the head commit", async () => {
    const answer = await status();
    expect(answer).toMatchObject({
      state: "passed",
      required: "required",
      green: true,
      commitSha: COMMIT,
      pullRequest: { number: PR_NUMBER, url: PR_URL, state: "open", headSha: COMMIT },
      check: { workflowPath: ".github/workflows/repair-gate.yml", jobName: NAME },
      runs: [{ runId: 501, runAttempt: 1, jobId: 801, checkRunId: 9001, conclusion: "success" }],
      ignoredCheckRuns: 0,
      base: { pinned: BASE, compared: BASE, moved: false },
    });
    expect(answer.notes).toEqual(["merge_group_not_shown"]);
  });

  it("reads checks and runs with the read-only CI token of the pinned repository, and never writes", async () => {
    await status();
    expect(github.ciTokenAsks).toEqual([{ owner: OWNER, name: REPO, id: REPOSITORY_ID }]);
    const ci = github.requests.filter((r) => /actions\/runs|check-runs|rules|pulls/.test(r.url));
    expect(ci.length).toBeGreaterThan(0);
    expect(ci.every((r) => r.authorization === `Bearer ${CI_TOKEN}`)).toBe(true);
    expect(
      github.requests.some((r) => r.url.includes("filter=all") && r.url.includes("/jobs")),
    ).toBe(true);
  });

  it("ignores a same-named check run created through the API with a github-actions token", async () => {
    github.state.runs = [];
    github.state.jobs = {};
    github.state.checkRuns = [checkRun({ id: 9100, app: ACTIONS_APP })];
    const answer = await status();
    expect(answer).toMatchObject({ state: "missing", green: false, ignoredCheckRuns: 1 });
    expect(answer.notes).toContain("same_named_check_runs_ignored");
  });

  it("warns about a forged same-named check run next to the real passing one", async () => {
    github.state.checkRuns.push(checkRun({ id: 9100 }));
    const answer = await status();
    expect(answer).toMatchObject({ state: "passed", green: true, ignoredCheckRuns: 1 });
    expect(answer.notes).toContain("same_named_check_runs_ignored");
  });

  it("does not bind a job whose check run is not on the head commit", async () => {
    github.state.checkRuns = [checkRun({ headSha: BASE })];
    expect(await status()).toMatchObject({ state: "missing", green: false });
  });

  it("binds only pull_request runs: a push run on the same commit is a duplicate it ignores", async () => {
    github.state.runs.push(
      run({ id: 502, event: "push", conclusion: "failure", pullNumber: null }),
    );
    github.state.jobs[502] = [
      job({ id: 802, runId: 502, conclusion: "failure", checkRunId: 9002 }),
    ];
    github.state.checkRuns.push(checkRun({ id: 9002, conclusion: "failure" }));
    const answer = await status();
    expect(answer).toMatchObject({ state: "passed", green: true, ignoredCheckRuns: 1 });
    expect(answer.runs.map((r) => r.runId)).toEqual([501]);
  });

  it("ignores runs of another workflow path or id, and of another pull request", async () => {
    github.state.runs = [
      run({ id: 503, path: ".github/workflows/ci.yml" }),
      run({ id: 504, workflowId: 9999 }),
      run({ id: 505, pullNumber: 99 }),
    ];
    github.state.jobs = {
      503: [job({ id: 803, runId: 503, checkRunId: 9001 })],
      504: [job({ id: 804, runId: 504, checkRunId: 9001 })],
      505: [job({ id: 805, runId: 505, checkRunId: 9001 })],
    };
    expect(await status()).toMatchObject({ state: "missing", green: false });
  });

  it.each([
    [
      "a fork's pull request, on a branch of the same name",
      { headRepositoryId: 424242, pullNumber: null },
    ],
    ["another branch of the repository", { headBranch: "feature/other", pullNumber: null }],
    ["another branch, even when it lists this pull request", { headBranch: "feature/other" }],
  ])("does not bind a run on the published commit from %s", async (_label, over) => {
    github.state.runs = [run({ id: 506, ...over })];
    github.state.jobs = { 506: [job({ id: 806, runId: 506, checkRunId: 9001 })] };
    expect(await status()).toMatchObject({ state: "missing", green: false, runs: [] });
  });

  it("is not failed by a fork's failing run on the same commit", async () => {
    github.state.runs.push(
      run({ id: 507, headRepositoryId: 424242, pullNumber: null, conclusion: "failure" }),
    );
    github.state.jobs[507] = [
      job({ id: 807, runId: 507, conclusion: "failure", checkRunId: 9007 }),
    ];
    github.state.checkRuns.push(checkRun({ id: 9007, conclusion: "failure" }));
    const answer = await status();
    expect(answer).toMatchObject({ state: "passed", green: true });
    expect(answer.runs.map((r) => r.runId)).toEqual([501]);
  });

  it("binds a run whose workflow path carries a ref suffix, and no other path", async () => {
    github.state.runs = [
      run({ path: ".github/workflows/repair-gate.yml@refs/heads/traceroot/repair/att_1" }),
    ];
    expect(await status()).toMatchObject({ state: "passed", green: true });
    github.state.runs = [run({ path: ".github/workflows/repair-gate.yml.orig@refs/heads/main" })];
    expect(await status()).toMatchObject({ state: "missing", green: false });
  });

  it("is missing when the gate workflow was skipped and nothing ran", async () => {
    github.state.runs = [];
    github.state.jobs = {};
    github.state.checkRuns = [];
    const answer = await status();
    expect(answer).toMatchObject({ state: "missing", green: false, runs: [] });
  });

  it("is never green for a missing, failed or older-commit check", async () => {
    github.state.runs = [run({ headSha: "6".repeat(40) })];
    expect((await status()).green).toBe(false);
    github.state.runs = [run()];
    github.state.jobs[501] = [job({ conclusion: "failure" })];
    expect(await status()).toMatchObject({ state: "failed", green: false });
  });

  it("uses the newest attempt of a re-run: a failed re-run of a passing run fails", async () => {
    github.state.runs = [run({ attempt: 2, conclusion: "failure" })];
    github.state.jobs[501] = [
      job({ id: 801, attempt: 1, checkRunId: 9001 }),
      job({ id: 811, attempt: 2, conclusion: "failure", checkRunId: 9011 }),
    ];
    github.state.checkRuns = [
      checkRun({ id: 9001 }),
      checkRun({ id: 9011, conclusion: "failure" }),
    ];
    const answer = await status();
    expect(answer).toMatchObject({ state: "failed", green: false, ignoredCheckRuns: 0 });
    expect(answer.runs[0]).toMatchObject({ runAttempt: 2, jobId: 811 });
  });

  it("uses the newest attempt of a re-run: a passing re-run of a failed run passes", async () => {
    github.state.runs = [run({ attempt: 2 })];
    github.state.jobs[501] = [
      job({ id: 801, attempt: 1, conclusion: "failure", checkRunId: 9001 }),
      job({ id: 811, attempt: 2, checkRunId: 9011 }),
    ];
    github.state.checkRuns = [
      checkRun({ id: 9001, conclusion: "failure" }),
      checkRun({ id: 9011 }),
    ];
    expect(await status()).toMatchObject({ state: "passed", green: true, ignoredCheckRuns: 0 });
  });

  it("is pending while a re-run's newest attempt has not started its job", async () => {
    github.state.runs = [run({ attempt: 2, status: "queued", conclusion: null })];
    expect(await status()).toMatchObject({ state: "pending", green: false });
  });

  it("needs every bound run to pass", async () => {
    github.state.runs.push(run({ id: 506 }));
    github.state.jobs[506] = [
      job({ id: 806, runId: 506, conclusion: "failure", checkRunId: 9006 }),
    ];
    github.state.checkRuns.push(checkRun({ id: 9006, conclusion: "failure" }));
    expect(await status()).toMatchObject({ state: "failed", green: false });
  });

  it.each([
    ["in_progress", null, "pending"],
    ["completed", "timed_out", "failed"],
    ["completed", "cancelled", "failed"],
    ["completed", "action_required", "blocked"],
    ["completed", "skipped", "blocked"],
    ["completed", "neutral", "blocked"],
  ] as const)("shows a %s/%s job as %s", async (jobStatus, conclusion, state) => {
    github.state.jobs[501] = [job({ status: jobStatus, conclusion })];
    expect(await status()).toMatchObject({ state, green: false });
  });
});

describe("another pull request from the attempt's branch", () => {
  /** A pull request from the attempt's branch into `release`, whose run lists both pull requests. */
  const second = (state: "open" | "closed" = "open") => {
    github.state.branchPulls.push({ number: 8, base: "release", state });
    const shared = run({ id: 502 });
    (shared.pull_requests as Array<Record<string, unknown>>).push({
      id: 9008,
      number: 8,
      url: `https://api.github.com/repos/${OWNER}/${REPO}/pulls/8`,
      head: { ref: "traceroot/repair/att_1", sha: COMMIT, repo: { id: REPOSITORY_ID } },
      base: { ref: "release", sha: BASE, repo: { id: REPOSITORY_ID } },
    });
    // The run that merged into `release` is the only one: this pull request's own is absent.
    github.state.runs = [shared];
    github.state.jobs = { 502: [job({ runId: 502 })] };
  };

  it("is never green, with a note, though its run passed", async () => {
    second();
    const answer = await status();
    expect(answer).toMatchObject({ state: "passed", green: false });
    expect(answer.notes).toContain("other_pull_request_on_branch");
  });

  it("is never green while a closed one exists too, since its runs stay on the commit", async () => {
    second("closed");
    const answer = await status();
    expect(answer.green).toBe(false);
    expect(answer.notes).toContain("other_pull_request_on_branch");
  });

  it("does not count the published pull request itself", async () => {
    const answer = await status();
    expect(answer.green).toBe(true);
    expect(answer.notes).not.toContain("other_pull_request_on_branch");
  });
});

describe("the pull request", () => {
  it("is stale once its head is not the published commit", async () => {
    github.state.pull!.headSha = "6".repeat(40);
    expect(await status()).toMatchObject({
      state: "stale",
      reason: "head_moved",
      green: false,
      pullRequest: { headSha: "6".repeat(40) },
    });
  });

  it("shows a merged pull request's passing check", async () => {
    github.state.pull = { ...github.state.pull!, state: "closed", merged: true };
    expect(await status()).toMatchObject({ pullRequest: { state: "merged" }, green: true });
  });

  it("is base_moved when the pull request now targets another branch", async () => {
    github.state.pull!.baseRef = "release";
    expect(await status()).toMatchObject({ state: "base_moved", reason: "base_ref_changed" });
  });
});

describe("whether the check is required", () => {
  it("accepts a ruleset entry without a source, and says so", async () => {
    github.state.rules = [requiredRule(NAME)];
    const answer = await status();
    expect(answer).toMatchObject({ required: "any_source", green: true });
    expect(answer.notes).toContain("required_any_source");
  });

  it.each([
    ["no rule", [], false, "not_required"],
    ["another app's check", [requiredRule(NAME, 999)], false, "other_source"],
    ["another check's name", [requiredRule("lint", ACTIONS_APP.id)], false, "not_required"],
    ["classic protection only", [], true, "unverified_classic"],
    [
      "a ruleset without the check on a protected branch",
      [requiredRule("lint", ACTIONS_APP.id)],
      true,
      "unverified_classic",
    ],
    [
      "an org workflows rule",
      [{ type: "workflows", parameters: { workflows: [{ path: ".github/workflows/x.yml" }] } }],
      false,
      "unverified_workflows",
    ],
  ])("is never green with %s", async (_label, rules, classic, required) => {
    github.state.rules = rules as unknown[];
    github.state.classicProtected = classic;
    expect(await status()).toMatchObject({ state: "passed", required, green: false });
  });
});

describe("base drift", () => {
  it("maps the result when the run's base moved but nothing recorded changed", async () => {
    github.state.runs = [run({ baseSha: HEAD })];
    github.state.pull!.baseSha = HEAD;
    const answer = await status();
    expect(answer).toMatchObject({
      state: "passed",
      green: true,
      base: { pinned: BASE, compared: HEAD, moved: true },
    });
    expect(answer.notes).toContain("base_moved_unchanged");
  });

  it("is base_moved when a file the candidate changed changed on the run's base", async () => {
    github.state.runs = [run({ baseSha: HEAD })];
    github.state.contents[`src/router.mjs@${HEAD}`] = {
      type: "file",
      path: "src/router.mjs",
      sha: "7".repeat(40),
      size: 10,
    };
    expect(await status()).toMatchObject({
      state: "base_moved",
      reason: "candidate_base_moved",
      green: false,
      base: { compared: HEAD, moved: true },
    });
  });

  it("is base_moved when a recorded pin changed on the run's base", async () => {
    github.state.runs = [run({ baseSha: HEAD })];
    const baselinePath = input.reviewedBaseline.runPath;
    github.state.history[`${baselinePath}@${HEAD}`] = "8".repeat(40);
    expect(BASELINE_COMMIT).not.toBe("8".repeat(40));
    expect(await status()).toMatchObject({
      state: "base_moved",
      reason: "pins_changed",
      green: false,
    });
  });

  it("compares the run's base, not the pull request's newer one, and notes the move", async () => {
    github.state.pull!.baseSha = HEAD;
    github.state.contents[`src/router.mjs@${HEAD}`] = null;
    const answer = await status();
    expect(answer).toMatchObject({ state: "passed", green: true, base: { compared: BASE } });
    expect(answer.notes).toContain("base_moved_since_run");
  });

  it("compares a moved base once, and later reads reuse the comparison", async () => {
    const baseDrift = new BaseDriftCache();
    const reads = async (moved: boolean) => {
      const before = github.requests.length;
      const answer = await status({ baseDrift });
      expect(answer).toMatchObject({ state: "passed", green: true, base: { moved } });
      return github.requests.slice(before);
    };
    const unchanged = await reads(false);
    github.state.runs = [run({ baseSha: HEAD })];
    github.state.pull!.baseSha = HEAD;
    const first = await reads(true);
    const second = await reads(true);
    // 7 calls a read; the read that compares the moved base pays the start check and the file reads once.
    expect(unchanged).toHaveLength(7);
    expect(second).toHaveLength(unchanged.length);
    expect(first.length).toBeGreaterThan(30);
    // The first read runs the start check on the moved base (read-only token) and reads each changed file.
    expect(
      first.some((r) => r.authorization === `Bearer ${CI_TOKEN}` && r.url.includes("/contents/")),
    ).toBe(true);
    expect(first.some((r) => r.authorization !== `Bearer ${CI_TOKEN}`)).toBe(true);
    // A later read costs what a read with the base unchanged costs.
    expect(second.some((r) => r.authorization !== `Bearer ${CI_TOKEN}`)).toBe(false);
    expect(second.some((r) => r.url.includes("/contents/") || r.url.includes("/compare/"))).toBe(
      false,
    );
  });

  it("does not keep a comparison whose start check was blocked, which access can change", async () => {
    github.state.runs = [run({ baseSha: HEAD })];
    github.state.pull!.baseSha = HEAD;
    const baseDrift = new BaseDriftCache();
    let blocked = true;
    const check = deps().check;
    const tokens: typeof check.tokens = async (repo, signal) => {
      if (blocked) throw new GithubReadError("permissions_not_granted", "no access");
      return check.tokens(repo, signal);
    };
    expect((await status({ baseDrift, check: { ...check, tokens } })).state).toBe("base_moved");
    blocked = false;
    expect(await status({ baseDrift, check: { ...check, tokens } })).toMatchObject({
      state: "passed",
      green: true,
    });
  });

  it("falls back to the pull request's base, with a note, when the run does not say", async () => {
    github.state.runs = [run({ pullNumber: null })];
    github.state.pull!.baseSha = HEAD;
    github.state.contents[`src/router.mjs@${HEAD}`] = null;
    const answer = await status();
    expect(answer).toMatchObject({
      state: "base_moved",
      reason: "candidate_base_moved",
      base: { compared: HEAD },
    });
    expect(answer.notes).toContain("base_from_pull_request");
  });
});

describe("a status that cannot be read", () => {
  it("is unavailable, with the pull request's link, when the installation refuses the permissions", async () => {
    const answer = await status({
      tokens: async () => {
        throw new GithubReadError("permissions_not_granted", "not accepted");
      },
    });
    expect(answer).toMatchObject({
      state: "unavailable",
      reason: "permissions_not_granted",
      required: "unknown",
      green: false,
      pullRequest: { number: PR_NUMBER, url: PR_URL },
    });
  });

  it.each(["check_runs", "runs", "jobs", "rules", "pull"] as const)(
    "is unavailable when GitHub refuses the %s read",
    async (kind) => {
      github.state.denied.add(kind);
      expect(await status()).toMatchObject({
        state: "unavailable",
        reason: "permissions_not_granted",
        green: false,
      });
    },
  );

  it.each([
    ["runs", { kind: "secondary", status: 403 }],
    ["check_runs", { kind: "primary", status: 403 }],
    ["rules", { kind: "primary", status: 429 }],
    ["pull", { kind: "secondary", status: 429 }],
  ] as Array<[CiRead, RateLimit]>)(
    "is unavailable to retry later, never a missing permission, when GitHub rate-limits the %s read",
    async (kind, limit) => {
      github.state.limited.set(kind, limit);
      const answer = await status();
      expect(answer).toMatchObject({
        state: "unavailable",
        reason: "github_unavailable",
        green: false,
      });
      expect(answer.detail).toMatch(/rate limit/i);
    },
  );

  it("is unavailable when the repository is reached through another installation", async () => {
    const answer = await status({
      tokens: async () => ({ token: CI_TOKEN, installationId: INSTALLATION_ID + 1 }),
    });
    expect(answer).toMatchObject({ state: "unavailable", reason: "wrong_installation" });
  });

  it("is unavailable when GitHub fails", async () => {
    github = fakeGithubCi({ head: HEAD, ancestors: [BASE], failPaths: [/^$/] });
    expect(await status()).toMatchObject({ state: "unavailable", reason: "github_unavailable" });
  });
});
