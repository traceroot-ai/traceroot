/**
 * Test helpers: the committed fixture repository, and a fake GitHub that serves it
 * at one commit through the REST endpoints the start check reads and the archive
 * endpoint the runtime downloads. Every request is recorded with its token.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { gitBlobOid, GithubReadError, type InstallationTokenSource } from "../github-reader.js";
import { packTar, type PackEntry } from "../tar.js";

export const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), "fixtures/repair-app");
export const ORIGINAL_CASE_FILE = join(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures/repair-app.original-case.json",
);

export const OWNER = "acme";
export const REPO = "support-agent";
export const REPOSITORY_ID = 990001;
export const INSTALLATION_ID = 4242;
export const BRANCH = "main";
export const BASE = "1111111111111111111111111111111111111111";
export const HEAD = "2222222222222222222222222222222222222222";
export const BASELINE_COMMIT = "3333333333333333333333333333333333333333";
export const WORKFLOW_ID = 7001;
export const TOKEN = "ghs_hostonlyinstallationtoken00000000000";

export type FixtureFiles = Record<string, Buffer | { symlink: string }>;

/** The committed fixture repository's files, with overrides (null removes a file). */
export function fixtureRepo(overrides: Record<string, string | Buffer | null> = {}): FixtureFiles {
  const files: FixtureFiles = {};
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else files[relative(FIXTURE_DIR, path).split("\\").join("/")] = readFileSync(path);
    }
  };
  walk(FIXTURE_DIR);
  for (const [path, value] of Object.entries(overrides)) {
    if (value === null) delete files[path];
    else files[path] = Buffer.isBuffer(value) ? value : Buffer.from(value);
  }
  return files;
}

export function fixtureText(path: string): string {
  return readFileSync(join(FIXTURE_DIR, path), "utf8");
}

export interface FakeGithubOptions {
  files?: FixtureFiles;
  repositoryId?: number;
  installationId?: number;
  head?: string;
  /** Commits that are ancestors of the head (the head itself always is). */
  ancestors?: string[];
  /** The commit that last changed each path; defaults to BASELINE_COMMIT. */
  lastCommit?: Record<string, string | null>;
  workflow?: { id?: number; path?: string; state?: string; status?: number };
  /** Paths whose blob bytes are served altered (to test the object-id check). */
  tamperBlobs?: string[];
  tokenStatus?: number;
  /** HTTP status for the repository lookup (404 = not visible to the App). */
  repositoryStatus?: number;
  /** Requests whose path matches answer HTTP 500. */
  failPaths?: RegExp[];
  /** An answer of its own for a request path (after the repository prefix), or undefined. */
  respond?: (rest: string) => Response | undefined;
  /** Answer the recursive tree as truncated, as GitHub does past its listing limit. */
  truncatedTree?: boolean;
}

export interface FakeGithub {
  fetch: typeof fetch;
  tokens: InstallationTokenSource;
  calls: Array<{ url: string; authorization: string | null }>;
  files: FixtureFiles;
}

function dirsOf(files: FixtureFiles): Set<string> {
  const dirs = new Set<string>([""]);
  for (const path of Object.keys(files)) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join("/"));
  }
  return dirs;
}

/** A GitHub archive of `files` at `commit`, as GitHub serves `tarball/{sha}`. */
export function archiveOf(files: FixtureFiles, commit: string): Buffer {
  const top = `${OWNER}-${REPO}-${commit.slice(0, 7)}`;
  const entries: PackEntry[] = [{ path: top, type: "directory" }];
  for (const dir of [...dirsOf(files)].filter(Boolean).sort()) {
    entries.push({ path: `${top}/${dir}`, type: "directory" });
  }
  for (const [path, value] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    entries.push(
      Buffer.isBuffer(value)
        ? { path: `${top}/${path}`, type: "file", data: value, executable: false }
        : { path: `${top}/${path}`, type: "symlink", linkpath: value.symlink },
    );
  }
  return gzipSync(packTar(entries, { comment: commit }));
}

