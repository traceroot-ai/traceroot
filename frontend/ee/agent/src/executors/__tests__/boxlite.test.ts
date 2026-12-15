import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Mock the BoxLite SDK. `loads` counts imports of it: the executor must not
// load the SDK, and with it the native addon, before init().
const sdk = vi.hoisted(() => ({
  loads: 0,
  runtime: { create: vi.fn(), remove: vi.fn(), getInfo: vi.fn() },
  box: { id: "box-test", exec: vi.fn() },
  withDefaultConfig: vi.fn(),
  initDefault: vi.fn(),
  rest: vi.fn(),
}));

vi.mock("@boxlite-ai/boxlite", () => {
  sdk.loads += 1;
  return {
    JsBoxlite: {
      withDefaultConfig: sdk.withDefaultConfig,
      initDefault: sdk.initDefault,
      rest: sdk.rest,
    },
    ApiKeyCredential: class {
      constructor(readonly key: string) {}
    },
  };
});

import { BoxliteExecutor } from "../boxlite.js";
import { createExecutor } from "../index.js";

interface Run {
  /** One chunk, or the chunks in order. */
  stdout?: string | string[];
  stderr?: string;
  exitCode?: number;
  /** Runs until killed. */
  hang?: boolean;
  /** Children keep stdout and stderr open, even after a kill. */
  holdOutput?: boolean;
}

function stream(text: string | string[], open: boolean) {
  const chunks = Array.isArray(text) ? [...text] : text ? [text] : [];
  return {
    next: vi.fn(async () => chunks.shift() ?? (open ? new Promise<null>(() => {}) : null)),
  };
}

// A fake JsExecution. Keeps what the command received on stdin.
function execution({
  stdout = "",
  stderr = "",
  exitCode = 0,
  hang = false,
  holdOutput = false,
}: Run = {}) {
  let exit: (code: number) => void = () => {};
  const exited = new Promise<number>((resolve) => (exit = resolve));
  if (!hang) exit(exitCode);
  const stdin = { text: "", writeString: vi.fn(), close: vi.fn() };
  stdin.writeString.mockImplementation(async (t: string) => void (stdin.text += t));
  return {
    stdinHandle: stdin,
    stdin: vi.fn(async () => stdin),
    stdout: vi.fn(async () => stream(stdout, holdOutput)),
    stderr: vi.fn(async () => stream(stderr, holdOutput)),
    wait: vi.fn(async () => ({ exitCode: await exited })),
    kill: vi.fn(async () => exit(-9)),
  };
}

type FakeExecution = ReturnType<typeof execution>;

/** Every command run in the box: its script, env and execution. */
function runs() {
  return sdk.box.exec.mock.calls.map(([, args, env], i) => ({
    script: (args as string[])[1],
    env: Object.fromEntries((env as [string, string][] | null) ?? []),
    execution: sdk.box.exec.mock.results[i].value as Promise<FakeExecution>,
  }));
}

function me(status: number, body: unknown = {}) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status }));
}

