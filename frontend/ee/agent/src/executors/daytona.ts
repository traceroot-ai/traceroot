import { Daytona } from "@daytonaio/sdk";
import type { Sandbox } from "@daytonaio/sdk";
import { Daytona as DaytonaClients, type DaytonaV0Client } from "@daytona/sdk";
import type { SandboxV0 } from "@daytona/sdk/v0";
import type { ByteTransfer, Executor, ExecResult, ExecOptions } from "./interface.js";
import {
  REPAIR_ATTEMPT_LABEL,
  REPAIR_DEPLOYMENT_LABEL,
  REPAIR_KIND_LABEL,
  REPAIR_LABEL,
  repairAutoStopMinutes,
  repairLabels,
  type RepairSandboxProfile,
} from "./repair-profile.js";

/** The Daytona client every executor uses, configured from the deployment's environment. */
export function daytonaClient(): Daytona {
  return new Daytona({
    apiKey: process.env.DAYTONA_API_KEY,
    apiUrl: "https://app.daytona.io/api",
    target: "us",
  });
}

/** Bytes per command when reading a file out of a repair sandbox; a multiple of 3, so chunks encode without padding. */
const READ_CHUNK_BYTES = 192 * 1024;

/**
 * The largest answer a repair sandbox may send to one request. The largest a
 * repair command needs is one read chunk: 256 KiB of base64.
 */
export const MAX_REPAIR_ANSWER_BYTES = 512 * 1024;

export interface DaytonaExecutorOptions {
  /**
   * Server-owned repair profile. When set, the sandbox is a repair sandbox:
   * the profile's pinned image, repair labels, an auto-stop interval above the
   * attempt deadline, activity refreshed while a command runs, and nothing
   * installed at runtime.
   */
  repair?: RepairSandboxProfile;
  /** How often a running repair command refreshes the sandbox's activity. */
  heartbeatMs?: number;
}

export class DaytonaExecutor implements Executor, ByteTransfer {
  private daytona: Daytona | null = null;
  private sandbox: Sandbox | null = null;
  private workDir = "";
  readonly repair: RepairSandboxProfile | undefined;
  private readonly heartbeatMs: number | undefined;
  /** Ends a repair sandbox's requests, in flight or still to come, once it is destroyed. */
  private readonly requests = new AbortController();

  constructor(options: DaytonaExecutorOptions = {}) {
    this.repair = options.repair;
    this.heartbeatMs = options.heartbeatMs;
  }

  async init(): Promise<void> {
    if (this.repair) {
      await this.initRepair(this.repair);
      return;
    }
    console.log("[DaytonaExecutor] Creating sandbox...");

    this.daytona = daytonaClient();

    // Plain ubuntu:24.04 — a tiny, near-always-warm base (no custom snapshot to
    // build or cold-pull). We install tools at runtime below; the cost lands once
    // per session (init is cached per session, guarded by isReady()).
    this.sandbox = await this.daytona.create(
      {
        image: "ubuntu:24.04",
        ephemeral: true,
        autoStopInterval: 15,
        labels: { "traceroot.session": "true" },
      },
      { timeout: 60 },
    );

    // Use /workspace consistently with DockerExecutor regardless of what Daytona reports
    this.workDir = "/workspace";
    await this.sandbox.process.executeCommand(
      "mkdir -p /workspace/repos /workspace/traces /workspace/notes",
    );

    // Install required tools. ca-certificates is essential: cloneRepo uses the
    // system `git` CLI (a fresh process that reads the on-disk trust store), so
    // certs must be present before any HTTPS clone. We intentionally do NOT rely
    // on Daytona's native go-git here — its daemon caches an empty cert pool at
    // boot on this image, so its in-process TLS can't be fixed by a later apt.
    await this.sandbox.process.executeCommand(
      "apt-get update -qq && apt-get install -y -qq ca-certificates git jq curl > /dev/null 2>&1 || true",
    );

    console.log(`[DaytonaExecutor] Sandbox ready, workDir: ${this.workDir}`);
  }

  /**
   * Create a repair sandbox. `ephemeral` keeps today's delete-on-stop, so the
   * auto-stop interval is set above the attempt deadline: Daytona does not
   * count a running process as activity, and a stop mid-command would delete
   * the box. No env vars and no network parameters are passed: the sandbox
   * gets no credentials, and its egress is what the organisation tier enforces.
   */
  private async initRepair(profile: RepairSandboxProfile): Promise<void> {
    this.daytona = daytonaClient();
    this.sandbox = await this.daytona.create(
      {
        image: profile.image,
        ephemeral: true,
        autoStopInterval: repairAutoStopMinutes(profile.deadlineMs),
        labels: repairLabels(profile),
      },
      { timeout: 120 },
    );
    // Repository code runs as root next to the toolbox and can replace the
    // commands it runs, and neither the toolbox nor the SDK limits an answer.
    // The sandbox's own HTTP client stops reading one past the limit.
    const requestDefaults = this.sandbox["axiosInstance"].defaults;
    requestDefaults.maxContentLength = MAX_REPAIR_ANSWER_BYTES;
    // The SDK would otherwise wait up to a day for a deleted sandbox to answer.
    requestDefaults.signal = this.requests.signal;
    this.workDir = "/workspace";
    const result = await this.sandbox.process.executeCommand("mkdir -p /workspace");
    if (result.exitCode !== 0) {
      await this.destroy();
      throw new Error(`Repair sandbox setup failed: ${result.result ?? ""}`);
    }
  }

