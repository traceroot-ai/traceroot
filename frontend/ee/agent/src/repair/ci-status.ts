/**
 * Reading a published repair's required CI check from the host.
 *
 *   CI read token (read only: Checks, Actions, contents, pull requests, metadata;
 *   scoped to the pinned repository id) → the repository, still the pinned one
 *     → the pull request now: a head other than the published commit is `stale`
 *     → the base branch's rulesets: is the job's name required, and from which app
 *     → runs on the head commit with the recorded workflow (path and id, with or
 *       without GitHub's `@ref` suffix) and event `pull_request`, from the
 *       attempt's own branch in the pinned repository (never a fork's run or
 *       another branch's on the same commit), for this pull request
 *       → in each, the job with the recorded name from the run's newest attempt
 *         (jobs read with `filter=all`), bound only when the check run its
 *         `check_run_url` names is on the head commit with that name
 *     → same-named check runs no bound job points at: counted, never used
 *     → every pull request from the attempt's branch, open or closed: another one
 *       shares the commit and its runs can list this pull request too, so its
 *       presence is noted and the status is never green
 *     → the base the runs used (or the pull request's base, with a note): when it
 *       is not the pinned base, the start check runs on it and must give the same
 *       pins, and every file the candidate changed must be the same there. That
 *       comparison costs about 30 calls; a commit never changes, so it is kept an
 *       hour per attempt, commit and base (`BaseDriftCache`)
 *
 * A read costs 7 GitHub calls with the base unchanged, and the same once its
 * moved base was compared. The read that compares a moved base costs about 30
 * more: the start check, the compare and two reads per file the candidate changed.
 *
 * Nothing here writes. Anything that cannot be read makes the status `unavailable`,
 * which is never green; a rate limit is `github_unavailable` (read again later),
 * never a missing permission.
 */
import {
  checkMatchesInput,
  GITHUB_ACTIONS_APP_ID,
  REPAIR_AGENT_PROTOCOL,
  repairCiGreen,
  repairPublicationBranch,
  unavailableRepairCiStatus,
  type RepairAttemptInputV1,
  type RepairCiNote,
  type RepairCiRequired,
  type RepairCiRun,
  type RepairCiState,
  type RepairCiStatus,
} from "@traceroot/core/repair-attempts";
import { RepairBlocked } from "./blocked.js";
import { type InstallationTokenSource } from "./github-reader.js";
import { GITHUB_API, githubHeaders, isRateLimited, readBounded } from "./github-http.js";
import { checkRepairStart, type StartCheckDeps } from "./start-check.js";

export interface CiStatusAttempt {
  projectId: string;
  attemptId: string;
  input: RepairAttemptInputV1;
  commitSha: string;
  pullRequest: { number: number; url: string };
}

export interface CiStatusDeps {
  /** The start check's reads (read-only token), run again on a base that moved. */
  check: StartCheckDeps;
  /** Moved-base comparisons already made; without it every read compares again. */
  baseDrift?: BaseDriftCache;
  /** The CI read token (`access=repair_ci`): read only, never the publish token. */
  tokens: InstallationTokenSource;
  fetch: typeof fetch;
  apiBaseUrl?: string;
  signal?: AbortSignal;
  now?: () => Date;
}

/** Why a moved base does not map to the attempt's result, or null when it does. */
type BaseDrift = { reason: string; detail: string } | null;

/** How long a moved base's comparison is kept, and how many are kept. */
const BASE_DRIFT_KEEP_MS = 60 * 60 * 1000;
const BASE_DRIFT_KEPT = 500;

/**
 * Moved-base comparisons by project, attempt, published commit and base commit.
 * A commit never changes, so the answer holds while the host's pins do (they
 * change only with a deploy, which starts a new process); each is kept an hour,
 * and at most 500, oldest first. Only a comparison whose start check ran is kept:
 * a blocked one can be about access, which can change.
 */
export class BaseDriftCache {
  private readonly kept = new Map<string, { at: number; drift: BaseDrift }>();

