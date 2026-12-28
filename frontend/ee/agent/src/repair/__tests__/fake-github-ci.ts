/**
 * Test helper: fakeGithub's reads, plus what a published repair's CI status reads:
 * the pull request, the base branch's rules and classic protection, workflow runs
 * on a commit, a run's jobs (`filter=all` lists every attempt's), the check runs of
 * a commit by name, and the published change. Answers use GitHub's REST shapes:
 * a job's `check_run_url` is the API URL of its check run, a run names its head
 * branch and head repository (a fork's run lists no pull requests), rules carry
 * `integration_id` only when the ruleset names a source, a token without a
 * permission gets `403 Resource not accessible by integration`, and a rate limit
 * answers 403 or 429 the way GitHub words it.
 *
 * The state is plain data a test changes between reads.
 */
import { type InstallationTokenSource } from "../github-reader.js";
import {
  BASE,
  BRANCH,
  fakeGithub,
  INSTALLATION_ID,
  OWNER,
  REPO,
  REPOSITORY_ID,
  TOKEN,
  type FakeGithubOptions,
} from "./fake-github.js";
import { rateLimitAnswer, type RateLimit } from "./fake-github-git.js";

export const COMMIT = "5555555555555555555555555555555555555555";
/** The CI status read's token: Checks, Actions, contents, pull requests and metadata read. */
export const CI_TOKEN = "ghs_fakeCiReadToken0000000000000000000";
export const PR_NUMBER = 7;
export const ACTIONS_APP = { id: 15368, slug: "github-actions", name: "GitHub Actions" };

const API = `https://api.github.com/repos/${OWNER}/${REPO}`;

export interface CiState {
  pull: {
    state: "open" | "closed";
    merged: boolean;
    headSha: string;
    baseSha: string;
    baseRef: string;
  } | null;
  /** The answer for the base branch's rules: GitHub's rule objects. */
  rules: unknown[];
  classicProtected: boolean;
  runs: Array<Record<string, unknown>>;
  jobs: Record<number, Array<Record<string, unknown>>>;
  checkRuns: Array<Record<string, unknown>>;
  /** The files the published commit changes against the base. */
  changed: string[];
  /** A path's entry at a ref other than the fixture's, as `path@ref`. */
  contents: Record<string, Record<string, unknown> | null>;
  /** The newest commit that changed a path at a ref, as `path@ref`. */
  history: Record<string, string>;
  /** Every pull request from the attempt's branch, open or closed, as `GET /pulls?head=` lists them. */
  branchPulls: Array<{ number: number; base: string; state: "open" | "closed" }>;
  /** Endpoints answering 403, by kind. */
  denied: Set<CiRead>;
  /** Endpoints answering with a rate limit, by kind. */
  limited: Map<CiRead, RateLimit>;
}

export type CiRead = "runs" | "jobs" | "check_runs" | "rules" | "pull";

