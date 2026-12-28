/**
 * Host-side GitHub writes for publishing an approved repair, through the Git Data
 * and Pulls REST APIs with the installation's publish token (never a sandbox's).
 *
 * Each call says what GitHub answered and nothing more: a refusal GitHub states
 * (403, a 422 it explains) is a `GithubWriteError` with a reason code, a request
 * that failed or got a 5xx is `GithubUnavailable`, whose write may or may not have
 * happened, and a rate limit (403 or 429) is `GithubRateLimited`, whose write did
 * not happen. The publisher decides what to do with each.
 */
import { RepairBlocked } from "./blocked.js";
import { gitBlobOid, type RepoRef } from "./github-reader.js";
import { GITHUB_API, githubHeaders, isRateLimited, readBounded } from "./github-http.js";

/** GitHub refused a write or answered something the publisher cannot use. */
export class GithubWriteError extends RepairBlocked {}

/** The request failed or GitHub answered 5xx: a write's outcome is unknown. */
export class GithubUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GithubUnavailable";
  }
}

/**
 * GitHub refused the request under a rate limit: nothing was written, and the
 * request can be sent again once the limit resets. Never a refusal of the write.
 */
export class GithubRateLimited extends GithubUnavailable {
  constructor(message: string) {
    super(message);
    this.name = "GithubRateLimited";
  }
}

/** One entry of a recursive tree, as GitHub lists it. */
export interface RawTreeEntry {
  path: string;
  mode: string;
  type: string;
  sha: string;
}

export interface PullRequestRef {
  number: number;
  url: string;
  state: string;
  headSha: string;
  headRef: string;
  /** The repository the head branch is in; another one means a fork's pull request. */
  headRepositoryId: number | null;
  baseRef: string;
  /** Its description as it is now; null when it has none. */
  body: string | null;
}

const MAX_JSON_BYTES = 8 * 1024 * 1024;
const MAX_TREE_BYTES = 32 * 1024 * 1024;
const OID = /^[0-9a-f]{40}$/;
/** GitHub's message when a branch or tag of that name exists already. */
const REF_EXISTS = /reference already exists/i;
/** GitHub's message when an open pull request already has this head and base. */
const PULL_EXISTS = /a pull request already exists/i;

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

