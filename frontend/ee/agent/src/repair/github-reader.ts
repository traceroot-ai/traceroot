/**
 * Host-side GitHub reads for checking a repair start at one commit.
 *
 * Everything is read through the REST API with the workspace's GitHub App
 * installation token, which never leaves the host. A file's bytes come from the
 * Git Data API as the committed blob, and are checked against the blob's git
 * object id, so `.gitattributes` filters and line-ending rules can never change
 * what is hashed.
 */
import { createHash } from "node:crypto";
import { agentInternalSecret } from "../internal-secret.js";
import { internalUiUrl } from "../tools/origins.js";
import { RepairBlocked } from "./blocked.js";
import {
  GITHUB_API,
  githubHeaders,
  isRateLimited,
  readBounded as readBody,
} from "./github-http.js";

export interface RepoRef {
  owner: string;
  name: string;
}

export interface InstallationToken {
  token: string;
  installationId: number;
}

/**
 * The repository a token is asked for. With GitHub's numeric `id` (an attempt pins
 * it) the token covers exactly that repository, even if another one takes its name.
 */
export type TokenRepository = RepoRef & { id?: number };

/** Gives the installation token for a repository; the host's own credential, never a sandbox's. */
export type InstallationTokenSource = (
  repository: TokenRepository,
  signal?: AbortSignal,
) => Promise<InstallationToken>;

/** One path of a commit's tree. A file's `size` is its committed bytes; `other` is a link or submodule. */
export interface TreeEntry {
  path: string;
  type: "file" | "dir" | "other";
  blobSha: string;
  size: number;
}

/** A read that failed; `reason` is the code the start is blocked with. */
export class GithubReadError extends RepairBlocked {}

export type RepoEntry =
  | { type: "file"; blobSha: string; size: number }
  | { type: "dir" | "symlink" | "submodule" }
  | { type: "missing" };

const MAX_JSON_BYTES = 8 * 1024 * 1024;
/** GitHub lists at most 100,000 tree entries (about 7 MB) in one answer. */
const MAX_TREE_BYTES = 32 * 1024 * 1024;
const OID = /^[0-9a-f]{40}$/;

