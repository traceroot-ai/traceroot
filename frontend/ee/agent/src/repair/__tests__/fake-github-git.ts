/**
 * Test helper: fakeGithub's reads, plus the Git Data and Pulls endpoints a
 * publication writes through, with the objects kept in memory the way GitHub
 * keeps them. Blobs and trees are addressed by their content (the same tree
 * written twice is one tree); a commit is new each time it is written, as the
 * App's commit time differs. Refusals use GitHub's real answers: a branch that
 * exists is `422 Reference already exists`, a second open pull request is
 * `422 Validation Failed` naming it, a token without write access gets
 * `403 Resource not accessible by integration`, and a rate limit is answered as
 * GitHub documents both kinds (403 or 429, see rateLimitAnswer).
 *
 * Every request is recorded with its method, token and body.
 */
import { createHash } from "node:crypto";
import { gitBlobOid, type InstallationTokenSource } from "../github-reader.js";
import {
  BASE,
  BRANCH,
  fakeGithub,
  fixtureRepo,
  INSTALLATION_ID,
  OWNER,
  REPO,
  REPOSITORY_ID,
  TOKEN,
  type FakeGithub,
  type FakeGithubOptions,
} from "./fake-github.js";

export const WRITE_TOKEN = "ghs_hostonlypublishtoken0000000000000000";

export type GitStep = "blob" | "tree" | "commit" | "ref" | "pull_request" | "close_pull_request";

/**
 * A rate limit as GitHub answers it, with 403 or 429: the primary limit says
 * `x-ratelimit-remaining: 0`, a secondary limit sends `retry-after`.
 */
export interface RateLimit {
  kind: "primary" | "secondary";
  status: 403 | 429;
}

/** GitHub's answer for a request refused by a rate limit, in GitHub's words. */
export function rateLimitAnswer({ kind, status }: RateLimit): Response {
  const primary = kind === "primary";
  return new Response(
    JSON.stringify({
      message: primary
        ? `API rate limit exceeded for installation ID ${INSTALLATION_ID}.`
        : "You have exceeded a secondary rate limit. Please wait a few minutes before you try again.",
      documentation_url: "https://docs.github.com/rest/overview/rate-limits-for-the-rest-api",
      status: String(status),
    }),
    {
      status,
      headers: {
        "content-type": "application/json",
        ...(primary
          ? {
              "x-ratelimit-limit": "5000",
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": "1798790400",
            }
          : { "retry-after": "60" }),
      },
    },
  );
}

export interface FakeGitOptions extends FakeGithubOptions {
  /** Steps whose first write GitHub performs but whose answer never arrives. */
  loseAnswer?: GitStep[];
  /** Steps whose writes all fail with HTTP 502, performing nothing. */
  failWrites?: GitStep[];
  /** Steps whose writes a rate limit refuses, performing nothing. */
  rateLimited?: Partial<Record<GitStep, RateLimit>>;
  /** Branches that exist before the publication, and the commit each points at. */
  branches?: Record<string, string>;
  /** Pull requests that exist before the publication. */
  pulls?: Array<Partial<PullRecord> & { head: string; headSha: string }>;
  /** The first this many pull request lists answer empty, as a list that lags behind a create. */
  laggingLists?: number;
  /** The publish token lacks write access: every write answers 403. */
  readOnly?: boolean;
  /** GitHub's new tree drops a path it was asked to keep (tests the readback). */
  corruptTree?: boolean;
  /** The installation id the publish token answer names. */
  writeInstallationId?: number;
}

interface TreeEntry {
  mode: string;
  type: string;
  sha: string;
}

export interface PullRecord {
  number: number;
  state: string;
  head: string;
  headSha: string;
  base: string;
  repoId: number;
  title: string;
  body: string;
}

