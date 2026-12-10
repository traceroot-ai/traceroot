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
  it("Docker: lists repair containers by label and removes one by id", async () => {
    const calls: string[][] = [];
    execFileMock.mockImplementation((...params: unknown[]) => {
      const args = params[1] as string[];
      const cb = params[params.length - 1] as (
        e: null,
        r: { stdout: string; stderr: string },
      ) => void;
      calls.push(args);
      const ps = "c1\ttraceroot-repair-att_1-reproduction-1\tatt_1\treproduction\n";
      cb(null, { stdout: args[0] === "ps" ? ps : "", stderr: "" });
    });
    const src = dockerRepairSandboxes();
    expect(await src.list()).toEqual([{ id: "c1", attemptId: "att_1" }]);
    await src.destroy("c1");
    expect(calls[1]).toEqual(["rm", "-f", "c1"]);
  });

  it("Daytona: lists by label and deletes the listed sandbox object", async () => {
    const sandbox = {
      id: "s1",
      labels: { "traceroot.repair": "1", "traceroot.repair.attempt": "att_9" },
    };
    const client = {
      list: vi.fn().mockResolvedValue({ items: [sandbox], totalPages: 1 }),
      delete: vi.fn().mockResolvedValue(undefined),
    };
    const src = daytonaRepairSandboxes(client as never);
    expect(await src.list()).toEqual([{ id: "s1", attemptId: "att_9" }]);
    await src.destroy("s1");
    expect(client.delete).toHaveBeenCalledWith(sandbox);
    await expect(src.destroy("unlisted")).rejects.toThrow(/not listed/);
  });
});