/** Ends a request after `ms`, or at once when `signal` (the attempt's deadline or a cancel) fires. */
function within(ms: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/**
 * The access a repair token asks the web app for: `repair` reads code, metadata and
 * the repository's workflows (the start check, reproduction and verification);
 * `repair_publish` also writes code and pull requests and reads checks, for the
 * host-side publisher of an approved result only; `repair_ci` only reads (checks,
 * Actions, code, pull requests and metadata), for a published repair's CI status.
 */
export type RepairTokenAccess = "repair" | "repair_publish" | "repair_ci";

/** What a 403 from the token route means for each access. */
const REFUSED: Record<RepairTokenAccess, { reason: string; message: string }> = {
  repair: {
    reason: "workflow_id_unavailable",
    message:
      "The GitHub App installation has not accepted Actions: read, which the start check needs to read the repository's workflows",
  },
  repair_publish: {
    reason: "permissions_not_granted",
    message:
      "The GitHub App installation has not accepted the permissions a repair publication needs: Contents and Pull requests: write, Checks and Actions: read",
  },
  repair_ci: {
    reason: "permissions_not_granted",
    message:
      "The GitHub App installation has not accepted the permissions a repair's CI status needs: Checks and Actions: read",
  },
};

/**
 * The installation token the web app issues for a repository of this workspace,
 * through its internal route (the same one the chat agent's GitHub tools use),
 * with a repair's access (see RepairTokenAccess).
 */
export function webAppInstallationTokens(
  workspaceId: string,
  fetchImpl: typeof fetch = fetch,
  access: RepairTokenAccess = "repair",
): InstallationTokenSource {
  return async (repository, signal) => {
    const id =
      repository.id !== undefined && Number.isSafeInteger(repository.id) && repository.id > 0
        ? `&repo_id=${repository.id}`
        : "";
    const url = `${internalUiUrl()}/api/github/token?repo=${encodeURIComponent(
      `${repository.owner}/${repository.name}`,
    )}${id}&access=${access}`;
    let res: Response;
    try {
      res = await fetchImpl(url, {
        headers: { "x-workspace-id": workspaceId, "X-Internal-Secret": agentInternalSecret() },
        signal: within(30_000, signal),
      });
    } catch (error) {
      throw new GithubReadError(
        "github_unavailable",
        `Could not reach the web app for a GitHub token: ${(error as Error).message}`,
      );
    }
    if (res.status === 404) {
      const body = (await res.json().catch(() => null)) as { reason?: unknown } | null;
      throw body?.reason === "repository_not_accessible"
        ? new GithubReadError(
            "repository_missing",
            `${repository.owner}/${repository.name} is not visible to the GitHub App`,
          )
        : new GithubReadError(
            "installation_missing",
            `No GitHub App installation of this workspace covers ${repository.owner}`,
          );
    }
    if (res.status === 403) {
      throw new GithubReadError(REFUSED[access].reason, REFUSED[access].message);
    }
    if (!res.ok) {
      throw new GithubReadError(
        "github_unavailable",
        `The web app answered HTTP ${res.status} for a GitHub token`,
      );
    }
    const body = (await res.json().catch(() => null)) as {
      token?: unknown;
      installation_id?: unknown;
    } | null;
    const installationId = parseInstallationId(body?.installation_id);
    if (typeof body?.token !== "string" || installationId === null) {
      throw new GithubReadError(
        "github_unavailable",
        "The web app's GitHub token answer is malformed",
      );
    }
    return { token: body.token, installationId };
  };
}

/**
 * The installation id as the web app sends it: a decimal string (it is a string
 * column there) or a number. Only a positive safe integer is an id.
 */
export function parseInstallationId(value: unknown): number | null {
  const id =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^[1-9][0-9]*$/.test(value)
        ? Number(value)
        : NaN;
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

/** The git object id of a blob: SHA-1 over `blob <size>\0<bytes>`. */
export function gitBlobOid(bytes: Uint8Array): string {
  return createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
}

/** A body, at most `maxBytes`; a body that breaks off or stalls is GitHub being unavailable. */
async function readBounded(
  res: Response,
  maxBytes: number,
  what: string,
  reason = "file_too_large",
): Promise<Buffer> {
  const tooLarge = () => new GithubReadError(reason, `${what} is larger than ${maxBytes} bytes`);
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge();
  if (!res.body) return Buffer.alloc(0);
  try {
    return await readBody(res.body, maxBytes, tooLarge);
  } catch (error) {
    if (error instanceof GithubReadError) throw error;
    throw new GithubReadError(
      "github_unavailable",
      `GitHub's answer for ${what} broke off: ${(error as Error).message}`,
    );
  }
}

/** Reads of one repository, as one installation token allows them. */
export class RepoReader {
  private readonly api: string;
  private readonly repoPath: string;

  constructor(
    readonly repository: RepoRef,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch,
    apiBaseUrl = GITHUB_API,
    /** Ends every read at once, as the attempt's deadline or a cancel does. */
    private readonly signal?: AbortSignal,
  ) {
    this.api = apiBaseUrl.replace(/\/+$/, "");
    this.repoPath = `${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`;
  }

  private async get(path: string, accept = "application/vnd.github+json"): Promise<Response> {
    try {
      return await this.fetchImpl(`${this.api}/repos/${this.repoPath}${path}`, {
        headers: githubHeaders(this.token, accept),
        redirect: "follow",
        signal: within(60_000, this.signal),
      });
    } catch (error) {
      throw new GithubReadError(
        "github_unavailable",
        `GitHub request failed: ${(error as Error).message}`,
      );
    }
  }

  private async json(
    path: string,
    what: string,
    maxBytes = MAX_JSON_BYTES,
    tooLarge?: string,
  ): Promise<unknown | null> {
    const res = await this.get(path);
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new GithubReadError(
        "github_unavailable",
        `GitHub answered HTTP ${res.status} for ${what}`,
      );
    }
    const bytes = await readBounded(res, maxBytes, what, tooLarge);
    try {
      return JSON.parse(bytes.toString("utf8"));
    } catch {
      throw new GithubReadError("github_unavailable", `GitHub's answer for ${what} is not JSON`);
    }
  }

  /** GitHub's numeric id of the repository; it survives renames and transfers. */
  async repositoryId(): Promise<number> {
    const body = (await this.json("", "the repository")) as { id?: unknown } | null;
    if (!body) {
      throw new GithubReadError(
        "repository_missing",
        `${this.repository.owner}/${this.repository.name} is not visible to the GitHub App`,
      );
    }
    if (typeof body.id !== "number") {
      throw new GithubReadError("github_unavailable", "GitHub's repository answer has no id");
    }
    return body.id;
  }

  /** The commit a branch points at now. */
  async branchHead(branch: string): Promise<string> {
    const body = (await this.json(`/git/ref/heads/${encodePath(branch)}`, `branch ${branch}`)) as {
      object?: { sha?: unknown; type?: unknown };
    } | null;
    const sha = body?.object?.sha;
    if (!body || body.object?.type !== "commit" || typeof sha !== "string" || !OID.test(sha)) {
      throw new GithubReadError("base_ref_missing", `Branch ${branch} was not found`);
    }
    return sha;
  }

  /** Whether `base` is `head` or one of its ancestors. */
  async isAncestor(base: string, head: string): Promise<boolean> {
    if (base === head) return true;
    const body = (await this.json(`/compare/${base}...${head}`, "the base comparison")) as {
      status?: unknown;
    } | null;
    return body?.status === "ahead" || body?.status === "identical";
  }

  /** What a path is at a commit, without its content. */
  async entry(path: string, commit: string): Promise<RepoEntry> {
    const body = await this.json(
      `/contents/${encodePath(path)}?ref=${commit}`,
      `${path} at ${commit.slice(0, 7)}`,
    );
    if (body === null) return { type: "missing" };
    if (Array.isArray(body)) return { type: "dir" };
    const item = body as { type?: unknown; sha?: unknown; size?: unknown };
    if (item.type === "file" && typeof item.sha === "string" && OID.test(item.sha)) {
      return {
        type: "file",
        blobSha: item.sha,
        size: typeof item.size === "number" ? item.size : 0,
      };
    }
    if (item.type === "symlink" || item.type === "submodule") return { type: item.type };
    throw new GithubReadError(
      "github_unavailable",
      `GitHub's answer for ${path} is not understood`,
    );
  }

  /** The entries of a folder at a commit; empty when the folder does not exist. */
  async listDir(
    path: string,
    commit: string,
  ): Promise<Array<{ name: string; path: string; type: string }>> {
    const suffix = path === "" ? "" : `/${encodePath(path)}`;
    const body = await this.json(
      `/contents${suffix}?ref=${commit}`,
      `${path || "the root"} folder`,
    );
    if (body === null) return [];
    if (!Array.isArray(body)) {
      throw new GithubReadError("github_unavailable", `${path} is not a folder`);
    }
    return body.map((item: { name?: unknown; path?: unknown; type?: unknown } | null) => {
      if (
        typeof item?.name !== "string" ||
        typeof item.path !== "string" ||
        typeof item.type !== "string"
      ) {
        throw new GithubReadError(
          "github_unavailable",
          `GitHub's answer for ${path || "the root"} folder is not understood`,
        );
      }
      return { name: item.name, path: item.path, type: item.type };
    });
  }

  /** A blob's committed bytes, checked against its git object id. */
  async blob(blobSha: string, maxBytes: number, what: string): Promise<Buffer> {
    const res = await this.get(`/git/blobs/${blobSha}`, "application/vnd.github.raw+json");
    if (!res.ok) {
      throw new GithubReadError(
        "github_unavailable",
        `GitHub answered HTTP ${res.status} for ${what}`,
      );
    }
    const bytes = await readBounded(res, maxBytes, what);
    if (gitBlobOid(bytes) !== blobSha) {
      throw new GithubReadError("blob_mismatch", `${what} does not match its committed blob`);
    }
    return bytes;
  }

  /** A regular file's committed bytes at a commit, or a code saying why there are none. */
  async file(
    path: string,
    commit: string,
    maxBytes: number,
  ): Promise<{ bytes: Buffer; blobSha: string } | { missing: "missing" | "not_a_file" }> {
    const entry = await this.entry(path, commit);
    if (entry.type === "missing") return { missing: "missing" };
    if (entry.type !== "file") return { missing: "not_a_file" };
    if (entry.size > maxBytes) {
      throw new GithubReadError("file_too_large", `${path} is larger than ${maxBytes} bytes`);
    }
    return { bytes: await this.blob(entry.blobSha, maxBytes, path), blobSha: entry.blobSha };
  }

  /**
   * Every path in the commit's tree, read once: GitHub's recursive tree of the
   * commit, which shows what the commit holds whatever `.gitattributes` says.
   */
  async tree(commit: string): Promise<TreeEntry[]> {
    const body = (await this.json(
      `/git/trees/${commit}?recursive=1`,
      `the tree at ${commit.slice(0, 7)}`,
      MAX_TREE_BYTES,
      "repository_too_large",
    )) as { tree?: unknown; truncated?: unknown } | null;
    const notUnderstood = () =>
      new GithubReadError("github_unavailable", "GitHub's tree answer is not understood");
    if (!body || !Array.isArray(body.tree)) throw notUnderstood();
    if (body.truncated !== false) {
      throw new GithubReadError(
        "repository_too_large",
        "The repository's tree is larger than GitHub lists in one answer",
      );
    }
    return body.tree.map(
      (
        item: {
          path?: unknown;
          type?: unknown;
          mode?: unknown;
          sha?: unknown;
          size?: unknown;
        } | null,
      ) => {
        if (typeof item?.path !== "string") throw notUnderstood();
        const { path, type, mode, sha, size } = item;
        if (type === "tree") return { path, type: "dir" as const, blobSha: "", size: 0 };
        if (type !== "blob" || mode === "120000") {
          return { path, type: "other" as const, blobSha: "", size: 0 };
        }
        if (typeof sha !== "string" || !OID.test(sha) || typeof size !== "number") {
          throw notUnderstood();
        }
        return { path, type: "file" as const, blobSha: sha, size };
      },
    );
  }

  /** The newest commit at or before `commit` that changed `path`, or null. */
  async lastCommit(path: string, commit: string): Promise<string | null> {
    const query = new URLSearchParams({ sha: commit, path, per_page: "1" });
    const body = (await this.json(`/commits?${query}`, `the history of ${path}`)) as Array<{
      sha?: unknown;
    }> | null;
    const sha = Array.isArray(body) ? body[0]?.sha : undefined;
    return typeof sha === "string" && OID.test(sha) ? sha : null;
  }

  /**
   * A workflow file's numeric id and state. Needs the App's Actions read
   * permission; without it the start is blocked rather than pinned to a guess.
   */
  async workflow(path: string): Promise<{ id: number; path: string; state: string }> {
    const file = path.split("/").pop() ?? path;
    const res = await this.get(`/actions/workflows/${encodeURIComponent(file)}`);
    if (!res.ok) {
      // GitHub answers a rate limit with 403 as well as 429: retry later, never a refusal.
      const message =
        res.status === 403 || res.status === 429
          ? await res
              .json()
              .then((body: { message?: unknown } | null) =>
                typeof body?.message === "string" ? body.message : "",
              )
              .catch(() => "")
          : "";
      if (isRateLimited(res.status, res.headers, message)) {
        throw new GithubReadError(
          "github_unavailable",
          `GitHub's rate limit stopped the read of workflow ${file}`,
        );
      }
      throw new GithubReadError(
        "workflow_id_unavailable",
        res.status === 403
          ? "The GitHub App cannot read this repository's Actions workflows (it needs Actions: read)"
          : `GitHub answered HTTP ${res.status} for workflow ${file}`,
      );
    }
    let body: { id?: unknown; path?: unknown; state?: unknown } | null;
    try {
      body = JSON.parse((await readBounded(res, MAX_JSON_BYTES, "the workflow")).toString("utf8"));
    } catch (error) {
      if (error instanceof GithubReadError) throw error;
      throw new GithubReadError(
        "workflow_id_unavailable",
        `GitHub's answer for workflow ${file} is not JSON`,
      );
    }
    if (
      typeof body !== "object" ||
      body === null ||
      typeof body.id !== "number" ||
      typeof body.path !== "string" ||
      typeof body.state !== "string"
    ) {
      throw new GithubReadError(
        "workflow_id_unavailable",
        `GitHub's answer for workflow ${file} is malformed`,
      );
    }
    return { id: body.id, path: body.path, state: body.state };
  }
}
