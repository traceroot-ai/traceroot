import { beforeEach, describe, expect, it, vi } from "vitest";

const execFileMock = vi.fn();
vi.mock("child_process", () => ({
  spawn: vi.fn(),
  execFile: (...args: unknown[]) => execFileMock(...args),
}));
vi.mock("@daytonaio/sdk", () => ({ Daytona: vi.fn() }));

const { daytonaRepairSandboxes, dockerRepairSandboxes } = await import("../reclaimer.js");

// A block body: a function returned from beforeEach would run as a cleanup hook.
beforeEach(() => {
  execFileMock.mockReset();
});

describe("repair sandbox sources", () => {
  it("Docker: lists this deployment's repair containers by label and removes one by id", async () => {
    const calls: string[][] = [];
    execFileMock.mockImplementation((...params: unknown[]) => {
      const args = params[1] as string[];
      const cb = params[params.length - 1] as (
        e: null,
        r: { stdout: string; stderr: string },
      ) => void;
      calls.push(args);
      // The daemon's filter is trusted only after a re-check of each line.
      const ps =
        "c1\ttraceroot-repair-att_1-reproduction-1\tatt_1\treproduction\tdep-a\n" +
        "c2\ttraceroot-repair-att_2-reproduction-1\tatt_2\treproduction\tdep-b\n";
      cb(null, { stdout: args[0] === "ps" ? ps : "", stderr: "" });
    });
    const src = dockerRepairSandboxes("dep-a");
    expect(await src.list()).toEqual([{ id: "c1", attemptId: "att_1" }]);
    expect(calls[0]).toEqual(
      expect.arrayContaining([
        "label=traceroot.repair=1",
        "label=traceroot.repair.deployment=dep-a",
      ]),
    );
    await src.destroy("c1");
    expect(calls[1]).toEqual(["rm", "-f", "c1"]);
  });

  it("Daytona: lists this deployment's sandboxes by label and deletes the listed object", async () => {
    const ours = {
      id: "s1",
      labels: {
        "traceroot.repair": "1",
        "traceroot.repair.attempt": "att_9",
        "traceroot.repair.deployment": "dep-a",
      },
    };
    const theirs = {
      id: "s2",
      labels: {
        "traceroot.repair": "1",
        "traceroot.repair.attempt": "att_9",
        "traceroot.repair.deployment": "dep-b",
      },
    };
    const client = {
      list: vi.fn(async function* () {
        yield ours;
        yield theirs;
      }),
      delete: vi.fn().mockResolvedValue(undefined),
    };
    const src = daytonaRepairSandboxes("dep-a", client as never);
    expect(await src.list()).toEqual([{ id: "s1", attemptId: "att_9" }]);
    expect(client.list.mock.calls[0][0]).toEqual({
      labels: { "traceroot.repair": "1", "traceroot.repair.deployment": "dep-a" },
      limit: 100,
    });
    await src.destroy("s1");
    expect(client.delete).toHaveBeenCalledWith(ours);
    await expect(src.destroy("s2")).rejects.toThrow(/not listed/);
  });

  it("Daytona: builds no client until the first sweep", () => {
    // No Daytona key in tests: building the client here would throw at the agent's start.
    expect(() => daytonaRepairSandboxes("dep-a")).not.toThrow();
  });
});
