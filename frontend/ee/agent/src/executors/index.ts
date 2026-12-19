import type { Executor } from "./interface.js";
import { DockerExecutor, type DockerExecutorOptions } from "./docker.js";
import { DaytonaExecutor } from "./daytona.js";
import { SmolExecutor } from "./smol.js";
import { BoxliteExecutor } from "./boxlite.js";

export type { Executor, ExecResult, ExecOptions } from "./interface.js";

/** The configured sandbox provider: "docker" unless SANDBOX_PROVIDER says otherwise. */
export function sandboxProvider(env: NodeJS.ProcessEnv = process.env): string {
  return env.SANDBOX_PROVIDER || "docker";
}

export function createExecutor(options: DockerExecutorOptions = {}): Executor {
  const provider = sandboxProvider();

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
      // Cloud boxes auto-stop when idle and delete themselves after a day
      // without a command; local boxes stop with this process. Both are
      // removed when their session ends, so like Daytona they need no
      // ownership labels from us.
      return new BoxliteExecutor();
    default:
      throw new Error(`Unknown sandbox provider: ${provider}`);
  }
}
