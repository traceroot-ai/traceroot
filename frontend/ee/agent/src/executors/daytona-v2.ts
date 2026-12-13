import { randomUUID } from "node:crypto";
import { Daytona } from "@daytona/sdk";
import { NotFoundError, SandboxTerminalStateError } from "@daytona/sdk/v2";
import type { SandboxV2 as Sandbox } from "@daytona/sdk/v2";
import type { Executor, ExecResult, ExecOptions } from "./interface.js";
import { ASKPASS_PATH, ASKPASS_SCRIPT, buildCloneCommand } from "./git-clone-command.js";

/**
 * The v2 client: the same API key and credits as the v0 one.
 *
 * One per process, not one per session. The v2 client keeps an events
 * socket open for waits, and the server caps those per API key, so a client
 * per session would run into that cap long before the sandbox quota.
 */
let client: Daytona | null = null;
function v2() {
  client ??= new Daytona({ apiKey: process.env.DAYTONA_API_KEY });
  return client.v2;
}

/** Close the shared client (shutdown only). Safe to call when none was created. */
export async function closeDaytonaV2Client(): Promise<void> {
  const current = client;
  client = null;
  await current?.close();
}

/**
 * Daytona's published default Linux image. It already has bash, git, jq, curl,
 * python3 and a CA store, so init normally installs nothing.
 */
const IMAGE = "daytona-base";

/**
 * A fixed shape: v2 bills `cpu`/`memory` as a floor and caps the sandbox at
 * `cpuMax`/`memoryMax`, which default to the platform maximum (32 vCPUs).
 * CPU is in cores; 1 core is 2 vCPUs.
 */
const RESOURCES = { cpu: 1, cpuMax: 1, memory: 2, memoryMax: 2, disk: 10, diskMax: 10 };

/**
 * Deleted after 15 minutes without activity (the v0 executor's
 * autoStopInterval), and after 6 hours whatever happens. A running command
 * counts as activity, so a long tool call is not cut off by the idle timer.
 */
const LIFECYCLE = {
  idleExpirySeconds: 15 * 60,
  onIdleTimeout: "delete",
  timeoutSeconds: 6 * 60 * 60,
  onTimeout: "delete",
} as const;

const TOOLS = ["ca-certificates", "git", "jq", "curl"];

/**
 * Whether an error means the sandbox itself no longer exists: the lifecycle
 * policy deleted it after the session sat idle, or it ended. A missing file or
 * process has its own NotFoundError subclass and code, so it does not match.
 */
function sandboxIsGone(error: unknown): boolean {
  return (
    (error instanceof NotFoundError && error.code === "NOT_FOUND") ||
    error instanceof SandboxTerminalStateError
  );
}

export class DaytonaV2Executor implements Executor {
  private sandbox: Sandbox | null = null;
  private starting: Promise<void> | null = null;

  constructor(private readonly options: { sessionId?: string } = {}) {}

