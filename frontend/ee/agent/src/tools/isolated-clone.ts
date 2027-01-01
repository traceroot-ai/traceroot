import { createHash, randomUUID } from "node:crypto";
import { createGunzip, createGzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import type { Executor } from "../executors/interface.js";
import { TarReader, packTar } from "./clone-tar.js";

const MAX_COMPRESSED = 32 * 1024 * 1024;
const MAX_EXPANDED = 128 * 1024 * 1024;
const CHUNK = 512 * 1024;
// Docker writeFile sends text as one shell argument (Linux caps it at128KiB).
const UPLOAD_CHUNK = 64 * 1024;

function until<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** Parse without host extraction; symlink targets stay inert. */
export async function validateCloneArchive(archive: Buffer, signal?: AbortSignal): Promise<Buffer> {
  if (archive.length > MAX_COMPRESSED) throw new Error("Clone archive exceeds 32 MiB");
  const reader = new TarReader({ maxBytes: MAX_EXPANDED, maxEntries: 100_000 });
  await pipeline(
    [archive],
    createGunzip(),
    async (chunks) => {
      for await (const chunk of chunks) reader.push(Buffer.from(chunk));
    },
    { signal },
  );
  const parsed = reader.end();
  const paths = new Map<string, string>();
  for (const entry of parsed.entries) {
    const path = entry.path.replace(/\/$/, "");
    if (Buffer.byteLength(path, "utf8") > 1024)
      throw new Error("Clone archive path exceeds 1024 bytes");
    const parts = path.split("/");
    if (parts.length > 128) throw new Error("Clone archive path exceeds 128 components");
    if (
      parts[0] !== "repository" ||
      parts.some((p) => !p || p === "." || p === "..") ||
      path.includes("\0")
    ) {
      throw new Error("Unsafe clone archive path");
    }
    if (!["file", "directory", "symlink"].includes(entry.type) || paths.has(path)) {
      throw new Error("Unsafe clone archive entry");
    }
    paths.set(path, entry.type);
  }
  for (const path of paths.keys()) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const parent = paths.get(parts.slice(0, i).join("/"));
      if (parent && parent !== "directory")
        throw new Error("Clone archive traverses a link or file");
    }
  }
  if (paths.get("repository/.git") !== "directory")
    throw new Error("Clone archive has no Git directory");
  // Re-emit only validated entry fields: ignore vendor pax metadata (including
  // sparse-file extensions) which another extractor could interpret differently.
  const chunks: Buffer[] = [];
  let compressedBytes = 0;
  await pipeline(
    [
      packTar(
        parsed.entries.map((e) => ({
          path: e.path,
          type: e.type as "file" | "directory" | "symlink",
          executable: (e.mode & 0o111) !== 0,
          ...(e.data ? { data: e.data } : {}),
          ...(e.linkpath !== undefined ? { linkpath: e.linkpath } : {}),
        })),
      ),
    ],
    createGzip(),
    async (output) => {
      for await (const chunk of output) {
        compressedBytes += chunk.length;
        if (compressedBytes > MAX_COMPRESSED) throw new Error("Clone archive exceeds 32 MiB");
        chunks.push(Buffer.from(chunk));
      }
    },
    { signal },
  );
  return Buffer.concat(chunks);
}

export interface CloneResult {
  cleanupWarning?: string;
}

let cloneQueue: Promise<void> = Promise.resolve();
const closing = new AbortController();
const activeClones = new Set<Promise<CloneResult>>();

/** Stop clone work before shared clients or the process are closed. */
export async function closeCloneWorkers(): Promise<void> {
  closing.abort(new Error("Agent clone workers are shutting down"));
  await until(Promise.allSettled([...activeClones]), AbortSignal.timeout(10_000));
}

export function cloneInWorker(
  session: Executor,
  createWorker: () => Executor,
  url: string,
  destination: string,
  options: { ref?: string; username?: string; password?: string },
  callerSignal?: AbortSignal,
): Promise<CloneResult> {
  const operation = queuedClone(session, createWorker, url, destination, options, callerSignal);
  activeClones.add(operation);
  void operation.finally(() => activeClones.delete(operation)).catch(() => {});
  return operation;
}

/** One memory-heavy transfer per agent process; ordinary tools stay concurrent. */
async function queuedClone(
  session: Executor,
  createWorker: () => Executor,
  url: string,
  destination: string,
  options: { ref?: string; username?: string; password?: string },
  callerSignal?: AbortSignal,
): Promise<CloneResult> {
  const signal = AbortSignal.any([
    closing.signal,
    AbortSignal.timeout(240_000),
    ...(callerSignal ? [callerSignal] : []),
  ]);
  const previous = cloneQueue;
  let release!: () => void;
  cloneQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await until(previous, signal);
  } catch (error) {
    void previous.finally(release);
    throw error;
  }
  try {
    return await isolatedClone(session, createWorker, url, destination, options, signal);
  } finally {
    release();
  }
}

/**
 * Authentication is confined to a fresh worker which is never session-registered.
 * Transfer the Git directory, including shallow state and commit identity,
 * without the worker's home, askpass helper or global configuration. The session
 * checks the files out of it: sending them too would carry the content twice.
 * A session without Git can't do that, so it is sent the files as well.
 */
