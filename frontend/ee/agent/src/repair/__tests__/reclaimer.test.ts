import { repairAttemptsSwitchedOn } from "@traceroot/core/repair-attempts";
import { describe, expect, it, vi } from "vitest";
import {
  reclaimExpiredRepairSandboxes,
  startRepairReclaimer,
  type RepairLeaseView,
  type RepairSandboxSource,
} from "../reclaimer.js";

function source(
  sandboxes: Array<{ id: string; attemptId: string | null }>,
  failing: string[] = [],
) {
  const destroyed: string[] = [];
  const src: RepairSandboxSource & { destroyed: string[] } = {
    provider: "docker",
    destroyed,
    list: async () => sandboxes,
    destroy: async (id) => {
      if (failing.includes(id)) throw new Error("busy");
      destroyed.push(id);
    },
  };
  return src;
}

function leases(
  live: string[],
  release: (id: string) => Promise<boolean> = async () => true,
): RepairLeaseView & { released: string[] } {
  const released: string[] = [];
  return {
    released,
    liveAttempts: vi.fn(async (ids: string[]) => new Set(ids.filter((id) => live.includes(id)))),
    release: vi.fn(async (id: string) => {
      released.push(id);
      return release(id);
    }),
  };
}

describe("repair reclaimer", () => {
  it("releases an expired attempt, then destroys its sandboxes, and keeps a live attempt's", async () => {
    const order: string[] = [];
    const src = source([
      { id: "c-live-1", attemptId: "att_live" },
      { id: "c-live-2", attemptId: "att_live" },
      { id: "c-expired-1", attemptId: "att_expired" },
      { id: "c-expired-2", attemptId: "att_expired" },
    ]);
    const destroy = src.destroy;
    src.destroy = async (id) => {
      order.push(`destroy:${id}`);
      await destroy(id);
    };
    const view = leases(["att_live"], async (id) => {
      order.push(`release:${id}`);
      return true;
    });
    const result = await reclaimExpiredRepairSandboxes(src, view);
    expect(result).toEqual({
      reclaimed: ["c-expired-1", "c-expired-2"],
      kept: ["c-live-1", "c-live-2"],
      failed: [],
    });
    // Released once, and before any of its sandboxes was destroyed.
    expect(order).toEqual(["release:att_expired", "destroy:c-expired-1", "destroy:c-expired-2"]);
    expect(view.liveAttempts).toHaveBeenCalledWith(["att_live", "att_expired"]);
  });

  it("keeps the sandboxes when the release says the lease was taken again", async () => {
    const src = source([{ id: "c1", attemptId: "att_1" }]);
    const result = await reclaimExpiredRepairSandboxes(
      src,
      leases([], async () => false),
    );
    expect(result).toEqual({ reclaimed: [], kept: ["c1"], failed: [] });
    expect(src.destroyed).toEqual([]);
  });

  it("keeps the sandboxes when the release fails", async () => {
    const src = source([{ id: "c1", attemptId: "att_1" }]);
    const view = leases([], async () => {
      throw new Error("database unavailable");
    });
    expect(await reclaimExpiredRepairSandboxes(src, view)).toEqual({
      reclaimed: [],
      kept: ["c1"],
      failed: [],
    });
  });

  it("reclaims nothing when the lease lookup fails", async () => {
    const src = source([{ id: "c1", attemptId: "att_1" }]);
    const view: RepairLeaseView = {
      liveAttempts: async () => {
        throw new Error("database unavailable");
      },
      release: vi.fn(async () => true),
    };
    expect(await reclaimExpiredRepairSandboxes(src, view)).toEqual({
      reclaimed: [],
      kept: ["c1"],
      failed: [],
    });
    expect(view.release).not.toHaveBeenCalled();
    expect(src.destroyed).toEqual([]);
  });

  it("destroys a repair sandbox that names no attempt", async () => {
    const src = source([{ id: "orphan", attemptId: null }]);
    const view = leases([]);
    expect((await reclaimExpiredRepairSandboxes(src, view)).reclaimed).toEqual(["orphan"]);
    expect(view.released).toEqual([]);
  });

  it("reports a sandbox that could not be destroyed", async () => {
    const src = source(
      [
        { id: "a", attemptId: "att_1" },
        { id: "b", attemptId: "att_1" },
      ],
      ["b"],
    );
    expect(await reclaimExpiredRepairSandboxes(src, leases([]))).toEqual({
      reclaimed: ["a"],
      kept: [],
      failed: ["b"],
    });
  });

  it("does nothing when there are no repair sandboxes", async () => {
    const view = leases([]);
    expect(await reclaimExpiredRepairSandboxes(source([]), view)).toEqual({
      reclaimed: [],
      kept: [],
      failed: [],
    });
    expect(view.liveAttempts).not.toHaveBeenCalled();
  });
});

