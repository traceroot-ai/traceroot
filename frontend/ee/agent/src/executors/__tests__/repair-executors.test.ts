import { EventEmitter } from "events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawnMock = vi.fn();
const execFileMock = vi.fn();
vi.mock("child_process", () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
  execFile: (...args: unknown[]) => execFileMock(...args),
}));

const mockSandbox = {
  id: "sbx-1",
  process: { executeCommand: vi.fn() },
  fs: { uploadFile: vi.fn(), downloadFile: vi.fn() },
  refreshActivity: vi.fn(),
  delete: vi.fn(),
  axiosInstance: { defaults: {} as { maxContentLength?: number } },
};
const mockDaytona = { create: vi.fn(), list: vi.fn() };
vi.mock("@daytonaio/sdk", () => ({
  Daytona: vi.fn(function Daytona() {
    return mockDaytona;
  }),
}));
vi.mock("smolmachines", () => ({ Machine: { create: vi.fn() } }));

const { DockerExecutor, listRepairContainers, removeRepairContainer } =
  await import("../docker.js");
const { DaytonaExecutor, listRepairSandboxes } = await import("../daytona.js");
const { SmolExecutor } = await import("../smol.js");
const { createExecutor, createRepairExecutor, REPAIR_DOCKER_ALLOWED, repairSandboxProvider } =
  await import("../index.js");
/** The setting tests need before a repair attempt may use Docker. */
const DOCKER_IN_TESTS = { SANDBOX_PROVIDER: "docker", [REPAIR_DOCKER_ALLOWED]: "test" };
const {
  REPAIR_NODE_IMAGE,
  REPAIR_NODE_VERSION,
  repairDeploymentId,
  RepairUnsupportedError,
  repairAutoStopMinutes,
  validateRepairProfile,
} = await import("../repair-profile.js");
type Profile = import("../repair-profile.js").RepairSandboxProfile;

function profile(overrides: Partial<Profile> = {}): Profile {
  return {
    attemptId: "att_123",
    kind: "reproduction",
    image: REPAIR_NODE_IMAGE,
    nodeVersion: REPAIR_NODE_VERSION,
    npmMajor: 11,
    deadlineMs: 20 * 60_000,
    network: "open",
    networkTier: "unknown",
    ownerId: "instance-1",
    deploymentId: "dep-a",
    ...overrides,
  };
}

type FakeChild = EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: EventEmitter & { end: (data?: Buffer) => void; written: Buffer[] };
  kill: (signal?: string) => void;
  killed: string[];
};

/** A spawn() stub that emits `chunks` on stdout and exits with `code`. */
function fakeChild(chunks: Buffer[] = [], code = 0, stderr = ""): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  const stdin = new EventEmitter() as FakeChild["stdin"];
  stdin.written = [];
  stdin.end = (data?: Buffer) => {
    if (data) stdin.written.push(Buffer.from(data));
  };
  child.stdin = stdin;
  child.killed = [];
  child.kill = (signal?: string) => {
    child.killed.push(signal ?? "SIGTERM");
  };
  setImmediate(() => {
    for (const chunk of chunks) child.stdout.emit("data", chunk);
    if (stderr) child.stderr.emit("data", Buffer.from(stderr));
    child.emit("close", code);
  });
  return child;
}

function stubExecFile(stdout = "container123\n") {
  execFileMock.mockImplementation((_cmd: string, _args: string[], cb: unknown) => {
    (cb as (e: null, r: { stdout: string; stderr: string }) => void)(null, { stdout, stderr: "" });
  });
}

function runArgs(): string[] {
  return execFileMock.mock.calls.find((c) => (c[1] as string[])[0] === "run")![1] as string[];
}

