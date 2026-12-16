/**
 * Host-side acquisition of an attempt's pinned base commit.
 *
 * The sandbox never clones and never holds a GitHub credential. The host
 * downloads the commit's archive with its own installation token, reads the
 * entries in memory (nothing is extracted on the host, so no link is ever
 * followed), checks the archive is the pinned commit of the pinned
 * repository, drops the recipe files, harness, healthy dataset and baseline
 * pair, and hands back a plain tree with no `.git` to upload.
 */
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { RepairBlocked } from "./blocked.js";
import { boundedChunks, GITHUB_API, githubHeaders } from "./github-http.js";
import { manifestDigest, sha256Hex, type ManifestItem } from "./manifest.js";
import {
  parseRecipeConfig,
  RECIPE_CONFIG_PATH,
  RecipeConfigError,
  type RepairRecipeConfig,
} from "./recipe.js";
import {
  TarFormatError,
  TarReader,
  TarTooLargeError,
  type PackEntry,
  type ParsedTar,
} from "./tar.js";

export interface RepositoryRef {
  owner: string;
  name: string;
  /** GitHub's numeric repository id, when the attempt pinned it; survives renames. */
  id?: number;
}

export interface SourceRequest {
  repository: RepositoryRef;
  /** The pinned base commit, 40 hex characters. */
  baseSha: string;
}

export interface SourceDeps {
  fetch: typeof fetch;
  /** A host-side GitHub App installation token for the repository. Never sent to the sandbox. */
  token: (repository: RepositoryRef) => Promise<string>;
  apiBaseUrl?: string;
}

export interface SourceLimits {
  /** The compressed archive. */
  maxArchiveBytes: number;
  /** The uncompressed archive: every file rounded up to 512 bytes, plus 512 bytes or more per entry. */
  maxExpandedBytes: number;
  /** Files, links and folders, the archive's own top folder included. */
  maxEntries: number;
  /** One path, without the archive's top folder. */
  maxPathBytes: number;
}

/**
 * The expanded base is held in memory while it is checked and uploaded, once,
 * plus one upload part (the compressed archive never is). The default caps keep
 * one preparation well inside the agent's memory alongside its chat sessions.
 * Exported so the start check applies the same limits.
 */
export const DEFAULT_SOURCE_LIMITS: SourceLimits = {
  maxArchiveBytes: 64 * 1024 * 1024,
  maxExpandedBytes: 128 * 1024 * 1024,
  maxEntries: 100_000,
  maxPathBytes: 1024,
};

/** How long the repository lookup may take; the archive download is bounded by the attempt instead. */
const LOOKUP_TIMEOUT_MS = 60_000;

export type SourceBlockedReason =
  | "fetch_failed"
  | "wrong_repository"
  | "wrong_base"
  | "unsafe_entry"
  | "too_large"
  | "recipe_invalid"
  | "export_attributes";

/** The base cannot be used; the attempt is blocked with this reason. */
export class SourceBlockedError extends RepairBlocked<SourceBlockedReason> {}

/**
 * Why a `.gitattributes` file makes GitHub's archive differ from the commit,
 * or null. `export-ignore` leaves files out of the archive and `export-subst`
 * rewrites them, while the repository's CI checks out the real tree, so a base
 * using either cannot be reproduced from its archive. A set attribute counts
 * (`export-ignore`, `export-subst=…`, also inside a macro definition); an
 * unset (`-export-ignore`) or unspecified (`!export-ignore`) one does not.
 */
export function exportAttributeProblem(text: string): string | null {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    for (const token of line.split(/\s+/).slice(1)) {
      const attribute = token.split("=")[0];
      if (attribute === "export-ignore" || attribute === "export-subst") {
        return `it sets ${attribute} (${JSON.stringify(line)}), so GitHub's archive differs from the commit`;
      }
    }
  }
  return null;
}

export interface SourceTree {
  repository: RepositoryRef;
  baseSha: string;
  /** What goes into the sandbox, sorted by path; directories, files and links only. */
  entries: PackEntry[];
  /** Digest of the files and links in `entries`, as the in-sandbox manifest computes it. */
  manifest: { sha256: string; count: number };
  /** Paths removed before upload (recipe files, local eval runs, `.git`). */
  stripped: string[];
  recipe: RepairRecipeConfig;
  recipeSha256: string;
  /** A regular file's bytes from the base, including stripped ones; undefined otherwise. */
  file(path: string): Buffer | undefined;
}

const SHA = /^[0-9a-f]{40}$/;
const NAME = /^[A-Za-z0-9_.-]{1,100}$/;

/**
 * Download the pinned base through the GitHub API and build its sandbox tree.
 * `signal` (the attempt's deadline or cancel) ends the download at once.
 */
