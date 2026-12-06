import type { Boxlite } from "@boxlite-ai/boxlite";
import type { Executor, ExecResult, ExecOptions } from "./interface.js";
import { ASKPASS_PATH, ASKPASS_SCRIPT, buildCloneCommand } from "./git-clone-command.js";

type Box = Awaited<ReturnType<Boxlite["create"]>>;

interface LineStream {
  next(): Promise<string | null>;
}

/**
 * BOXLITE_URL picks a `boxlite serve` server, authenticated with BOXLITE_API_KEY;
 * otherwise the box runs on this host.
 *
 * The SDK loads its native addon on import, and it has no build for musl
 * (node:24-alpine), so it is imported here, only once this provider is used.
 */
export async function openBoxliteRuntime(env: NodeJS.ProcessEnv = process.env): Promise<Boxlite> {
  const { ApiKeyCredential, JsBoxlite } = await import("@boxlite-ai/boxlite");
  const url = env.BOXLITE_URL?.trim();
  if (!url) return JsBoxlite.withDefaultConfig();
  return JsBoxlite.rest({ url, credential: ApiKeyCredential.fromEnv() ?? undefined });
}

export class BoxliteExecutor implements Executor {
  private runtime: Boxlite | null = null;
  private box: Box | null = null;

  async init(): Promise<void> {
    console.log("[BoxliteExecutor] Creating box...");

    this.runtime ??= await openBoxliteRuntime();
    // Same base image and runtime tools as DaytonaExecutor; autoStop is its
    // autoStopInterval, in seconds. destroy() removes the box, stopped or not.
    this.box = await this.runtime.create({ image: "ubuntu:24.04", autoStop: 15 * 60 });

    await this.setup("mkdir -p /workspace/repos /workspace/traces /workspace/notes");
    await this.setup(
      "apt-get update -qq && apt-get install -y -qq ca-certificates git jq curl > /dev/null",
    );

    console.log(`[BoxliteExecutor] Box ready: ${this.box.id}`);
  }

  // A failed step removes the box, so the next tool call runs init() again.
  private async setup(command: string): Promise<void> {
    try {
      const { code, stdout, stderr } = await this.exec(command);
      if (code !== 0) throw new Error(`exit code ${code}: ${stderr || stdout}`);
    } catch (err) {
      await this.destroy();
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Box setup failed at "${command}": ${msg}`, { cause: err });
    }
  }

  async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
    return this.run(command, options ?? {});
  }

  // env travels over the guest agent connection, never in argv. A timeout or
  // an abort kills the command; a timeout reports code 1, like DockerExecutor.
  private async run(
    command: string,
    options: ExecOptions & { stdin?: string },
  ): Promise<ExecResult> {
    if (!this.box) throw new Error("Box not initialized");

    const env = options.env ? Object.entries(options.env) : null;
    const execution = await this.box.exec("sh", ["-c", command], env);

    let timedOut = false;
    const kill = () => void execution.kill().catch(() => {});
    const timer =
      options.timeout === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            kill();
          }, options.timeout * 1000);
    if (options.signal?.aborted) kill();
    options.signal?.addEventListener("abort", kill, { once: true });

    try {
      if (options.stdin !== undefined) {
        const stdin = await execution.stdin();
        await stdin.writeString(options.stdin);
        await stdin.close();
      }
      const [stdout, stderr] = await Promise.all([
        drain(() => execution.stdout()),
        drain(() => execution.stderr()),
      ]);
      const { exitCode } = await execution.wait();
      if (timedOut) {
        return { stdout, stderr: `Command timed out after ${options.timeout}s`, code: 1 };
      }
      return { stdout, stderr, code: exitCode };
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", kill);
    }
  }

  getWorkspacePath(): string {
    return "/workspace";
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
    return result.stdout;
  }

  isReady(): boolean {
    return this.box !== null;
  }

  hasNativeGit(): boolean {
    return true;
  }

  async destroy(): Promise<void> {
    if (!this.box || !this.runtime) return;
    const { id } = this.box;
    this.box = null;
    console.log(`[BoxliteExecutor] Removing box ${id}`);
    try {
      await this.runtime.remove(id, true);
    } catch {
      // Ignore errors during cleanup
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

// Read a stream to its end. A command that writes nothing may have no stream.
async function drain(open: () => Promise<LineStream>): Promise<string> {
  let stream: LineStream;
  try {
    stream = await open();
  } catch {
    return "";
  }
  const chunks: string[] = [];
  for (let chunk = await stream.next(); chunk !== null; chunk = await stream.next()) {
    chunks.push(chunk);
  }
  return chunks.join("");
}