  constructor(private readonly now: () => number = Date.now) {}

  get(key: string): BaseDrift | undefined {
    const entry = this.kept.get(key);
    if (!entry) return undefined;
    if (this.now() - entry.at >= BASE_DRIFT_KEEP_MS) {
      this.kept.delete(key);
      return undefined;
    }
    return entry.drift;
  }

  set(key: string, drift: BaseDrift): void {
    this.kept.delete(key);
    this.kept.set(key, { at: this.now(), drift });
    for (const old of this.kept.keys()) {
      if (this.kept.size <= BASE_DRIFT_KEPT) break;
      this.kept.delete(old);
    }
  }
}

/** The status cannot be read; `reason` says why. */
class CiUnavailable extends Error {
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message);
  }
}

const MAX_JSON_BYTES = 8 * 1024 * 1024;
/** One page of every list read; more than this on one commit is refused, never guessed. */
const PAGE = 100;
const OID = /^[0-9a-f]{40}$/;

const FAILED = new Set(["failure", "timed_out", "cancelled", "startup_failure"]);
const BLOCKED = new Set(["action_required", "skipped", "neutral", "stale"]);

interface Run {
  id: number;
  path: string;
  workflowId: number;
  event: string;
  headSha: string;
  headBranch: string;
  headRepositoryId: number | null;
  status: string;
  conclusion: string | null;
  runAttempt: number;
  pullRequests: Array<{ number: number; baseSha: string | null }>;
}

interface Job {
  id: number;
  runAttempt: number;
  name: string;
  status: string;
  conclusion: string | null;
  checkRunUrl: string | null;
  url: string | null;
}

interface CheckRun {
  id: number;
  url: string;
  name: string;
  headSha: string;
  appId: number | null;
}

const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const sha = (v: unknown): string | null => (typeof v === "string" && OID.test(v) ? v : null);

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

/** GitHub reads of one repository with the CI read token; redirects are refused. */
class CiReader {
  private readonly base: string;

