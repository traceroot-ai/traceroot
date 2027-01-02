import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { Daytona } from "@daytona/sdk";
import {
  DaytonaError,
  NotFoundError,
  SandboxNotRunningError,
  SandboxTerminalStateError,
} from "@daytona/sdk/v2";
import type { SandboxV2 as Sandbox, ProcessResult } from "@daytona/sdk/v2";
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
  if (client) return client.v2;
  const candidate = new Daytona({
    apiKey: process.env.DAYTONA_API_KEY?.trim() || undefined,
    // Off even if DAYTONA_OTEL_ENABLED is set: the client's HTTP spans would
    // land in the agent's own trace, which exportAgentSpan does not filter.
    otelEnabled: false,
  });
  // Namespace construction validates credentials. Do not cache a root whose
  // explicit configuration failed, or a corrected environment cannot retry.
  const api = candidate.v2;
  client = candidate;
  return api;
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
 * The v0 executor's target. Without a region, v2 uses the project's default,
 * then the organization's, then "earth", which can run outside the US.
 */
const REGION = "us";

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

const TOOLS = ["ca-certificates", "bash", "python3", "git", "jq", "curl"];
const CLEANUP_SECONDS = 5;
/** Submission ignores the caller's abort, so this bounds how long a stop can wait for it. */
const SUBMIT_SECONDS = 10;
type CommandResult = Pick<ProcessResult, "reason" | "exitCode" | "signal" | "stdout" | "stderr"> &
  Pick<ExecResult, "truncatedHead">;

async function within<T>(work: Promise<T>, seconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`No response within ${seconds}s`)),
          seconds * 1000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether an error means the sandbox itself no longer exists: the lifecycle
 * policy deleted it after the session sat idle, or it ended. These sandboxes
 * never restart, so one that is not running counts too. A missing file or
 * process has its own NotFoundError subclass and code, so it does not match.
 */
function sandboxIsGone(error: unknown): boolean {
  return (
    (error instanceof NotFoundError && error.code === "NOT_FOUND") ||
    error instanceof SandboxNotRunningError ||
    error instanceof SandboxTerminalStateError
  );
}

/**
 * Whether the server itself refused a start request, so no process exists and
 * the files are safe to keep. An error the SDK raised (a response it could not
 * decode, for example) proves nothing. Only for a request that does nothing but
 * start: sandbox.exec() also waits, and its errors do not say which part failed.
 */
function startWasRefused(error: unknown): boolean {
  return (
    error instanceof DaytonaError &&
    error.source !== "SDK" &&
    [400, 401, 413, 422, 429].includes(error.statusCode ?? 0)
  );
}

export class DaytonaV2Executor implements Executor {
  private sandbox: Sandbox | null = null;
  private starting: Promise<void> | null = null;
  private ready = false;
  private destroyed = false;
  private destroying: Promise<void> | null = null;
  private api: ReturnType<typeof v2> | null = null;
  private readonly lifetime = new AbortController();
  private readonly deletions = new WeakMap<Sandbox, Promise<void>>();
  private readonly pendingDeletions = new Set<Promise<void>>();

  constructor(private readonly options: { sessionId?: string } = {}) {}