async function isolatedClone(
  session: Executor,
  createWorker: () => Executor,
  url: string,
  destination: string,
  options: { ref?: string; username?: string; password?: string },
  callerSignal?: AbortSignal,
): Promise<CloneResult> {
  const worker = createWorker();
  if (worker === session) throw new Error("Clone worker must be isolated from the session");
  const signal = AbortSignal.any([
    closing.signal,
    AbortSignal.timeout(240_000),
    ...(callerSignal ? [callerSignal] : []),
  ]);
  const id = randomUUID();
  const root = `${worker.getWorkspacePath() || "/workspace"}/trusted-clone-${id}`;
  const archivePath = `${root}/source.tgz`;
  const partPath = `${root}/part.b64`;
  const staging = `/tmp/traceroot-clone-${id}`;
  const env = { ROOT: root, ARCHIVE: archivePath, PART: partPath };
  const run = async (executor: Executor, command: string, vars: Record<string, string>) => {
    const result = await until(executor.exec(command, { env: vars, timeout: 180, signal }), signal);
    if (result.code !== 0) throw new Error("Isolated clone transfer command failed");
    return result.stdout.trim();
  };
  let failed = false;
  let failure: unknown;
  let cleanupWarning: string | undefined;
  let abandon = false;
  let initializing: Promise<void> | undefined;
  try {
    signal.throwIfAborted();
    initializing = Promise.resolve().then(() => worker.init());
    // Reclaim late initialization after cancellation, including failed setup.
    void initializing
      .finally(async () => {
        if (abandon) await worker.destroy();
      })
      .catch(() => {});
    await until(initializing, signal);
    await run(worker, 'mkdir -p "$ROOT"', env);
    await until(worker.cloneRepo(url, `${root}/repository`, options), signal);
    const bytes = await run(worker, 'du -sk --apparent-size "$ROOT/repository" | cut -f1', env);
    if (!/^\d+$/.test(bytes) || Number(bytes) * 1024 > MAX_EXPANDED)
      throw new Error("Repository exceeds 128 MiB");
    const hasGit =
      (await run(session, "if command -v git >/dev/null; then echo yes; else echo no; fi", {})) !==
      "no";
    await run(
      worker,
      'tar --format=posix --hard-dereference -czf "$ARCHIVE" -C "$ROOT" "$CONTENT"',
      { ...env, CONTENT: hasGit ? "repository/.git" : "repository" },
    );
    const sizeText = await run(worker, 'wc -c < "$ARCHIVE"', env);
    const size = Number(sizeText);
    if (!/^\d+$/.test(sizeText) || size <= 0 || size > MAX_COMPRESSED)
      throw new Error("Clone archive exceeds 32 MiB");
    const pieces: Buffer[] = [];
    for (let i = 0; i < Math.ceil(size / CHUNK); i++) {
      await run(
        worker,
        'dd if="$ARCHIVE" bs=524288 skip="$INDEX" count=1 2>/dev/null | base64 > "$PART"',
        { ...env, INDEX: String(i) },
      );
      const encoded = await until(worker.readFile(partPath), signal);
      if (encoded.length > CHUNK * 2 || !/^[A-Za-z0-9+/=\r\n]*$/.test(encoded))
        throw new Error("Invalid clone transfer encoding");
      const plain = encoded.replace(/[\r\n]/g, "");
      const bytes = Buffer.from(plain, "base64");
      if (bytes.toString("base64") !== plain || bytes.length !== Math.min(CHUNK, size - i * CHUNK))
        throw new Error("Incomplete clone transfer");
      pieces.push(bytes);
    }
    const archive = Buffer.concat(pieces);
    const clean = await until(validateCloneArchive(archive, signal), signal);
    const uploads = Array.from({ length: Math.ceil(clean.length / UPLOAD_CHUNK) }, (_, i) =>
      clean.subarray(i * UPLOAD_CHUNK, (i + 1) * UPLOAD_CHUNK),
    );
    await run(session, 'mkdir -m 700 "$STAGING"', { STAGING: staging });
    for (let i = 0; i < uploads.length; i++) {
      const textPath = `${staging}/part.b64`;
      await until(session.writeFile(textPath, uploads[i].toString("base64")), signal);
      await run(session, 'base64 -d "$PART" >> "$ARCHIVE"', {
        PART: textPath,
        ARCHIVE: `${staging}/source.tgz`,
      });
    }
    await run(
      session,
      'test "$(wc -c < "$ARCHIVE" | tr -d "[:space:]")" = "$SIZE" && test "$(sha256sum "$ARCHIVE" | cut -d " " -f1)" = "$SHA"',
      {
        ARCHIVE: `${staging}/source.tgz`,
        SIZE: String(clean.length),
        SHA: createHash("sha256").update(clean).digest("hex"),
      },
    );
    // The repository's attributes can name a filter, and a filter is a command.
    // Ignoring the session's own Git configuration leaves none for them to run.
    const checkout = hasGit
      ? 'GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git -c core.hooksPath=/dev/null -C "$STAGING/repository" reset -q --hard && '
      : "";
    await run(
      session,
      `test ! -e "$DEST" && test ! -L "$DEST" && tar -xzf "$ARCHIVE" -C "$STAGING" && ${checkout}mv "$STAGING/repository" "$DEST"`,
      { DEST: destination, ARCHIVE: `${staging}/source.tgz`, STAGING: staging },
    );
  } catch (error) {
    failed = true;
    failure = error;
  } finally {
    abandon = true;
    try {
      const cleanup = Promise.allSettled([
        Promise.resolve().then(() => worker.destroy()),
        Promise.resolve().then(() =>
          session.exec('rm -rf -- "$STAGING"', { env: { STAGING: staging }, timeout: 10 }),
        ),
      ]);
      const settled = await until(cleanup, AbortSignal.timeout(10_000));
      if (
        settled.some(
          (r) =>
            r.status === "rejected" ||
            (r.status === "fulfilled" && r.value && "code" in r.value && r.value.code !== 0),
        )
      ) {
        cleanupWarning = "Clone cleanup was not confirmed";
      }
    } catch {
      cleanupWarning = "Clone cleanup was not confirmed";
    }
  }
  if (failed) throw failure;
  return cleanupWarning ? { cleanupWarning } : {};
}
