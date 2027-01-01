import type { Boxlite } from "@boxlite-ai/boxlite";
import type { Executor, ExecResult, ExecOptions } from "./interface.js";
import { ASKPASS_PATH, ASKPASS_SCRIPT, buildCloneCommand } from "./git-clone-command.js";

type Box = Awaited<ReturnType<Boxlite["create"]>>;
type Execution = Awaited<ReturnType<Box["exec"]>>;

interface LineStream {
  next(): Promise<string | null>;
}

const CLOUD_URL = "https://api.boxlite.ai";
const WORKSPACE_DIR = "/workspace";
/** Output kept per stream in UTF-8 bytes, as in DockerExecutor; the rest is read and dropped. */
const MAX_OUTPUT = 10 * 1024 * 1024;
const ME_TIMEOUT_MS = 30_000;
/** A setup step that runs longer fails init(), which removes the box. */
const SETUP_TIMEOUT_S = 600;
/** A cloud box stops after this many idle seconds. */
const CLOUD_AUTO_STOP_S = 15 * 60;
/** BoxLite deletes a stopped cloud box once it has gone this many seconds without activity. */
const CLOUD_AUTO_DELETE_S = 24 * 60 * 60;
/** How long a failed call waits to learn whether its box still exists; past it the box is kept. */
const BOX_LOOKUP_TIMEOUT_MS = 10_000;

/**
 * BOXLITE_TARGET=cloud runs boxes on BoxLite cloud with BOXLITE_API_KEY, or on
 * the `boxlite serve` server at BOXLITE_REST_URL. Otherwise they run on this host.
 *
 * The SDK loads its native addon on import, and it has no build for musl
 * (node:24-alpine), so it is imported here, only once this provider is used.
 */
export async function openBoxliteRuntime(env: NodeJS.ProcessEnv = process.env): Promise<Boxlite> {
  const { ApiKeyCredential, JsBoxlite } = await import("@boxlite-ai/boxlite");
  if (!isCloud(env)) return openLocalRuntime(JsBoxlite);

  const apiKey = env.BOXLITE_API_KEY?.trim();
  if (!apiKey) throw new Error("BOXLITE_TARGET=cloud needs BOXLITE_API_KEY");
  const url = (env.BOXLITE_REST_URL?.trim() || CLOUD_URL).replace(/\/+$/, "");
  const pathPrefix = await fetchPathPrefix(url, apiKey);
  return JsBoxlite.rest({ url, credential: new ApiKeyCredential(apiKey), pathPrefix });
}

let localRuntimeReady = false;

// withDefaultConfig() aborts the whole process when it cannot build the
// runtime, for example when another process holds the runtime home lock.
// initDefault() reports the same failure as an error, so it builds the
// process-wide runtime once, and withDefaultConfig() then returns that runtime.
function openLocalRuntime(
  JsBoxlite: Pick<
    typeof import("@boxlite-ai/boxlite").JsBoxlite,
    "initDefault" | "withDefaultConfig"
  >,
): Boxlite {
  if (!localRuntimeReady) {
    JsBoxlite.initDefault({});
    localRuntimeReady = true;
  }
  return JsBoxlite.withDefaultConfig();
}

function isCloud(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.BOXLITE_TARGET === "cloud";
}

// BoxLite cloud routes boxes under the key organization, and GET /v1/me names
// that routing prefix. A single-tenant `boxlite serve` has none, or no /v1/me.
async function fetchPathPrefix(url: string, apiKey: string): Promise<string | undefined> {
  const res = await fetch(`${url}/v1/me`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(ME_TIMEOUT_MS),
  });
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`BoxLite ${url}/v1/me returned HTTP ${res.status}`);
  const { path_prefix } = (await res.json()) as { path_prefix?: string | null };
  return path_prefix || undefined;
}

interface RunResult extends ExecResult {
  /** Some output went past MAX_OUTPUT and was dropped. */
  truncated: boolean;
}

export class BoxliteExecutor implements Executor {
  private runtime: Boxlite | null = null;
  private box: Box | null = null;
  /** Bumped by destroy(), so an init() that started earlier knows it was cancelled. */
  private generation = 0;
  /** Where commands run: / until setup creates the workspace. */
  private workingDir: string | null = null;