  /**
   * Tools run in parallel and each one calls init() when the executor is not
   * ready, so concurrent callers share the one in-flight creation instead of
   * each creating (and leaking) a sandbox.
   */
  init(): Promise<void> {
    this.starting ??= this.start().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async start(): Promise<void> {
    console.log(`[DaytonaV2Executor] Creating sandbox from ${IMAGE}...`);

    const sandbox = await v2().create(IMAGE, {
      labels: {
        "traceroot.session": "true",
        ...(this.options.sessionId ? { "traceroot.session_id": this.options.sessionId } : {}),
      },
      resources: RESOURCES,
      lifecyclePolicy: LIFECYCLE,
    });
    // create() returns rather than throws when the sandbox has not started in time.
    if (sandbox.state !== "started") {
      await v2()
        .delete(sandbox)
        .catch(() => {});
      throw new Error(`Daytona sandbox ${sandbox.id} did not start (state ${sandbox.state})`);
    }
    this.sandbox = sandbox;

    await this.setup("mkdir -p /workspace/repos /workspace/traces /workspace/notes");
    // Installs only if the platform image ever drops one of the tools.
    await this.setup(
      `command -v git jq curl >/dev/null && test -s /etc/ssl/certs/ca-certificates.crt || ` +
        `(apt-get update -qq && apt-get install -y -qq ${TOOLS.join(" ")} > /dev/null)`,
    );

    console.log(`[DaytonaV2Executor] Sandbox ${sandbox.id} ready`);
  }

  // A failed step deletes the sandbox, so the next tool call runs init() again.
  private async setup(command: string): Promise<void> {
    try {
      const { code, stdout, stderr } = await this.exec(command);
      if (code !== 0) throw new Error(`exit ${code}: ${stderr || stdout}`);
    } catch (err) {
      await this.destroy();
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Sandbox setup failed at "${command}": ${msg}`, { cause: err });
    }
  }

  /**
   * Run one call against the sandbox. When the sandbox is gone, forget it, so
   * the next tool call's isReady() check creates a fresh one, and say why: the
   * files the session had written are gone with it.
   */
  private async call<T>(fn: (sandbox: Sandbox) => Promise<T>): Promise<T> {
    const sandbox = this.sandbox;
    if (!sandbox) throw new Error("Sandbox not initialized");
    try {
      return await fn(sandbox);
    } catch (error) {
      if (!sandboxIsGone(error) || this.sandbox !== sandbox) throw error;
      this.sandbox = null;
      console.log(
        `[DaytonaV2Executor] Sandbox ${sandbox.id} is gone; the next call creates a new one`,
      );
      throw new Error(
        "The sandbox expired after being idle and was deleted with its files. " +
          "A new, empty sandbox is created on the next call; download any traces or repos again.",
        { cause: error },
      );
    }
  }

  async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
    return this.call((sandbox) => this.execIn(sandbox, command, options));
  }

  private async execIn(
    sandbox: Sandbox,
    command: string,
    options?: ExecOptions,
  ): Promise<ExecResult> {
    // An aborted call returns at once but leaves the process running, so
    // abort kills it by tag.
    const tag = `exec-${randomUUID()}`;
    const onAbort = () => {
      void sandbox.process.killAll({ tag, timeoutSeconds: 5 }).catch(() => {});
    };
    options?.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const result = await sandbox.exec(command, {
        tag,
        env: options?.env,
        // Server-side: the sandbox kills the process tree when it expires.
        executionTimeoutSeconds: options?.timeout,
        signal: options?.signal,
      });
      if (result.reason === "timed_out") {
        return {
          stdout: result.stdout,
          stderr: `${result.stderr}${result.stderr ? "\n" : ""}Command timed out after ${options?.timeout}s`,
          code: 124,
        };
      }
      if (result.exitCode === undefined) {
        // Killed by a signal (an out-of-memory kill, for example) or lost.
        const why = result.signal
          ? `killed by signal ${result.signal}`
          : `ended (${result.reason})`;
        return {
          stdout: result.stdout,
          stderr: `${result.stderr}${result.stderr ? "\n" : ""}Command ${why}`,
          code: 137,
        };
      }
      return { stdout: result.stdout, stderr: result.stderr, code: result.exitCode };
    } finally {
      options?.signal?.removeEventListener("abort", onAbort);
    }
  }

  getWorkspacePath(): string {
    return "/workspace";
  }

  async writeFile(path: string, content: string): Promise<void> {
    await this.call((sandbox) => sandbox.fs.writeText(path, content));
  }

  async readFile(path: string): Promise<string> {
    return this.call((sandbox) => sandbox.fs.readText(path));
  }

  isReady(): boolean {
    return this.sandbox !== null;
  }

  hasNativeGit(): boolean {
    return true;
  }

  async destroy(): Promise<void> {
    const sandbox = this.sandbox;
    if (!sandbox) return;
    this.sandbox = null;
    console.log(`[DaytonaV2Executor] Deleting sandbox ${sandbox.id}`);
    try {
      await v2().delete(sandbox);
    } catch {
      // The lifecycle policy deletes it anyway once it is idle.
    }
  }

  // Shared with DockerExecutor and SmolExecutor: caller-supplied values reach
  // git only through env, and the token never lands in argv or .git/config.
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
      const output = result.stdout || result.stderr || "";
      const password = options?.password;
      const sanitized = password ? output.replaceAll(password, "[REDACTED]") : output;
      throw new Error(`git clone failed (exit ${result.code}): ${sanitized.trim()}`);
    }
  }
}