  constructor(
    repo: { owner: string; name: string },
    private readonly token: string,
    private readonly fetchImpl: typeof fetch,
    apiBaseUrl: string,
    private readonly signal?: AbortSignal,
  ) {
    this.base = `${apiBaseUrl.replace(/\/+$/, "")}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
  }

  async json(path: string, what: string): Promise<unknown | null> {
    let res: Response;
    try {
      const timeout = AbortSignal.timeout(60_000);
      res = await this.fetchImpl(`${this.base}${path}`, {
        headers: githubHeaders(this.token),
        redirect: "manual",
        signal: this.signal ? AbortSignal.any([this.signal, timeout]) : timeout,
      });
    } catch (error) {
      throw new CiUnavailable(
        "github_unavailable",
        `GitHub request failed: ${(error as Error).message}`,
      );
    }
    if (res.status >= 300 && res.status < 400) {
      throw new CiUnavailable(
        "repository_moved",
        "GitHub redirected the read: the repository moved",
      );
    }
    if (res.status === 404) return null;
    if (res.status === 403 || res.status === 429) {
      const body = (await res.json().catch(() => null)) as { message?: unknown } | null;
      const message = str(body?.message) ?? "";
      if (isRateLimited(res.status, res.headers, message)) {
        throw new CiUnavailable(
          "github_unavailable",
          `GitHub's rate limit stopped the read of ${what}; it is read again later`,
        );
      }
      if (res.status === 403) {
        throw new CiUnavailable(
          "permissions_not_granted",
          `GitHub refused ${what}: ${message || "forbidden"}`,
        );
      }
    }
    if (!res.ok) {
      throw new CiUnavailable(
        "github_unavailable",
        `GitHub answered HTTP ${res.status} for ${what}`,
      );
    }
    const tooLarge = () => new CiUnavailable("ci_too_large", `${what} is too large to read`);
    try {
      const bytes = res.body
        ? await readBounded(res.body, MAX_JSON_BYTES, tooLarge)
        : Buffer.alloc(0);
      return JSON.parse(bytes.toString("utf8"));
    } catch (error) {
      if (error instanceof CiUnavailable) throw error;
      throw new CiUnavailable(
        "github_unavailable",
        `GitHub's answer for ${what} is not understood`,
      );
    }
  }

  /** A list of at most one page; a longer one is refused rather than read in part. */
  async list(path: string, key: string, what: string): Promise<unknown[]> {
    const body = (await this.json(path, what)) as Record<string, unknown> | null;
    const items = body?.[key];
    if (!Array.isArray(items)) {
      throw new CiUnavailable(
        "github_unavailable",
        `GitHub's answer for ${what} is not understood`,
      );
    }
    const total = typeof body?.total_count === "number" ? body.total_count : items.length;
    if (total > items.length || items.length > PAGE) {
      throw new CiUnavailable("ci_too_large", `More than ${PAGE} ${what} on one commit`);
    }
    return items;
  }

  async repositoryId(): Promise<number | null> {
    const body = (await this.json("", "the repository")) as { id?: unknown } | null;
    return num(body?.id);
  }

  async pullRequest(number: number) {
    const body = (await this.json(`/pulls/${number}`, `pull request #${number}`)) as {
      state?: unknown;
      merged?: unknown;
      head?: { sha?: unknown };
      base?: { sha?: unknown; ref?: unknown };
    } | null;
    if (!body) return null;
    const headSha = sha(body.head?.sha);
    const baseSha = sha(body.base?.sha);
    const baseRef = str(body.base?.ref);
    if (!headSha || !baseSha || !baseRef) {
      throw new CiUnavailable(
        "github_unavailable",
        "GitHub's pull request answer is not understood",
      );
    }
    const state: "open" | "closed" | "merged" =
      body.merged === true ? "merged" : body.state === "open" ? "open" : "closed";
    return { state, headSha, baseSha, baseRef };
  }

  /** The numbers of every pull request, open or closed, whose head is `branch` in `owner`'s repository. */
  async branchPullRequests(owner: string, branch: string): Promise<number[]> {
    const query = new URLSearchParams({
      head: `${owner}:${branch}`,
      state: "all",
      per_page: String(PAGE),
    });
    const body = await this.json(`/pulls?${query}`, `the pull requests from ${branch}`);
    if (!Array.isArray(body)) {
      throw new CiUnavailable(
        "github_unavailable",
        `GitHub's answer for the pull requests from ${branch} is not understood`,
      );
    }
    if (body.length >= PAGE) {
      throw new CiUnavailable("ci_too_large", `${PAGE} or more pull requests from ${branch}`);
    }
    return body.flatMap((p: { number?: unknown } | null) => {
      const n = num(p?.number);
      return n ? [n] : [];
    });
  }

  async rules(branch: string): Promise<Array<{ type: string; parameters: unknown }>> {
    const body = await this.json(
      `/rules/branches/${encodePath(branch)}?per_page=${PAGE}`,
      `the rules of ${branch}`,
    );
    if (body === null) return [];
    if (!Array.isArray(body) || body.length >= PAGE) {
      throw new CiUnavailable("github_unavailable", `The rules of ${branch} are not understood`);
    }
    return body.map((rule: { type?: unknown; parameters?: unknown } | null) => ({
      type: str(rule?.type) ?? "",
      parameters: rule?.parameters ?? null,
    }));
  }

  /** GitHub's `protected` flag: set by classic protection and by rulesets alike. */
  async classicProtection(branch: string): Promise<boolean> {
    const body = (await this.json(`/branches/${encodePath(branch)}`, `branch ${branch}`)) as {
      protected?: unknown;
    } | null;
    return body?.protected === true;
  }

  async runs(commit: string): Promise<Run[]> {
    const items = await this.list(
      `/actions/runs?head_sha=${commit}&per_page=${PAGE}`,
      "workflow_runs",
      "workflow runs",
    );
    return items.flatMap((item) => {
      const r = item as Record<string, unknown> & { head_repository?: { id?: unknown } | null };
      const id = num(r.id);
      const workflowId = num(r.workflow_id);
      const runAttempt = num(r.run_attempt) ?? 1;
      if (!id || !workflowId) return [];
      const pulls = Array.isArray(r.pull_requests) ? r.pull_requests : [];
      return [
        {
          id,
          path: str(r.path) ?? "",
          workflowId,
          event: str(r.event) ?? "",
          headSha: str(r.head_sha) ?? "",
          headBranch: str(r.head_branch) ?? "",
          headRepositoryId: num(r.head_repository?.id),
          status: str(r.status) ?? "",
          conclusion: str(r.conclusion),
          runAttempt,
          pullRequests: pulls.flatMap((p: { number?: unknown; base?: { sha?: unknown } }) => {
            const n = num(p?.number);
            return n ? [{ number: n, baseSha: sha(p.base?.sha) }] : [];
          }),
        },
      ];
    });
  }

  async jobs(runId: number): Promise<Job[]> {
    const items = await this.list(
      `/actions/runs/${runId}/jobs?filter=all&per_page=${PAGE}`,
      "jobs",
      `jobs of run ${runId}`,
    );
    return items.flatMap((item) => {
      const j = item as Record<string, unknown>;
      const id = num(j.id);
      if (!id) return [];
      return [
        {
          id,
          runAttempt: num(j.run_attempt) ?? 1,
          name: str(j.name) ?? "",
          status: str(j.status) ?? "",
          conclusion: str(j.conclusion),
          checkRunUrl: str(j.check_run_url),
          url: str(j.html_url),
        },
      ];
    });
  }

  async checkRuns(commit: string, name: string): Promise<CheckRun[]> {
    const items = await this.list(
      `/commits/${commit}/check-runs?check_name=${encodeURIComponent(name)}&filter=all&per_page=${PAGE}`,
      "check_runs",
      "check runs",
    );
    return items.flatMap((item) => {
      const c = item as Record<string, unknown> & { app?: { id?: unknown } | null };
      const id = num(c.id);
      const url = str(c.url);
      if (!id || !url) return [];
      return [
        {
          id,
          url,
          name: str(c.name) ?? "",
          headSha: str(c.head_sha) ?? "",
          appId: num(c.app?.id),
        },
      ];
    });
  }

  /** The paths a commit changes against its pinned parent. */
  async changedPaths(base: string, commit: string): Promise<string[]> {
    const body = (await this.json(`/compare/${base}...${commit}`, "the published change")) as {
      files?: Array<{ filename?: unknown; previous_filename?: unknown }>;
    } | null;
    if (!body || !Array.isArray(body.files) || body.files.length >= 300) {
      throw new CiUnavailable("github_unavailable", "The published change could not be listed");
    }
    return [
      ...new Set(
        body.files.flatMap((f) =>
          [str(f.filename), str(f.previous_filename)].filter((p): p is string => p !== null),
        ),
      ),
    ];
  }

  /** What a path is at a commit: its blob id, or what else it is. */
  async entry(path: string, commit: string): Promise<string> {
    const body = await this.json(`/contents/${encodePath(path)}?ref=${commit}`, path);
    if (body === null) return "missing";
    if (Array.isArray(body)) return "dir";
    const item = body as { type?: unknown; sha?: unknown };
    return `${str(item.type) ?? "?"}:${str(item.sha) ?? ""}`;
  }
}

