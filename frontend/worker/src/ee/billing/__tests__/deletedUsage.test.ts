import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ groupBy: vi.fn(), aggregate: vi.fn() }));
vi.mock("@traceroot/core", () => ({
  prisma: { deletedUsageHour: { groupBy: mocks.groupBy, aggregate: mocks.aggregate } },
}));

import { addDeletedUsage, getDeletedUsage, wholeHours } from "../deletedUsage.js";

const H = 3_600_000;
const at = (iso: string) => new Date(iso);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.groupBy.mockResolvedValue([]);
  mocks.aggregate.mockResolvedValue({ _sum: { quantity: null } });
});

describe("wholeHours", () => {
  it("keeps only hours that lie wholly inside the window", () => {
    expect(wholeHours(at("2026-12-01T14:23:00Z"), at("2026-12-31T15:23:00Z"))).toEqual({
      gte: at("2026-12-01T14:23:00Z"),
      lte: new Date(at("2026-12-31T15:23:00Z").getTime() - H),
    });
  });
});

describe("getDeletedUsage", () => {
  const params = {
    workspaceId: "ws",
    projectIds: ["a", "b"],
    start: at("2026-12-01T00:00:00Z"),
    end: at("2027-01-01T00:00:00Z"),
    rcaStart: at("2026-12-01T00:00:00Z"),
    rcaEnd: at("2026-12-04T10:30:00Z"),
  };

  it("sums applied event rows per meter and source, and RCA runs by workspace", async () => {
    mocks.groupBy.mockResolvedValue([
      { meter: "traces", source: "user", _sum: { quantity: 3 } },
      { meter: "traces", source: "detector", _sum: { quantity: 2 } },
      { meter: "spans", source: "user", _sum: { quantity: 30 } },
      { meter: "detector_runs", source: "detector", _sum: { quantity: 4 } },
    ]);
    mocks.aggregate.mockResolvedValue({ _sum: { quantity: 5 } });

    const usage = await getDeletedUsage(params);

    expect(usage).toEqual({
      traces: 5,
      spans: 30,
      detectorRuns: 4,
      rcaRuns: 5,
      bySource: {
        user: { traces: 3, spans: 30 },
        detector: { traces: 2, spans: 0 },
        agent: { traces: 0, spans: 0 },
      },
    });
    expect(mocks.groupBy).toHaveBeenCalledWith({
      by: ["meter", "source"],
      where: {
        workspaceId: "ws",
        projectId: { in: ["a", "b"] },
        state: "applied",
        meter: { in: ["traces", "spans", "detector_runs"] },
        hourStart: wholeHours(params.start, params.end),
      },
      _sum: { quantity: true },
    });
    expect(mocks.aggregate).toHaveBeenCalledWith({
      where: {
        workspaceId: "ws",
        state: "applied",
        meter: "rca_runs",
        hourStart: wholeHours(params.rcaStart, params.rcaEnd),
      },
      _sum: { quantity: true },
    });
  });

  it("gives a source other than user, detector or agent its own bucket", async () => {
    mocks.groupBy.mockResolvedValue([
      { meter: "traces", source: "loop", _sum: { quantity: 2 } },
      { meter: "spans", source: "loop", _sum: { quantity: 8 } },
    ]);

    const usage = await getDeletedUsage(params);

    expect(usage.traces).toBe(2);
    expect(usage.spans).toBe(8);
    expect(usage.bySource).toMatchObject({ loop: { traces: 2, spans: 8 } });
  });

  it("reads no event rows for a workspace with no billed projects", async () => {
    const usage = await getDeletedUsage({ ...params, projectIds: [] });
    expect(mocks.groupBy).not.toHaveBeenCalled();
    expect(usage.traces).toBe(0);
  });
});

describe("addDeletedUsage", () => {
  it("adds every meter and source bucket", () => {
    const live = {
      traces: 10,
      spans: 100,
      detectorRuns: 1,
      bySource: {
        user: { traces: 10, spans: 100 },
        detector: { traces: 0, spans: 0 },
        agent: { traces: 0, spans: 0 },
      },
    };
    const deleted = {
      traces: 2,
      spans: 20,
      detectorRuns: 3,
      rcaRuns: 9,
      bySource: {
        user: { traces: 1, spans: 20 },
        detector: { traces: 0, spans: 0 },
        agent: { traces: 1, spans: 0 },
      },
    };
    expect(addDeletedUsage(live, deleted)).toEqual({
      traces: 12,
      spans: 120,
      detectorRuns: 4,
      bySource: {
        user: { traces: 11, spans: 120 },
        detector: { traces: 0, spans: 0 },
        agent: { traces: 1, spans: 0 },
      },
    });
  });

  it("adds a source the live counts do not have as its own bucket", () => {
    const empty = { traces: 0, spans: 0 };
    const live = {
      traces: 1,
      spans: 1,
      detectorRuns: 0,
      bySource: { user: { traces: 1, spans: 1 }, detector: empty, agent: empty },
    };
    const deleted = {
      traces: 2,
      spans: 8,
      detectorRuns: 0,
      rcaRuns: 0,
      bySource: { user: empty, detector: empty, agent: empty, loop: { traces: 2, spans: 8 } },
    };
    const total = addDeletedUsage(live, deleted);
    expect(total.traces).toBe(3);
    expect(total.bySource).toMatchObject({ loop: { traces: 2, spans: 8 } });
  });
});
