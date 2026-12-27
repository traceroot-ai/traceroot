import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  update: vi.fn(),
  query: vi.fn(),
  notify: vi.fn(),
  deleted: vi.fn(),
  rcaCount: vi.fn(),
}));

vi.mock("@traceroot/core", async () => ({
  ...(await vi.importActual<Record<string, unknown>>(
    "../../../../../packages/core/src/ee/billing/plans.ts",
  )),
  prisma: {
    workspace: { findMany: mocks.findMany, update: mocks.update },
    detectorRca: { count: mocks.rcaCount },
    aIMessage: {
      count: vi.fn().mockResolvedValue(0),
      aggregate: vi.fn().mockResolvedValue({ _sum: {}, _count: { id: 0 } }),
      groupBy: vi.fn().mockResolvedValue([]),
      findMany: vi.fn().mockResolvedValue([]),
    },
    deletedUsageHour: {
      groupBy: vi.fn().mockResolvedValue([]),
      aggregate: vi.fn().mockResolvedValue({ _sum: { quantity: null } }),
    },
  },
}));
vi.mock("../clickhouse.js", () => ({ getWorkspaceUsageDetails: mocks.query }));
vi.mock("../usageNotifications.js", () => ({ runUsageQuotaNotifications: mocks.notify }));
vi.mock("../deletedUsage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../deletedUsage.js")>()),
  getDeletedUsage: mocks.deleted,
}));

import { runBillingJob } from "../usageMetering.js";

const DELETED = {
  traces: 2,
  spans: 3,
  detectorRuns: 1,
  rcaRuns: 5,
  bySource: {
    user: { traces: 2, spans: 3 },
    detector: { traces: 0, spans: 0 },
    agent: { traces: 0, spans: 0 },
  },
};

function live(traces: number, scans = 0) {
  return {
    traces,
    spans: 0,
    detectorRuns: scans,
    bySource: {
      user: { traces, spans: 0 },
      detector: { traces: 0, spans: 0 },
      agent: { traces: 0, spans: 0 },
    },
  };
}

function workspace() {
  return {
    id: "ws-1",
    name: "Acme",
    billingPlan: "free",
    billingCustomerId: null,
    billingSubscriptionId: null,
    billingPeriodStart: null as Date | null,
    billingPeriodEnd: null as Date | null,
    projects: [{ id: "a", deleteTime: null as Date | null, freeQuotaEligible: true }],
    currentUsage: {} as any,
    ingestionBlocked: false,
    detectorBlocked: false,
    aiBlocked: false,
    rcaBlocked: false,
  };
}

let state: ReturnType<typeof workspace>;
let calls: string[];

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("ENABLE_BILLING", "true");
  vi.stubEnv("STRIPE_SECRET_KEY", "");
  calls = [];
  state = workspace();
  mocks.findMany.mockImplementation(async () => [structuredClone(state)]);
  mocks.update.mockImplementation(async ({ data }) => Object.assign(state, data));
  mocks.deleted.mockImplementation(async () => {
    calls.push("deleted");
    return DELETED;
  });
  mocks.query.mockImplementation(async () => {
    calls.push("live");
    return live(10, 2);
  });
  mocks.rcaCount.mockImplementation(async () => {
    calls.push("rca");
    return 4;
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("deleted usage in billing", () => {
  it("reads deleted usage before any live count", async () => {
    await runBillingJob();
    expect(calls[0]).toBe("deleted");
    expect(calls).toContain("live");
    expect(calls).toContain("rca");
  });

  it("adds deleted usage to every meter it stores", async () => {
    await runBillingJob();
    const usageData = mocks.update.mock.calls[0][0].data.currentUsage;
    expect(usageData.traces).toBe(12);
    expect(usageData.spans).toBe(3);
    expect(usageData.bySource.user.traces).toBe(12);
    expect(usageData.detector.scansRun).toBe(1 + 2);
    expect(usageData.rca.runsUsed).toBe(9);
  });

  it("passes the event window and the RCA window for a paid workspace", async () => {
    state.billingPlan = "pro";
    state.billingPeriodStart = new Date("2026-10-01T00:00:00Z");
    state.billingPeriodEnd = new Date("2026-11-01T00:00:00Z");
    state.projects.push({
      id: "gone",
      deleteTime: new Date("2026-10-02T00:00:00Z"),
      freeQuotaEligible: true,
    });
    await runBillingJob();
    expect(mocks.deleted).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      projectIds: ["a"],
      start: state.billingPeriodStart,
      end: state.billingPeriodEnd,
      rcaStart: state.billingPeriodStart,
      rcaEnd: state.billingPeriodEnd,
    });
  });

  it("passes a far-future event end and the job time as the RCA end for a free workspace", async () => {
    const now = new Date("2026-10-15T12:00:00Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);
    await runBillingJob();
    const args = mocks.deleted.mock.calls[0][0];
    expect(args.end).toEqual(new Date("2100-01-01T00:00:00Z"));
    expect(args.rcaEnd).toEqual(now);
  });

  it("a failed read of deleted usage fails the workspace and keeps its snapshot", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.deleted.mockRejectedValue(new Error("db"));
    await runBillingJob();
    expect(mocks.update).not.toHaveBeenCalled();
    error.mockRestore();
  });
});

// Existing-workflow fixtures have no replay usage; the real replay source has dedicated DB/integration coverage.
vi.mock("../detectorReplayMeter.js", () => ({
  meterDetectorReplays: vi.fn(async () => ({
    known: 0,
    reserved: 0,
    cost: 0,
    inputTokens: 0,
    outputTokens: 0,
    unpriced: 0,
    byModel: [],
  })),
}));
