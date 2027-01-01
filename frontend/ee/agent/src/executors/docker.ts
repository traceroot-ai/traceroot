import { spawn, execFile } from "child_process";
import { promisify } from "util";
import type { ByteTransfer, Executor, ExecResult, ExecOptions } from "./interface.js";
import { ASKPASS_PATH, ASKPASS_SCRIPT, buildCloneCommand } from "./git-clone-command.js";
import {
  REPAIR_ATTEMPT_LABEL,
  REPAIR_DEPLOYMENT_LABEL,
  REPAIR_CONTAINER_PREFIX,
  REPAIR_KIND_LABEL,
  REPAIR_LABEL,
  repairLabels,
  type RepairSandboxProfile,
} from "./repair-profile.js";

const execFileAsync = promisify(execFile);

const DOCKER_IMAGE = "ubuntu:24.04";
const WORKSPACE_DIR = "/workspace";
const CONTAINER_NAME_PREFIX = "traceroot-sandbox-";

/** Marks a container as an agent sandbox. Set on every container we create. */
export const SANDBOX_LABEL = "traceroot.sandbox";
/** The session a sandbox belongs to. */
export const SESSION_LABEL = "traceroot.session";
/** The agent instance that created a sandbox — the basis for reconciliation. */
export const OWNER_LABEL = "traceroot.owner";

export interface DockerExecutorOptions {
  /** Session this sandbox serves, recorded as a label for out-of-process lookup. */
  sessionId?: string;
  /**
   * Identifier of the agent instance that owns the sandbox. Startup
   * reconciliation removes every sandbox NOT carrying the current owner id, so
   * this must be unique per process (see reclaimOrphanedSandboxes).
   */
  ownerId?: string;
  /**
   * Server-owned repair profile. When set, the container is a repair sandbox:
   * the profile's pinned image, the repair name prefix and labels instead of
   * the session ones, no runtime tool install, and the profile's network.
   */
  repair?: RepairSandboxProfile;
  /** Extra labels for a repair container, such as a test run id. */
  extraLabels?: Record<string, string>;
}

/** Bytes a single `readBytes`/`writeBytes` call may take before it is killed. */
const BYTE_TRANSFER_TIMEOUT_MS = 120_000;

export class DockerExecutor implements Executor, ByteTransfer {
  private containerId: string | null = null;
  private readonly sessionId: string;
  private readonly ownerId: string;
  readonly repair: RepairSandboxProfile | undefined;
  private readonly extraLabels: Record<string, string>;

  constructor(options: DockerExecutorOptions = {}) {
    this.sessionId = options.sessionId ?? "unknown";
    this.ownerId = options.ownerId ?? "unknown";
    this.repair = options.repair;
    this.extraLabels = options.extraLabels ?? {};
  }

  async init(): Promise<void> {
    if (this.repair) {
      await this.initRepair(this.repair);
      return;
    }
    console.log("[DockerExecutor] Creating container...");

    // Ownership also lives in labels, not just in the caller's in-memory map: a
    // crash, an OOM kill or a SIGKILL past the stop grace period leaves the
    // container running with no one holding a reference to it. Labels are what
    // let the next process find and reclaim it.
    const { stdout } = await execFileAsync("docker", [
      "run",
      "-d",
      "--name",
      `${CONTAINER_NAME_PREFIX}${Date.now()}`,
      "--label",
      `${SANDBOX_LABEL}=1`,
      "--label",
      `${SESSION_LABEL}=${this.sessionId}`,
      "--label",
      `${OWNER_LABEL}=${this.ownerId}`,
      // Network enabled — required for git clone and gh CLI (per design doc)
      // Token-based auth is ephemeral (1hr) and container is disposable
      "-w",
      WORKSPACE_DIR,
      DOCKER_IMAGE,
      "sleep",
      "infinity",
    ]);

    this.containerId = stdout.trim();

    // Create workspace directories
    await this.exec(`mkdir -p ${WORKSPACE_DIR}/traces ${WORKSPACE_DIR}/notes`);

    // Install basic tools if not in image
    await this.exec(
      "apt-get update -qq && apt-get install -y -qq git jq curl > /dev/null 2>&1 || true",
    );

    console.log(`[DockerExecutor] Container ready: ${this.containerId.slice(0, 12)}`);
  }

