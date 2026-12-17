import type { Executor, RepairExecutor } from "./interface.js";
import { DockerExecutor, type DockerExecutorOptions } from "./docker.js";
import { DaytonaExecutor } from "./daytona.js";
import { SmolExecutor } from "./smol.js";
import { BoxliteExecutor } from "./boxlite.js";
import {
  repairProvider,
  RepairUnsupportedError,
  validateRepairProfile,
  type RepairProvider,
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
  /** Docker only: extra container labels, such as a test run id. */
  extraLabels?: Record<string, string>;
}

/**
 * The setting that lets repair attempts use Docker sandboxes, for tests only.
 * Repair sandboxes run customer code; on Docker that is a root container on
 * the host's default network, which is acceptable for test runs but not for a
 * deployment. Any value other than `test` refuses Docker.
 */
export const REPAIR_DOCKER_ALLOWED = "REPAIR_DOCKER_ALLOWED";

/** Create a session sandbox executor for the configured provider. A repair profile is not accepted here. */
export function createExecutor(
  options: Pick<DockerExecutorOptions, "sessionId" | "ownerId"> = {},
  env: NodeJS.ProcessEnv = process.env,
): Executor {
  const provider = sandboxProvider(env);

  switch (provider) {
    case "docker":
      return new DockerExecutor(options);
    case "daytona":
      // Daytona sandboxes are created ephemeral with an autoStopInterval, so
      // they reclaim themselves and need no ownership labels from us.
      return new DaytonaExecutor();
    case "smol":
      // Cloud machines auto-stop when idle and local ones stop with this
      // process, so like Daytona they need no ownership labels from us.
      return new SmolExecutor();
    case "boxlite":
      // Cloud boxes auto-stop when idle and local boxes stop with this process.
      // Both are removed when their session ends, so like Daytona they need no
      // ownership labels from us.
      return new BoxliteExecutor();
    default:
      throw new Error(`Unknown sandbox provider: ${provider}`);
  }
}

/**
 * The provider repair sandboxes use in this deployment. Daytona is supported;
 * Docker only when REPAIR_DOCKER_ALLOWED is `test`; anything else throws
 * RepairUnsupportedError rather than falling back.
 */
export function repairSandboxProvider(env: NodeJS.ProcessEnv = process.env): RepairProvider {
  const provider = repairProvider(sandboxProvider(env));
  if (provider === "docker" && env[REPAIR_DOCKER_ALLOWED]?.trim() !== "test") {
    throw new RepairUnsupportedError(
      'Repair attempts need the Daytona sandbox provider; "docker" is not supported',
    );
  }
  return provider;
}

/**
 * Create a repair sandbox executor for {@link repairSandboxProvider}. The
 * result is never registered with the session registry.
 */
export function createRepairExecutor(
  options: RepairExecutorOptions,
  env: NodeJS.ProcessEnv = process.env,
): RepairExecutor {
  const profile = validateRepairProfile(options.repair);
  switch (repairSandboxProvider(env)) {
    case "docker":
      return new DockerExecutor({
        repair: profile,
        extraLabels: options.extraLabels,
      }) as RepairExecutor;
    case "daytona":
      return new DaytonaExecutor({ repair: profile }) as RepairExecutor;
  }
}