export function fakeGithub(options: FakeGithubOptions = {}): FakeGithub {
  const files = options.files ?? fixtureRepo();
  const head = options.head ?? BASE;
  const ancestors = new Set([head, ...(options.ancestors ?? [])]);
  const dirs = dirsOf(files);
  const blobs = new Map<string, Buffer>();
  const tamper = new Set(options.tamperBlobs ?? []);
  const calls: FakeGithub["calls"] = [];
  const api = `https://api.github.com/repos/${OWNER}/${REPO}`;

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const entryJson = (path: string) => {
    const value = files[path];
    if (value === undefined) return null;
    if (!Buffer.isBuffer(value)) return { type: "symlink", path, target: value.symlink };
    const oid = gitBlobOid(value);
    blobs.set(oid, tamper.has(path) ? Buffer.concat([value, Buffer.from(" ")]) : value);
    return { type: "file", path, name: path.split("/").pop(), sha: oid, size: value.length };
  };
  const listing = (dir: string) => {
    const prefix = dir === "" ? "" : `${dir}/`;
    const names = new Set<string>();
    for (const path of [...Object.keys(files), ...dirs]) {
      if (path === dir || !path.startsWith(prefix) || path === "") continue;
      names.add(path.slice(prefix.length).split("/")[0]);
    }
    return [...names].sort().map((name) => {
      const path = `${prefix}${name}`;
      if (dirs.has(path) && files[path] === undefined) return { name, path, type: "dir" };
      return { ...(entryJson(path) as object), name };
    });
  };

  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    calls.push({ url: url.toString(), authorization: headers.get("authorization") });
    if (headers.get("authorization") !== `Bearer ${TOKEN}`)
      return json({ message: "Bad credentials" }, 401);
    if (!url.toString().startsWith(api)) return json({ message: "Not Found" }, 404);
    const rest = url.pathname.slice(`/repos/${OWNER}/${REPO}`.length);
    const ref = url.searchParams.get("ref");
    if (options.failPaths?.some((p) => p.test(rest))) return json({ message: "Server Error" }, 500);
    const own = options.respond?.(rest);
    if (own) return own;
    if (rest === "") {
      if (options.repositoryStatus) return json({ message: "Not Found" }, options.repositoryStatus);
      return json({ id: options.repositoryId ?? REPOSITORY_ID });
    }
    if (rest === `/git/ref/heads/${BRANCH}`) return json({ object: { sha: head, type: "commit" } });
    const compare = rest.match(/^\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/);
    if (compare) {
      return json({
        status:
          compare[1] === compare[2]
            ? "identical"
            : ancestors.has(compare[1])
              ? "ahead"
              : "diverged",
      });
    }
    if (rest.startsWith("/contents")) {
      if (ref !== BASE && ref !== head) return json({ message: "No commit found" }, 404);
      const path = decodeURIComponent(rest.slice("/contents".length).replace(/^\//, ""));
      if (files[path] !== undefined) return json(entryJson(path));
      if (dirs.has(path)) return json(listing(path));
      return json({ message: "Not Found" }, 404);
    }
    const treeOf = rest.match(/^\/git\/trees\/([0-9a-f]{40})$/);
    if (treeOf && url.searchParams.get("recursive") === "1") {
      if (treeOf[1] !== BASE && treeOf[1] !== head) return json({ message: "Not Found" }, 404);
      const tree: unknown[] = [...dirs]
        .filter(Boolean)
        .map((path) => ({ path, mode: "040000", type: "tree", sha: "0".repeat(40) }));
      for (const [path, value] of Object.entries(files)) {
        if (Buffer.isBuffer(value)) {
          const oid = gitBlobOid(value);
          blobs.set(oid, tamper.has(path) ? Buffer.concat([value, Buffer.from(" ")]) : value);
          tree.push({ path, mode: "100644", type: "blob", sha: oid, size: value.length });
        } else {
          const target = Buffer.from(value.symlink);
          tree.push({ path, mode: "120000", type: "blob", sha: gitBlobOid(target) });
        }
      }
      return json({ sha: treeOf[1], tree, truncated: options.truncatedTree ?? false });
    }
    const blob = rest.match(/^\/git\/blobs\/([0-9a-f]{40})$/);
    if (blob) {
      const bytes = blobs.get(blob[1]);
      return bytes ? new Response(new Uint8Array(bytes)) : json({ message: "Not Found" }, 404);
    }
    if (rest === "/commits") {
      const path = url.searchParams.get("path") ?? "";
      const sha =
        options.lastCommit && path in options.lastCommit
          ? options.lastCommit[path]
          : BASELINE_COMMIT;
      return json(sha ? [{ sha }] : []);
    }
    const workflow = rest.match(/^\/actions\/workflows\/([^/]+)$/);
    if (workflow) {
      const w = options.workflow ?? {};
      if (w.status) return json({ message: "Resource not accessible by integration" }, w.status);
      return json({
        id: w.id ?? WORKFLOW_ID,
        path: w.path ?? `.github/workflows/${decodeURIComponent(workflow[1])}`,
        state: w.state ?? "active",
      });
    }
    const tarball = rest.match(/^\/tarball\/([0-9a-f]{40})$/);
    if (tarball && tarball[1] === BASE) return new Response(new Uint8Array(archiveOf(files, BASE)));
    return json({ message: "Not Found" }, 404);
  }) as unknown as typeof fetch;

  const tokens: InstallationTokenSource = async () => {
    if (options.tokenStatus) {
      throw new GithubReadError("installation_missing", `token HTTP ${options.tokenStatus}`);
    }
    return { token: TOKEN, installationId: options.installationId ?? INSTALLATION_ID };
  };
  return { fetch: fetchImpl, tokens, calls, files };
}