beforeEach(() => {
  spawnMock.mockReset();
  execFileMock.mockReset();
  vi.clearAllMocks();
  mockDaytona.create.mockResolvedValue(mockSandbox);
  mockSandbox.process.executeCommand.mockResolvedValue({ exitCode: 0, result: "" });
  mockSandbox.refreshActivity.mockResolvedValue(undefined);
  mockSandbox.axiosInstance.defaults = {};
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ordinary session sandboxes keep their defaults", () => {
  it("Docker: ubuntu image, session labels and name, tools installed, no network flag", async () => {
    stubExecFile();
    spawnMock.mockImplementation(() => fakeChild());
    const executor = createExecutor(
      { sessionId: "s1", ownerId: "o1" },
      {
        SANDBOX_PROVIDER: "docker",
      },
    );
    expect(executor).toBeInstanceOf(DockerExecutor);
    await executor.init();

    const args = runArgs();
    expect(args).toContain("ubuntu:24.04");
    expect(args.find((a) => a.startsWith("traceroot-sandbox-"))).toBeDefined();
    expect(args).toContain("traceroot.session=s1");
    expect(args).not.toContain("--network");
    expect(args.join(" ")).not.toContain("traceroot.repair");
    const commands = spawnMock.mock.calls.map((c) => (c[1] as string[]).join(" "));
    expect(commands.some((c) => c.includes("apt-get"))).toBe(true);
  });

  it("Daytona: ubuntu, ephemeral, 15-minute auto-stop and the session label", async () => {
    const executor = createExecutor({}, { SANDBOX_PROVIDER: "daytona" });
    expect(executor).toBeInstanceOf(DaytonaExecutor);
    await executor.init();
    expect(mockDaytona.create).toHaveBeenCalledWith(
      {
        image: "ubuntu:24.04",
        ephemeral: true,
        autoStopInterval: 15,
        labels: { "traceroot.session": "true" },
      },
      { timeout: 60 },
    );
    expect(mockSandbox.axiosInstance.defaults).toEqual({});
  });

  it("Daytona: an ordinary command refreshes no activity", async () => {
    vi.useFakeTimers();
    const executor = new DaytonaExecutor({ heartbeatMs: 1_000 });
    await executor.init();
    let finish!: (value: unknown) => void;
    mockSandbox.process.executeCommand.mockImplementationOnce(
      () => new Promise((resolve) => (finish = resolve)),
    );
    const running = executor.exec("sleep 100");
    await vi.advanceTimersByTimeAsync(5_000);
    finish({ exitCode: 0, result: "" });
    await running;
    expect(mockSandbox.refreshActivity).not.toHaveBeenCalled();
  });

  it("Smol: still created for ordinary sessions", () => {
    expect(createExecutor({}, { SANDBOX_PROVIDER: "smol" })).toBeInstanceOf(SmolExecutor);
  });
});

describe("repair profile validation", () => {
  it("accepts the pinned default", () => {
    expect(validateRepairProfile(profile())).toBeTruthy();
  });

  it.each([
    ["a tag-only image", { image: "node:24-bookworm-slim" }],
    ["latest", { image: "node:latest" }],
    ["a short digest", { image: "node@sha256:abc" }],
    ["a node range", { nodeVersion: "24" }],
    ["a bad attempt id", { attemptId: "../etc" }],
    ["a zero deadline", { deadlineMs: 0 }],
    ["an unknown kind", { kind: "shell" as Profile["kind"] }],
    ["an unknown network", { network: "host" as Profile["network"] }],
    ["a zero npm major", { npmMajor: 0 }],
  ])("refuses %s", (_label, overrides) => {
    expect(() => validateRepairProfile(profile(overrides))).toThrow(RepairUnsupportedError);
  });

  it("sets Daytona's auto-stop above the attempt deadline", () => {
    expect(repairAutoStopMinutes(20 * 60_000) * 60_000).toBeGreaterThan(20 * 60_000);
    expect(repairAutoStopMinutes(61_000) * 60_000).toBeGreaterThan(61_000);
  });
});

