import type { Executor } from "./interface.js";
import { DockerExecutor, type DockerExecutorOptions } from "./docker.js";
import { DaytonaExecutor } from "./daytona.js";
import { DaytonaV2Executor } from "./daytona-v2.js";
import { SmolExecutor } from "./smol.js";

export type { Executor, ExecResult, ExecOptions } from "./interface.js";

/** The configured sandbox provider: "docker" unless SANDBOX_PROVIDER says otherwise. */
export function sandboxProvider(env: NodeJS.ProcessEnv = process.env): string {
  return env.SANDBOX_PROVIDER || "docker";
}

/**
 * Which Daytona API the "daytona" provider uses: "v0" unless DAYTONA_API_VERSION
 * says "v2". Both take the same DAYTONA_API_KEY.
 */
export function daytonaApiVersion(env: NodeJS.ProcessEnv = process.env): "v0" | "v2" {
  const raw = env.DAYTONA_API_VERSION?.trim().toLowerCase();
  if (raw === undefined || raw === "" || raw === "v0") return "v0";
  if (raw === "v2") return "v2";
  throw new Error(`Unknown DAYTONA_API_VERSION: ${env.DAYTONA_API_VERSION}`);
}

export function createExecutor(options: DockerExecutorOptions = {}): Executor {
  const provider = sandboxProvider();

  switch (provider) {
    case "docker":
      return new DockerExecutor(options);
    case "daytona":
      // Daytona sandboxes delete themselves when idle (v0: ephemeral with an
      // autoStopInterval; v2: a lifecycle policy), so they need no ownership
      // labels from us.
      return daytonaApiVersion() === "v2"
        ? new DaytonaV2Executor({ sessionId: options.sessionId })
        : new DaytonaExecutor();
    case "smol":
      // Cloud machines auto-stop when idle and local ones stop with this
      // process, so like Daytona they need no ownership labels from us.
      return new SmolExecutor();
    default:
      throw new Error(`Unknown sandbox provider: ${provider}`);
  }
}
