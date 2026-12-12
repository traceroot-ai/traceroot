/**
 * A test-only RepairExecutor that runs commands with the host's `sh` and reads
 * and writes host files. It stands in for a sandbox in unit tests of code that
 * only needs a POSIX shell, `tar`, `wc`, `sha256sum` and `node`. It is not a
 * sandbox: the driver tests cover the Docker and Daytona commands themselves.
 */
import { spawn } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import type { ExecOptions, ExecResult, RepairExecutor } from "../../executors/interface.js";
import {
  REPAIR_NODE_IMAGE,
  REPAIR_NODE_VERSION,
  type RepairSandboxProfile,
} from "../../executors/repair-profile.js";

export const TEST_PROFILE: RepairSandboxProfile = {
  attemptId: "att_test",
  kind: "reproduction",
  image: REPAIR_NODE_IMAGE,
  nodeVersion: REPAIR_NODE_VERSION,
  npmMajor: 11,
  deadlineMs: 60_000,
  network: "none",
  networkTier: "unknown",
  deploymentId: "dep-test",
};

export class LocalTestExecutor implements RepairExecutor {
  readonly repair = TEST_PROFILE;
  readonly commands: string[] = [];
  /** Every env passed to exec, to check what would reach a sandbox. */
  readonly envs: Array<Record<string, string>> = [];
  /** Corrupt every readBytes result, to exercise the digest check. */
  corruptReads = false;
  destroyCalls = 0;
  private ready = true;
  private readonly workspace: string;
  private readonly pathPrefix: string;

  constructor(options: { workspace?: string; pathPrefix?: string } = {}) {
    this.workspace = options.workspace ?? "/workspace";
    this.pathPrefix = options.pathPrefix ? `${options.pathPrefix}:` : "";
  }

  async init(): Promise<void> {
    this.ready = true;
  }

  exec(command: string, options?: ExecOptions): Promise<ExecResult> {
    this.commands.push(command);
    this.envs.push({ ...options?.env });
    return new Promise((resolve) => {
      const child = spawn("/bin/sh", ["-c", command], {
        env: { PATH: this.pathPrefix + (process.env.PATH ?? "/usr/bin:/bin"), ...options?.env },
        stdio: ["ignore", "pipe", "pipe"],
        timeout: options?.timeout ? options.timeout * 1000 : undefined,
        killSignal: "SIGKILL",
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout.on("data", (d: Buffer) => out.push(d));
      child.stderr.on("data", (d: Buffer) => err.push(d));
      child.on("error", (error) => resolve({ stdout: "", stderr: error.message, code: 127 }));
      child.on("close", (code) =>
        resolve({
          stdout: Buffer.concat(out).toString("utf8"),
          stderr: Buffer.concat(err).toString("utf8"),
          code: code ?? 1,
        }),
      );
    });
  }

  getWorkspacePath(): string {
    return this.workspace;
  }

  async writeFile(path: string, content: string): Promise<void> {
    writeFileSync(path, content);
  }

  async readFile(path: string): Promise<string> {
    return readFileSync(path, "utf8");
  }

  async writeBytes(path: string, data: Buffer): Promise<void> {
    writeFileSync(path, data);
  }

  async readBytes(path: string, maxBytes: number): Promise<Buffer> {
    if (statSync(path).size > maxBytes) throw new Error(`${path} is larger than ${maxBytes} bytes`);
    const data = readFileSync(path);
    if (this.corruptReads && data.length > 0) data[0] ^= 0xff;
    return data;
  }

  isReady(): boolean {
    return this.ready;
  }

  async destroy(): Promise<void> {
    this.destroyCalls += 1;
    this.ready = false;
  }

  async cloneRepo(): Promise<void> {
    throw new Error("not available in repair sandboxes");
  }
}