  /**
   * Start a repair sandbox. No session label and no `traceroot-sandbox-` name,
   * so neither the session registry nor the ordinary reclaimer can see it, and
   * no `-e`: the container's environment is the image's own. Nothing is
   * installed at runtime; preflight checks the image instead.
   */
  private async initRepair(profile: RepairSandboxProfile): Promise<void> {
    const name = `${REPAIR_CONTAINER_PREFIX}${profile.attemptId.toLowerCase()}-${profile.kind}-${Date.now()}`;
    const labels = { ...this.extraLabels, ...repairLabels(profile) };
    const limits = profile.limits ?? {};
    const args = [
      "run",
      "-d",
      "--pull",
      "missing",
      "--name",
      name,
      ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
      ...(profile.network === "none" ? ["--network", "none"] : []),
      "--pids-limit",
      String(limits.pids ?? 512),
      "--memory",
      `${limits.memoryMb ?? 4096}m`,
      "--cpus",
      String(limits.cpus ?? 2),
      "--security-opt",
      "no-new-privileges",
      "-w",
      WORKSPACE_DIR,
      "--entrypoint",
      "sleep",
      profile.image,
      "infinity",
    ];
    const { stdout } = await execFileAsync("docker", args);
    this.containerId = stdout.trim();
    console.log(`[DockerExecutor] Repair container ready: ${this.containerId.slice(0, 12)}`);
  }

  /**
   * Execute a command in the container.
   * Follows Mom's pattern: spawn shell, capture stdout/stderr, support
   * timeout and AbortSignal, truncate output at 10MB.
   */
  async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
    if (!this.containerId) throw new Error("Container not initialized");

    return new Promise((resolve) => {
      // Env values are passed to `docker exec` by NAME only (`-e KEY`), so the
      // value is inherited from this process's environment and never appears in
      // argv or `ps` output — matching the guarantee ExecOptions.env documents.
      // The exception is the few names the docker client reads for itself
      // (HOME, PATH, DOCKER_*): setting those in the client's environment would
      // change how the client finds its config and daemon, so they travel as
      // `-e KEY=value` and the client keeps its own.
      const env = options?.env ?? {};
      const forClient = (name: string) =>
        name === "HOME" || name === "PATH" || name.startsWith("DOCKER_");
      const byName = Object.keys(env).filter((name) => !forClient(name));
      const byValue = Object.entries(env).filter(([name]) => forClient(name));
      const child = spawn(
        "docker",
        [
          "exec",
          ...byName.flatMap((name) => ["-e", name]),
          ...byValue.flatMap(([name, value]) => ["-e", `${name}=${value}`]),
          this.containerId!,
          "sh",
          "-c",
          command,
        ],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: byName.length
            ? { ...process.env, ...Object.fromEntries(byName.map((name) => [name, env[name]])) }
            : process.env,
        },
      );

      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const MAX_BYTES = 10 * 1024 * 1024; // 10MB, matches Mom

      // Timeout handling (like Mom's HostExecutor)
      const timeoutMs = options?.timeout ? options.timeout * 1000 : 30000;
      const timeoutHandle = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeoutMs);

      // AbortSignal support (like Mom)
      if (options?.signal) {
        const onAbort = () => child.kill("SIGKILL");
        if (options.signal.aborted) {
          onAbort();
        } else {
          options.signal.addEventListener("abort", onAbort, { once: true });
        }
      }

      child.stdout?.on("data", (data: Buffer) => {
        stdout += data.toString();
        if (stdout.length > MAX_BYTES) stdout = stdout.slice(0, MAX_BYTES);
      });