describe("scheduled repair reclaim", () => {
  it("sweeps at start and on the interval, and stops", async () => {
    vi.useFakeTimers();
    try {
      const src = source([{ id: "c1", attemptId: null }]);
      const list = vi.spyOn(src, "list");
      const stop = startRepairReclaimer({
        provider: "docker",
        enabled: false,
        leases: leases([]),
        source: src,
        intervalMs: 1_000,
      });
      await vi.advanceTimersByTimeAsync(2_500);
      expect(list).toHaveBeenCalledTimes(3);
      stop();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(list).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sweeps Daytona while repairs are off only until a sweep leaves nothing", async () => {
    vi.useFakeTimers();
    try {
      const src = { ...source([]), provider: "daytona" };
      const orphan = { id: "s1", attemptId: "att_1" };
      src.list = async () => (src.destroyed.includes("s1") ? [] : [orphan]);
      const list = vi.spyOn(src, "list");
      // The stopped agent's lease is still live at the first sweep.
      const live = ["att_1"];
      startRepairReclaimer({
        provider: "daytona",
        enabled: false,
        leases: leases(live),
        source: src,
        intervalMs: 1_000,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(src.destroyed).toEqual([]);
      live.length = 0;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(src.destroyed).toEqual(["s1"]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(list).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sweeps Daytona once while repairs are off when nothing is left", async () => {
    vi.useFakeTimers();
    try {
      const src = { ...source([]), provider: "daytona" };
      const list = vi.spyOn(src, "list");
      startRepairReclaimer({
        provider: "daytona",
        enabled: false,
        leases: leases([]),
        source: src,
        intervalMs: 1_000,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(list).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps sweeping Daytona while repairs are off after a failed sweep", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const src = { ...source([]), provider: "daytona" };
      src.list = vi.fn().mockRejectedValueOnce(new Error("outage")).mockResolvedValue([]);
      startRepairReclaimer({
        provider: "daytona",
        enabled: false,
        leases: leases([]),
        source: src,
        intervalMs: 1_000,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(src.list).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Sweep failed: .*outage/));
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does not sweep an unsupported provider", () => {
    vi.useFakeTimers();
    try {
      startRepairReclaimer({
        provider: "smol",
        enabled: true,
        leases: leases([]),
        deploymentId: "dep-a",
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sweeps nothing when this deployment has no id to tell its sandboxes apart", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const stop = startRepairReclaimer({
        provider: "docker",
        enabled: true,
        leases: leases([]),
        env: {},
      });
      expect(stop).toBeTypeOf("function");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(/Not sweeping: .*REPAIR_DEPLOYMENT_ID/),
      );
      stop();
      // With repairs off there is nothing to configure, so nothing is said.
      startRepairReclaimer({ provider: "docker", enabled: false, leases: leases([]), env: {} })();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("survives a failing sweep", async () => {
    const src = source([]);
    src.list = async () => {
      throw new Error("no docker socket");
    };
    const stop = startRepairReclaimer({
      provider: "docker",
      enabled: true,
      leases: leases([]),
      source: src,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    stop();
  });
});

describe("repair switch (core's reader, as the agent uses it)", () => {
  it.each([
    ["true", true],
    [" ON ", true],
    ["1", true],
    ["false", false],
    ["", false],
    [undefined, false],
  ])("REPAIR_ATTEMPTS_ENABLED=%s is %s", (value, expected) => {
    expect(repairAttemptsSwitchedOn({ REPAIR_ATTEMPTS_ENABLED: value })).toBe(expected);
  });
});