/** Whether the base branch's rulesets require the job's name, and from which app. */
async function requirement(
  gh: CiReader,
  branch: string,
  jobName: string,
  notes: Set<RepairCiNote>,
): Promise<RepairCiRequired> {
  const rules = await gh.rules(branch);
  const named = rules
    .filter((r) => r.type === "required_status_checks")
    .flatMap((r) => {
      const checks = (r.parameters as { required_status_checks?: unknown } | null)
        ?.required_status_checks;
      return Array.isArray(checks) ? checks : [];
    })
    .filter((c: { context?: unknown } | null) => c?.context === jobName) as Array<{
    integration_id?: unknown;
  }>;
  const workflows = rules.some((r) => r.type === "workflows");
  if (workflows) notes.add("workflows_rule_present");
  if (named.some((c) => c.integration_id === GITHUB_ACTIONS_APP_ID)) return "required";
  if (named.some((c) => c.integration_id === undefined || c.integration_id === null)) {
    notes.add("required_any_source");
    return "any_source";
  }
  if (named.length > 0) return "other_source";
  if (workflows) return "unverified_workflows";
  // No ruleset names the job, yet the branch is protected: classic protection might
  // require it, and reading that needs Administration access.
  if (await gh.classicProtection(branch)) return "unverified_classic";
  return "not_required";
}

