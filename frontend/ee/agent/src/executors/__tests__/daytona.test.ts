import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock the Daytona SDK
const mockSandbox = {
  process: {
    executeCommand: vi.fn(),
  },
  fs: {
    uploadFile: vi.fn(),
    downloadFile: vi.fn(),
  },
  git: {
    clone: vi.fn(),
  },
  getWorkDir: vi.fn(),
  delete: vi.fn(),
  refreshData: vi.fn(),
  state: "started" as string,
};

const mockDaytona = {
  create: vi.fn().mockResolvedValue(mockSandbox),
};

const { MockNotFoundError } = vi.hoisted(() => ({
  MockNotFoundError: class MockNotFoundError extends Error {},
}));

vi.mock("@daytonaio/sdk", () => ({
  // A function (not an arrow) so vitest 4 can construct it with `new`.
  Daytona: vi.fn(function Daytona() {
    return mockDaytona;
  }),
  DaytonaNotFoundError: MockNotFoundError,
}));

import { DaytonaExecutor } from "../daytona.js";

describe("DaytonaExecutor", () => {
  let executor: DaytonaExecutor;

  beforeEach(() => {
    vi.clearAllMocks();
    executor = new DaytonaExecutor();

    // Default mock returns
    mockSandbox.getWorkDir.mockResolvedValue("/home/daytona");
    mockSandbox.state = "started";
    // Reset, not only cleared: a failing test can leave answers queued.
    mockSandbox.refreshData.mockReset().mockResolvedValue(undefined);
    mockSandbox.process.executeCommand.mockResolvedValue({
      exitCode: 0,
      result: "",
    });
  });

  describe("init()", () => {
    it("creates ephemeral sandbox from ubuntu:24.04 and caches workDir", async () => {
      await executor.init();

      expect(mockDaytona.create).toHaveBeenCalledWith(
        expect.objectContaining({
          image: "ubuntu:24.04",
          ephemeral: true,
          autoStopInterval: 15,
        }),
        expect.objectContaining({ timeout: 60 }),
      );
      // workDir is always /workspace regardless of what getWorkDir() returns
      expect(executor.getWorkspacePath()).toBe("/workspace");
      expect(executor.isReady()).toBe(true);
    });

    it("installs ca-certificates and git tooling at runtime", async () => {
      await executor.init();

      // ca-certificates must be present before any HTTPS clone (CLI git reads
      // the on-disk trust store), alongside git/jq/curl.
      const runtimeCmds = mockSandbox.process.executeCommand.mock.calls.map((c: [string]) => c[0]);
      const apt = runtimeCmds.find((c: string) => c.includes("apt-get"));
      expect(apt).toBeTruthy();
      expect(apt).toContain("ca-certificates");
      expect(apt).toContain("git");
    });
  });

  describe("exec()", () => {
    it("maps Daytona response to ExecResult", async () => {
      await executor.init();
      mockSandbox.process.executeCommand.mockResolvedValueOnce({
        exitCode: 0,
        result: "hello world",
      });

      const result = await executor.exec("echo hello world");

      expect(result).toEqual({
        stdout: "hello world",
        stderr: "",
        code: 0,
      });
    });

    it("passes timeout to executeCommand", async () => {
      await executor.init();
      mockSandbox.process.executeCommand.mockResolvedValueOnce({
        exitCode: 0,
        result: "",
      });

      await executor.exec("sleep 1", { timeout: 10 });

      expect(mockSandbox.process.executeCommand).toHaveBeenCalledWith(
        "sleep 1",
        undefined,
        undefined,
        10,
      );
    });

    it("throws if not initialized", async () => {
      await expect(executor.exec("ls")).rejects.toThrow("not initialized");
    });

    it("handles null result gracefully", async () => {
      await executor.init();
      mockSandbox.process.executeCommand.mockResolvedValueOnce({
        exitCode: 1,
        result: null,
      });

      const result = await executor.exec("false");

      expect(result).toEqual({ stdout: "", stderr: "", code: 1 });
    });
  });

  describe("writeFile()", () => {
    it("uploads content via fs.uploadFile", async () => {
      await executor.init();
      vi.clearAllMocks();

      await executor.writeFile("/tmp/test.txt", "hello");

      expect(mockSandbox.fs.uploadFile).toHaveBeenCalledWith(Buffer.from("hello"), "/tmp/test.txt");
    });

    it("throws if not initialized", async () => {
      await expect(executor.writeFile("/tmp/x", "y")).rejects.toThrow("not initialized");
    });
  });

  describe("readFile()", () => {
    it("delegates to sandbox.fs.downloadFile()", async () => {
      await executor.init();
      mockSandbox.fs.downloadFile.mockResolvedValueOnce(Buffer.from("file contents"));

      const result = await executor.readFile("/tmp/test.txt");

      expect(result).toBe("file contents");
      expect(mockSandbox.fs.downloadFile).toHaveBeenCalledWith("/tmp/test.txt");
    });

    it("throws if not initialized", async () => {
      await expect(executor.readFile("/tmp/x")).rejects.toThrow("not initialized");
    });
  });

  describe("cloneRepo()", () => {
    // Deliberately uses the system `git` CLI (not go-git) with GIT_ASKPASS, so it
    // handles LFS/large repos and the token never lands in argv / URL / .git/config.

    /** Find the executeCommand call that runs `git ... clone` and return [cmd, cwd, env, timeout]. */
    function cloneCall() {
      const call = mockSandbox.process.executeCommand.mock.calls.find((c: [string]) =>
        c[0].includes("clone"),
      );
      expect(call).toBeTruthy();
      return call as [string, undefined, Record<string, string>, number];
    }

    it("writes an askpass helper and passes the token via env, never in argv", async () => {
      await executor.init();
      vi.clearAllMocks();
      mockSandbox.process.executeCommand.mockResolvedValue({ exitCode: 0, result: "" });

      await executor.cloneRepo("https://github.com/foo/bar.git", "/repos/bar", {
        ref: "main",
        username: "x-access-token",
        password: "dummy_token",
      });

      // askpass script uploaded
      const askpassUpload = mockSandbox.fs.uploadFile.mock.calls.find(
        (c: [Buffer, string]) => c[1] === "/tmp/git-askpass.sh",
      );
      expect(askpassUpload).toBeTruthy();
      expect((askpassUpload![0] as Buffer).toString()).toContain("GIT_PASSWORD");

      const [cmd, , env] = cloneCall();
      // url/dest/ref are referenced as quoted $VARS, never interpolated — so the
      // literal url is NOT in the command string; it flows through env instead.
      expect(cmd).toContain('"$GIT_URL"');
      expect(cmd).toContain('"$GIT_DEST"');
      expect(cmd).not.toContain("https://github.com/foo/bar.git");
      // token is NEVER in the command string
      expect(cmd).not.toContain("dummy_token");
      // creds + structured args flow through env
      expect(env).toMatchObject({
        GIT_ASKPASS: "/tmp/git-askpass.sh",
        GIT_TERMINAL_PROMPT: "0",
        GIT_USERNAME: "x-access-token",
        GIT_PASSWORD: "dummy_token",
        GIT_URL: "https://github.com/foo/bar.git",
        GIT_DEST: "/repos/bar",
        GIT_REF: "main",
      });
    });

    it("does not inject shell from a hostile ref", async () => {
      await executor.init();
      vi.clearAllMocks();
      mockSandbox.process.executeCommand.mockResolvedValue({ exitCode: 0, result: "" });

      const hostile = 'main"; rm -rf / #';
      await executor.cloneRepo("https://github.com/foo/bar.git", "/repos/bar", {
        ref: hostile,
        password: "dummy_token",
      });

      const [cmd, , env] = cloneCall();
      // hostile value never appears in the command string; only as an env value
      expect(cmd).not.toContain("rm -rf");
      expect(env.GIT_REF).toBe(hostile);
    });

    it("defaults username to x-access-token", async () => {
      await executor.init();
      await executor.cloneRepo("https://github.com/foo/bar.git", "/repos/bar", {
        password: "dummy_token",
      });
      const [, , env] = cloneCall();
      expect(env.GIT_USERNAME).toBe("x-access-token");
    });

    it("clones a branch with --branch (no checkout step)", async () => {
      await executor.init();
      await executor.cloneRepo("https://github.com/foo/bar.git", "/repos/bar", {
        ref: "main",
        password: "dummy_token",
      });
      const [cmd, , env] = cloneCall();
      expect(cmd).toContain('--branch "$GIT_REF"');
      expect(cmd).not.toContain("checkout");
      expect(env.GIT_REF).toBe("main");
    });

    it("clones then checks out a full commit SHA (not --branch)", async () => {
      await executor.init();
      const sha = "29b242d1b96aab9ac17e37350e6c7dc54033f61b";
      await executor.cloneRepo("https://github.com/foo/bar.git", "/repos/bar", {
        ref: sha,
        password: "dummy_token",
      });
      const [cmd, , env] = cloneCall();
      expect(cmd).not.toContain("--branch");
      expect(cmd).toContain('checkout "$GIT_REF"');
      expect(env.GIT_REF).toBe(sha);
    });

    it("treats a short hex ref as a SHA (checkout, not --branch)", async () => {
      await executor.init();
      await executor.cloneRepo("https://github.com/foo/bar.git", "/repos/bar", {
        ref: "29b242d",
        password: "dummy_token",
      });
      const [cmd, , env] = cloneCall();
      expect(cmd).not.toContain("--branch");
      expect(cmd).toContain('checkout "$GIT_REF"');
      expect(env.GIT_REF).toBe("29b242d");
    });

    it("shallow-clones the default branch when no ref is given", async () => {
      await executor.init();
      await executor.cloneRepo("https://github.com/foo/bar.git", "/repos/bar", {
        password: "dummy_token",
      });
      const [cmd] = cloneCall();
      expect(cmd).toContain("--depth 1");
      expect(cmd).not.toContain("--branch");
      expect(cmd).not.toContain("checkout");
    });

    it("throws a redacted error when the clone fails", async () => {
      await executor.init();
      vi.clearAllMocks();
      // chmod + clone both return non-zero; only the clone's exit is checked.
      mockSandbox.process.executeCommand.mockResolvedValue({
        exitCode: 128,
        result: "fatal: could not read Password dummy_token",
      });

      await expect(
        executor.cloneRepo("https://github.com/foo/bar.git", "/repos/bar", {
          password: "dummy_token",
        }),
      ).rejects.toThrow(/git clone failed.*\[REDACTED\]/s);
    });
  });

  describe("hasNativeGit()", () => {
    it("returns true", () => {
      expect(executor.hasNativeGit()).toBe(true);
    });
  });

  describe("destroy()", () => {
    it("deletes sandbox and resets state", async () => {
      await executor.init();
      expect(executor.isReady()).toBe(true);

      await executor.destroy();

      expect(mockSandbox.delete).toHaveBeenCalled();
      expect(executor.isReady()).toBe(false);
    });

    it("no-ops if not initialized", async () => {
      await executor.destroy(); // should not throw
      expect(mockSandbox.delete).not.toHaveBeenCalled();
    });

    it("swallows errors during delete", async () => {
      await executor.init();
      mockSandbox.delete.mockRejectedValueOnce(new Error("network error"));

      await executor.destroy(); // should not throw
      expect(executor.isReady()).toBe(false);
    });
  });
  describe("dropIfGone()", () => {
    it("asks nothing before the sandbox exists", async () => {
      await expect(executor.dropIfGone()).resolves.toBe(false);
      expect(mockSandbox.refreshData).not.toHaveBeenCalled();
    });

    it("keeps a sandbox that is still running", async () => {
      await executor.init();

      await expect(executor.dropIfGone()).resolves.toBe(false);
      expect(mockSandbox.refreshData).toHaveBeenCalledTimes(1);
      expect(executor.isReady()).toBe(true);
    });

    it("forgets a sandbox Daytona no longer has, so the next init creates a new one", async () => {
      await executor.init();
      mockSandbox.refreshData.mockRejectedValueOnce(new MockNotFoundError("Sandbox not found"));

      await expect(executor.dropIfGone()).resolves.toBe(true);
      expect(executor.isReady()).toBe(false);
      await expect(executor.exec("ls")).rejects.toThrow("not initialized");

      await executor.init();
      expect(mockDaytona.create).toHaveBeenCalledTimes(2);
    });

    it("keeps reporting the loss until a new sandbox is created", async () => {
      await executor.init();
      mockSandbox.refreshData.mockRejectedValueOnce(new MockNotFoundError("Sandbox not found"));
      await expect(executor.dropIfGone()).resolves.toBe(true);

      // A turn that dropped it may fail before the model ever hears about it.
      await expect(executor.dropIfGone()).resolves.toBe(true);
      expect(mockSandbox.refreshData).toHaveBeenCalledTimes(1);

      await executor.init();
      await expect(executor.dropIfGone()).resolves.toBe(false);
    });

    it.each(["stopping", "stopped", "destroying", "destroyed"])(
      "forgets a sandbox Daytona reports as %s",
      async (state) => {
        await executor.init();
        mockSandbox.refreshData.mockImplementationOnce(async () => {
          mockSandbox.state = state;
        });

        await expect(executor.dropIfGone()).resolves.toBe(true);
        expect(executor.isReady()).toBe(false);
      },
    );

    it("keeps the sandbox when the lookup fails for another reason", async () => {
      await executor.init();
      mockSandbox.refreshData.mockRejectedValueOnce(new Error("socket hang up"));

      await expect(executor.dropIfGone()).resolves.toBe(false);
      expect(executor.isReady()).toBe(true);
    });

    it("keeps the sandbox when Daytona does not answer in time", async () => {
      vi.useFakeTimers();
      try {
        await executor.init();
        mockSandbox.refreshData.mockReturnValueOnce(new Promise(() => {}));

        const dropped = executor.dropIfGone();
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(dropped).resolves.toBe(false);
        expect(executor.isReady()).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("makes one lookup for every turn that gives up waiting on it", async () => {
      vi.useFakeTimers();
      try {
        await executor.init();
        let answer!: () => void;
        mockSandbox.refreshData.mockReturnValueOnce(
          new Promise<void>((resolve) => (answer = resolve)),
        );

        for (let turn = 0; turn < 3; turn++) {
          const dropped = executor.dropIfGone();
          await vi.advanceTimersByTimeAsync(5_000);
          await expect(dropped).resolves.toBe(false);
        }
        expect(mockSandbox.refreshData).toHaveBeenCalledTimes(1);

        // Once it has finished, the next turn asks again.
        answer();
        await vi.advanceTimersByTimeAsync(0);
        await expect(executor.dropIfGone()).resolves.toBe(false);
        expect(mockSandbox.refreshData).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("acts on the answer to a lookup an earlier turn gave up on", async () => {
      vi.useFakeTimers();
      try {
        await executor.init();
        let fail!: () => void;
        mockSandbox.refreshData.mockReturnValueOnce(
          new Promise<void>((_, reject) => {
            fail = () => reject(new MockNotFoundError("Sandbox not found"));
          }),
        );

        const gaveUp = executor.dropIfGone();
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(gaveUp).resolves.toBe(false);

        const waiting = executor.dropIfGone();
        fail();
        await expect(waiting).resolves.toBe(true);
        expect(mockSandbox.refreshData).toHaveBeenCalledTimes(1);
        expect(executor.isReady()).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("starts its own lookup once the pending one has hung for two minutes", async () => {
      vi.useFakeTimers();
      try {
        await executor.init();
        mockSandbox.refreshData.mockReturnValueOnce(new Promise(() => {}));
        for (let turn = 0; turn < 2; turn++) {
          const dropped = executor.dropIfGone();
          await vi.advanceTimersByTimeAsync(5_000);
          await expect(dropped).resolves.toBe(false);
        }
        expect(mockSandbox.refreshData).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(110_000);
        mockSandbox.refreshData.mockRejectedValueOnce(new MockNotFoundError("Sandbox not found"));
        const own = executor.dropIfGone();
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(own).resolves.toBe(true);
        expect(mockSandbox.refreshData).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("goes on sharing a lookup when the hung one before it answers late", async () => {
      vi.useFakeTimers();
      try {
        await executor.init();
        let answerLate!: () => void;
        mockSandbox.refreshData
          .mockReturnValueOnce(new Promise<void>((resolve) => (answerLate = resolve)))
          .mockReturnValueOnce(new Promise(() => {}));
        const first = executor.dropIfGone();
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(first).resolves.toBe(false);

        await vi.advanceTimersByTimeAsync(115_000);
        const second = executor.dropIfGone();
        answerLate();
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(second).resolves.toBe(false);

        const third = executor.dropIfGone();
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(third).resolves.toBe(false);
        expect(mockSandbox.refreshData).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("looks up the sandbox it holds, not one it replaced while a lookup was pending", async () => {
      vi.useFakeTimers();
      try {
        await executor.init();
        mockSandbox.refreshData.mockReturnValueOnce(new Promise(() => {}));
        const gaveUp = executor.dropIfGone();
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(gaveUp).resolves.toBe(false);

        const replacement = { ...mockSandbox, refreshData: vi.fn().mockResolvedValue(undefined) };
        mockDaytona.create.mockResolvedValueOnce(replacement);
        await executor.destroy();
        await executor.init();

        await expect(executor.dropIfGone()).resolves.toBe(false);
        expect(replacement.refreshData).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("leaves alone a sandbox created while it was asking", async () => {
      await executor.init();
      const replacement = { ...mockSandbox, refreshData: vi.fn() };
      let answer!: () => void;
      mockSandbox.refreshData.mockReturnValueOnce(
        new Promise<void>((_, reject) => {
          answer = () => reject(new MockNotFoundError("Sandbox not found"));
        }),
      );

      const dropped = executor.dropIfGone();
      // Another turn found the old one dead first and has already replaced it.
      mockDaytona.create.mockResolvedValueOnce(replacement);
      await executor.destroy();
      await executor.init();
      answer();

      await expect(dropped).resolves.toBe(false);
      expect(executor.isReady()).toBe(true);
    });
  });
});