  async init(): Promise<void> {
    console.log("[BoxliteExecutor] Creating box...");

    const generation = this.generation;
    this.runtime ??= await openBoxliteRuntime();
    this.assertCurrent(generation);
    // Same base image and runtime tools as DaytonaExecutor. On the cloud,
    // autoStop is its autoStopInterval, in seconds. BoxLite keeps a stopped
    // box, billed for its disk and counted against the organization's box
    // limit, until something deletes it, so autoDelete removes it a day after
    // its last command, as smol's ttlSeconds bounds a machine: a box this
    // process never removes, because it crashed or remove() failed, still
    // goes away. The local runtime refuses autoStop and stops the box when
    // this process exits. destroy() removes the box, stopped or not.
    const image = "ubuntu:24.04";
    const box = await this.runtime.create(
      isCloud()
        ? { image, autoStop: CLOUD_AUTO_STOP_S, autoDelete: CLOUD_AUTO_DELETE_S }
        : { image },
    );
    if (generation !== this.generation) {
      // destroy() ran while the box was being created and found nothing to
      // remove, so remove the box that arrived after it.
      await this.removeBox(box.id);
      this.assertCurrent(generation);
    }
    this.box = box;

    await this.setup(
      `mkdir -p ${WORKSPACE_DIR}/repos ${WORKSPACE_DIR}/traces ${WORKSPACE_DIR}/notes`,
    );
    this.workingDir = WORKSPACE_DIR;
    await this.setup(
      "apt-get update -qq && apt-get install -y -qq ca-certificates git jq curl > /dev/null",
    );

    console.log(`[BoxliteExecutor] Box ready: ${box.id}`);
  }

  private assertCurrent(generation: number): void {
    if (generation !== this.generation) {
      throw new Error("Box creation was cancelled: the sandbox was destroyed during init()");
    }
  }

  // A failed step removes the box, so the next tool call runs init() again.
  private async setup(command: string): Promise<void> {
    try {
      const { code, stdout, stderr } = await this.exec(command, { timeout: SETUP_TIMEOUT_S });
      if (code !== 0) throw new Error(`exit code ${code}: ${stderr || stdout}`);
    } catch (err) {
      await this.destroy();
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Box setup failed at "${command}": ${msg}`, { cause: err });
    }
  }

  async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
    const { stdout, stderr, code } = await this.run(command, options ?? {});
    return { stdout, stderr, code };
  }

  // env travels over the guest agent connection, never in argv. A timeout or
  // an abort kills the command and returns code 1, like DockerExecutor.
  private async run(
    command: string,
    options: ExecOptions & { stdin?: string },
  ): Promise<RunResult> {
    if (!this.box) throw new Error("Box not initialized");
    const boxId = this.box.id;

    // The deadline and the abort listener start before dispatch, so a slow
    // dispatch counts against the timeout and an aborted call runs nothing.
    let execution: Execution | null = null;
    let stopped: string | undefined;
    let onStopped = () => {};
    const killed = new Promise<null>((resolve) => (onStopped = () => resolve(null)));
    const stop = (reason: string) => {
      stopped ??= reason;
      void execution?.kill().catch(() => {});
      onStopped();
    };
    const timer =
      options.timeout === undefined
        ? undefined
        : setTimeout(
            () => stop(`Command timed out after ${options.timeout}s`),
            options.timeout * 1000,
          );
    const onAbort = () => stop("Command aborted");
    if (options.signal?.aborted) onAbort();
    options.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      if (stopped) return { stdout: "", stderr: stopped, code: 1, truncated: false };
      const env = options.env ? Object.entries(options.env) : null;
      const dispatched = this.box.exec(
        "sh",
        ["-c", command],
        env,
        null,
        null,
        null,
        this.workingDir,
      );
      const running = await Promise.race([dispatched, killed]);
      execution = running;
      if (!running) {
        // Stopped while dispatching: kill the command once it has started.
        dispatched.then((late) => late.kill()).catch(() => {});
        return { stdout: "", stderr: stopped ?? "Command killed", code: 1, truncated: false };
      }
      if (stopped) void running.kill().catch(() => {});

      // Close stdin on every run, so a command that reads it gets EOF.
      const stdin = await running.stdin();
      if (options.stdin !== undefined) await stdin.writeString(options.stdin);
      await stdin.close();

      const stdout = new Output();
      const stderr = new Output();
      const isStopped = () => stopped !== undefined;
      // The children of a killed command can hold its output open, so stop
      // reading, and stop waiting for it to exit, once it is killed.
      await Promise.race([
        Promise.all([
          drain(() => running.stdout(), stdout, isStopped),
          drain(() => running.stderr(), stderr, isStopped),
        ]),
        killed,
      ]);
      const exited = stopped ? null : await Promise.race([running.wait(), killed]);
      const truncated = stdout.truncated || stderr.truncated;
      if (stopped || !exited) {
        return { stdout: stdout.text, stderr: stopped ?? "Command killed", code: 1, truncated };
      }
      return { stdout: stdout.text, stderr: stderr.text, code: exited.exitCode, truncated };
    } catch (err) {
      if (await this.forgetBoxIfGone(boxId, options.signal)) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(
          `The sandbox no longer exists on BoxLite (a cloud sandbox is deleted a day after its last ` +
            `command), so its files are gone. The next command starts a new, empty sandbox: clone ` +
            `repositories and download traces again. (${reason})`,
          { cause: err },
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  // BoxLite deletes a stopped cloud box on its own (autoDelete), so a session
  // that kept its box that long holds an id the server no longer knows. Drop
  // it, so the next sandbox call runs init() and gets a new box, and return
  // true. Any other failure, or one where BoxLite cannot be asked within
  // BOX_LOOKUP_TIMEOUT_MS or before the call is aborted, keeps the box.
  private async forgetBoxIfGone(id: string, signal?: AbortSignal): Promise<boolean> {
    if (this.box?.id !== id || !this.runtime) return false;
    let info: Awaited<ReturnType<Boxlite["getInfo"]>>;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort = () => {};
    const giveUp = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("box lookup timed out")), BOX_LOOKUP_TIMEOUT_MS);
      onAbort = () => reject(new Error("box lookup aborted"));
      if (signal?.aborted) onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    try {
      info = await Promise.race([this.runtime.getInfo(id), giveUp]);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
    if (info !== null || this.box?.id !== id) return false;
    console.warn(`[BoxliteExecutor] Box ${id} no longer exists; the next call creates a new box`);
    this.box = null;
    this.workingDir = null;
    return true;
  }

  getWorkspacePath(): string {
    return WORKSPACE_DIR;
  }

  // The path reaches the shell as $FILE_PATH and the content as stdin, so
  // neither is parsed as shell. This also works under mounts such as /tmp,
  // where the BoxLite copyIn API refuses to write.
  async writeFile(path: string, content: string): Promise<void> {
    const result = await this.run(WRITE_FILE, { env: { FILE_PATH: path }, stdin: content });
    if (result.code !== 0) throw new Error(`writeFile ${path} failed: ${result.stderr}`);
  }

  async readFile(path: string): Promise<string> {
    const result = await this.run(READ_FILE, { env: { FILE_PATH: path } });
    if (result.code !== 0) throw new Error(`readFile ${path} failed: ${result.stderr}`);
    if (result.truncated)
      throw new Error(`readFile ${path} failed: larger than ${MAX_OUTPUT} bytes`);
    return result.stdout;
  }

  isReady(): boolean {
    return this.box !== null;
  }

  hasNativeGit(): boolean {
    return true;
  }

  async destroy(): Promise<void> {
    this.generation += 1;
    if (!this.box) return;
    const { id } = this.box;
    this.box = null;
    this.workingDir = null;
    await this.removeBox(id);
  }

  // A box that cannot be removed is left running, so name it for the operator.
  private async removeBox(id: string): Promise<void> {
    console.log(`[BoxliteExecutor] Removing box ${id}`);
    try {
      await this.runtime?.remove(id, true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[BoxliteExecutor] Failed to remove box ${id}; remove it by hand: ${msg}`);
    }
  }

  // Shared with DockerExecutor: caller-supplied values reach git only through env.
  async cloneRepo(
    url: string,
    path: string,
    options?: { ref?: string; username?: string; password?: string },
  ): Promise<void> {
    await this.writeFile(ASKPASS_PATH, ASKPASS_SCRIPT);
    await this.exec(`chmod +x ${ASKPASS_PATH}`);

    const { command, env } = buildCloneCommand({ url, dest: path, ...options });
    const result = await this.exec(command, { timeout: 180, env });
    if (result.code !== 0) {
      throw new Error(result.stdout || result.stderr || "git clone failed");
    }
  }
}