/** One bound (or still binding) run's state. */
function runState(run: Run, job: Job | undefined, bound: boolean): RepairCiState | null {
  if (!job || !bound) {
    // A run or job still starting may bind once it has one; a finished one never will.
    return run.status !== "completed" || (job && job.status !== "completed") ? "pending" : null;
  }
  if (job.status !== "completed") return "pending";
  if (job.conclusion === "success") return "passed";
  if (job.conclusion !== null && FAILED.has(job.conclusion)) return "failed";
  if (job.conclusion !== null && BLOCKED.has(job.conclusion)) return "blocked";
  return "failed";
}

export async function readRepairCiStatus(
  attempt: CiStatusAttempt,
  deps: CiStatusDeps,
): Promise<RepairCiStatus> {
  const now = deps.now ?? (() => new Date());
  const { input, commitSha } = attempt;
  const { repository } = input;
  const { workflow } = input.recipe;
  const check = {
    workflowPath: workflow.path,
    workflowId: workflow.workflowId,
    jobName: workflow.jobName,
  };
  const unavailable = (reason: string, detail: string) =>
    unavailableRepairCiStatus({
      attemptId: attempt.attemptId,
      projectId: attempt.projectId,
      commitSha,
      pullRequest: attempt.pullRequest,
      check,
      pinnedBase: repository.baseSha,
      reason,
      detail,
      now: now(),
    });

  try {
    return await read();
  } catch (error) {
    if (error instanceof CiUnavailable) return unavailable(error.reason, error.message);
    if (error instanceof RepairBlocked) return unavailable(error.reason, error.message);
    throw error;
  }

  async function read(): Promise<RepairCiStatus> {
    const token = await deps.tokens(
      { owner: repository.owner, name: repository.name, id: repository.repositoryId },
      deps.signal,
    );
    if (token.installationId !== repository.installationId) {
      return unavailable(
        "wrong_installation",
        "The repository is now reached through a different GitHub App installation",
      );
    }
    const gh = new CiReader(
      repository,
      token.token,
      deps.fetch,
      deps.apiBaseUrl ?? GITHUB_API,
      deps.signal,
    );
    if ((await gh.repositoryId()) !== repository.repositoryId) {
      return unavailable(
        "repository_changed",
        "The repository's name now belongs to another repository",
      );
    }
    const pull = await gh.pullRequest(attempt.pullRequest.number);
    if (!pull) {
      return unavailable(
        "pull_request_missing",
        "The pull request is not visible to the GitHub App",
      );
    }

    const notes = new Set<RepairCiNote>();
    if (workflow.events.includes("merge_group")) notes.add("merge_group_not_shown");
    const required = await requirement(gh, repository.baseRef, workflow.jobName, notes);
    const status = (
      state: RepairCiState,
      fields: {
        reason?: string | null;
        detail: string;
        runs?: RepairCiRun[];
        ignored?: number;
        compared?: string | null;
        moved?: boolean;
      },
    ): RepairCiStatus => {
      const answer = {
        protocol: REPAIR_AGENT_PROTOCOL,
        attemptId: attempt.attemptId,
        projectId: attempt.projectId,
        state,
        required,
        green: false,
        reason: fields.reason ?? null,
        detail: fields.detail.slice(0, 2000),
        commitSha,
        pullRequest: { ...attempt.pullRequest, state: pull.state, headSha: pull.headSha },
        check,
        runs: (fields.runs ?? []).slice(0, 50),
        ignoredCheckRuns: fields.ignored ?? 0,
        base: {
          pinned: repository.baseSha,
          compared: fields.compared ?? null,
          moved: fields.moved ?? false,
        },
        notes: [...notes],
        checkedAt: now().toISOString(),
      } satisfies RepairCiStatus;
      return { ...answer, green: repairCiGreen(answer) };
    };

    if (pull.headSha !== commitSha) {
      return status("stale", {
        reason: "head_moved",
        detail: "The pull request's head is no longer the published commit",
      });
    }
    if (pull.baseRef !== repository.baseRef) {
      return status("base_moved", {
        reason: "base_ref_changed",
        detail: `The pull request now targets ${pull.baseRef}, not ${repository.baseRef}`,
      });
    }

    // Another pull request from the attempt's branch has the same commit, and its runs
    // (which merged into its own base) can list this pull request too: never green.
    const branch = repairPublicationBranch(attempt.attemptId);
    const others = (await gh.branchPullRequests(repository.owner, branch)).filter(
      (n) => n !== attempt.pullRequest.number,
    );
    if (others.length > 0) notes.add("other_pull_request_on_branch");

    // The job-level binding. A run is this pull request's only when it ran on the
    // attempt's own branch in the pinned repository: a fork can open a pull request
    // on the same commit (GitHub lists no pull requests on its run), and another
    // branch can point at it too.
    const runs = (await gh.runs(commitSha)).filter(
      (r) =>
        r.headSha === commitSha &&
        r.headBranch === branch &&
        r.headRepositoryId === repository.repositoryId &&
        r.workflowId === workflow.workflowId &&
        (r.path === workflow.path || r.path.startsWith(`${workflow.path}@`)) &&
        r.event === "pull_request" &&
        (r.pullRequests.length === 0 ||
          r.pullRequests.some((p) => p.number === attempt.pullRequest.number)),
    );
    const checkRuns = (await gh.checkRuns(commitSha, workflow.jobName)).filter(
      (c) => c.headSha === commitSha && c.name === workflow.jobName,
    );
    const byUrl = new Map(checkRuns.map((c) => [c.url, c]));
    const known = new Set<string>();
    const entries: Array<{ run: RepairCiRun; state: RepairCiState; bound: boolean }> = [];
    for (const run of runs) {
      const jobs = await gh.jobs(run.id);
      for (const job of jobs) {
        if (job.name === workflow.jobName && job.checkRunUrl) known.add(job.checkRunUrl);
      }
      const newest = Math.max(run.runAttempt, ...jobs.map((j) => j.runAttempt));
      const job = jobs.find((j) => j.runAttempt === newest && j.name === workflow.jobName);
      const checkRun = job?.checkRunUrl ? byUrl.get(job.checkRunUrl) : undefined;
      const bound = checkRun !== undefined;
      const state = runState(run, job, bound);
      if (state === null) continue;
      const ours = run.pullRequests.find((p) => p.number === attempt.pullRequest.number);
      entries.push({
        state,
        bound,
        run: {
          runId: run.id,
          runAttempt: newest,
          jobId: job?.id ?? null,
          checkRunId: checkRun?.id ?? null,
          status: (job?.status ?? run.status).slice(0, 32),
          conclusion: (job ? job.conclusion : run.conclusion)?.slice(0, 32) ?? null,
          url: job?.url && /^https:\/\/[A-Za-z0-9.-]+\/[^\s]+$/.test(job.url) ? job.url : null,
          baseSha: ours?.baseSha ?? null,
        },
      });
    }
    const ignored = checkRuns.filter((c) => !known.has(c.url)).length;
    if (ignored > 0) notes.add("same_named_check_runs_ignored");
    const runList = entries.map((e) => e.run);

    const states = new Set(entries.map((e) => e.state));
    const bound = entries.filter((e) => e.bound);
    const state: RepairCiState = states.has("failed")
      ? "failed"
      : states.has("blocked")
        ? "blocked"
        : states.has("pending")
          ? "pending"
          : bound.length === 0
            ? "missing"
            : "passed";
    const describe: Record<RepairCiState, string> = {
      passed: `Every bound run of ${workflow.jobName} passed on the published commit`,
      pending: `${workflow.jobName} has not finished on the published commit`,
      failed: `${workflow.jobName} failed on the published commit`,
      blocked: `${workflow.jobName} cannot pass without someone acting (approval to run, skipped or neutral)`,
      missing: `No run of ${workflow.path} for this pull request on the published commit`,
      stale: "",
      base_moved: "",
      unavailable: "",
    };
    if (state === "missing")
      return status(state, { detail: describe.missing, runs: runList, ignored });

    // Base drift: the base each bound run used, or the pull request's base with a note.
    const runBases = bound.map((e) => e.run.baseSha);
    let bases: string[];
    if (bound.length > 0 && runBases.every((b): b is string => b !== null)) {
      bases = [...new Set(runBases)];
      if (bases.some((b) => b !== pull.baseSha)) notes.add("base_moved_since_run");
    } else {
      notes.add("base_from_pull_request");
      bases = [pull.baseSha];
    }
    let compared: string | null = bases[bases.length - 1] ?? null;
    let moved = false;
    for (const base of bases) {
      if (base === repository.baseSha) continue;
      moved = true;
      compared = base;
      const changed = await baseChanged(gh, base);
      if (changed) {
        return status("base_moved", {
          reason: changed.reason,
          detail: `The base moved to ${base.slice(0, 12)} and ${changed.detail}; the CI result is not mapped`,
          runs: runList,
          ignored,
          compared,
          moved,
        });
      }
    }
    if (moved) notes.add("base_moved_unchanged");
    return status(state, { detail: describe[state], runs: runList, ignored, compared, moved });
  }

  /** Why a moved base no longer checks out to the attempt's pins, or null when it does. */
  async function baseChanged(gh: CiReader, base: string): Promise<BaseDrift> {
    const key = JSON.stringify([attempt.projectId, attempt.attemptId, commitSha, base]);
    const kept = deps.baseDrift?.get(key);
    if (kept !== undefined) return kept;
    const fresh = await checkRepairStart(
      {
        repository: {
          owner: repository.owner,
          name: repository.name,
          baseRef: repository.baseRef,
        },
        baseSha: base,
        expect: {
          installationId: repository.installationId,
          repositoryId: repository.repositoryId,
        },
      },
      { ...deps.check, signal: deps.signal },
    );
    if (fresh.status === "blocked") {
      if (fresh.reason === "github_unavailable") {
        throw new CiUnavailable("github_unavailable", fresh.detail);
      }
      return { reason: fresh.reason, detail: `its start check is blocked: ${fresh.detail}` };
    }
    const drift = await compared(gh, base, fresh);
    deps.baseDrift?.set(key, drift);
    return drift;
  }

  /** What a moved base whose start check ran gives: the same pins and the same changed files, or why not. */
  async function compared(
    gh: CiReader,
    base: string,
    fresh: Parameters<typeof checkMatchesInput>[0],
  ): Promise<BaseDrift> {
    const moved = { ...input, repository: { ...repository, baseSha: base } };
    if (!checkMatchesInput(fresh, moved)) {
      return { reason: "pins_changed", detail: "it no longer checks out to the attempt's pins" };
    }
    for (const path of await gh.changedPaths(repository.baseSha, commitSha)) {
      if ((await gh.entry(path, repository.baseSha)) !== (await gh.entry(path, base))) {
        return { reason: "candidate_base_moved", detail: `${path} changed on it` };
      }
    }
    return null;
  }
}
