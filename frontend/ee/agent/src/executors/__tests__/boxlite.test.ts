import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Mock the BoxLite SDK. `loads` counts imports of it: the executor must not
// load the SDK, and with it the native addon, before init().
const sdk = vi.hoisted(() => ({
  loads: 0,
  runtime: { create: vi.fn(), remove: vi.fn() },
  box: { id: "box-test", exec: vi.fn() },
  withDefaultConfig: vi.fn(),
  rest: vi.fn(),
  fromEnv: vi.fn(),
}));

vi.mock("@boxlite-ai/boxlite", () => {
  sdk.loads += 1;
  return {
    JsBoxlite: { withDefaultConfig: sdk.withDefaultConfig, rest: sdk.rest },
    ApiKeyCredential: { fromEnv: sdk.fromEnv },
  };
});

import { BoxliteExecutor } from "../boxlite.js";
import { createExecutor } from "../index.js";

interface Run {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  /** Never exits on its own; only kill() ends it. */
  hang?: boolean;
}

function stream(text: string) {
  const chunks = text ? [text] : [];
  return { next: vi.fn(async () => chunks.shift() ?? null) };
}

// A fake JsExecution. Keeps what the command received on stdin.
function execution({ stdout = "", stderr = "", exitCode = 0, hang = false }: Run = {}) {
  let exit: (code: number) => void = () => {};
  const exited = new Promise<number>((resolve) => (exit = resolve));
  if (!hang) exit(exitCode);
  const stdin = { text: "", writeString: vi.fn(), close: vi.fn() };
  stdin.writeString.mockImplementation(async (t: string) => void (stdin.text += t));
  return {
    stdinHandle: stdin,
    stdin: vi.fn(async () => stdin),
    stdout: vi.fn(async () => stream(stdout)),
    stderr: vi.fn(async () => stream(stderr)),
    wait: vi.fn(async () => ({ exitCode: await exited })),
    kill: vi.fn(async () => exit(137)),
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

describe("BoxliteExecutor", () => {
  let executor: BoxliteExecutor;

  beforeEach(() => {
    vi.clearAllMocks();
    sdk.withDefaultConfig.mockReturnValue(sdk.runtime);
    sdk.rest.mockReturnValue(sdk.runtime);
    sdk.runtime.create.mockResolvedValue(sdk.box);
    sdk.box.exec.mockImplementation(async () => execution());
    executor = new BoxliteExecutor();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("loads the SDK only when a box is first needed", async () => {
    vi.stubEnv("SANDBOX_PROVIDER", "boxlite");
    const loadsBefore = sdk.loads;

    expect(createExecutor()).toBeInstanceOf(BoxliteExecutor);
    expect(sdk.loads).toBe(loadsBefore);
  });

  it("runs the box on this host when BOXLITE_URL is unset", async () => {
    vi.stubEnv("BOXLITE_URL", "");

    await executor.init();

    expect(sdk.loads).toBe(1);
    expect(sdk.withDefaultConfig).toHaveBeenCalledTimes(1);
    expect(sdk.rest).not.toHaveBeenCalled();
    expect(sdk.runtime.create).toHaveBeenCalledWith({ image: "ubuntu:24.04", autoStop: 900 });
    expect(executor.isReady()).toBe(true);
    // git and the CA store must be there before cloneRepo runs, and the
    // install exit code and stderr must reach init().
    const apt = runs().find((r) => r.script.includes("apt-get"))!.script;
    expect(apt).toContain("ca-certificates");
    expect(apt).toContain("git");
    expect(apt).not.toMatch(/\|\| true|2>/);
  });

  it("uses the boxlite serve server at BOXLITE_URL with BOXLITE_API_KEY", async () => {
    vi.stubEnv("BOXLITE_URL", " http://boxlite.internal:8100 ");
    const credential = { getToken: vi.fn() };
    sdk.fromEnv.mockReturnValue(credential);

    await executor.init();

    expect(sdk.rest).toHaveBeenCalledWith({ url: "http://boxlite.internal:8100", credential });
    expect(sdk.withDefaultConfig).not.toHaveBeenCalled();
  });

  it.each([
    { step: "mkdir", fails: "exits 1", run: async () => execution({ exitCode: 1, stderr: "disk full" }) },
    { step: "apt-get", fails: "exits 100", run: async () => execution({ exitCode: 100, stderr: "disk full" }) },
    { step: "apt-get", fails: "throws", run: () => Promise.reject(new Error("disk full")) },
  ])("rejects init() and removes the box when $step $fails", async ({ step, run }) => {
    sdk.box.exec.mockImplementation(async (_cmd: string, args: string[]) =>
      args[1].startsWith(step) ? run() : execution(),
    );
    sdk.runtime.remove.mockRejectedValueOnce(new Error("remove failed"));

    await expect(executor.init()).rejects.toThrow(new RegExp(`at "${step} .*disk full`));

    expect(sdk.runtime.remove).toHaveBeenCalledTimes(1);
    expect(sdk.runtime.remove).toHaveBeenCalledWith("box-test", true);
    expect(executor.isReady()).toBe(false);
  });

  it("runs commands through sh with env out of argv and keeps the exit code", async () => {
    await executor.init();
    sdk.box.exec.mockImplementationOnce(async () =>
      execution({ stdout: "out", stderr: "err", exitCode: 3 }),
    );

    const result = await executor.exec("make test", { env: { TOKEN: "s3cret" } });

    expect(result).toEqual({ stdout: "out", stderr: "err", code: 3 });
    expect(sdk.box.exec).toHaveBeenLastCalledWith("sh", ["-c", "make test"], [["TOKEN", "s3cret"]]);
  });

  it("kills a command that outlives its timeout and reports it like Docker", async () => {
    await executor.init();
    const hung = execution({ hang: true });
    sdk.box.exec.mockImplementationOnce(async () => hung);

    const result = await executor.exec("sleep 600", { timeout: 0.01 });

    expect(hung.kill).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ stdout: "", stderr: "Command timed out after 0.01s", code: 1 });
  });

  it("kills a command when its signal aborts", async () => {
    await executor.init();
    const hung = execution({ hang: true });
    sdk.box.exec.mockImplementationOnce(async () => hung);
    const controller = new AbortController();

    const pending = executor.exec("sleep 600", { signal: controller.signal });
    await vi.waitFor(() => expect(hung.wait).toHaveBeenCalled());
    controller.abort();

    expect((await pending).code).toBe(137);
    expect(hung.kill).toHaveBeenCalledTimes(1);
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
    const hostile = "main\"; rm -rf / #";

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
    sdk.box.exec.mockImplementation(async () =>
      execution({ stdout: "fatal: repository not found", exitCode: 128 }),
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
});