const WRITE_FILE = `mkdir -p "$(dirname "$FILE_PATH")" && cat > "$FILE_PATH"`;
const READ_FILE = `cat -- "$FILE_PATH"`;

/** One output stream, kept up to MAX_OUTPUT bytes of UTF-8. */
class Output {
  private readonly chunks: Buffer[] = [];
  private size = 0;
  truncated = false;

  push(chunk: string): void {
    if (this.truncated) return;
    const bytes = Buffer.from(chunk, "utf8");
    const room = MAX_OUTPUT - this.size;
    if (bytes.length <= room) {
      this.chunks.push(bytes);
      this.size += bytes.length;
      return;
    }
    // Cut at the start of the character that crosses the cap, never inside it.
    let end = room;
    while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
    if (end > 0) this.chunks.push(bytes.subarray(0, end));
    this.size += end;
    this.truncated = true;
  }

  get text(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

// Read a stream until it ends or the command is stopped. Output past the cap is
// still read, so the command never blocks on a full pipe. A command that writes
// nothing may have no stream.
async function drain(
  open: () => Promise<LineStream>,
  output: Output,
  isStopped: () => boolean,
): Promise<void> {
  let stream: LineStream;
  try {
    stream = await open();
  } catch {
    return;
  }
  while (!isStopped()) {
    const chunk = await stream.next();
    if (chunk === null) return;
    output.push(chunk);
  }
}
