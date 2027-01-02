/**
 * Matches Mom's ExecResult (sandbox.ts) — uses `code` not `exitCode`.
 */
export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number;
  /** The provider removed the beginning of this command's output. */
  truncatedHead?: boolean;
}

/**
 * Matches Mom's ExecOptions — includes AbortSignal support.
 */
export interface ExecOptions {
  timeout?: number;
  signal?: AbortSignal;
  /**
   * Extra environment variables for the command. Daytona's SDK passes these
   * out-of-band (base64-encoded) so secrets never appear in argv/`ps`.
   */
  env?: Record<string, string>;
}

/**
 * Extends Mom's Executor with lifecycle and file ops.
 *
 * Mom's base interface: exec() + getWorkspacePath()
 * Our extensions: init(), destroy(), writeFile(), readFile(), isReady()
 * Reason: host-side tools (list_traces, download_traces) run on the host
 * and need to write files into the sandbox via writeFile().
 */
export interface Executor {
  /** Initialize the sandbox/container. Called lazily on first tool use. */
  init(): Promise<void>;

  /** Execute a shell command in the sandbox. Matches Mom's exec() signature. */
  exec(command: string, options?: ExecOptions): Promise<ExecResult>;

  /** Get the workspace path prefix. Host: actual path. Docker: /workspace. */
  getWorkspacePath(): string;

  /** Write a file in the sandbox (extension beyond Mom — for host-side tools). */
  writeFile(path: string, content: string): Promise<void>;

  /** Read a file from the sandbox (extension beyond Mom — for host-side tools). */
  readFile(path: string): Promise<string>;

  /** Check if the executor has been initialized. */
  isReady(): boolean;

  /**
   * Forget a sandbox the provider has already removed, so the next tool call
   * initializes a fresh one. Resolves true from then until that new sandbox is
   * created, so the files of earlier turns are known to be gone. Without it, a
   * provider's removed sandbox stays in use and its tool calls fail.
   */
  dropIfGone?(): Promise<boolean>;

  /** Tear down the sandbox/container. */
  destroy(): Promise<void>;

  /**
   * Clone a git repository. Required: git_clone relies on this so that no
   * caller-supplied value is ever interpolated into a shell command. There is
   * deliberately no exec() fallback — that path was the CWE-78 sink.
   */
  cloneRepo(
    url: string,
    path: string,
    options?: {
      ref?: string;
      username?: string;
      password?: string;
    },
  ): Promise<void>;

  /** Whether this executor has native git support. */
  hasNativeGit?(): boolean;
}
