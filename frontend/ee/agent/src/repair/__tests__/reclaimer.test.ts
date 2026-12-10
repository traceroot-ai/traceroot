import { describe, expect, it, vi } from "vitest";
import {
  reclaimExpiredRepairSandboxes,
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

function leases(live: string[]): RepairLeaseView & { reclaimedAttempts: string[] } {
  const reclaimedAttempts: string[] = [];
  return {
    reclaimedAttempts,
    liveAttempts: vi.fn(async (ids: string[]) => new Set(ids.filter((id) => live.includes(id)))),
    onReclaimed: async (id) => {
      reclaimedAttempts.push(id);
    },
  };
}

describe("repair reclaimer", () => {
  it("destroys sandboxes of expired attempts and keeps those of live ones, whoever created them", async () => {
    const src = source([
      { id: "c-live-1", attemptId: "att_live" },
      { id: "c-live-2", attemptId: "att_live" },
      { id: "c-expired", attemptId: "att_expired" },
    ]);
    const view = leases(["att_live"]);
    const result = await reclaimExpiredRepairSandboxes(src, view);
    expect(result).toEqual({
      reclaimed: ["c-expired"],
      kept: ["c-live-1", "c-live-2"],
      failed: [],
    });
    expect(src.destroyed).toEqual(["c-expired"]);
    expect(view.reclaimedAttempts).toEqual(["att_expired"]);
    expect(view.liveAttempts).toHaveBeenCalledWith(["att_live", "att_expired"]);
  });

  it("reclaims nothing when the lease lookup fails", async () => {
    const src = source([{ id: "c1", attemptId: "att_1" }]);
    const view: RepairLeaseView = {
      liveAttempts: async () => {
        throw new Error("database unavailable");
      },
    };
    expect(await reclaimExpiredRepairSandboxes(src, view)).toEqual({
      reclaimed: [],
      kept: ["c1"],
      failed: [],
    });
    expect(src.destroyed).toEqual([]);
  });

  it("destroys a repair sandbox that names no attempt", async () => {
    const src = source([{ id: "orphan", attemptId: null }]);
    const view = leases([]);
    expect((await reclaimExpiredRepairSandboxes(src, view)).reclaimed).toEqual(["orphan"]);
    expect(view.reclaimedAttempts).toEqual([]);
  });

  it("does not report an attempt reclaimed while one of its sandboxes survives", async () => {
    const src = source(
      [
        { id: "a", attemptId: "att_1" },
        { id: "b", attemptId: "att_1" },
      ],
      ["b"],
    );
    const view = leases([]);
    const result = await reclaimExpiredRepairSandboxes(src, view);
    expect(result).toEqual({ reclaimed: ["a"], kept: [], failed: ["b"] });
    expect(view.reclaimedAttempts).toEqual([]);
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
