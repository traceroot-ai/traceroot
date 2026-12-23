import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";

// Mock the Daytona SDK
const mockSandbox = {
  id: "sbx-1",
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
};

const mockDaytona = {
  create: vi.fn().mockResolvedValue(mockSandbox),
};

vi.mock("@daytonaio/sdk", () => ({
  // A function (not an arrow) so vitest 4 can construct it with `new`.
  Daytona: vi.fn(function Daytona() {
    return mockDaytona;
  }),
}));

import { DaytonaExecutor } from "../daytona.js";

describe("DaytonaExecutor", () => {
  let executor: DaytonaExecutor;

  beforeEach(() => {
    vi.clearAllMocks();
    executor = new DaytonaExecutor();

    // Default mock returns
    mockSandbox.getWorkDir.mockResolvedValue("/home/daytona");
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
    const lookup = vi.fn<typeof fetch>();
    const answer = (status: number, body: unknown = {}) =>
      new Response(JSON.stringify(body), { status });

    beforeEach(() => {
      // Reset, not only cleared: a failing test can leave answers queued.
      lookup.mockReset().mockImplementation(async () => answer(200, { state: "started" }));
      vi.stubGlobal("fetch", lookup);
      vi.stubEnv("DAYTONA_API_KEY", "test-key");
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    });

    it("asks nothing before the sandbox exists", async () => {
      await expect(executor.dropIfGone()).resolves.toBe(false);
      expect(lookup).not.toHaveBeenCalled();
    });

    it("keeps a sandbox that is still running", async () => {
      await executor.init();

      await expect(executor.dropIfGone()).resolves.toBe(false);
      expect(lookup).toHaveBeenCalledExactlyOnceWith(
        "https://app.daytona.io/api/sandbox/sbx-1",
        expect.objectContaining({ headers: { Authorization: "Bearer test-key" } }),
      );
      expect(executor.isReady()).toBe(true);
    });

    it("keeps a sandbox in an error state, which going idle doesn't cause", async () => {
      await executor.init();
      lookup.mockResolvedValueOnce(answer(200, { state: "error" }));

      await expect(executor.dropIfGone()).resolves.toBe(false);
      expect(executor.isReady()).toBe(true);
    });

    it("never logs the key, even one with a line break that fetch would refuse", async () => {
      vi.stubEnv("DAYTONA_API_KEY", "test\nkey\n");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await executor.init();
        // What fetch does with its headers before it sends anything.
        lookup.mockImplementationOnce(async (_url, init) => {
          expect(new Headers(init!.headers).get("authorization")).toBe("Bearer testkey");
          throw new TypeError("fetch failed");
        });

        await expect(executor.dropIfGone()).resolves.toBe(false);
        expect(warn).toHaveBeenCalledOnce();
        expect(warn.mock.calls.flat().map(String).join(" ")).toContain("TypeError");
      } finally {
        warn.mockRestore();
      }
    });

    it("forgets a sandbox Daytona no longer has, so the next init creates a new one", async () => {
      await executor.init();
      lookup.mockResolvedValueOnce(answer(404));

      await expect(executor.dropIfGone()).resolves.toBe(true);
      expect(executor.isReady()).toBe(false);
      await expect(executor.exec("ls")).rejects.toThrow("not initialized");

      await executor.init();
      expect(mockDaytona.create).toHaveBeenCalledTimes(2);
    });

    it("keeps reporting the loss until a new sandbox is created", async () => {
      await executor.init();
      lookup.mockResolvedValueOnce(answer(404));
      await expect(executor.dropIfGone()).resolves.toBe(true);

      // A turn that dropped it may fail before the model ever hears about it.
      await expect(executor.dropIfGone()).resolves.toBe(true);
      expect(lookup).toHaveBeenCalledTimes(1);

      await executor.init();
      await expect(executor.dropIfGone()).resolves.toBe(false);
    });

    it.each(["stopping", "stopped", "destroying", "destroyed"])(
      "forgets a sandbox Daytona reports as %s",
      async (state) => {
        await executor.init();
        lookup.mockResolvedValueOnce(answer(200, { state }));

        await expect(executor.dropIfGone()).resolves.toBe(true);
        expect(executor.isReady()).toBe(false);
      },
    );

    it.each([
      ["an HTTP 401", () => answer(401)],
      ["an HTTP 429", () => answer(429)],
      ["an HTTP 503", () => answer(503)],
      ["an empty body", () => new Response("")],
      ["a web page", () => new Response("<html>maintenance</html>")],
      ["a body that isn't a sandbox", () => answer(200, {})],
      ["a null body", () => answer(200, null)],
    ])("keeps the sandbox on %s, and still asks about it next time", async (_, bad) => {
      await executor.init();
      lookup.mockResolvedValueOnce(bad());
      await expect(executor.dropIfGone()).resolves.toBe(false);
      expect(executor.isReady()).toBe(true);

      lookup.mockResolvedValueOnce(answer(404));
      await expect(executor.dropIfGone()).resolves.toBe(true);
      expect(lookup.mock.calls.map(([url]) => url)).toEqual([
        "https://app.daytona.io/api/sandbox/sbx-1",
        "https://app.daytona.io/api/sandbox/sbx-1",
      ]);
    });

    it("keeps the sandbox when the lookup can't reach Daytona", async () => {
      await executor.init();
      lookup.mockRejectedValueOnce(new TypeError("fetch failed"));

      await expect(executor.dropIfGone()).resolves.toBe(false);
      expect(executor.isReady()).toBe(true);
    });

    it("cancels a lookup Daytona does not answer within five seconds", async () => {
      const timer = new AbortController();
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(timer.signal);
      try {
        await executor.init();
        lookup.mockImplementationOnce(
          (_url, init) =>
            new Promise((_, reject) => {
              const signal = init!.signal!;
              signal.addEventListener("abort", () => reject(signal.reason));
            }),
        );

        const dropped = executor.dropIfGone();
        expect(timeout).toHaveBeenCalledExactlyOnceWith(5_000);
        expect(lookup.mock.calls[0]![1]!.signal).toBe(timer.signal);
        timer.abort();
        await expect(dropped).resolves.toBe(false);
        expect(executor.isReady()).toBe(true);
      } finally {
        timeout.mockRestore();
      }
    });

    it("leaves alone a sandbox created while the lookup was pending", async () => {
      await executor.init();
      let found!: (response: Response) => void;
      lookup.mockReturnValueOnce(new Promise((resolve) => (found = resolve)));

      const dropped = executor.dropIfGone();
      mockDaytona.create.mockResolvedValueOnce({ ...mockSandbox, id: "sbx-2" });
      await executor.destroy();
      await executor.init();
      found(answer(404));

      await expect(dropped).resolves.toBe(false);
      expect(executor.isReady()).toBe(true);
    });

    it("reports no loss for a sandbox destroyed while the lookup was pending", async () => {
      await executor.init();
      let found!: (response: Response) => void;
      lookup.mockReturnValueOnce(new Promise((resolve) => (found = resolve)));

      const dropped = executor.dropIfGone();
      await executor.destroy();
      found(answer(404));

      await expect(dropped).resolves.toBe(false);
      await expect(executor.dropIfGone()).resolves.toBe(false);
    });

    describe("through a proxy", () => {
      const PROXY_VARIABLES = ["http_proxy", "https_proxy", "all_proxy", "no_proxy"];
      // A fresh module per case: the proxy setting is read once per process.
      async function executorWith(env: Record<string, string>) {
        for (const name of PROXY_VARIABLES) {
          vi.stubEnv(name, "");
          vi.stubEnv(name.toUpperCase(), "");
        }
        for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
        vi.resetModules();
        const { DaytonaExecutor: Fresh } = await import("../daytona.js");
        const fresh = new Fresh();
        await fresh.init();
        return fresh;
      }
      // A loopback proxy that records each tunnel and its login, and answers it
      // with `onTunnel`.
      async function loopbackProxy(onTunnel: (socket: Socket) => void) {
        const tunnels: string[] = [];
        const logins: (string | undefined)[] = [];
        const proxy = createServer();
        proxy.on("connect", (req, socket) => {
          tunnels.push(req.url ?? "");
          logins.push(req.headers["proxy-authorization"]);
          onTunnel(socket);
        });
        await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
        const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
        return { url, tunnels, logins, close: () => proxy.close() };
      }
      const P = "http://proxy.example:3128";

      // What the SDK's HTTP client does for app.daytona.io with each setting.
      it.each([
        [{ HTTPS_PROXY: P }, true],
        [{ https_proxy: P }, true],
        [{ HTTPS_PROXY: P, https_proxy: "" }, true],
        [{ ALL_PROXY: P }, true],
        [{ HTTP_PROXY: P }, false],
        [{ HTTPS_PROXY: P, NO_PROXY: "app.daytona.io" }, false],
        [{ HTTPS_PROXY: P, NO_PROXY: ".daytona.io" }, false],
        [{ HTTPS_PROXY: P, NO_PROXY: "daytona.io" }, true],
        [{ HTTPS_PROXY: P, no_proxy: "", NO_PROXY: "app.daytona.io" }, false],
        [{ HTTPS_PROXY: P, NO_PROXY: "*" }, false],
        [{}, false],
      ])("with %j, goes through a proxy: %s, as the SDK does", async (env, proxied) => {
        const fresh = await executorWith(env);
        lookup.mockResolvedValueOnce(answer(404));

        await expect(fresh.dropIfGone()).resolves.toBe(true);
        const dispatcher = (lookup.mock.calls[0]![1] as { dispatcher?: object }).dispatcher;
        expect(dispatcher?.constructor.name).toBe(proxied ? "ProxyAgent" : undefined);
      });

      it("opens its tunnel to Daytona through the proxy", async () => {
        const proxy = await loopbackProxy((socket) => socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"));
        try {
          vi.unstubAllGlobals();
          const fresh = await executorWith({ HTTPS_PROXY: proxy.url });

          await expect(fresh.dropIfGone()).resolves.toBe(false);
          expect(proxy.tunnels).toEqual(["app.daytona.io:443"]);
        } finally {
          proxy.close();
        }
      });

      it("tries the tunnel once when the proxy keeps closing it", async () => {
        const proxy = await loopbackProxy((socket) => socket.destroy());
        try {
          vi.unstubAllGlobals();
          const fresh = await executorWith({ HTTPS_PROXY: proxy.url });
          const started = Date.now();

          await expect(fresh.dropIfGone()).resolves.toBe(false);
          expect(proxy.tunnels).toHaveLength(1);
          expect(Date.now() - started).toBeLessThan(2_000);
        } finally {
          proxy.close();
        }
      });

      // The SDK's client sends the user name and password as written, and only
      // needs a user name to send them.
      it.each([
        ["user@", "user:"],
        ["user:@", "user:"],
        ["user:pw@", "user:pw"],
        ["us%40er:p%3Aw@", "us%40er:p%3Aw"],
        [":pw@", undefined],
        ["", undefined],
      ])("logs in to a proxy given as http://%s… as the SDK does", async (credentials, login) => {
        const proxy = await loopbackProxy((socket) => socket.end("HTTP/1.1 407 Login\r\n\r\n"));
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
          vi.unstubAllGlobals();
          const setting = proxy.url.replace("//", `//${credentials}`);
          const fresh = await executorWith({ HTTPS_PROXY: setting });

          await expect(fresh.dropIfGone()).resolves.toBe(false);
          const header = login && `Basic ${Buffer.from(login).toString("base64")}`;
          expect(proxy.logins).toEqual([header]);
          // The warning says why, and carries neither the setting nor the login.
          const logged = warn.mock.calls.flat().map(String).join(" ");
          expect(logged).toContain("connecting to Daytona through the proxy failed");
          expect(logged).not.toContain(setting);
          if (header) expect(logged).not.toContain(header.slice("Basic ".length));
        } finally {
          warn.mockRestore();
          proxy.close();
        }
      });

      it("uses a proxy given with a path or a query, as the SDK does", async () => {
        const proxy = await loopbackProxy((socket) => socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"));
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
          vi.unstubAllGlobals();
          const fresh = await executorWith({ HTTPS_PROXY: `${proxy.url}/some/path?x=1` });

          await expect(fresh.dropIfGone()).resolves.toBe(false);
          await expect(fresh.dropIfGone()).resolves.toBe(false);
          expect(proxy.tunnels).toEqual(["app.daytona.io:443", "app.daytona.io:443"]);
          expect(warn.mock.calls.flat().join(" ")).not.toContain("can't be used");
        } finally {
          warn.mockRestore();
          proxy.close();
        }
      });

      // "answer" accepts the tunnel and then never completes the TLS handshake.
      it.each(["no answer", "answer"])(
        "lets go of a tunnel the proxy accepts with %s, once the lookup gives up",
        async (reply) => {
          let held = 0;
          const proxy = await loopbackProxy((socket) => {
            held += 1;
            // Read what the client sends, or its end would never be seen.
            socket.on("end", () => (held -= 1)).resume();
            if (reply === "answer") socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
          });
          const timer = new AbortController();
          const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timer.signal);
          try {
            vi.unstubAllGlobals();
            const fresh = await executorWith({ HTTPS_PROXY: proxy.url });
            const dropped = fresh.dropIfGone();
            await vi.waitFor(() => expect(proxy.tunnels).toHaveLength(1));
            timer.abort(new DOMException("timed out", "TimeoutError"));

            await expect(dropped).resolves.toBe(false);
            await vi.waitFor(() => expect(held).toBe(0));
            expect(proxy.tunnels).toHaveLength(1);
          } finally {
            timeout.mockRestore();
            proxy.close();
          }
        },
      );

      it("never logs a proxy setting it can't parse, and says so once", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        // Made up, and joined here so secret scanners don't read it as a real
        // credential. The port is out of range, so the URL can't be parsed.
        const password = "S3CRET";
        try {
          const fresh = await executorWith({
            HTTPS_PROXY: "http://user:" + password + "@127.0.0.1:99999",
          });

          await expect(fresh.dropIfGone()).resolves.toBe(false);
          await expect(fresh.dropIfGone()).resolves.toBe(false);
          expect(lookup).not.toHaveBeenCalled();
          expect(warn).toHaveBeenCalledOnce();
          expect(String(warn.mock.calls[0]![0])).toContain("can't be parsed");
          expect(warn.mock.calls.flat().map(String).join(" ")).not.toContain(password);
        } finally {
          warn.mockRestore();
        }
      });
    });
  });
});