      child.stderr?.on("data", (data: Buffer) => {
        stderr += data.toString();
        if (stderr.length > MAX_BYTES) stderr = stderr.slice(0, MAX_BYTES);
      });

      child.on("close", (code) => {
        clearTimeout(timeoutHandle);
        if (timedOut) {
          resolve({ stdout, stderr: `Command timed out after ${timeoutMs / 1000}s`, code: 1 });
          return;
        }
        resolve({ stdout, stderr, code: code ?? 0 });
      });

      child.on("error", (err) => {
        clearTimeout(timeoutHandle);
        resolve({ stdout, stderr: err.message, code: 1 });
      });
    });
  }

  getWorkspacePath(): string {
    return WORKSPACE_DIR; // Docker container always sees /workspace
  }

  async writeFile(path: string, content: string): Promise<void> {
    if (!this.containerId) throw new Error("Container not initialized");
    const dir = path.includes("/") ? path.substring(0, path.lastIndexOf("/")) : ".";
    await this.exec(`mkdir -p ${shellEscape(dir)}`);
    await this.exec(`printf '%s' ${shellEscape(content)} > ${shellEscape(path)}`);
  }

  async readFile(path: string): Promise<string> {
    const result = await this.exec(`cat ${shellEscape(path)}`);
    if (result.code !== 0) throw new Error(`File not found: ${path}`);
    return result.stdout;
  }

  /**
   * Write raw bytes through `docker exec -i` stdin: no shell argument, so no
   * size limit and NUL bytes survive. The path travels as an argument to
   * `sh -c 'cat > "$1"'`, never interpolated into the script.
   */
  async writeBytes(path: string, data: Buffer): Promise<void> {
    if (!this.containerId) throw new Error("Container not initialized");
    const child = spawn(
      "docker",
      ["exec", "-i", this.containerId, "sh", "-c", 'cat > "$1"', "sh", path],
      { stdio: ["pipe", "ignore", "pipe"] },
    );
    const result = collect(child, { maxStdout: 0, timeoutMs: BYTE_TRANSFER_TIMEOUT_MS });
    // A write the shell refuses (missing folder, read-only file) can close stdin
    // before every byte is taken; the exit code is what reports it.
    child.stdin?.on("error", () => {});
    child.stdin?.end(data);
    const { code, stderr } = await result;
    if (code !== 0) {
      throw new Error(`Write to ${path} failed (exit ${code}): ${stderr.trim()}`);
    }
  }

  /**
   * Read raw bytes with `cat` (no shell) and concatenate the Buffers, so a
   * character split between two pipe reads is never decoded on its own. More
   * than `maxBytes` kills the read and fails; it is never truncated.
   */
  async readBytes(path: string, maxBytes: number): Promise<Buffer> {
    if (!this.containerId) throw new Error("Container not initialized");
    const child = spawn("docker", ["exec", this.containerId, "cat", "--", path], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const { code, stderr, stdout, overflow } = await collect(child, {
      maxStdout: maxBytes,
      timeoutMs: BYTE_TRANSFER_TIMEOUT_MS,
    });
    if (overflow) throw new Error(`${path} is larger than ${maxBytes} bytes`);
    if (code !== 0) throw new Error(`Read of ${path} failed (exit ${code}): ${stderr.trim()}`);
    return stdout;
  }

  isReady(): boolean {
    return this.containerId !== null;
  }

  hasNativeGit(): boolean {
    return true;
  }

  /**
   * Clone via the system `git` CLI. Shares its command construction with the
   * Daytona executor (see git-clone-command.ts): every caller-supplied value
   * travels through the environment and is referenced as a quoted "$VAR", so a
   * hostile ref cannot break quoting or inject shell, and the token never
   * reaches argv, the clone URL, or .git/config.
   */
  async cloneRepo(
    url: string,
    path: string,
    options?: { ref?: string; username?: string; password?: string },
  ): Promise<void> {
    if (!this.containerId) throw new Error("Container not initialized");

    await this.writeFile(ASKPASS_PATH, ASKPASS_SCRIPT);
    await this.exec(`chmod +x ${shellEscape(ASKPASS_PATH)}`);

    const { command, env } = buildCloneCommand({
      url,
      dest: path,
      ref: options?.ref,
      username: options?.username,
      password: options?.password,
    });

    const result = await this.exec(command, { timeout: 180, env });
    if (result.code !== 0) {
      throw new Error(result.stdout || result.stderr || "git clone failed");
    }
  }

  async destroy(): Promise<void> {
    if (!this.containerId) return;
    console.log(`[DockerExecutor] Destroying container ${this.containerId.slice(0, 12)}`);
    try {
      await execFileAsync("docker", ["rm", "-f", this.containerId]);
    } catch {
      // Ignore errors during cleanup
    }
    this.containerId = null;
  }
}