export async function acquireBaseSource(
  request: SourceRequest,
  deps: SourceDeps,
  limits: SourceLimits = DEFAULT_SOURCE_LIMITS,
  signal?: AbortSignal,
): Promise<SourceTree> {
  const { repository, baseSha } = request;
  if (!SHA.test(baseSha))
    throw new SourceBlockedError("wrong_base", "Base must be a full commit SHA");
  if (!NAME.test(repository.owner) || !NAME.test(repository.name)) {
    throw new SourceBlockedError("wrong_repository", "Repository owner or name is not valid");
  }
  const token = await deps.token(repository);
  let parsed: ParsedTar;
  try {
    parsed = await downloadArchive(request, token, deps, limits, signal);
  } catch (error) {
    throw signal?.aborted ? error : downloadProblem(error);
  }
  return buildSourceTree(parsed, request, limits);
}

/** The pinned commit's archive, read as it downloads, after checking the repository is the pinned one. */
async function downloadArchive(
  { repository, baseSha }: SourceRequest,
  token: string,
  deps: SourceDeps,
  limits: SourceLimits,
  signal?: AbortSignal,
): Promise<ParsedTar> {
  const api = deps.apiBaseUrl ?? GITHUB_API;
  const headers = githubHeaders(token);
  const repoPath = `${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`;

  if (repository.id !== undefined) {
    const timeout = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
    const res = await deps.fetch(`${api}/repos/${repoPath}`, {
      headers,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!res.ok) {
      throw new SourceBlockedError(
        "fetch_failed",
        `Repository lookup failed with HTTP ${res.status}`,
      );
    }
    const body = (await res.json()) as { id?: unknown };
    if (body.id !== repository.id) {
      throw new SourceBlockedError(
        "wrong_repository",
        `Repository ${repository.owner}/${repository.name} is not the pinned repository`,
      );
    }
  }

  const res = await deps.fetch(`${api}/repos/${repoPath}/tarball/${baseSha}`, {
    headers,
    redirect: "follow",
    signal,
  });
  if (!res.ok || !res.body) {
    throw new SourceBlockedError("fetch_failed", `Archive download failed with HTTP ${res.status}`);
  }
  const tar = new TarReader({
    maxEntries: limits.maxEntries,
    maxBytes: limits.maxExpandedBytes,
  });
  await pipeline(
    boundedChunks(
      res.body,
      limits.maxArchiveBytes,
      () =>
        new SourceBlockedError(
          "too_large",
          `Archive is larger than ${limits.maxArchiveBytes} bytes`,
        ),
    ),
    createGunzip(),
    async (chunks: AsyncIterable<Buffer>) => {
      for await (const chunk of chunks) tar.push(chunk);
    },
  );
  return tar.end();
}

/** The blocked reason for a download that failed. */
function downloadProblem(error: unknown): SourceBlockedError {
  if (error instanceof SourceBlockedError) return error;
  const { message } = error as Error;
  if (error instanceof TarTooLargeError) return new SourceBlockedError("too_large", message);
  if (error instanceof TarFormatError) return new SourceBlockedError("unsafe_entry", message);
  // A request or its body failed, or the body isn't gzip.
  return new SourceBlockedError("fetch_failed", `The base could not be downloaded: ${message}`);
}

/** Build the sandbox tree from a GitHub archive's entries. Pure: tests feed it hand-made archives. */
export function buildSourceTree(
  parsed: ParsedTar,
  request: SourceRequest,
  limits: Pick<SourceLimits, "maxPathBytes"> = DEFAULT_SOURCE_LIMITS,
): SourceTree {
  // GitHub writes the commit into the archive's pax global header.
  if (parsed.globalHeaders.comment !== request.baseSha) {
    throw new SourceBlockedError(
      "wrong_base",
      `Archive is commit ${parsed.globalHeaders.comment ?? "(unknown)"}, not the pinned base ${request.baseSha}`,
    );
  }
  const top = parsed.entries[0]?.path.split("/")[0] ?? "";
  const expectedTop = `${request.repository.owner}-${request.repository.name}-`.toLowerCase();
  const topSha = top.slice(expectedTop.length);
  if (!top.toLowerCase().startsWith(expectedTop) || !/^[0-9a-f]{7,40}$/.test(topSha)) {
    throw new SourceBlockedError(
      "wrong_repository",
      `Archive folder ${JSON.stringify(top)} is not ${request.repository.owner}/${request.repository.name}`,
    );
  }
  if (!request.baseSha.startsWith(topSha)) {
    throw new SourceBlockedError("wrong_base", `Archive folder ${top} is not the pinned base`);
  }

  const kept = new Map<string, PackEntry>();
  const files = new Map<string, Buffer>();
  const symlinks = new Set<string>();
  const stripped: string[] = [];

  for (const entry of parsed.entries) {
    const rawPath = entry.path;
    if (rawPath.startsWith("/")) unsafe(`Absolute path ${JSON.stringify(rawPath)}`);
    const segments = rawPath.replace(/\/+$/, "").split("/");
    if (segments[0] !== top)
      unsafe(`Entry ${JSON.stringify(rawPath)} is outside the archive folder`);
    const rel = segments.slice(1);
    if (rel.length === 0) continue; // the archive folder itself
    if (rel.some((s) => s === "" || s === "." || s === "..")) {
      unsafe(`Path ${JSON.stringify(rawPath)} has an empty, "." or ".." segment`);
    }
    const path = rel.join("/");
    if (Buffer.byteLength(path) > limits.maxPathBytes || path.includes("\0")) {
      unsafe(`Path ${JSON.stringify(path)} is too long or contains NUL`);
    }
    if (rel.includes(".git")) {
      stripped.push(path);
      continue;
    }
    if (kept.has(path)) unsafe(`Path ${JSON.stringify(path)} appears twice`);

    switch (entry.type) {
      case "directory":
        kept.set(path, { path, type: "directory" });
        break;
      case "file":
        kept.set(path, {
          path,
          type: "file",
          data: entry.data,
          executable: (entry.mode & 0o111) !== 0,
        });
        files.set(path, entry.data ?? Buffer.alloc(0));
        break;
      case "symlink":
        // Kept as a link with its target unchanged; nothing on the host reads through it.
        if (!entry.linkpath || entry.linkpath.includes("\0")) unsafe(`Link ${path} has no target`);
        kept.set(path, { path, type: "symlink", linkpath: entry.linkpath });
        symlinks.add(path);
        break;
      default:
        unsafe(
          `Entry ${JSON.stringify(path)} is a ${entry.type} (type ${entry.typeflag}), which is not supported`,
        );
    }
  }
  // GitHub builds the archive with `git archive`, which applies .gitattributes.
  for (const [path, data] of files) {
    if (path.split("/").pop() !== ".gitattributes") continue;
    const problem = exportAttributeProblem(data.toString("utf8"));
    if (problem) throw new SourceBlockedError("export_attributes", `${path}: ${problem}`);
  }
  // A path below a link would be written wherever the link points. With a slash
  // at the end, the first path below another sorts right after it, so one pass
  // finds it however many links or folders there are.
  const sorted = [...kept.keys()].map((path) => `${path}/`).sort();
  for (let i = 1; i < sorted.length; i += 1) {
    const above = sorted[i - 1];
    const link = above.slice(0, -1);
    if (symlinks.has(link) && sorted[i].startsWith(above)) {
      unsafe(`Path ${JSON.stringify(sorted[i].slice(0, -1))} goes through the link ${link}`);
    }
  }

  const recipeBytes = files.get(RECIPE_CONFIG_PATH);
  if (!recipeBytes) {
    throw new SourceBlockedError(
      kept.has(RECIPE_CONFIG_PATH) ? "unsafe_entry" : "recipe_invalid",
      `${RECIPE_CONFIG_PATH} is missing or not a regular file`,
    );
  }
  let recipe: RepairRecipeConfig;
  try {
    recipe = parseRecipeConfig(recipeBytes);
  } catch (error) {
    if (error instanceof RecipeConfigError)
      throw new SourceBlockedError("recipe_invalid", error.message);
    throw error;
  }

  // The proof's expected values, its scorer and the reviewed baseline never enter the sandbox.
  const protectedFiles = [
    RECIPE_CONFIG_PATH,
    recipe.harness,
    recipe.healthyDataset,
    recipe.baseline.run,
    recipe.baseline.cases,
  ];
  for (const path of protectedFiles) {
    const entry = kept.get(path);
    if (entry?.type !== "file") {
      throw new SourceBlockedError(
        entry ? "unsafe_entry" : "recipe_invalid",
        `${path} named by the recipe must be a regular file in the base`,
      );
    }
    kept.delete(path);
    stripped.push(path);
  }
  // Local evaluation runs hold full case payloads; they are not source.
  for (const path of [...kept.keys()]) {
    if (path === ".traceroot/eval" || path.startsWith(".traceroot/eval/")) {
      kept.delete(path);
      stripped.push(path);
    }
  }

  const entries = [...kept.values()].sort((a, b) =>
    Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)),
  );
  const items: ManifestItem[] = entries
    .filter((e) => e.type !== "directory")
    .map((e) =>
      e.type === "file"
        ? {
            path: e.path,
            kind: "file",
            executable: e.executable === true,
            digestOrTarget: sha256Hex(e.data!),
          }
        : { path: e.path, kind: "symlink", executable: false, digestOrTarget: e.linkpath! },
    );

  return {
    repository: request.repository,
    baseSha: request.baseSha,
    entries,
    manifest: manifestDigest(items),
    stripped: stripped.sort(),
    recipe,
    recipeSha256: sha256Hex(recipeBytes),
    file: (path) => files.get(path),
  };
}

function unsafe(message: string): never {
  throw new SourceBlockedError("unsafe_entry", message);
}