describe("BoxliteExecutor", () => {
  let executor: BoxliteExecutor;

  beforeEach(() => {
    vi.clearAllMocks();
    sdk.withDefaultConfig.mockReturnValue(sdk.runtime);
    sdk.rest.mockReturnValue(sdk.runtime);
    sdk.runtime.create.mockResolvedValue(sdk.box);
    sdk.runtime.getInfo.mockResolvedValue({ id: sdk.box.id });
    sdk.box.exec.mockImplementation(async () => execution());
    executor = new BoxliteExecutor();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("loads the SDK only when a box is first needed", () => {
    vi.stubEnv("SANDBOX_PROVIDER", "boxlite");
    const loadsBefore = sdk.loads;

    expect(createExecutor()).toBeInstanceOf(BoxliteExecutor);
    expect(sdk.loads).toBe(loadsBefore);
  });

  it.each([undefined, "local"])(
    "runs the box on this host when BOXLITE_TARGET is %s",
    async (target) => {
      vi.stubEnv("BOXLITE_TARGET", target);
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);

      await executor.init();

      expect(sdk.loads).toBe(1);
      expect(sdk.withDefaultConfig).toHaveBeenCalledTimes(1);
      expect(sdk.rest).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      // The local runtime refuses autoStop; the box stops with this process.
      expect(sdk.runtime.create).toHaveBeenCalledWith({ image: "ubuntu:24.04" });
      expect(executor.isReady()).toBe(true);
      // git and the CA store must be there before cloneRepo runs, and the
      // install exit code and stderr must reach init().
      const apt = runs().find((r) => r.script.includes("apt-get"))!.script;
      expect(apt).toContain("ca-certificates");
      expect(apt).toContain("git");
      expect(apt).not.toMatch(/\|\| true|2>/);
    },
  );

  it("runs the box on BoxLite cloud under the key organization", async () => {
    vi.stubEnv("BOXLITE_TARGET", "cloud");
    vi.stubEnv("BOXLITE_API_KEY", "blk_live_test");
    const fetch = me(200, { path_prefix: "org-1" });
    vi.stubGlobal("fetch", fetch);

    await executor.init();

    expect(fetch).toHaveBeenCalledWith("https://api.boxlite.ai/v1/me", {
      headers: { Authorization: "Bearer blk_live_test" },
      signal: expect.any(AbortSignal),
    });
    expect(sdk.rest).toHaveBeenCalledWith({
      url: "https://api.boxlite.ai",
      credential: expect.objectContaining({ key: "blk_live_test" }),
      pathPrefix: "org-1",
    });
    expect(sdk.withDefaultConfig).not.toHaveBeenCalled();
    // A stopped box is kept until deleted, so one this process never removes
    // must still delete itself.
    expect(sdk.runtime.create).toHaveBeenCalledWith({
      image: "ubuntu:24.04",
      autoStop: 900,
      autoDelete: 86_400,
    });
  });

  it.each([
    { name: "no /v1/me", fetch: () => me(404) },
    { name: "no routing prefix", fetch: () => me(200, { path_prefix: null }) },
  ])("uses a boxlite serve server at BOXLITE_REST_URL with $name", async ({ fetch }) => {
    vi.stubEnv("BOXLITE_TARGET", "cloud");
    vi.stubEnv("BOXLITE_API_KEY", "key");
    vi.stubEnv("BOXLITE_REST_URL", " http://boxlite.internal:8100/ ");
    const fetchMock = fetch();
    vi.stubGlobal("fetch", fetchMock);

    await executor.init();

    expect(fetchMock).toHaveBeenCalledWith("http://boxlite.internal:8100/v1/me", expect.anything());
    expect(sdk.rest).toHaveBeenCalledWith(
      expect.objectContaining({ url: "http://boxlite.internal:8100", pathPrefix: undefined }),
    );
  });

  it("refuses the cloud without an API key, before any request", async () => {
    vi.stubEnv("BOXLITE_TARGET", "cloud");
    vi.stubEnv("BOXLITE_API_KEY", "");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);

    await expect(executor.init()).rejects.toThrow("BOXLITE_TARGET=cloud needs BOXLITE_API_KEY");
    expect(fetch).not.toHaveBeenCalled();
    expect(sdk.runtime.create).not.toHaveBeenCalled();
  });

  it("fails init() when the cloud rejects the key", async () => {
    vi.stubEnv("BOXLITE_TARGET", "cloud");
    vi.stubEnv("BOXLITE_API_KEY", "revoked");
    vi.stubGlobal("fetch", me(401));

    await expect(executor.init()).rejects.toThrow("returned HTTP 401");
    expect(sdk.runtime.create).not.toHaveBeenCalled();
    expect(executor.isReady()).toBe(false);
  });

  it.each([
    {
      step: "mkdir",
      fails: "exits 1",
      run: async () => execution({ exitCode: 1, stderr: "disk full" }),
    },
    {
      step: "apt-get",
      fails: "exits 100",
      run: async () => execution({ exitCode: 100, stderr: "disk full" }),
    },
    { step: "apt-get", fails: "throws", run: () => Promise.reject(new Error("disk full")) },
  ])("rejects init() and removes the box when $step $fails", async ({ step, run }) => {
    sdk.box.exec.mockImplementation(async (_cmd: string, args: string[]) =>
      args[1].startsWith(step) ? run() : execution(),
    );
    sdk.runtime.remove.mockRejectedValueOnce(new Error("remove failed"));

    const error = String(await executor.init().catch((e: unknown) => e));
    expect(error).toContain(`at "${step} `);
    expect(error).toContain("disk full");

    expect(sdk.runtime.remove).toHaveBeenCalledTimes(1);
    expect(sdk.runtime.remove).toHaveBeenCalledWith("box-test", true);
    expect(executor.isReady()).toBe(false);
  });

  it("fails a setup step that never finishes instead of hanging", async () => {
    vi.useFakeTimers();
    try {
      sdk.box.exec.mockImplementation(async () => execution({ hang: true, holdOutput: true }));

      const failed = expect(executor.init()).rejects.toThrow("Command timed out after 600s");
      await vi.advanceTimersByTimeAsync(600_000);

      await failed;
      expect(sdk.runtime.remove).toHaveBeenCalledWith("box-test", true);
      expect(executor.isReady()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("builds the local runtime with initDefault once and reports a lock conflict as an error", async () => {
    vi.resetModules();
    const { BoxliteExecutor: FreshExecutor } = await import("../boxlite.js");
    sdk.initDefault.mockImplementationOnce(() => {
      throw new Error("runtime home is locked by another process");
    });

    await expect(new FreshExecutor().init()).rejects.toThrow("locked by another process");
    expect(sdk.withDefaultConfig).not.toHaveBeenCalled();

    await new FreshExecutor().init();
    await new FreshExecutor().init();
    expect(sdk.initDefault).toHaveBeenCalledTimes(2);
    expect(sdk.withDefaultConfig).toHaveBeenCalledTimes(2);
  });

  it("removes a box that arrives after destroy() and fails init()", async () => {
    let finishCreate: (box: typeof sdk.box) => void = () => {};
    sdk.runtime.create.mockImplementationOnce(
      () => new Promise((resolve) => (finishCreate = resolve)),
    );

    const initializing = executor.init();
    await vi.waitFor(() => expect(sdk.runtime.create).toHaveBeenCalled());
    await executor.destroy();
    finishCreate(sdk.box);

    await expect(initializing).rejects.toThrow("destroyed during init()");
    expect(sdk.runtime.remove).toHaveBeenCalledWith("box-test", true);
    expect(sdk.box.exec).not.toHaveBeenCalled();
    expect(executor.isReady()).toBe(false);
  });

  it("names a box it fails to remove", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await executor.init();
      sdk.runtime.remove.mockRejectedValueOnce(new Error("network error"));

      await executor.destroy();

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain("box-test");
      expect(warn.mock.calls[0][0]).toContain("network error");
    } finally {
      warn.mockRestore();
    }
  });

  it("runs commands through sh with env out of argv and keeps the exit code", async () => {
    await executor.init();
    sdk.box.exec.mockImplementationOnce(async () =>
      execution({ stdout: "out", stderr: "err", exitCode: 3 }),
    );

    const result = await executor.exec("make test", { env: { TOKEN: "s3cret" } });

    expect(result).toEqual({ stdout: "out", stderr: "err", code: 3 });
    expect(sdk.box.exec).toHaveBeenLastCalledWith(
      "sh",
      ["-c", "make test"],
      [["TOKEN", "s3cret"]],
      null,
      null,
      null,
      "/workspace",
    );
  });

  it("kills a command that outlives its timeout, even with its output held open", async () => {
    await executor.init();
    const hung = execution({ hang: true, holdOutput: true, stdout: "partial" });
    sdk.box.exec.mockImplementationOnce(async () => hung);

    const result = await executor.exec("sleep 600", { timeout: 0.01 });

    expect(hung.kill).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      stdout: "partial",
      stderr: "Command timed out after 0.01s",
      code: 1,
    });
  });

  it("kills a command when its signal aborts, even with its output held open", async () => {
    await executor.init();
    const hung = execution({ hang: true, holdOutput: true });
    sdk.box.exec.mockImplementationOnce(async () => hung);
    const controller = new AbortController();

    const pending = executor.exec("sleep 600", { signal: controller.signal });
    await vi.waitFor(() => expect(hung.stdout).toHaveBeenCalled());
    controller.abort();

    expect(await pending).toEqual({ stdout: "", stderr: "Command aborted", code: 1 });
    expect(hung.kill).toHaveBeenCalledTimes(1);
  });
  it("times out a command that closed its output but has not exited", async () => {
    await executor.init();
    const hung = execution({ hang: true, stdout: "partial" });
    sdk.box.exec.mockImplementationOnce(async () => hung);

    const result = await executor.exec("exec sleep 600 >/dev/null", { timeout: 0.01 });

    expect(hung.kill).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      stdout: "partial",
      stderr: "Command timed out after 0.01s",
      code: 1,
    });
  });

  it("closes stdin on every command, so a reader gets EOF", async () => {
    await executor.init();

    await executor.exec("cat");

    const run = await runs().at(-1)!.execution;
    expect(run.stdinHandle.writeString).not.toHaveBeenCalled();
    expect(run.stdinHandle.close).toHaveBeenCalledTimes(1);
  });

  it("creates the workspace from /, then runs every command in /workspace", async () => {
    await executor.init();
    await executor.exec("ls repos");

    const cwds = sdk.box.exec.mock.calls.map((call) => call[6]);
    expect(runs()[0].script).toContain("mkdir -p /workspace/repos");
    expect(cwds[0]).toBeNull();
    expect(cwds.slice(1)).toEqual(cwds.slice(1).map(() => "/workspace"));
    expect(executor.getWorkspacePath()).toBe("/workspace");
  });

  it("keeps at most 10 MiB of a command output", async () => {
    await executor.init();
    const cap = 10 * 1024 * 1024;
    sdk.box.exec.mockImplementationOnce(async () => execution({ stdout: "x".repeat(cap + 5) }));

    const result = await executor.exec("yes x");

    expect(result.stdout.length).toBe(cap);
    expect(result.code).toBe(0);
  });

  it("refuses to return a file larger than the output cap", async () => {
    await executor.init();
    sdk.box.exec.mockImplementationOnce(async () =>
      execution({ stdout: "x".repeat(10 * 1024 * 1024 + 1) }),
    );

    await expect(executor.readFile("/workspace/traces/huge.json")).rejects.toThrow("larger than");
  });

  it("counts a slow dispatch against the timeout and kills the late command", async () => {
    await executor.init();
    const late = execution({ hang: true });
    sdk.box.exec.mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(() => resolve(late), 100)),
    );

    const started = Date.now();
    const result = await executor.exec("sleep 600", { timeout: 0.01 });

    expect(Date.now() - started).toBeLessThan(80);
    expect(result).toEqual({ stdout: "", stderr: "Command timed out after 0.01s", code: 1 });
    await vi.waitFor(() => expect(late.kill).toHaveBeenCalledTimes(1));
  });

  it("runs nothing when the signal is already aborted", async () => {
    await executor.init();
    const dispatched = sdk.box.exec.mock.calls.length;
    const controller = new AbortController();
    controller.abort();

    const result = await executor.exec("rm -rf /workspace", { signal: controller.signal });

    expect(result).toEqual({ stdout: "", stderr: "Command aborted", code: 1 });
    expect(sdk.box.exec).toHaveBeenCalledTimes(dispatched);
  });

  it("caps output in UTF-8 bytes across many chunks", async () => {
    await executor.init();
    const cap = 10 * 1024 * 1024;
    // 1 MiB of UTF-8 per chunk: each "é" is 2 bytes.
    const chunk = "é".repeat(512 * 1024);
    sdk.box.exec.mockImplementationOnce(async () =>
      execution({ stdout: Array.from({ length: 12 }, () => chunk) }),
    );

    const { stdout } = await executor.exec("cat big.txt");

    expect(Buffer.byteLength(stdout, "utf8")).toBe(cap);
    expect(stdout).not.toContain("�");
  });

  it("never cuts a character in two at the cap", async () => {
    await executor.init();
    const cap = 10 * 1024 * 1024;
    sdk.box.exec.mockImplementationOnce(async () =>
      execution({ stdout: ["a".repeat(cap - 1), "é and more"] }),
    );

    const { stdout } = await executor.exec("cat big.txt");

    expect(Buffer.byteLength(stdout, "utf8")).toBe(cap - 1);
    expect(stdout.endsWith("a")).toBe(true);
  });

  it("writes a file with its path in env and its content on stdin", async () => {
    await executor.init();
    const hostile = "$(touch /pwned)\x27; rm -rf / #";

    await executor.writeFile("/tmp/a b/notes.md", hostile);

    const write = runs().at(-1)!;
    expect(write.env).toEqual({ FILE_PATH: "/tmp/a b/notes.md" });
    expect(write.script).not.toContain("notes.md");
    expect(write.script).not.toContain("pwned");
    const run = await write.execution;
    expect(run.stdinHandle.text).toBe(hostile);
    expect(run.stdinHandle.close).toHaveBeenCalled();
  });

  it("reads a file and throws when it cannot", async () => {
    await executor.init();
    sdk.box.exec.mockImplementationOnce(async () => execution({ stdout: "line 1\nline 2\n" }));
    await expect(executor.readFile("/workspace/notes/a.md")).resolves.toBe("line 1\nline 2\n");
    expect(runs().at(-1)!.env).toEqual({ FILE_PATH: "/workspace/notes/a.md" });

    sdk.box.exec.mockImplementationOnce(async () =>
      execution({ exitCode: 1, stderr: "No such file or directory" }),
    );
    await expect(executor.readFile("/nope")).rejects.toThrow("No such file or directory");
  });

  it("clones with the token and a hostile ref only in env", async () => {
    await executor.init();
    const hostile = 'main"; rm -rf / #';

    await executor.cloneRepo("https://github.com/foo/bar.git", "/workspace/repos/bar", {
      ref: hostile,
      password: "dummy_token",
    });

    const askpass = runs().find((r) => r.env.FILE_PATH === "/tmp/git-askpass.sh")!;
    expect((await askpass.execution).stdinHandle.text).toContain("GIT_PASSWORD");
    const clone = runs().find((r) => r.script.includes("clone"))!;
    expect(clone.script).not.toContain("dummy_token");
    expect(clone.script).not.toContain("rm -rf");
    expect(clone.env).toMatchObject({
      GIT_PASSWORD: "dummy_token",
      GIT_REF: hostile,
      GIT_URL: "https://github.com/foo/bar.git",
    });
    expect(executor.hasNativeGit()).toBe(true);
  });

  it("throws with git output when the clone fails", async () => {
    await executor.init();
    sdk.box.exec.mockImplementation(async (_cmd: string, args: string[]) =>
      args[1].includes("clone")
        ? execution({ stdout: "fatal: repository not found", exitCode: 128 })
        : execution(),
    );

    await expect(
      executor.cloneRepo("https://github.com/foo/bar.git", "/workspace/repos/bar"),
    ).rejects.toThrow("fatal: repository not found");
  });

  it("removes the box once, even when the removal fails", async () => {
    await executor.destroy();
    expect(sdk.runtime.remove).not.toHaveBeenCalled();

    await executor.init();
    sdk.runtime.remove.mockRejectedValueOnce(new Error("network error"));
    await executor.destroy();
    await executor.destroy();

    expect(sdk.runtime.remove).toHaveBeenCalledTimes(1);
    expect(executor.isReady()).toBe(false);
  });

  it("drops a box BoxLite deleted, so the next call creates a new one", async () => {
    await executor.init();
    sdk.box.exec.mockRejectedValueOnce(new Error("box not found"));
    sdk.runtime.getInfo.mockResolvedValueOnce(null);

    const failed = executor.exec("ls");
    await expect(failed).rejects.toThrow(/no longer exists on BoxLite.*new, empty sandbox/);
    await expect(failed).rejects.toMatchObject({ cause: new Error("box not found") });

    expect(sdk.runtime.getInfo).toHaveBeenCalledWith("box-test");
    expect(executor.isReady()).toBe(false);
    await executor.init();
    expect(sdk.runtime.create).toHaveBeenCalledTimes(2);
    expect(executor.isReady()).toBe(true);
  });

  it.each([
    {
      name: "still exists",
      answer: () => sdk.runtime.getInfo.mockResolvedValueOnce({ id: "box-test" }),
    },
    {
      name: "cannot be checked",
      answer: () => sdk.runtime.getInfo.mockRejectedValueOnce(new Error("503")),
    },
  ])("keeps the box when a command fails and the box $name", async ({ answer }) => {
    await executor.init();
    sdk.box.exec.mockRejectedValueOnce(new Error("connection reset"));
    answer();

    await expect(executor.exec("ls")).rejects.toThrow("connection reset");

    expect(executor.isReady()).toBe(true);
  });

  it("keeps the box and rethrows when BoxLite does not answer the lookup", async () => {
    await executor.init();
    sdk.box.exec.mockRejectedValueOnce(new Error("connection reset"));
    sdk.runtime.getInfo.mockReturnValueOnce(new Promise(() => {}));
    vi.useFakeTimers();
    try {
      const failed = expect(executor.exec("ls")).rejects.toThrow("connection reset");
      await vi.advanceTimersByTimeAsync(10_000);
      await failed;
    } finally {
      vi.useRealTimers();
    }

    expect(executor.isReady()).toBe(true);
  });

  it("stops waiting for the lookup when the call is aborted", async () => {
    await executor.init();
    sdk.box.exec.mockRejectedValueOnce(new Error("connection reset"));
    const controller = new AbortController();
    sdk.runtime.getInfo.mockImplementationOnce(() => {
      controller.abort();
      return new Promise(() => {});
    });

    await expect(executor.exec("ls", { signal: controller.signal })).rejects.toThrow(
      "connection reset",
    );

    expect(executor.isReady()).toBe(true);
  });

  it("does not ask BoxLite about the box when a command only exits non-zero", async () => {
    await executor.init();
    sdk.box.exec.mockImplementationOnce(async () =>
      execution({ exitCode: 2, stderr: "no such file" }),
    );

    await expect(executor.exec("ls missing")).resolves.toMatchObject({ code: 2 });

    expect(sdk.runtime.getInfo).not.toHaveBeenCalled();
    expect(executor.isReady()).toBe(true);
  });
});