export interface FakeGit extends FakeGithub {
  writeTokens: InstallationTokenSource;
  requests: Array<{
    method: string;
    url: string;
    authorization: string | null;
    body: string | null;
  }>;
  blobs: Map<string, Buffer>;
  trees: Map<string, Map<string, TreeEntry>>;
  commits: Map<string, { tree: string; parents: string[]; message: string }>;
  branches: Map<string, string>;
  pulls: PullRecord[];
  /** The writes that reached GitHub, in order: `blob`, `tree`, `commit`, `ref`, `pull_request`, `close_pull_request`. */
  writes: GitStep[];
  /** Steps whose writes fail with HTTP 502 from now on (a test may change it between runs). */
  failing: Set<GitStep>;
  /** Steps whose writes a rate limit refuses from now on (a test may change it between runs). */
  limited: Map<GitStep, RateLimit>;
}

const API = `https://api.github.com/repos/${OWNER}/${REPO}`;
const DOCS = "https://docs.github.com/rest";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function treeSha(entries: Map<string, TreeEntry>): string {
  const sorted = [...entries.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha1")
    .update(`tree ${JSON.stringify(sorted)}`)
    .digest("hex");
}

export function fakeGithubGit(options: FakeGitOptions = {}): FakeGit {
  const files = options.files ?? fixtureRepo();
  const reads = fakeGithub({ ...options, files });
  const requests: FakeGit["requests"] = [];
  const writes: GitStep[] = [];
  const lose = new Set(options.loseAnswer ?? []);
  const fail = new Set(options.failWrites ?? []);
  const limited = new Map(Object.entries(options.rateLimited ?? {}) as Array<[GitStep, RateLimit]>);

  const blobs = new Map<string, Buffer>();
  const base = new Map<string, TreeEntry>();
  for (const [path, value] of Object.entries(files)) {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value.symlink);
    const sha = gitBlobOid(bytes);
    blobs.set(sha, bytes);
    base.set(path, { mode: Buffer.isBuffer(value) ? "100644" : "120000", type: "blob", sha });
  }
  const trees = new Map<string, Map<string, TreeEntry>>([[treeSha(base), base]]);
  const commits = new Map<string, { tree: string; parents: string[]; message: string }>([
    [BASE, { tree: treeSha(base), parents: [], message: "base" }],
  ]);
  const branches = new Map<string, string>([
    [BRANCH, options.head ?? BASE],
    ...Object.entries(options.branches ?? {}),
  ]);
  const pulls: PullRecord[] = (options.pulls ?? []).map((p, i) => ({
    number: 100 + i,
    state: "open",
    base: BRANCH,
    repoId: REPOSITORY_ID,
    title: "existing",
    body: "",
    ...p,
  }));
  let commitCount = 0;
  let laggingLists = options.laggingLists ?? 0;

  const pullJson = (p: PullRecord) => ({
    number: p.number,
    html_url: `https://github.com/${OWNER}/${REPO}/pull/${p.number}`,
    state: p.state,
    title: p.title,
    body: p.body,
    head: { ref: p.head, sha: p.headSha, label: `${OWNER}:${p.head}`, repo: { id: p.repoId } },
    base: { ref: p.base, sha: branches.get(p.base) ?? BASE, repo: { id: REPOSITORY_ID } },
  });
  const treeJson = (sha: string) => {
    const entries = trees.get(sha)!;
    const dirs = new Set<string>();
    for (const path of entries.keys()) {
      const parts = path.split("/");
      for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join("/"));
    }
    return {
      sha,
      tree: [
        ...[...dirs].map((path) => ({ path, mode: "040000", type: "tree", sha: "0".repeat(40) })),
        ...[...entries.entries()].map(([path, e]) => ({
          path,
          ...e,
          size: blobs.get(e.sha)?.length ?? 0,
        })),
      ],
      truncated: false,
    };
  };

  /** Perform a write; when its answer is to be lost, perform it and then fail the request. */
  const write = (step: GitStep, perform: () => Response): Response => {
    const limit = limited.get(step);
    if (limit) return rateLimitAnswer(limit);
    if (fail.has(step)) return json({ message: "Server Error" }, 502);
    const answer = perform();
    if (answer.status < 300) writes.push(step);
    if (lose.has(step) && answer.status < 300) {
      lose.delete(step);
      throw new TypeError("fetch failed: other side closed");
    }
    return answer;
  };

  const handle = (method: string, rest: string, url: URL, body: Record<string, unknown>) => {
    if (method === "POST" && rest === "/git/blobs") {
      return write("blob", () => {
        const bytes = Buffer.from(String(body.content), "base64");
        const sha = gitBlobOid(bytes);
        blobs.set(sha, bytes);
        return json({ sha, url: `${API}/git/blobs/${sha}` }, 201);
      });
    }
    if (method === "POST" && rest === "/git/trees") {
      return write("tree", () => {
        const from = trees.get(String(body.base_tree));
        if (!from) return json({ message: "Invalid tree info", status: "422" }, 422);
        const next = new Map(from);
        for (const item of body.tree as Array<{ path: string; mode: string; sha: string | null }>) {
          if (item.sha === null) next.delete(item.path);
          else if (!blobs.has(item.sha)) return json({ message: "Invalid tree info" }, 422);
          else next.set(item.path, { mode: item.mode, type: "blob", sha: item.sha });
        }
        if (options.corruptTree) next.delete([...next.keys()][0]);
        const sha = treeSha(next);
        trees.set(sha, next);
        return json({ sha, tree: treeJson(sha).tree, truncated: false }, 201);
      });
    }
    if (method === "POST" && rest === "/git/commits") {
      return write("commit", () => {
        const tree = String(body.tree);
        const parents = body.parents as string[];
        if (!trees.has(tree)) return json({ message: "Tree SHA does not exist" }, 422);
        if (!parents.every((p) => commits.has(p))) {
          return json({ message: "Parent SHA does not exist or is not a commit object" }, 422);
        }
        commitCount += 1;
        const sha = createHash("sha1")
          .update(`commit ${tree} ${parents.join(",")} ${commitCount}`)
          .digest("hex");
        commits.set(sha, { tree, parents, message: String(body.message) });
        return json(
          { sha, tree: { sha: tree }, parents: parents.map((p) => ({ sha: p })), verification: {} },
          201,
        );
      });
    }
    if (method === "POST" && rest === "/git/refs") {
      return write("ref", () => {
        const ref = String(body.ref);
        const sha = String(body.sha);
        const name = ref.replace(/^refs\/heads\//, "");
        if (branches.has(name)) {
          return json(
            {
              message: "Reference already exists",
              documentation_url: `${DOCS}/git/refs#create-a-reference`,
              status: "422",
            },
            422,
          );
        }
        if (!commits.has(sha)) return json({ message: "Object does not exist" }, 422);
        branches.set(name, sha);
        return json(
          { ref, object: { sha, type: "commit", url: `${API}/git/commits/${sha}` } },
          201,
        );
      });
    }
    if (method === "POST" && rest === "/pulls") {
      return write("pull_request", () => {
        const head = String(body.head);
        const baseRef = String(body.base);
        if (pulls.some((p) => p.state === "open" && p.head === head && p.base === baseRef)) {
          return json(
            {
              message: "Validation Failed",
              errors: [
                {
                  resource: "PullRequest",
                  code: "custom",
                  message: `A pull request already exists for ${OWNER}:${head}.`,
                },
              ],
              documentation_url: `${DOCS}/pulls/pulls#create-a-pull-request`,
              status: "422",
            },
            422,
          );
        }
        const headSha = branches.get(head);
        if (!headSha) {
          return json(
            {
              message: "Validation Failed",
              errors: [{ resource: "PullRequest", field: "head", code: "invalid" }],
              status: "422",
            },
            422,
          );
        }
        const pull: PullRecord = {
          number: 1 + pulls.length,
          state: "open",
          head,
          headSha,
          base: baseRef,
          repoId: REPOSITORY_ID,
          title: String(body.title),
          body: String(body.body),
        };
        pulls.push(pull);
        return json(pullJson(pull), 201);
      });
    }
    const update = rest.match(/^\/pulls\/(\d+)$/);
    if (method === "PATCH" && update) {
      return write("close_pull_request", () => {
        const pull = pulls.find((p) => p.number === Number(update[1]));
        if (!pull) return json({ message: "Not Found" }, 404);
        if (typeof body.state === "string") pull.state = body.state;
        if (typeof body.body === "string") pull.body = body.body;
        if (typeof body.title === "string") pull.title = body.title;
        return json(pullJson(pull));
      });
    }
    if (method !== "GET") return undefined;
    const tree = rest.match(/^\/git\/trees\/([0-9a-f]{40})$/);
    if (tree && url.searchParams.get("recursive") === "1") {
      const sha = trees.has(tree[1]) ? tree[1] : commits.get(tree[1])?.tree;
      return sha ? json(treeJson(sha)) : json({ message: "Not Found" }, 404);
    }
    const blob = rest.match(/^\/git\/blobs\/([0-9a-f]{40})$/);
    if (blob) {
      const bytes = blobs.get(blob[1]);
      return bytes ? new Response(new Uint8Array(bytes)) : json({ message: "Not Found" }, 404);
    }
    const commit = rest.match(/^\/git\/commits\/([0-9a-f]{40})$/);
    if (commit) {
      const c = commits.get(commit[1]);
      return c
        ? json({
            sha: commit[1],
            tree: { sha: c.tree },
            parents: c.parents.map((p) => ({ sha: p })),
            message: c.message,
          })
        : json({ message: "Not Found" }, 404);
    }
    if (rest.startsWith("/git/ref/heads/")) {
      const name = decodeURIComponent(rest.slice("/git/ref/heads/".length));
      const sha = branches.get(name);
      return sha
        ? json({ ref: `refs/heads/${name}`, object: { sha, type: "commit" } })
        : json({ message: "Not Found", status: "404" }, 404);
    }
    if (rest === "/pulls") {
      if (laggingLists > 0) {
        laggingLists -= 1;
        return json([]);
      }
      const head = url.searchParams.get("head");
      const state = url.searchParams.get("state") ?? "open";
      return json(
        pulls
          .filter((p) => head === null || `${OWNER}:${p.head}` === head)
          .filter((p) => state === "all" || p.state === state)
          .map(pullJson),
      );
    }
    return undefined;
  };

  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const method = (init?.method ?? "GET").toUpperCase();
    const authorization = headers.get("authorization");
    const body = typeof init?.body === "string" ? init.body : null;
    requests.push({ method, url: url.toString(), authorization, body });
    if (authorization !== `Bearer ${WRITE_TOKEN}` && authorization !== `Bearer ${TOKEN}`) {
      return json({ message: "Bad credentials" }, 401);
    }
    if (!url.toString().startsWith(API)) return json({ message: "Not Found" }, 404);
    const rest = url.pathname.slice(`/repos/${OWNER}/${REPO}`.length);
    if (method !== "GET" && (options.readOnly || authorization !== `Bearer ${WRITE_TOKEN}`)) {
      return json(
        {
          message: "Resource not accessible by integration",
          documentation_url: `${DOCS}/git/refs#create-a-reference`,
          status: "403",
        },
        403,
      );
    }
    const own = handle(
      method,
      rest,
      url,
      body ? (JSON.parse(body) as Record<string, unknown>) : {},
    );
    if (own) return own;
    // Every other read is fakeGithub's, which knows the read token only.
    headers.set("authorization", `Bearer ${TOKEN}`);
    return reads.fetch(input, { ...init, headers });
  }) as unknown as typeof fetch;

  const writeTokens: InstallationTokenSource = async () => ({
    token: WRITE_TOKEN,
    installationId: options.writeInstallationId ?? INSTALLATION_ID,
  });

  return {
    ...reads,
    fetch: fetchImpl,
    writeTokens,
    requests,
    blobs,
    trees,
    commits,
    branches,
    pulls,
    writes,
    failing: fail,
    limited,
  };
}