  async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
    if (!this.sandbox) throw new Error("Sandbox not initialized");

    const stopHeartbeat = this.repair ? this.startHeartbeat(this.sandbox, this.repair) : () => {};
    let result;
    try {
      result = await this.sandbox.process.executeCommand(
        command,
        undefined,
        options?.env,
        options?.timeout,
      );
    } finally {
      stopHeartbeat();
    }

    return {
      stdout: result.result ?? "",
      stderr: result.exitCode !== 0 ? (result.result ?? "") : "",
      code: result.exitCode ?? 1,
    };
  }

  getWorkspacePath(): string {
    return this.workDir;
  }

  async writeFile(path: string, content: string): Promise<void> {
    if (!this.sandbox) throw new Error("Sandbox not initialized");
    await this.sandbox.fs.uploadFile(Buffer.from(content), path);
  }

  async readFile(path: string): Promise<string> {
    if (!this.sandbox) throw new Error("Sandbox not initialized");
    const buf = await this.sandbox.fs.downloadFile(path);
    return buf.toString();
  }

  /** Upload raw bytes as a Buffer; nothing is encoded or decoded on the way. */
  async writeBytes(path: string, data: Buffer): Promise<void> {
    if (!this.sandbox) throw new Error("Sandbox not initialized");
    await this.sandbox.fs.uploadFile(data, path);
  }

  /**
   * Read a regular file's raw bytes. The SDK's file download returns the whole
   * file whatever its size, and a process in the sandbox can grow a file after
   * it was measured, so the bytes come through the sandbox's `head -c` instead:
   * base64 chunks of a fixed size, each strictly decoded, and no more than
   * `maxBytes + 1` bytes in all. Past `maxBytes` the read fails; it is never
   * truncated. A replaced `head` cannot flood the agent either: each answer is
   * limited to MAX_REPAIR_ANSWER_BYTES.
   */
  async readBytes(path: string, maxBytes: number): Promise<Buffer> {
    if (!this.sandbox) throw new Error("Sandbox not initialized");
    const parts: Buffer[] = [];
    let read = 0;
    while (read <= maxBytes) {
      const want = Math.min(READ_CHUNK_BYTES, maxBytes + 1 - read);
      const result = await this.sandbox.process.executeCommand(
        `[ -f "$TR_PATH" ] || exit 3; ` +
          `tail -c +"$TR_FROM" -- "$TR_PATH" 2>/dev/null | head -c "$TR_LEN" | base64 | tr -d '\\n'`,
        undefined,
        { TR_PATH: path, TR_FROM: String(read + 1), TR_LEN: String(want) },
        120,
      );
      if (result.exitCode === 3) {
        throw new Error(`Read of ${path} failed: it is missing or not a regular file`);
      }
      const text = (result.result ?? "").trim();
      const chunk = Buffer.from(text, "base64");
      if (result.exitCode !== 0 || chunk.toString("base64") !== text || chunk.length > want) {
        throw new Error(`Read of ${path} failed: the sandbox returned an invalid chunk`);
      }
      parts.push(chunk);
      read += chunk.length;
      if (chunk.length < want) break;
    }
    if (read > maxBytes) throw new Error(`${path} is larger than ${maxBytes} bytes`);
    return Buffer.concat(parts);
  }

  /**
   * Refresh the sandbox's activity while a repair command runs, so a command
   * longer than the auto-stop interval does not lose its sandbox. Failures are
   * ignored here: the attempt deadline still bounds the command.
   */
  private startHeartbeat(sandbox: Sandbox, profile: RepairSandboxProfile): () => void {
    const intervalMs =
      this.heartbeatMs ??
      Math.min(60_000, (repairAutoStopMinutes(profile.deadlineMs) * 60_000) / 3);
    const timer = setInterval(() => {
      void sandbox.refreshActivity().catch(() => {});
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  isReady(): boolean {
    return this.sandbox !== null;
  }

  async destroy(): Promise<void> {
    // Also while the sandbox is still being created, which cannot be cancelled:
    // its setup then fails at once, and the caller destroys it.
    this.requests.abort();
    if (!this.sandbox) return;
    console.log("[DaytonaExecutor] Destroying sandbox...");
    try {
      await this.sandbox.delete();
    } catch {
      // Ignore errors during cleanup
    }
    this.sandbox = null;
  }

  // Git Support
  //
  // The executor owns cloning (hasNativeGit=true), but deliberately uses the
  // system `git` CLI rather than Daytona's native `sandbox.git.clone()` (go-git):
  //   - go-git is a pure-Go reimplementation with no Git LFS support, weak
  //     submodule handling, and worse behavior on large repos / protocol v2 —
  //     bad properties for cloning arbitrary customer repos.
  //   - the CLI is a fresh process that reads the on-disk CA store, sidestepping
  //     the daemon's boot-cached trust store entirely.
  // The token is passed via GIT_ASKPASS + env (base64 out-of-band), so it never
  // lands in argv, the clone URL, or .git/config.

  hasNativeGit(): boolean {
    return true;
  }

  async cloneRepo(
    url: string,
    path: string,
    options?: { ref?: string; username?: string; password?: string },
  ): Promise<void> {
    if (!this.sandbox) throw new Error("Sandbox not initialized");

    const username = options?.username || "x-access-token";
    const password = options?.password ?? "";
    const ref = options?.ref;

    // Askpass helper: git calls this for credential prompts; it echoes the
    // creds we hand it via env. Keeps secrets out of argv and the URL.
    const askpassPath = "/tmp/git-askpass.sh";
    await this.writeFile(
      askpassPath,
      [
        "#!/bin/sh",
        'case "$1" in',
        '  Username*) printf "%s" "$GIT_USERNAME" ;;',
        '  Password*) printf "%s" "$GIT_PASSWORD" ;;',
        "esac",
        "",
      ].join("\n"),
    );
    await this.exec(`chmod +x ${askpassPath}`);

    // URL/ref/path flow through env and are referenced as quoted "$VARS", never
    // interpolated into the command string — so a hostile branch name or ref
    // (e.g. from a trace's git_ref) can't break quoting or inject shell. This is
    // the structured-arg safety go-git gave us, kept on the CLI path.
    // credential.helper= and core.hooksPath=/dev/null neutralize any inherited
    // credential helper / repo hooks (defense-in-depth, mirrors Daytona's daemon).
    const base = `git -c credential.helper= -c core.hooksPath=/dev/null`;
    const isCommitSha = ref !== undefined && /^[0-9a-f]{7,40}$/i.test(ref);

    let inner: string;
    if (!ref) {
      inner = `${base} clone --depth 1 -- "$GIT_URL" "$GIT_DEST"`;
    } else if (isCommitSha) {
      // A SHA isn't a fetchable ref name — full clone, then checkout.
      inner = `${base} clone -- "$GIT_URL" "$GIT_DEST" && ${base} -C "$GIT_DEST" checkout "$GIT_REF"`;
    } else {
      // Branch or tag.
      inner = `${base} clone --depth 1 --branch "$GIT_REF" -- "$GIT_URL" "$GIT_DEST"`;
    }

    // Merge stderr→stdout: Daytona's exec only surfaces stdout, and git writes
    // progress + errors to stderr.
    const result = await this.exec(`( ${inner} ) 2>&1`, {
      timeout: 180,
      env: {
        GIT_ASKPASS: askpassPath,
        GIT_TERMINAL_PROMPT: "0",
        GIT_USERNAME: username,
        GIT_PASSWORD: password,
        GIT_URL: url,
        GIT_DEST: path,
        ...(ref ? { GIT_REF: ref } : {}),
      },
    });

    if (result.code !== 0) {
      const output = result.stderr || result.stdout || "";
      const sanitized = password ? output.replaceAll(password, "[REDACTED]") : output;
      throw new Error(`git clone failed (exit ${result.code}): ${sanitized.trim()}`);
    }
  }
}

/** A repair sandbox found in the Daytona organisation. */
export interface RepairSandboxRef {
  id: string;
  attemptId: string | null;
  kind: string | null;
  sandbox: SandboxV0;
}

let listingClient: DaytonaV0Client | null = null;

/**
 * The client repair sandboxes are listed and deleted with: the v0 client of
 * the newer SDK, one per process. The pinned client's `list()` calls
 * `GET /sandbox/paginated`, which Daytona no longer serves; this one pages
 * `GET /sandbox` by cursor.
 */
export function repairListingClient(): DaytonaV0Client {
  listingClient ??= new DaytonaClients({
    apiKey: process.env.DAYTONA_API_KEY?.trim() || undefined,
    otelEnabled: false,
  }).v0;
  return listingClient;
}

/**
 * This deployment's repair sandboxes in the organisation, found by the repair
 * and deployment labels (every page) and re-checked, so another deployment's
 * sandboxes in a shared organisation are never listed.
 */
export async function listRepairSandboxes(
  daytona: DaytonaV0Client,
  deploymentId: string,
): Promise<RepairSandboxRef[]> {
  const found: RepairSandboxRef[] = [];
  const filter = { [REPAIR_LABEL]: "1", [REPAIR_DEPLOYMENT_LABEL]: deploymentId };
  for await (const sandbox of daytona.list({ labels: filter, limit: 100 })) {
    const labels = sandbox.labels ?? {};
    if (labels[REPAIR_LABEL] !== "1" || labels[REPAIR_DEPLOYMENT_LABEL] !== deploymentId) continue;
    found.push({
      id: sandbox.id,
      attemptId: labels[REPAIR_ATTEMPT_LABEL] ?? null,
      kind: labels[REPAIR_KIND_LABEL] ?? null,
      sandbox,
    });
  }
  return found;
}