function within(ms: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** GitHub's own words for a refusal: the message and each error's message, bounded. */
function githubMessage(body: unknown): string {
  if (typeof body !== "object" || body === null) return "";
  const { message, errors } = body as { message?: unknown; errors?: unknown };
  const parts = [typeof message === "string" ? message : ""];
  if (Array.isArray(errors)) {
    for (const error of errors.slice(0, 5)) {
      const text = (error as { message?: unknown } | null)?.message;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.filter(Boolean).join(": ").slice(0, 500);
}

const rateLimited = (what: string, status: number) =>
  new GithubRateLimited(
    `GitHub's rate limit refused ${what} (HTTP ${status}); it is sent again later`,
  );

const malformed = (what: string) =>
  new GithubWriteError("github_answer_malformed", `GitHub's answer for ${what} is not understood`);

/** Writes, and the reads that check them, in one repository with one token. */
export class RepoWriter {
  private readonly api: string;
  private readonly repoPath: string;

  constructor(
    readonly repository: RepoRef,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch,
    apiBaseUrl = GITHUB_API,
    /** Ends every request at once, as the publication's deadline or a stop does. */
    private readonly signal?: AbortSignal,
  ) {
    this.api = apiBaseUrl.replace(/\/+$/, "");
    this.repoPath = `${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`;
  }

  private async send(
    method: "GET" | "POST" | "PATCH",
    path: string,
    what: string,
    body?: unknown,
    maxBytes = MAX_JSON_BYTES,
  ): Promise<{ status: number; json: unknown }> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.api}/repos/${this.repoPath}${path}`, {
        method,
        headers: {
          ...githubHeaders(this.token),
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        // A renamed or transferred repository answers with a redirect. A write is never
        // sent on to wherever it points: the attempt is pinned to this repository.
        redirect: "manual",
        signal: within(60_000, this.signal),
      });
    } catch (error) {
      throw new GithubUnavailable(`GitHub request for ${what} failed: ${(error as Error).message}`);
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => undefined);
      throw new GithubWriteError(
        "repository_moved",
        `GitHub redirected ${what}: the repository was renamed or transferred`,
      );
    }
    if (res.status >= 500) {
      await res.body?.cancel().catch(() => undefined);
      throw new GithubUnavailable(`GitHub answered HTTP ${res.status} for ${what}`);
    }
    // A rate limit's status and headers say enough, and its answer need not be JSON:
    // read as a lost answer, the write would be sent again at once.
    if (isRateLimited(res.status, res.headers, "")) {
      await res.body?.cancel().catch(() => undefined);
      throw rateLimited(what, res.status);
    }
    let json: unknown = null;
    if (res.body) {
      try {
        const bytes = await readBounded(
          res.body,
          maxBytes,
          () => new GithubWriteError("repository_too_large", `${what} is too large to read`),
        );
        json = bytes.length === 0 ? null : JSON.parse(bytes.toString("utf8"));
      } catch (error) {
        if (error instanceof GithubWriteError) throw error;
        throw new GithubUnavailable(`GitHub's answer for ${what} broke off or is not JSON`);
      }
    }
    if (res.status === 401) {
      throw new GithubUnavailable(`GitHub refused the publish token for ${what} (HTTP 401)`);
    }
    if (isRateLimited(res.status, res.headers, githubMessage(json)))
      throw rateLimited(what, res.status);
    if (res.status === 403) {
      throw new GithubWriteError(
        "permissions_not_granted",
        `GitHub refused ${what}: ${githubMessage(json) || "HTTP 403"}`,
      );
    }
    return { status: res.status, json };
  }

  /** Store bytes as a blob; its id must be the bytes' own git object id. */
  async createBlob(bytes: Uint8Array, what: string): Promise<string> {
    const { status, json } = await this.send("POST", "/git/blobs", `the blob of ${what}`, {
      content: Buffer.from(bytes).toString("base64"),
      encoding: "base64",
    });
    if (status !== 201) {
      throw new GithubWriteError(
        "github_write_refused",
        `GitHub refused the blob of ${what}: ${githubMessage(json) || `HTTP ${status}`}`,
      );
    }
    const sha = (json as { sha?: unknown } | null)?.sha;
    if (typeof sha !== "string" || !OID.test(sha)) throw malformed(`the blob of ${what}`);
    if (sha !== gitBlobOid(bytes)) {
      throw new GithubWriteError("blob_mismatch", `GitHub stored other bytes for ${what}`);
    }
    return sha;
  }

  /**
   * A tree: the base tree with `changes` applied. A change with a null `sha`
   * deletes its path.
   */
  async createTree(
    baseTree: string,
    changes: ReadonlyArray<{ path: string; sha: string | null }>,
  ): Promise<string> {
    const { status, json } = await this.send("POST", "/git/trees", "the tree", {
      base_tree: baseTree,
      tree: changes.map((c) => ({ path: c.path, mode: "100644", type: "blob", sha: c.sha })),
    });
    if (status !== 201) {
      throw new GithubWriteError(
        "github_write_refused",
        `GitHub refused the tree: ${githubMessage(json) || `HTTP ${status}`}`,
      );
    }
    const sha = (json as { sha?: unknown } | null)?.sha;
    if (typeof sha !== "string" || !OID.test(sha)) throw malformed("the tree");
    return sha;
  }

  /** Every entry of a tree (or a commit's tree) and the tree's own id; refused when truncated. */
  async tree(treeish: string): Promise<{ sha: string; entries: RawTreeEntry[] }> {
    const { status, json } = await this.send(
      "GET",
      `/git/trees/${treeish}?recursive=1`,
      `the tree ${treeish.slice(0, 7)}`,
      undefined,
      MAX_TREE_BYTES,
    );
    if (status === 404) {
      throw new GithubWriteError("tree_missing", `GitHub has no tree ${treeish.slice(0, 7)}`);
    }
    const body = json as { sha?: unknown; tree?: unknown; truncated?: unknown } | null;
    if (status !== 200 || typeof body?.sha !== "string" || !Array.isArray(body.tree)) {
      throw malformed(`the tree ${treeish.slice(0, 7)}`);
    }
    if (body.truncated !== false) {
      throw new GithubWriteError(
        "repository_too_large",
        "The repository's tree is larger than GitHub lists in one answer",
      );
    }
    const entries = body.tree.map((item: Record<string, unknown> | null) => {
      const { path, mode, type, sha } = item ?? {};
      if (
        typeof path !== "string" ||
        typeof mode !== "string" ||
        typeof type !== "string" ||
        typeof sha !== "string"
      ) {
        throw malformed(`the tree ${treeish.slice(0, 7)}`);
      }
      return { path, mode, type, sha };
    });
    return { sha: body.sha, entries };
  }

  /** A commit on `parents` with `tree`; the author and committer are the App's own. */
  async createCommit(message: string, tree: string, parents: string[]): Promise<string> {
    const { status, json } = await this.send("POST", "/git/commits", "the commit", {
      message,
      tree,
      parents,
    });
    if (status !== 201) {
      throw new GithubWriteError(
        "github_write_refused",
        `GitHub refused the commit: ${githubMessage(json) || `HTTP ${status}`}`,
      );
    }
    const sha = (json as { sha?: unknown } | null)?.sha;
    if (typeof sha !== "string" || !OID.test(sha)) throw malformed("the commit");
    return sha;
  }

  /** A commit's tree and parents, or null when GitHub has no such commit. */
  async commit(sha: string): Promise<{ tree: string; parents: string[] } | null> {
    const { status, json } = await this.send(
      "GET",
      `/git/commits/${sha}`,
      `commit ${sha.slice(0, 7)}`,
    );
    if (status === 404) return null;
    const body = json as { tree?: { sha?: unknown }; parents?: unknown } | null;
    const tree = body?.tree?.sha;
    if (status !== 200 || typeof tree !== "string" || !Array.isArray(body?.parents)) {
      throw malformed(`commit ${sha.slice(0, 7)}`);
    }
    const parents = body.parents.map((p: { sha?: unknown } | null) => p?.sha);
    if (!parents.every((p): p is string => typeof p === "string")) {
      throw malformed(`commit ${sha.slice(0, 7)}`);
    }
    return { tree, parents };
  }

  /** The commit a branch points at, or null when there is no such branch. */
  async branch(name: string): Promise<string | null> {
    const { status, json } = await this.send(
      "GET",
      `/git/ref/heads/${encodePath(name)}`,
      `branch ${name}`,
    );
    if (status === 404) return null;
    const object = (json as { ref?: unknown; object?: { sha?: unknown; type?: unknown } } | null)
      ?.object;
    if (status !== 200 || typeof object?.sha !== "string" || !OID.test(object.sha)) {
      throw malformed(`branch ${name}`);
    }
    // A tag or another object is not a branch on a commit, and never ours.
    return object.type === "commit" ? object.sha : `${object.type}:${object.sha}`;
  }

  /** Create a branch at `sha`; `exists` when a ref of that name is there already. */
  async createBranch(name: string, sha: string): Promise<"created" | "exists"> {
    const { status, json } = await this.send("POST", "/git/refs", `branch ${name}`, {
      ref: `refs/heads/${name}`,
      sha,
    });
    if (status === 201) {
      const object = (json as { object?: { sha?: unknown } } | null)?.object;
      if (object?.sha !== sha) throw malformed(`branch ${name}`);
      return "created";
    }
    if (status === 422 && REF_EXISTS.test(githubMessage(json))) return "exists";
    throw new GithubWriteError(
      "branch_refused",
      `GitHub refused branch ${name}: ${githubMessage(json) || `HTTP ${status}`}`,
    );
  }

  /** Open a pull request; `exists` when an open one has this head and base already. */
  async createPullRequest(params: {
    title: string;
    head: string;
    base: string;
    body: string;
  }): Promise<PullRequestRef | "exists"> {
    const { status, json } = await this.send("POST", "/pulls", "the pull request", {
      ...params,
      maintainer_can_modify: false,
      draft: false,
    });
    if (status === 201) return pullRequestRef(json) ?? throwMalformed("the pull request");
    if (status === 422 && PULL_EXISTS.test(githubMessage(json))) return "exists";
    throw new GithubWriteError(
      "pull_request_refused",
      `GitHub refused the pull request: ${githubMessage(json) || `HTTP ${status}`}`,
    );
  }

  /**
   * Close a pull request and replace its description. Sending it again is safe:
   * a closed pull request stays closed with the same description.
   */
  async closePullRequest(number: number, body: string): Promise<PullRequestRef> {
    const { status, json } = await this.send(
      "PATCH",
      `/pulls/${number}`,
      `pull request #${number}`,
      { state: "closed", body },
    );
    if (status === 200) return pullRequestRef(json) ?? throwMalformed(`pull request #${number}`);
    throw new GithubWriteError(
      "pull_request_close_refused",
      `GitHub refused to close pull request #${number}: ${githubMessage(json) || `HTTP ${status}`}`,
    );
  }

  /** Every pull request, open or closed, whose head is `branch` in this repository's owner. */
  async pullRequestsFor(branch: string): Promise<PullRequestRef[]> {
    const query = new URLSearchParams({
      head: `${this.repository.owner}:${branch}`,
      state: "all",
      per_page: "100",
    });
    const { status, json } = await this.send(
      "GET",
      `/pulls?${query}`,
      `the pull requests of ${branch}`,
    );
    if (status !== 200 || !Array.isArray(json)) throw malformed(`the pull requests of ${branch}`);
    return json.map((item) => pullRequestRef(item) ?? throwMalformed("a pull request"));
  }
}

function throwMalformed(what: string): never {
  throw malformed(what);
}

function pullRequestRef(value: unknown): PullRequestRef | null {
  const pr = value as {
    number?: unknown;
    html_url?: unknown;
    state?: unknown;
    body?: unknown;
    head?: { sha?: unknown; ref?: unknown; repo?: { id?: unknown } | null };
    base?: { ref?: unknown };
  } | null;
  if (
    typeof pr?.number !== "number" ||
    typeof pr.html_url !== "string" ||
    typeof pr.state !== "string" ||
    typeof pr.head?.sha !== "string" ||
    typeof pr.head.ref !== "string" ||
    typeof pr.base?.ref !== "string"
  ) {
    return null;
  }
  return {
    number: pr.number,
    url: pr.html_url,
    state: pr.state,
    headSha: pr.head.sha,
    headRef: pr.head.ref,
    headRepositoryId: typeof pr.head.repo?.id === "number" ? pr.head.repo.id : null,
    baseRef: pr.base.ref,
    body: typeof pr.body === "string" ? pr.body : null,
  };
}
