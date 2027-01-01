import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearSessionDeleted,
  DELETED_SESSION_SANDBOX_ERROR,
  DESTROYED_SANDBOX_ERROR,
  fenceExecutorToSession,
  markSessionDeleted,
} from "../deleted-session-fence.js";
import type { Executor } from "../interface.js";

const mocks = vi.hoisted(() => ({
  daytonaCreate: vi.fn(),
  smolCreate: vi.fn(),
  dockerRun: vi.fn(),
  dockerOther: vi.fn(),
  spawned: vi.fn(),
}));
vi.mock("@daytonaio/sdk", () => ({
  Daytona: class {
    create = mocks.daytonaCreate;
  },
}));
vi.mock("smolmachines", () => ({ Machine: { create: mocks.smolCreate } }));
vi.mock("child_process", () => ({
  execFile: (_command: string, args: string[], callback: (...args: unknown[]) => void) => {
    if (args[0] === "run") {
      mocks.dockerRun().then((stdout: string) => callback(null, { stdout, stderr: "" }));
    } else {
      mocks.dockerOther(args);
      callback(null, { stdout: "", stderr: "" });
    }
  },
  spawn: (_command: string, args: string[]) => {
    mocks.spawned(args);
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(),
    });
    queueMicrotask(() => child.emit("close", 0));
    return child;
  },
}));
import { DaytonaExecutor } from "../daytona.js";
import { DockerExecutor } from "../docker.js";
import { SmolExecutor } from "../smol.js";
import { createBashTool } from "../../tools/sandbox.js";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const sessionId = "concurrent-init";
afterEach(() => {
  vi.clearAllMocks();
  clearSessionDeleted(sessionId);
});

// The fence is installed by the service before tools receive the executor.
async function useSandbox(executor: Executor) {
  return createBashTool(executor).execute("test-call", {
    label: "Check workspace",
    command: "echo ready",
  });
}

describe("concurrent sandbox tools", () => {
  it.each(["daytona", "docker", "smol"])(
    "creates one %s sandbox for two tools",
    async (provider) => {
      const created = deferred<never>();
      const sandbox = {
        process: { executeCommand: vi.fn().mockResolvedValue({ exitCode: 0, result: "ready" }) },
        delete: vi.fn(),
      };
      const machine = {
        name: "test-machine",
        exec: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "ready", stderr: "" }),
        delete: vi.fn(),
      };
      const create =
        provider === "daytona"
          ? mocks.daytonaCreate
          : provider === "smol"
            ? mocks.smolCreate
            : mocks.dockerRun;
      create.mockReturnValue(created.promise);
      const raw =
        provider === "daytona"
          ? new DaytonaExecutor()
          : provider === "smol"
            ? new SmolExecutor()
            : new DockerExecutor();
      const executor = fenceExecutorToSession(raw, sessionId);
      const calls = [useSandbox(executor), useSandbox(executor)];
      const countBeforeCreateResolves = create.mock.calls.length;
      created.resolve(
        (provider === "daytona"
          ? sandbox
          : provider === "smol"
            ? machine
            : "container-id") as never,
      );
      await Promise.all(calls);
      expect(countBeforeCreateResolves).toBe(1);
      expect(create).toHaveBeenCalledTimes(1);
      await executor.destroy();
      if (provider !== "docker")
        expect((provider === "daytona" ? sandbox : machine).delete).toHaveBeenCalledTimes(1);
    },
  );
});