export interface FakeCi {
  fetch: typeof fetch;
  /** The read-only token the start check uses. */
  tokens: InstallationTokenSource;
  /** The CI status read's token (`access=repair_ci`); it asks for the repository by id. */
  ciTokens: InstallationTokenSource;
  /** The repositories the CI read token was asked for. */
  ciTokenAsks: Array<Parameters<InstallationTokenSource>[0]>;
  state: CiState;
  requests: Array<{ url: string; authorization: string | null }>;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export const checkRunUrl = (id: number) => `${API}/check-runs/${id}`;

/** A workflow run as `GET /actions/runs` lists it. */
export function run(
  over: Partial<{
    id: number;
    path: string;
    workflowId: number;
    event: string;
    status: string;
    conclusion: string | null;
    attempt: number;
    headSha: string;
    pullNumber: number | null;
    baseSha: string;
    headBranch: string;
    headRepositoryId: number;
  }> = {},
): Record<string, unknown> {
  const id = over.id ?? 501;
  const pullNumber = over.pullNumber === undefined ? PR_NUMBER : over.pullNumber;
  const headBranch = over.headBranch ?? "traceroot/repair/att_1";
  const headRepositoryId = over.headRepositoryId ?? REPOSITORY_ID;
  return {
    id,
    name: "TraceRoot repair gate",
    head_branch: headBranch,
    head_repository: {
      id: headRepositoryId,
      full_name: headRepositoryId === REPOSITORY_ID ? `${OWNER}/${REPO}` : `someone/${REPO}`,
    },
    head_sha: over.headSha ?? COMMIT,
    path: over.path ?? ".github/workflows/repair-gate.yml",
    run_attempt: over.attempt ?? 1,
    event: over.event ?? "pull_request",
    status: over.status ?? "completed",
    conclusion: over.conclusion === undefined ? "success" : over.conclusion,
    workflow_id: over.workflowId ?? 7001,
    html_url: `https://github.com/${OWNER}/${REPO}/actions/runs/${id}`,
    pull_requests:
      pullNumber === null
        ? []
        : [
            {
              id: 9000 + pullNumber,
              number: pullNumber,
              url: `${API}/pulls/${pullNumber}`,
              head: { ref: headBranch, sha: COMMIT, repo: { id: headRepositoryId } },
              base: { ref: BRANCH, sha: over.baseSha ?? BASE, repo: { id: REPOSITORY_ID } },
            },
          ],
  };
}

/** A job as `GET /actions/runs/{id}/jobs` lists it. */
export function job(
  over: Partial<{
    id: number;
    runId: number;
    attempt: number;
    name: string;
    status: string;
    conclusion: string | null;
    checkRunId: number;
  }> = {},
): Record<string, unknown> {
  const id = over.id ?? 801;
  const runId = over.runId ?? 501;
  return {
    id,
    run_id: runId,
    run_attempt: over.attempt ?? 1,
    head_sha: COMMIT,
    name: over.name ?? "TraceRoot repair gate",
    status: over.status ?? "completed",
    conclusion: over.conclusion === undefined ? "success" : over.conclusion,
    check_run_url: checkRunUrl(over.checkRunId ?? 9001),
    html_url: `https://github.com/${OWNER}/${REPO}/actions/runs/${runId}/job/${id}`,
  };
}

/** A check run as `GET /commits/{sha}/check-runs` lists it. */
export function checkRun(
  over: Partial<{
    id: number;
    name: string;
    status: string;
    conclusion: string | null;
    headSha: string;
    app: { id: number; slug: string };
  }> = {},
): Record<string, unknown> {
  const id = over.id ?? 9001;
  return {
    id,
    head_sha: over.headSha ?? COMMIT,
    name: over.name ?? "TraceRoot repair gate",
    status: over.status ?? "completed",
    conclusion: over.conclusion === undefined ? "success" : over.conclusion,
    url: checkRunUrl(id),
    html_url: `https://github.com/${OWNER}/${REPO}/runs/${id}`,
    app: over.app ?? ACTIONS_APP,
  };
}

/** A `required_status_checks` rule; `integrationId` undefined leaves the source open. */
export function requiredRule(context: string, integrationId?: number): Record<string, unknown> {
  return {
    type: "required_status_checks",
    ruleset_source_type: "Repository",
    ruleset_source: `${OWNER}/${REPO}`,
    ruleset_id: 11,
    parameters: {
      strict_required_status_checks_policy: false,
      do_not_enforce_on_create: false,
      required_status_checks: [
        integrationId === undefined ? { context } : { context, integration_id: integrationId },
      ],
    },
  };
}

/** One passing, required gate run on the published commit. */
export function passingState(): CiState {
  return {
    pull: { state: "open", merged: false, headSha: COMMIT, baseSha: BASE, baseRef: BRANCH },
    rules: [requiredRule("TraceRoot repair gate", ACTIONS_APP.id)],
    classicProtected: false,
    runs: [run()],
    jobs: { 501: [job()] },
    checkRuns: [checkRun()],
    changed: ["src/router.mjs", "src/notes.mjs"],
    contents: {},
    history: {},
    branchPulls: [{ number: PR_NUMBER, base: BRANCH, state: "open" }],
    denied: new Set(),
    limited: new Map(),
  };
}

export function fakeGithubCi(options: FakeGithubOptions = {}): FakeCi {
  const reads = fakeGithub(options);
  const state = passingState();
  const requests: FakeCi["requests"] = [];
  const ciTokenAsks: FakeCi["ciTokenAsks"] = [];
  const forbidden = () =>
    json(
      {
        message: "Resource not accessible by integration",
        documentation_url: "https://docs.github.com/rest",
        status: "403",
      },
      403,
    );
  /** A limited read's answer, else a denied one's, else nothing. */
  const refused = (kind: CiRead): Response | undefined => {
    const limit = state.limited.get(kind);
    if (limit) return rateLimitAnswer(limit);
    return state.denied.has(kind) ? forbidden() : undefined;
  };

  const handle = (rest: string, url: URL): Response | undefined => {
    const pull = rest.match(/^\/pulls\/(\d+)$/);
    if (pull) {
      const no = refused("pull");
      if (no) return no;
      if (!state.pull || Number(pull[1]) !== PR_NUMBER) return json({ message: "Not Found" }, 404);
      const p = state.pull;
      return json({
        number: PR_NUMBER,
        state: p.state,
        merged: p.merged,
        html_url: `https://github.com/${OWNER}/${REPO}/pull/${PR_NUMBER}`,
        head: { ref: "traceroot/repair/att_1", sha: p.headSha, repo: { id: REPOSITORY_ID } },
        base: { ref: p.baseRef, sha: p.baseSha, repo: { id: REPOSITORY_ID } },
      });
    }
    if (rest === "/pulls") {
      const no = refused("pull");
      if (no) return no;
      const head = url.searchParams.get("head");
      const listed = head === `${OWNER}:traceroot/repair/att_1` ? state.branchPulls : [];
      return json(
        listed
          .filter((p) => url.searchParams.get("state") === "all" || p.state === "open")
          .map((p) => ({
            number: p.number,
            state: p.state,
            html_url: `https://github.com/${OWNER}/${REPO}/pull/${p.number}`,
            head: { ref: "traceroot/repair/att_1", sha: COMMIT, repo: { id: REPOSITORY_ID } },
            base: { ref: p.base, sha: BASE, repo: { id: REPOSITORY_ID } },
          })),
      );
    }
    if (rest.startsWith("/rules/branches/")) {
      return refused("rules") ?? json(state.rules);
    }
    if (rest.startsWith("/branches/")) {
      const name = decodeURIComponent(rest.slice("/branches/".length));
      return json({ name, protected: state.classicProtected, commit: { sha: BASE } });
    }
    if (rest === "/actions/runs") {
      const no = refused("runs");
      if (no) return no;
      const head = url.searchParams.get("head_sha");
      const runs = state.runs.filter((r) => r.head_sha === head);
      return json({ total_count: runs.length, workflow_runs: runs });
    }
    const jobs = rest.match(/^\/actions\/runs\/(\d+)\/jobs$/);
    if (jobs) {
      const no = refused("jobs");
      if (no) return no;
      const all = state.jobs[Number(jobs[1])] ?? [];
      // Without `filter=all` GitHub lists only the newest attempt's jobs.
      const newest = Math.max(0, ...all.map((j) => Number(j.run_attempt)));
      const listed =
        url.searchParams.get("filter") === "all"
          ? all
          : all.filter((j) => Number(j.run_attempt) === newest);
      return json({ total_count: listed.length, jobs: listed });
    }
    const checks = rest.match(/^\/commits\/([0-9a-f]{40})\/check-runs$/);
    if (checks) {
      const no = refused("check_runs");
      if (no) return no;
      const name = url.searchParams.get("check_name");
      const listed = state.checkRuns.filter(
        (c) => c.head_sha === checks[1] && (name === null || c.name === name),
      );
      return json({ total_count: listed.length, check_runs: listed });
    }
    if (rest === `/compare/${BASE}...${COMMIT}`) {
      return json({
        status: "ahead",
        ahead_by: 1,
        behind_by: 0,
        files: state.changed.map((filename) => ({ filename, status: "modified" })),
      });
    }
    if (rest.startsWith("/contents/")) {
      const path = decodeURIComponent(rest.slice("/contents/".length));
      const key = `${path}@${url.searchParams.get("ref")}`;
      if (key in state.contents) {
        const entry = state.contents[key];
        return entry ? json(entry) : json({ message: "Not Found" }, 404);
      }
    }
    if (rest === "/commits") {
      const key = `${url.searchParams.get("path")}@${url.searchParams.get("sha")}`;
      if (key in state.history) return json([{ sha: state.history[key] }]);
    }
    return undefined;
  };

  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const authorization = headers.get("authorization");
    requests.push({ url: url.toString(), authorization });
    if (authorization !== `Bearer ${CI_TOKEN}` && authorization !== `Bearer ${TOKEN}`) {
      return json({ message: "Bad credentials" }, 401);
    }
    if (!url.toString().startsWith(API)) return json({ message: "Not Found" }, 404);
    if ((init?.method ?? "GET").toUpperCase() !== "GET") return forbidden();
    const own = handle(url.pathname.slice(`/repos/${OWNER}/${REPO}`.length), url);
    if (own) return own;
    headers.set("authorization", `Bearer ${TOKEN}`);
    return reads.fetch(input, { ...init, headers });
  }) as unknown as typeof fetch;

  return {
    fetch: fetchImpl,
    tokens: reads.tokens,
    ciTokens: async (repository) => {
      ciTokenAsks.push(repository);
      return { token: CI_TOKEN, installationId: INSTALLATION_ID };
    },
    ciTokenAsks,
    state,
    requests,
  };
}
