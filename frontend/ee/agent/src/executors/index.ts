import type { Executor, RepairExecutor } from "./interface.js";
import { DockerExecutor, type DockerExecutorOptions } from "./docker.js";
import { DaytonaExecutor } from "./daytona.js";
import { SmolExecutor } from "./smol.js";
import {
  repairProvider,
  validateRepairProfile,
  type RepairSandboxProfile,
} from "./repair-profile.js";

export type { Executor, ExecResult, ExecOptions, RepairExecutor } from "./interface.js";

/** The configured sandbox provider: "docker" unless SANDBOX_PROVIDER says otherwise. */
export function sandboxProvider(env: NodeJS.ProcessEnv = process.env): string {
  return env.SANDBOX_PROVIDER || "docker";
}

/** Options for a repair sandbox: a server-owned profile, never client input. */
export interface RepairExecutorOptions {
  repair: RepairSandboxProfile;
  ownerId?: string;
  /** Docker only: extra container labels, such as a test run id. */
  extraLabels?: Record<string, string>;
}

/**
 * Create a sandbox executor for the configured provider.
 *
 * With a repair profile, only Docker and Daytona are accepted; any other
 * provider throws RepairUnsupportedError rather than falling back, and the
 * result is never registered with the session registry. Without one, the
 * ordinary session sandbox is created exactly as before.
 */
export function createExecutor(
  options: RepairExecutorOptions,
  env?: NodeJS.ProcessEnv,
): RepairExecutor;
export function createExecutor(options?: DockerExecutorOptions, env?: NodeJS.ProcessEnv): Executor;
export function createExecutor(
  options: DockerExecutorOptions | RepairExecutorOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): Executor | RepairExecutor {
  const provider = sandboxProvider(env);

  if (options.repair) {
    const profile = validateRepairProfile({
      ...options.repair,
      ownerId: options.repair.ownerId ?? options.ownerId,
    });
    switch (repairProvider(provider)) {
      case "docker":
        return new DockerExecutor({
          ownerId: options.ownerId,
          repair: profile,
          extraLabels: options.extraLabels,
        }) as RepairExecutor;
      case "daytona":
        return new DaytonaExecutor({ repair: profile }) as RepairExecutor;
    }
  }

  const sessionOptions = options as DockerExecutorOptions;
  switch (provider) {
    case "docker":
      return new DockerExecutor(sessionOptions);
    case "daytona":
      // Daytona sandboxes are created ephemeral with an autoStopInterval, so
      // they reclaim themselves and need no ownership labels from us.
      return new DaytonaExecutor();
    case "smol":
      // Cloud machines auto-stop when idle and local ones stop with this
      // process, so like Daytona they need no ownership labels from us.
      return new SmolExecutor();
    default:
      throw new Error(`Unknown sandbox provider: ${provider}`);
  }
}