describe("createRepairExecutor", () => {
  it.each(["smol", "boxlite", "something-new"])(
    "fails closed on %s instead of falling back",
    (provider) => {
      expect(() =>
        createRepairExecutor({ repair: profile() }, { SANDBOX_PROVIDER: provider }),
      ).toThrow(RepairUnsupportedError);
    },
  );

  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["any other value", "yes"],
  ])("refuses Docker when the test-only setting is %s", (_label, value) => {
    const env: NodeJS.ProcessEnv = { SANDBOX_PROVIDER: "docker" };
    if (value !== undefined) env[REPAIR_DOCKER_ALLOWED] = value;
    let refusal: unknown;
    try {
      createRepairExecutor({ repair: profile() }, env);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(RepairUnsupportedError);
    // An attempt shows this reason, so it names the supported provider, not the test-only setting.
    expect((refusal as Error).message).toMatch(/need the Daytona sandbox provider/);
    expect((refusal as Error).message).not.toContain(REPAIR_DOCKER_ALLOWED);
    expect(() => repairSandboxProvider(env)).toThrow(RepairUnsupportedError);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it.each([
    ["an empty", ""],
    ["a spaced", "prod eu"],
    ["an overlong", "d".repeat(64)],
  ])("refuses %s deployment id", (_label, deploymentId) => {
    expect(() =>
      createRepairExecutor({ repair: profile({ deploymentId }) }, DOCKER_IN_TESTS),
    ).toThrow(RepairUnsupportedError);
  });

  it("allows Docker when the test-only setting is `test`", () => {
    expect(createRepairExecutor({ repair: profile() }, DOCKER_IN_TESTS)).toBeInstanceOf(
      DockerExecutor,
    );
  });

  it("refuses an unpinned image before any sandbox is created", () => {
    expect(() =>
      createRepairExecutor({ repair: profile({ image: "node:24" }) }, DOCKER_IN_TESTS),
    ).toThrow(RepairUnsupportedError);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("Docker: pinned image, repair prefix and labels, no session label, no installs", async () => {
    stubExecFile();
    const executor = createRepairExecutor(
      {
        repair: profile({ network: "none" }),
        extraLabels: { "traceroot.run": "t1" },
      },
      DOCKER_IN_TESTS,
    );
    expect(executor.repair.attemptId).toBe("att_123");
    await executor.init();

    const args = runArgs();
    const name = args[args.indexOf("--name") + 1];
    expect(name.startsWith("traceroot-repair-att_123-reproduction-")).toBe(true);
    // The ordinary reclaimer lists `--filter name=traceroot-sandbox-`, a substring match.
    expect(name).not.toContain("traceroot-sandbox-");
    const labels = args.filter((_, i) => args[i - 1] === "--label");
    expect(labels).toEqual(
      expect.arrayContaining([
        "traceroot.run=t1",
        "traceroot.repair=1",
        "traceroot.repair.attempt=att_123",
        "traceroot.repair.kind=reproduction",
        "traceroot.repair.owner=instance-1",
        "traceroot.repair.deployment=dep-a",
      ]),
    );
    expect(
      labels.some((l) => l.startsWith("traceroot.session") || l.startsWith("traceroot.sandbox")),
    ).toBe(false);
    expect(args).toContain(REPAIR_NODE_IMAGE);
    expect(args.slice(args.indexOf("--network"), args.indexOf("--network") + 2)).toEqual([
      "--network",
      "none",
    ]);
    expect(args).not.toContain("-e");
    // Nothing is installed at runtime; the pinned image is what runs.
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("Docker: runs repair containers with pids, memory and CPU limits and no-new-privileges", async () => {
    stubExecFile();
    await createRepairExecutor({ repair: profile() }, DOCKER_IN_TESTS).init();
    const defaults = runArgs();
    const value = (flag: string) => defaults[defaults.indexOf(flag) + 1];
    expect(value("--pids-limit")).toBe("512");
    expect(value("--memory")).toBe("4096m");
    expect(value("--cpus")).toBe("2");
    expect(value("--security-opt")).toBe("no-new-privileges");

    execFileMock.mockReset();
    stubExecFile();
    await createRepairExecutor(
      { repair: profile({ limits: { pids: 64, memoryMb: 512, cpus: 1 } }) },
      DOCKER_IN_TESTS,
    ).init();
    const custom = runArgs();
    expect(custom[custom.indexOf("--pids-limit") + 1]).toBe("64");
    expect(custom[custom.indexOf("--memory") + 1]).toBe("512m");
    expect(custom[custom.indexOf("--cpus") + 1]).toBe("1");
    // Flags come before the image; everything after it is the container's command.
    expect(custom.indexOf("--security-opt")).toBeLessThan(custom.indexOf(REPAIR_NODE_IMAGE));
  });

  it("Docker: an open repair network adds no network flag", async () => {
    stubExecFile();
    await createRepairExecutor({ repair: profile() }, DOCKER_IN_TESTS).init();
    expect(runArgs()).not.toContain("--network");
  });

  it("Daytona: pinned image, repair labels, auto-stop above the deadline, no env or network", async () => {
    const executor = createRepairExecutor({ repair: profile() }, { SANDBOX_PROVIDER: "daytona" });
    await executor.init();
    const [params, options] = mockDaytona.create.mock.calls[0] as [
      Record<string, unknown>,
      unknown,
    ];
    expect(params).toEqual({
      image: REPAIR_NODE_IMAGE,
      ephemeral: true,
      autoStopInterval: repairAutoStopMinutes(20 * 60_000),
      labels: {
        "traceroot.repair": "1",
        "traceroot.repair.attempt": "att_123",
        "traceroot.repair.kind": "reproduction",
        "traceroot.repair.owner": "instance-1",
        "traceroot.repair.deployment": "dep-a",
      },
    });
    expect((params.autoStopInterval as number) * 60_000).toBeGreaterThan(20 * 60_000);
    expect(params).not.toHaveProperty("envVars");
    expect(params).not.toHaveProperty("networkBlockAll");
    expect(params).not.toHaveProperty("networkAllowList");
    expect(options).toEqual({ timeout: 120 });
    const commands = mockSandbox.process.executeCommand.mock.calls.map((c) => c[0] as string);
    expect(commands.some((c) => c.includes("apt-get"))).toBe(false);
  });

  it("Daytona: deletes the sandbox when repair setup fails", async () => {
    mockSandbox.process.executeCommand.mockResolvedValueOnce({ exitCode: 1, result: "no space" });
    const executor = createRepairExecutor({ repair: profile() }, { SANDBOX_PROVIDER: "daytona" });
    await expect(executor.init()).rejects.toThrow(/no space/);
    expect(mockSandbox.delete).toHaveBeenCalledTimes(1);
    expect(executor.isReady()).toBe(false);
  });
});

describe("Daytona repair auto-stop", () => {
  it("refreshes activity while a command longer than the auto-stop interval runs, then stops", async () => {
    vi.useFakeTimers();
    // A one-minute deadline gives a six-minute auto-stop; the command runs for ten.
    const executor = new DaytonaExecutor({ repair: profile({ deadlineMs: 60_000 }) });
    await executor.init();
    let finish!: (value: unknown) => void;
    mockSandbox.process.executeCommand.mockImplementationOnce(
      () => new Promise((resolve) => (finish = resolve)),
    );
    const running = executor.exec("node long-task.js", { timeout: 900 });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const refreshes = mockSandbox.refreshActivity.mock.calls.length;
    // At least once per auto-stop third, so it never goes a whole interval without one.
    expect(refreshes).toBeGreaterThanOrEqual(5);
    finish({ exitCode: 0, result: "done" });
    await expect(running).resolves.toMatchObject({ code: 0 });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(mockSandbox.refreshActivity.mock.calls.length).toBe(refreshes);
  });

  it("stops refreshing when the command fails", async () => {
    vi.useFakeTimers();
    const executor = new DaytonaExecutor({ repair: profile(), heartbeatMs: 1_000 });
    await executor.init();
    mockSandbox.process.executeCommand.mockRejectedValueOnce(new Error("toolbox gone"));
    await expect(executor.exec("true")).rejects.toThrow(/toolbox gone/);
    const before = mockSandbox.refreshActivity.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mockSandbox.refreshActivity.mock.calls.length).toBe(before);
  });

  it("keeps the command going when a refresh fails", async () => {
    vi.useFakeTimers();
    mockSandbox.refreshActivity.mockRejectedValue(new Error("rate limited"));
    const executor = new DaytonaExecutor({ repair: profile(), heartbeatMs: 1_000 });
    await executor.init();
    let finish!: (value: unknown) => void;
    mockSandbox.process.executeCommand.mockImplementationOnce(
      () => new Promise((resolve) => (finish = resolve)),
    );
    const running = executor.exec("true");
    await vi.advanceTimersByTimeAsync(3_000);
    finish({ exitCode: 0, result: "" });
    await expect(running).resolves.toMatchObject({ code: 0 });
  });
});

describe("Docker byte transfer", () => {
  async function readyDocker() {
    stubExecFile("cid\n");
    const executor = new DockerExecutor({ repair: profile() });
    await executor.init();
    return executor;
  }

  it("writes through stdin with the path as an argument, never in the script", async () => {
    const executor = await readyDocker();
    const child = fakeChild();
    spawnMock.mockReturnValueOnce(child);
    const data = Buffer.from([0, 1, 2, 0xff, 0, 0x41]);
    const path = "/workspace/it's $(rm -rf /).bin";
    await executor.writeBytes(path, data);

    const argv = spawnMock.mock.calls[0][1] as string[];
    expect(argv).toEqual(["exec", "-i", "cid", "sh", "-c", 'cat > "$1"', "sh", path]);
    expect(Buffer.concat(child.stdin.written).equals(data)).toBe(true);
  });

  it("fails a write the sandbox refuses", async () => {
    const executor = await readyDocker();
    spawnMock.mockReturnValueOnce(
      fakeChild([], 1, "sh: cannot create /ro/x: Read-only file system"),
    );
    await expect(executor.writeBytes("/ro/x", Buffer.from("x"))).rejects.toThrow(/Read-only/);
  });

  it("keeps a multi-byte character split across two reads intact", async () => {
    const executor = await readyDocker();
    const text = "a".repeat(65_535) + "é" + "b";
    const bytes = Buffer.from(text, "utf8");
    // The 2-byte é straddles the 64 KiB boundary.
    spawnMock.mockReturnValueOnce(fakeChild([bytes.subarray(0, 65_536), bytes.subarray(65_536)]));
    const read = await executor.readBytes("/workspace/x", 1 << 20);
    expect(read.equals(bytes)).toBe(true);
    expect(read.toString("utf8")).toBe(text);
    expect(spawnMock.mock.calls[0][1]).toEqual(["exec", "cid", "cat", "--", "/workspace/x"]);
  });

  it("fails rather than truncates a file over the limit", async () => {
    const executor = await readyDocker();
    const child = fakeChild([Buffer.alloc(600), Buffer.alloc(600)]);
    spawnMock.mockReturnValueOnce(child);
    await expect(executor.readBytes("/workspace/big", 1_000)).rejects.toThrow(/larger than 1000/);
    expect(child.killed).toContain("SIGKILL");
  });

  it("fails a read of a missing file", async () => {
    const executor = await readyDocker();
    spawnMock.mockReturnValueOnce(fakeChild([], 1, "cat: /nope: No such file"));
    await expect(executor.readBytes("/nope", 10)).rejects.toThrow(/No such file/);
  });

  /** A child that never exits on its own; `kill` ends it as a signal would. */
  function hangingChild(): FakeChild {
    const child = new EventEmitter() as FakeChild;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const stdin = new EventEmitter() as FakeChild["stdin"];
    stdin.written = [];
    stdin.end = () => {};
    child.stdin = stdin;
    child.killed = [];
    child.kill = (signal?: string) => {
      child.killed.push(signal ?? "SIGTERM");
      queueMicrotask(() => child.emit("close", null));
    };
    return child;
  }

  it("stops a read that takes longer than 120 s and fails it", async () => {
    const executor = await readyDocker();
    vi.useFakeTimers();
    const child = hangingChild();
    spawnMock.mockReturnValueOnce(child);
    const read = executor.readBytes("/workspace/slow", 1024);
    const outcome = expect(read).rejects.toThrow(/exit 124\): timed out after 120000ms/);
    await vi.advanceTimersByTimeAsync(119_999);
    expect(child.killed).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await outcome;
    expect(child.killed).toEqual(["SIGKILL"]);
  });

  it("stops a write that takes longer than 120 s and fails it", async () => {
    const executor = await readyDocker();
    vi.useFakeTimers();
    const child = hangingChild();
    spawnMock.mockReturnValueOnce(child);
    const write = executor.writeBytes("/workspace/slow", Buffer.from("x"));
    const outcome = expect(write).rejects.toThrow(/exit 124\): timed out after 120000ms/);
    await vi.advanceTimersByTimeAsync(120_000);
    await outcome;
    expect(child.killed).toEqual(["SIGKILL"]);
  });

  it("refuses transfers before init", async () => {
    const executor = new DockerExecutor({ repair: profile() });
    await expect(executor.readBytes("/x", 1)).rejects.toThrow(/not initialized/);
    await expect(executor.writeBytes("/x", Buffer.alloc(1))).rejects.toThrow(/not initialized/);
  });
});

describe("Daytona byte transfer", () => {
  /**
   * Answer the executor's chunked reads from `file` the way the sandbox's
   * `tail -c +FROM | head -c LEN | base64` would, and count the bytes served.
   */
  function serveFile(file: Buffer) {
    const served = { bytes: 0, calls: 0 };
    mockSandbox.process.executeCommand.mockImplementation(
      async (_command: string, _cwd: unknown, env?: Record<string, string>) => {
        if (!env?.TR_PATH) return { exitCode: 0, result: "" };
        const from = Number(env.TR_FROM) - 1;
        const chunk = file.subarray(from, from + Number(env.TR_LEN));
        served.bytes += chunk.length;
        served.calls += 1;
        return { exitCode: 0, result: chunk.toString("base64") };
      },
    );
    return served;
  }

  it("uploads Buffers unchanged, without copying them", async () => {
    const executor = new DaytonaExecutor({ repair: profile() });
    await executor.init();
    const data = Buffer.from([0, 0xc3, 0, 0xa9, 0xff]);
    await executor.writeBytes("/workspace/b", data);
    const [uploaded, path] = mockSandbox.fs.uploadFile.mock.calls[0] as [Buffer, string];
    expect(path).toBe("/workspace/b");
    expect(uploaded).toBe(data);
  });

  it("reads a file larger than one chunk byte for byte, without the whole-file download", async () => {
    const executor = new DaytonaExecutor({ repair: profile() });
    await executor.init();
    const file = Buffer.alloc(500 * 1024);
    for (let i = 0; i < file.length; i += 1) file[i] = (i * 31) % 256;
    const served = serveFile(file);
    const read = await executor.readBytes("/workspace/big", file.length);
    expect(read.equals(file)).toBe(true);
    expect(served.calls).toBeGreaterThan(1);
    expect(mockSandbox.fs.downloadFile).not.toHaveBeenCalled();
  });

  it("stops after maxBytes + 1 bytes of a file that is larger, or grew after it was measured", async () => {
    const executor = new DaytonaExecutor({ repair: profile() });
    await executor.init();
    const served = serveFile(Buffer.alloc(5 * 1024 * 1024, 0x41));
    await expect(executor.readBytes("/workspace/grown", 1000)).rejects.toThrow(/larger than 1000/);
    expect(served.bytes).toBe(1001);
  });

  it("reads an empty file", async () => {
    const executor = new DaytonaExecutor({ repair: profile() });
    await executor.init();
    serveFile(Buffer.alloc(0));
    expect((await executor.readBytes("/workspace/empty", 0)).length).toBe(0);
  });

  it.each([
    ["a notice merged into the output", (b64: string) => `${b64}\nDaytona: activity refreshed`],
    ["characters that are not base64", () => "not base64!"],
    ["more bytes than were asked for", () => Buffer.alloc(10).toString("base64")],
  ])("refuses %s", async (_label, answer) => {
    const executor = new DaytonaExecutor({ repair: profile() });
    await executor.init();
    mockSandbox.process.executeCommand.mockImplementation(async () => ({
      exitCode: 0,
      result: answer(Buffer.from("abc").toString("base64")),
    }));
    await expect(executor.readBytes("/workspace/x", 4)).rejects.toThrow(/invalid chunk/);
  });

  it("refuses a read whose command fails", async () => {
    const executor = new DaytonaExecutor({ repair: profile() });
    await executor.init();
    mockSandbox.process.executeCommand.mockImplementation(async () => ({
      exitCode: 1,
      result: "",
    }));
    await expect(executor.readBytes("/workspace/x", 4)).rejects.toThrow(/invalid chunk/);
  });

  it("propagates a failed upload", async () => {
    const executor = new DaytonaExecutor({ repair: profile() });
    await executor.init();
    mockSandbox.fs.uploadFile.mockRejectedValueOnce(new Error("disk full"));
    await expect(executor.writeBytes("/workspace/b", Buffer.from("x"))).rejects.toThrow(
      /disk full/,
    );
  });
});

describe("Docker exec environment", () => {
  it("keeps the docker client's own HOME, PATH and DOCKER_* and passes the sandbox's as values", async () => {
    stubExecFile("cid\n");
    const executor = new DockerExecutor({ repair: profile() });
    await executor.init();
    spawnMock.mockReturnValueOnce(fakeChild());
    await executor.exec("npm ci", {
      env: { HOME: "/tmp/sandbox-home", DOCKER_CONFIG: "/tmp/x", TR_WORKDIR: "/workspace/repo" },
    });
    const [, argv, options] = spawnMock.mock.calls[0] as [
      string,
      string[],
      { env: NodeJS.ProcessEnv },
    ];
    expect(argv).toEqual(
      expect.arrayContaining([
        "-e",
        "TR_WORKDIR",
        "-e",
        "HOME=/tmp/sandbox-home",
        "-e",
        "DOCKER_CONFIG=/tmp/x",
      ]),
    );
    expect(options.env.HOME).toBe(process.env.HOME);
    expect(options.env.DOCKER_CONFIG).toBe(process.env.DOCKER_CONFIG);
    expect(options.env.TR_WORKDIR).toBe("/workspace/repo");
  });
});

describe("this deployment's id", () => {
  it("is REPAIR_DEPLOYMENT_ID when set", () => {
    expect(repairDeploymentId({ REPAIR_DEPLOYMENT_ID: " staging-us " })).toBe("staging-us");
    expect(() => repairDeploymentId({ REPAIR_DEPLOYMENT_ID: "a/b" })).toThrow(
      RepairUnsupportedError,
    );
  });

  it("otherwise comes from the database's host, port and name, never its credentials", () => {
    const id = (url: string) => repairDeploymentId({ DATABASE_URL: url });
    const prod = id("postgresql://app:pw1@db.prod.internal:5432/traceroot?schema=public");
    expect(prod).toMatch(/^db-[0-9a-f]{16}$/);
    expect(id("postgresql://other:pw2@db.prod.internal:5432/traceroot")).toBe(prod);
    expect(id("postgresql://app:pw1@db.staging.internal:5432/traceroot")).not.toBe(prod);
    expect(id("postgresql://app:pw1@db.prod.internal:5432/traceroot_2")).not.toBe(prod);
    expect(prod).not.toContain("pw1");
  });

  it("is refused when there is neither", () => {
    expect(() => repairDeploymentId({})).toThrow(/REPAIR_DEPLOYMENT_ID or a DATABASE_URL/);
    expect(() => repairDeploymentId({ DATABASE_URL: "not a url" })).toThrow(RepairUnsupportedError);
  });
});

describe("repair sandbox listing", () => {
  it("Docker: lists this deployment's repair containers and keeps only exact-prefix names", async () => {
    stubExecFile(
      [
        "c1\ttraceroot-repair-att_1-reproduction-1\tatt_1\treproduction\tdep-a",
        "c2\tsomeone-traceroot-repair-x\tatt_2\tcandidate\tdep-a",
        "c3\ttraceroot-repair-att_3-verification-2\t\t\tdep-a",
        "c4\ttraceroot-repair-att_4-reproduction-1\tatt_4\treproduction\tdep-b",
        "c5\ttraceroot-repair-att_5-reproduction-1\tatt_5\treproduction\t",
        "",
      ].join("\n"),
    );
    const found = await listRepairContainers("dep-a");
    expect(found).toEqual([
      {
        id: "c1",
        name: "traceroot-repair-att_1-reproduction-1",
        attemptId: "att_1",
        kind: "reproduction",
      },
      { id: "c3", name: "traceroot-repair-att_3-verification-2", attemptId: null, kind: null },
    ]);
    const args = execFileMock.mock.calls[0][1] as string[];
    expect(args.slice(0, 6)).toEqual([
      "ps",
      "-a",
      "--filter",
      "label=traceroot.repair=1",
      "--filter",
      "label=traceroot.repair.deployment=dep-a",
    ]);
  });

  it("Docker: removes a repair container by id with a forced remove", async () => {
    stubExecFile("");
    await removeRepairContainer("c1");
    expect(execFileMock.mock.calls[0][1]).toEqual(["rm", "-f", "c1"]);
  });

  it("Docker: reports a removal that fails", async () => {
    execFileMock.mockImplementation((_cmd: string, _args: string[], cb: unknown) => {
      (cb as (e: Error) => void)(new Error("No such container: c9"));
    });
    await expect(removeRepairContainer("c9")).rejects.toThrow(/No such container/);
  });

  it("Daytona: walks every page of this deployment's repair sandboxes", async () => {
    const sandbox = (id: string, attempt?: string, deployment = "dep-a") => ({
      id,
      labels: {
        "traceroot.repair": "1",
        "traceroot.repair.deployment": deployment,
        ...(attempt ? { "traceroot.repair.attempt": attempt } : {}),
      },
    });
    mockDaytona.list
      .mockResolvedValueOnce({ items: [sandbox("a", "att_1")], totalPages: 2 })
      .mockResolvedValueOnce({
        items: [sandbox("b"), sandbox("c", "att_2", "dep-b")],
        totalPages: 2,
      });
    const found = await listRepairSandboxes(mockDaytona as never, "dep-a");
    expect(found.map((f) => [f.id, f.attemptId])).toEqual([
      ["a", "att_1"],
      ["b", null],
    ]);
    const filter = { "traceroot.repair": "1", "traceroot.repair.deployment": "dep-a" };
    expect(mockDaytona.list).toHaveBeenCalledWith(filter, 1, 100);
    expect(mockDaytona.list).toHaveBeenCalledWith(filter, 2, 100);
  });
});