/**
 * Remove every agent sandbox on this Docker host that the current instance does
 * not own.
 *
 * Ownership used to live only in the agent's in-memory map, so any exit short of
 * a fully completed graceful shutdown — a crash, an OOM kill, a SIGKILL after
 * the stop grace period — orphaned every container the process had created, and
 * the next process had no way to name them. Reconciling at startup makes a
 * restart the reliable sweeper.
 *
 * Matching is by name prefix rather than by label so that sandboxes created
 * before labels existed are reclaimed too; a container is spared only when it
 * carries the current owner id, which no other process can have. That makes
 * this safe only with one agent per Docker host: another live agent's
 * sandboxes are removed too. See reclaimOnStartFromEnv for the opt-out.
 */
export async function reclaimOrphanedSandboxes(ownerId: string): Promise<string[]> {
  let listed: string;
  try {
    const { stdout } = await execFileAsync("docker", [
      "ps",
      "-a",
      "--filter",
      `name=${CONTAINER_NAME_PREFIX}`,
      "--format",
      `{{.ID}} {{.Names}} {{.Label "${OWNER_LABEL}"}}`,
    ]);
    listed = stdout;
  } catch (error) {
    // No docker socket (Daytona deployments, CI) is not a failure — there is
    // simply nothing to reclaim, and startup must not depend on it.
    console.warn(`[DockerExecutor] Could not list sandbox containers: ${String(error)}`);
    return [];
  }

  const orphaned = listed
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [id, names, owner] = line.split(/\s+/);
      return { id, names: (names ?? "").split(","), owner };
    })
    // `docker ps --filter name=` matches a substring, not a prefix, so a
    // container someone else called "my-traceroot-sandbox-notes" is listed here
    // and — carrying no owner label — would read as an orphan. Force-removing a
    // container we did not create is not a risk worth taking for a sweep, so the
    // name is re-checked exactly. A container can carry several names; ours is
    // created with one, and any name matching the prefix identifies it.
    .filter(({ names }) => names.some((name) => name.startsWith(CONTAINER_NAME_PREFIX)))
    .filter(({ owner }) => owner !== ownerId)
    .map(({ id }) => id);

  if (orphaned.length === 0) return [];

  console.log(`[DockerExecutor] Reclaiming ${orphaned.length} orphaned sandbox container(s)`);
  try {
    await execFileAsync("docker", ["rm", "-f", ...orphaned]);
  } catch (error) {
    // A container removed by someone else between the list and the remove fails
    // the whole batch; the next restart retries.
    console.warn(`[DockerExecutor] Failed to remove orphaned sandboxes: ${String(error)}`);
  }
  return orphaned;
}

/** A repair container found on this Docker host. */
export interface RepairContainer {
  id: string;
  name: string;
  attemptId: string | null;
  kind: string | null;
}

/**
 * This deployment's repair containers on this Docker host. Listed by the
 * repair and deployment labels, then re-checked by exact name prefix and
 * deployment value, so a container someone else labelled, or another
 * deployment's on a shared host, is never treated as ours.
 */