describe("teardown while the provider is still creating", () => {
  // The delete route marks the session, waits a bounded time for the run, then
  // releases the executor. Docker and smol have no handle until create returns.
  it.each(["docker", "smol"])(
    "deletes the late %s sandbox and fails both waiting tools",
    async (provider) => {
      const created = deferred<never>();
      const machine = {
        name: "late-machine",
        exec: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "ready", stderr: "" }),
        delete: vi.fn(),
      };
      (provider === "smol" ? mocks.smolCreate : mocks.dockerRun).mockReturnValue(created.promise);
      const executor = fenceExecutorToSession(
        provider === "smol" ? new SmolExecutor() : new DockerExecutor(),
        sessionId,
      );
      const calls = Promise.allSettled([useSandbox(executor), useSandbox(executor)]);

      markSessionDeleted(sessionId);
      await executor.destroy();
      created.resolve((provider === "smol" ? machine : "late-container") as never);
      const results = await calls;

      expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
      for (const result of results) {
        expect((result as PromiseRejectedResult).reason.message).toBe(
          DELETED_SESSION_SANDBOX_ERROR,
        );
      }
      expect(executor.isReady()).toBe(false);
      if (provider === "smol") {
        expect(machine.delete).toHaveBeenCalledTimes(1);
        expect(machine.exec).not.toHaveBeenCalledWith(
          ["sh", "-c", "echo ready"],
          expect.anything(),
        );
      } else {
        expect(mocks.dockerOther).toHaveBeenCalledWith(["rm", "-f", "late-container"]);
        const userCommands = mocks.spawned.mock.calls.filter(([args]) =>
          args.join(" ").includes("echo ready"),
        );
        expect(userCommands).toHaveLength(0);
      }
    },
  );

  it("refuses a sandbox that finishes after the executor is released, and any later start", async () => {
    const create = deferred();
    const raw = stubExecutor(() => create.promise);
    const executor = fenceExecutorToSession(raw, sessionId);
    const calls = Promise.allSettled([useSandbox(executor), useSandbox(executor)]);

    await executor.destroy();
    create.resolve();
    const results = await calls;

    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect((results[0] as PromiseRejectedResult).reason.message).toBe(DESTROYED_SANDBOX_ERROR);
    // Once by the teardown, once for the sandbox that arrived after it.
    expect(raw.destroy).toHaveBeenCalledTimes(2);
    expect(raw.exec).not.toHaveBeenCalled();
    await expect(executor.init()).rejects.toThrow(DESTROYED_SANDBOX_ERROR);
    expect(raw.init).toHaveBeenCalledTimes(1);
  });

  it("is not ready once released, even if the provider kept its handle", async () => {
    const raw = stubExecutor(async () => {});
    raw.isReady = () => true;
    const executor = fenceExecutorToSession(raw, sessionId);
    await executor.destroy();
    expect(executor.isReady()).toBe(false);
  });
});

function stubExecutor(init: () => Promise<void>): Executor {
  return {
    init: vi.fn(init),
    isReady: () => false,
    exec: vi.fn().mockResolvedValue({ stdout: "", stderr: "", code: 0 }),
    getWorkspacePath: () => "/workspace",
    writeFile: vi.fn(),
    readFile: vi.fn(),
    cloneRepo: vi.fn(),
    destroy: vi.fn(),
  };
}

describe("initialization lifecycle", () => {
  it("keeps later tools waiting until setup completes, even after the handle exists", async () => {
    const setup = deferred();
    const raw = stubExecutor(() => setup.promise);
    raw.isReady = () => true;
    const executor = fenceExecutorToSession(raw, sessionId);
    // First init is called explicitly before the provider publishes its handle.
    raw.isReady = () => false;
    const first = useSandbox(executor);
    raw.isReady = () => true;
    const second = useSandbox(executor);
    const readyDuringSetup = executor.isReady();
    const execCountDuringSetup = vi.mocked(raw.exec).mock.calls.length;
    setup.resolve();
    await Promise.all([first, second]);
    expect(readyDuringSetup).toBe(false);
    expect(execCountDuringSetup).toBe(0);
    expect(raw.init).toHaveBeenCalledTimes(1);
  });

  it("rejects all waiters and allows a retry after a failed initialization", async () => {
    const create = deferred();
    const raw = stubExecutor(() => create.promise);
    const executor = fenceExecutorToSession(raw, sessionId);
    const calls = Promise.allSettled([useSandbox(executor), useSandbox(executor)]);
    create.reject(new Error("creation failed"));
    expect((await calls).map((result) => result.status)).toEqual(["rejected", "rejected"]);
    vi.mocked(raw.init).mockResolvedValue(undefined);
    await useSandbox(executor);
    expect(raw.init).toHaveBeenCalledTimes(2);
  });

  it("preserves the deletion fence for concurrent initialization", async () => {
    const raw = stubExecutor(async () => {});
    const executor = fenceExecutorToSession(raw, sessionId);
    markSessionDeleted(sessionId);
    await expect(executor.init()).rejects.toThrow(DELETED_SESSION_SANDBOX_ERROR);
    expect(raw.init).not.toHaveBeenCalled();
  });
});
