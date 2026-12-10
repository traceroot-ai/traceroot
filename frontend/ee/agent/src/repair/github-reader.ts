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

export interface RepoRef {
  owner: string;
  name: string;
}

export interface InstallationToken {
  token: string;
  installationId: number;
}

/** Gives the installation token for a repository; the host's own credential, never a sandbox's. */
export type InstallationTokenSource = (repository: RepoRef) => Promise<InstallationToken>;

/** A read that failed; `reason` is the code the start is blocked with. */
export class GithubReadError extends Error {
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message);
    this.name = "GithubReadError";
  }
}

export type RepoEntry =
  | { type: "file"; blobSha: string; size: number }
  | { type: "dir" | "symlink" | "submodule" }
  | { type: "missing" };

const MAX_JSON_BYTES = 8 * 1024 * 1024;
const OID = /^[0-9a-f]{40}$/;

/**
 * The installation token the web app issues for a repository of this workspace,
 * through its internal route (the same one the chat agent's GitHub tools use).
 */
export function webAppInstallationTokens(
  workspaceId: string,
  fetchImpl: typeof fetch = fetch,
): InstallationTokenSource {
  return async (repository) => {
    const url = `${internalUiUrl()}/api/github/token?repo=${encodeURIComponent(
      `${repository.owner}/${repository.name}`,
    )}`;
    let res: Response;
    try {
      res = await fetchImpl(url, {
        headers: { "x-workspace-id": workspaceId, "X-Internal-Secret": agentInternalSecret() },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new GithubReadError(
        "github_unavailable",
        `Could not reach the web app for a GitHub token: ${(error as Error).message}`,
      );
    }
    if (res.status === 404) {
      throw new GithubReadError(
        "installation_missing",
        `No GitHub App installation of this workspace covers ${repository.owner}`,
      );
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

async function readBounded(res: Response, maxBytes: number, what: string): Promise<Buffer> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new GithubReadError("file_too_large", `${what} is larger than ${maxBytes} bytes`);
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new GithubReadError("file_too_large", `${what} is larger than ${maxBytes} bytes`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/** Reads of one repository, as one installation token allows them. */
export class RepoReader {
  private readonly api: string;
  private readonly repoPath: string;

  constructor(
    readonly repository: RepoRef,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch,
    apiBaseUrl = "https://api.github.com",
  ) {
    this.api = apiBaseUrl.replace(/\/+$/, "");
    this.repoPath = `${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`;
  }

  private async get(path: string, accept = "application/vnd.github+json"): Promise<Response> {
    try {
      return await this.fetchImpl(`${this.api}/repos/${this.repoPath}${path}`, {
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: accept,
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "traceroot-repair",
        },
        redirect: "follow",
        signal: AbortSignal.timeout(60_000),
      });
    } catch (error) {
      throw new GithubReadError(
        "github_unavailable",
        `GitHub request failed: ${(error as Error).message}`,
      );
    }
  }

  private async json(path: string, what: string): Promise<unknown | null> {
    const res = await this.get(path);
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new GithubReadError(
        "github_unavailable",
        `GitHub answered HTTP ${res.status} for ${what}`,
      );
    }
    const bytes = await readBounded(res, MAX_JSON_BYTES, what);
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
    return body.flatMap((item: { name?: unknown; path?: unknown; type?: unknown }) =>
      typeof item.name === "string" &&
      typeof item.path === "string" &&
      typeof item.type === "string"
        ? [{ name: item.name, path: item.path, type: item.type }]
        : [],
    );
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
      throw new GithubReadError(
        "workflow_id_unavailable",
        res.status === 403
          ? "The GitHub App cannot read this repository's Actions workflows (it needs Actions: read)"
          : `GitHub answered HTTP ${res.status} for workflow ${file}`,
      );
    }
    const body = JSON.parse(
      (await readBounded(res, MAX_JSON_BYTES, "the workflow")).toString("utf8"),
    ) as {
      id?: unknown;
      path?: unknown;
      state?: unknown;
    };
    if (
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