export async function listRepairContainers(deploymentId: string): Promise<RepairContainer[]> {
  const { stdout } = await execFileAsync("docker", [
    "ps",
    "-a",
    "--filter",
    `label=${REPAIR_LABEL}=1`,
    "--filter",
    `label=${REPAIR_DEPLOYMENT_LABEL}=${deploymentId}`,
    "--format",
    `{{.ID}}\t{{.Names}}\t{{.Label "${REPAIR_ATTEMPT_LABEL}"}}\t{{.Label "${REPAIR_KIND_LABEL}"}}\t{{.Label "${REPAIR_DEPLOYMENT_LABEL}"}}`,
  ]);
  return stdout
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const [id = "", names = "", attemptId = "", kind = "", deployment = ""] = line.split("\t");
      const name = names.split(",").find((n) => n.startsWith(REPAIR_CONTAINER_PREFIX)) ?? "";
      return {
        id: id.trim(),
        name,
        attemptId: attemptId || null,
        kind: kind || null,
        deployment: deployment.trim(),
      };
    })
    .filter(
      (container) =>
        container.id !== "" && container.name !== "" && container.deployment === deploymentId,
    )
    .map(({ deployment: _deployment, ...container }) => container);
}

/** Force-remove one repair container. */
export async function removeRepairContainer(id: string): Promise<void> {
  await execFileAsync("docker", ["rm", "-f", id]);
}

/**
 * Set up gh CLI in a Docker container and authenticate with a GitHub token.
 * Call this when the agent needs GitHub CLI access in the sandbox.
 */
export async function setupGhCli(
  executor: Executor,
  githubToken: string,
  githubUsername?: string,
): Promise<void> {
  // Install gh CLI if not present
  await executor.exec(
    `
    type gh >/dev/null 2>&1 || {
      apt-get update -qq
      apt-get install -y -qq curl
      curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
        | dd of=/usr/share/keyrings/githubcli-archive-keyring.gpg 2>/dev/null
      chmod go+r /usr/share/keyrings/githubcli-archive-keyring.gpg
      echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
        | tee /etc/apt/sources.list.d/github-cli.list >/dev/null
      apt-get update -qq
      apt-get install -y -qq gh
    }
  `,
    { timeout: 120 },
  );

  // Authenticate gh CLI (write token to temp file, auth, then delete)
  await executor.writeFile("/tmp/.gh_token", githubToken);
  await executor.exec("gh auth login --with-token < /tmp/.gh_token && rm /tmp/.gh_token");

  // Configure git identity for commits
  const name = githubUsername || "TraceRoot Agent";
  const email = githubUsername
    ? `${githubUsername}@users.noreply.github.com`
    : "agent@traceroot.ai";
  await executor.exec(`git config --global user.name "${name}"`);
  await executor.exec(`git config --global user.email "${email}"`);
}

function shellEscape(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

interface Collected {
  code: number;
  stdout: Buffer;
  stderr: string;
  overflow: boolean;
}

/**
 * Wait for `child` to exit, keeping stdout as raw Buffers (at most
 * `maxStdout` bytes; more kills the child and sets `overflow`) and a bounded
 * stderr for error messages. A timeout kills the child and reports code 124.
 */
function collect(
  child: ReturnType<typeof spawn>,
  options: { maxStdout: number; timeoutMs: number },
): Promise<Collected> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let overflow = false;
    let timedOut = false;
    let stderr = "";
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs);
    child.stdout?.on("data", (data: Buffer) => {
      if (overflow) return;
      size += data.length;
      if (size > options.maxStdout) {
        overflow = true;
        child.kill("SIGKILL");
        return;
      }
      chunks.push(data);
    });
    child.stderr?.on("data", (data: Buffer) => {
      if (stderr.length < 4096) stderr += data.toString("utf8").slice(0, 4096);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        code: timedOut ? 124 : (code ?? 1),
        stdout: Buffer.concat(chunks),
        stderr: timedOut ? `timed out after ${options.timeoutMs}ms` : stderr,
        overflow,
      });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout: Buffer.concat(chunks), stderr: err.message, overflow });
    });
  });
}