  /**
   * Tools run in parallel and each one calls init() when the executor is not
   * ready, so concurrent callers share the one in-flight creation instead of
   * each creating (and leaking) a sandbox.
   */
  init(): Promise<void> {
    if (this.destroyed) return Promise.reject(new Error("Sandbox executor was destroyed"));
    if (this.ready) return Promise.resolve();
    this.starting ??= this.start().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async start(): Promise<void> {
    console.log(`[DaytonaV2Executor] Creating sandbox from ${IMAGE}...`);

    this.api = v2();
    const sandbox = await this.api.create(IMAGE, {
      labels: {
        "traceroot.session": "true",
        ...(this.options.sessionId ? { "traceroot.session_id": this.options.sessionId } : {}),
      },
      region: REGION,
      resources: RESOURCES,
      lifecyclePolicy: LIFECYCLE,
      waitSeconds: 60,
      createTimeoutSeconds: 60,
    });
    try {
      this.assertAlive();
      // create() returns rather than throws when the sandbox has not started in time.
      if (sandbox.state !== "started") {
        throw new Error(`Daytona sandbox ${sandbox.id} did not start (state ${sandbox.state})`);
      }
      // Teardown can now find the handle, but tools must still join starting.
      this.sandbox = sandbox;
      await this.setup(sandbox, "mkdir -p /workspace/repos /workspace/traces /workspace/notes", 30);
      this.assertAlive();
      await this.setup(
        sandbox,
        `check_tools() { for tool in bash python3 git jq curl; do ` +
          `command -v "$tool" >/dev/null 2>&1 || return 1; done; ` +
          `test -s /etc/ssl/certs/ca-certificates.crt; }; ` +
          `check_tools || { apt-get update -qq && ` +
          `apt-get install -y -qq ${TOOLS.join(" ")} > /dev/null && check_tools; }`,
        300,
      );
      this.assertAlive();
      this.ready = true;
      console.log(`[DaytonaV2Executor] Sandbox ${sandbox.id} ready`);
    } finally {
      if (!this.ready) {
        if (this.sandbox === sandbox) this.sandbox = null;
        await this.deleteSandbox(sandbox);
      }
    }
  }

  private assertAlive(): void {
    if (this.destroyed) throw new Error("Sandbox executor was destroyed");
  }

  // A failed step deletes the sandbox, so the next tool call runs init() again.
  private async setup(sandbox: Sandbox, command: string, timeout: number): Promise<void> {
    try {
      const { code, stdout, stderr } = await this.execIn(sandbox, command, { timeout }, true);
      if (code !== 0) throw new Error(`exit ${code}: ${stderr || stdout}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Sandbox setup failed at "${command}": ${msg}`, { cause: err });
    }
  }

  /**
   * Whether a 401 means the sandbox is gone. Daytona's proxy answers 404 at
   * first, then 401 once the sandbox has been deleted for about an hour. A
   * rejected API key gets the same 401, so ask the API which one it is.
   */
  private async isForgotten(sandbox: Sandbox, error: unknown): Promise<boolean> {
    if (!(error instanceof DaytonaError) || error.statusCode !== 401) return false;
    try {
      const { state } = await within(this.api!.get(sandbox.id), CLEANUP_SECONDS);
      return state !== "started";
    } catch (lookupError) {
      return lookupError instanceof NotFoundError && lookupError.code === "NOT_FOUND";
    }
  }

  /**
   * Run one call against the sandbox. When the sandbox is gone, forget it, so
   * the next tool call's isReady() check creates a fresh one, and say why: the
   * files the session had written are gone with it.
   */
  private async call<T>(fn: (sandbox: Sandbox) => Promise<T>): Promise<T> {
    if (this.starting) await this.starting;
    this.assertAlive();
    const sandbox = this.sandbox;
    if (!this.ready || !sandbox) throw new Error("Sandbox not initialized");
    try {
      return await fn(sandbox);
    } catch (error) {
      const gone = sandboxIsGone(error) || (await this.isForgotten(sandbox, error));
      if (!gone || this.destroyed) throw error;
      // Calls that ran side by side all report the expiry, but only the first
      // retires the sandbox: a later one may already find its replacement.
      if (this.sandbox === sandbox) {
        // A stopped sandbox still exists. Retire it through the bounded,
        // deduplicated deletion path before allowing a replacement to be used.
        // A confirmed NOT_FOUND needs no deletion request.
        if (error instanceof NotFoundError && error.code === "NOT_FOUND") {
          this.sandbox = null;
          this.ready = false;
        } else {
          await this.discardSandbox(sandbox);
        }
        console.log(
          `[DaytonaV2Executor] Sandbox ${sandbox.id} is gone; the next call creates a new one`,
        );
      }
      throw new Error(
        "The sandbox expired after being idle, stopped, or was deleted. Its files are no longer available to this session. " +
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
    bootstrap = false,
  ): Promise<ExecResult> {
    const timeout = options?.timeout;
    if (timeout !== undefined && (!Number.isFinite(timeout) || timeout < 0)) {
      throw new Error("timeout must be a non-negative finite number of seconds");
    }
    const signal = options?.signal
      ? AbortSignal.any([options.signal, this.lifetime.signal])
      : this.lifetime.signal;
    signal.throwIfAborted();
    // The SDK convenience exec drops log-retention metadata. Every user
    // command needs the handle/logs path, even without a caller signal.
    // Bootstrap output is internal; failed setup deletes its sandbox.
    const result: CommandResult = bootstrap
      ? await sandbox.exec(command, {
          env: options?.env,
          // Bootstrap must work before /workspace or bash exists.
          shell: "sh",
          executionTimeoutSeconds: timeout,
          timeoutSeconds: timeout !== undefined && timeout > 0 ? timeout + 5 : undefined,
          signal,
        })
      : await this.runCommand(sandbox, command, signal, timeout, options?.env);
    if (result.reason === "timed_out") {
      return {
        ...(result.truncatedHead ? { truncatedHead: true } : {}),
        stdout: result.stdout,
        stderr: `${result.stderr}${result.stderr ? "\n" : ""}Command timed out after ${timeout}s`,
        code: 124,
      };
    }
    if (result.exitCode === undefined) {
      // Killed by a signal (an out-of-memory kill, for example) or lost.
      const why = result.signal ? `killed by signal ${result.signal}` : `ended (${result.reason})`;
      return {
        ...(result.truncatedHead ? { truncatedHead: true } : {}),
        stdout: result.stdout,
        stderr: `${result.stderr}${result.stderr ? "\n" : ""}Command ${why}`,
        code: 137,
      };
    }
    return {
      ...(result.truncatedHead ? { truncatedHead: true } : {}),
      stdout: result.stdout,
      stderr: result.stderr,
      code: result.exitCode,
    };
  }

  private async runCommand(
    sandbox: Sandbox,
    command: string,
    signal: AbortSignal,
    timeout: number | undefined,
    env?: Record<string, string>,
  ): Promise<CommandResult> {
    const tag = `exec-${randomUUID()}`;
    let submitted = false;
    let terminated = false;
    let stopping: Promise<readonly string[]> | undefined;
    const stop = () =>
      (stopping ??= within(
        sandbox.process.killAll({ tag, timeoutSeconds: CLEANUP_SECONDS }),
        CLEANUP_SECONDS,
      ));
    try {
      // Do not abort submission: a cancelled HTTP request may still start a
      // process after an early tag kill found nothing. Wait for its handle,
      // within SUBMIT_SECONDS, then inspect cancellation.
      const process = await within(
        sandbox.process.start(command, {
          tag,
          env,
          shell: "bash",
          cwd: this.getWorkspacePath(),
          executionTimeoutSeconds: timeout,
        }),
        SUBMIT_SECONDS,
      );
      submitted = true;
      signal.throwIfAborted();
      const result = await process.wait({
        signal,
        timeoutSeconds: timeout !== undefined && timeout > 0 ? timeout + 5 : undefined,
      });
      // rawReason is the server's own verdict: its deadline already killed the
      // process. Without it only our wait ran out and the process may be alive.
      const waitExpired = result.reason === "timed_out" && result.rawReason === undefined;
      // The SDK also decodes missing or unfamiliar reasons as "unknown".
      // Those responses do not establish that a process stopped.
      terminated = result.reason !== "unknown" && !waitExpired;
      if (waitExpired) {
        await stop();
        terminated = true;
      }
      let stdout = "";
      let stderr = "";
      let truncatedHead = false;
      let cursor: string | undefined;
      for (;;) {
        const page = await process.logs({ cursor, signal });
        truncatedHead ||= page.truncatedHead;
        for (const frame of page.items) {
          if (frame.channel === "stderr") stderr += frame.data;
          else if (frame.channel === "stdout" || frame.channel === "pty") stdout += frame.data;
        }
        if (page.eof) {
          if (truncatedHead) {
            stderr += `${stderr ? "\n" : ""}[The sandbox dropped the start of this output; only the end is shown.]`;
          }
          return { ...result, stdout, stderr, truncatedHead };
        }
        if (!page.nextCursor || page.nextCursor === cursor || page.items.length === 0) {
          throw new Error("Sandbox command output was incomplete");
        }
        cursor = page.nextCursor;
      }
    } catch (error) {
      if (!submitted) {
        if (sandboxIsGone(error) || startWasRefused(error)) throw error;
        // A failed response decode can hide an accepted process too. Without
        // a handle, quarantine regardless of the SDK's error source marker.
        await this.discardSandbox(sandbox);
        throw new Error(
          "Command submission was not confirmed; the sandbox was discarded. Download traces or repos again on the next call.",
          { cause: error },
        );
      }
      // Losing logs does not make a server-confirmed terminal process run again.
      if (terminated) throw error;
      try {
        await stop();
      } catch (cleanupError) {
        // Do not let another tool mutate the same files while cancellation is
        // unconfirmed. Discard the sandbox and tell the caller to rehydrate.
        await this.discardSandbox(sandbox);
        throw new Error(
          "Command cleanup was not confirmed; the sandbox was discarded. Download traces or repos again on the next call.",
          { cause: cleanupError },
        );
      }
      throw error;
    }
  }

  getWorkspacePath(): string {
    return "/workspace";
  }

  async writeFile(path: string, content: string): Promise<void> {
    await this.call((sandbox) =>
      sandbox.fs.writeText(posix.resolve(this.getWorkspacePath(), path), content),
    );
  }

  async readFile(path: string): Promise<string> {
    return this.call((sandbox) =>
      sandbox.fs.readText(posix.resolve(this.getWorkspacePath(), path)),
    );
  }

  isReady(): boolean {
    return this.ready && !this.destroyed;
  }

  hasNativeGit(): boolean {
    return true;
  }

  destroy(): Promise<void> {
    if (this.destroying) return this.destroying;
    this.destroyed = true;
    this.ready = false;
    this.lifetime.abort(new Error("Sandbox executor was destroyed"));
    const sandbox = this.sandbox;
    this.sandbox = null;
    const deletion = sandbox ? this.deleteSandbox(sandbox) : Promise.resolve();
    this.destroying = within(
      (async () => {
        await Promise.all([deletion, this.starting?.catch(() => {})]);
        // A failed call may have discarded its handle before destroy started.
        // Join those deletions too, before the shared client is closed.
        while (this.pendingDeletions.size > 0) {
          await Promise.all([...this.pendingDeletions]);
        }
      })(),
      CLEANUP_SECONDS * 2,
    ).then(
      () => {},
      () => {
        console.warn(
          "[DaytonaV2Executor] Startup did not settle during teardown; late creation cleanup will be attempted, with lifecycle expiry as fallback",
        );
      },
    );
    return this.destroying;
  }

  private deleteSandbox(sandbox: Sandbox): Promise<void> {
    const existing = this.deletions.get(sandbox);
    if (existing) return existing;
    console.log(`[DaytonaV2Executor] Deleting sandbox ${sandbox.id}`);
    // Keep the captured API: a late create must never reopen the shared client
    // after agent shutdown has closed it.
    const api = this.api!;
    const deletion = within(
      Promise.resolve().then(() => api.delete(sandbox, { timeoutSeconds: CLEANUP_SECONDS })),
      CLEANUP_SECONDS,
    ).catch(() => {
      console.warn(
        `[DaytonaV2Executor] Delete was not confirmed for ${sandbox.id}; lifecycle expiry remains active`,
      );
    });
    this.deletions.set(sandbox, deletion);
    this.pendingDeletions.add(deletion);
    void deletion.finally(() => this.pendingDeletions.delete(deletion)).catch(() => {});
    return deletion;
  }

  private discardSandbox(sandbox: Sandbox): Promise<void> {
    if (this.sandbox === sandbox) {
      this.ready = false;
      this.sandbox = null;
    }
    return this.deleteSandbox(sandbox);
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
      const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
      const password = options?.password;
      const sanitized = password ? output.replaceAll(password, "[REDACTED]") : output;
      throw new Error(`git clone failed (exit ${result.code}): ${sanitized.trim()}`);
    }
  }
}
