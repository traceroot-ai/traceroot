import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// A workspace's meter events go to Stripe before the baseline that stops them
// being sent again is saved. Shutdown therefore has to let the workspace in
// flight reach its save, and must not start another one it cannot finish.

const mocks = vi.hoisted(() => ({
  workspaceFindMany: vi.fn(),
  workspaceUpdate: vi.fn(),
  meterEventsCreate: vi.fn(),
}));

vi.mock("stripe", () => ({
  default: class {
    subscriptions = { retrieve: async () => ({ items: { data: [] } }) };
    subscriptionItems = { update: async () => ({}) };
    billing = { meterEvents: { create: (...a: unknown[]) => mocks.meterEventsCreate(...a) } };
  },
}));

vi.mock("@traceroot/core", () => ({
  prisma: {
    workspace: { findMany: mocks.workspaceFindMany, update: mocks.workspaceUpdate },
    detectorRca: { count: vi.fn().mockResolvedValue(0) },
    aIMessage: {
      // 150 chat runs, 50 over the 100 included = 1 block = 1000 units.
      count: vi.fn().mockResolvedValue(150),
      aggregate: vi.fn().mockResolvedValue({ _sum: { cost: 0 }, _count: { id: 0 } }),
      groupBy: vi.fn().mockResolvedValue([]),
      findMany: vi.fn().mockResolvedValue([]),
    },
  },
  USAGE_CONFIG: { includedUnits: 50_000 },
  PlanType: { FREE: "free", STARTER: "starter", PRO: "pro", ENTERPRISE: "enterprise" },
  isIngestionBlocked: () => false,
  isAiRunBlocked: () => false,
  isRcaRunBlocked: () => false,
  isDetectorRunBlocked: () => false,
  isLoopRunBlocked: () => false,
  findPlanItem: () => undefined,
  DETECTOR_HOSTED_LLM_FREE_THRESHOLD: 100,
  LOOP_HOSTED_LLM_FREE_THRESHOLD: 30,
  AI_RUN_QUOTAS: { starter: { included: 100 } },
  RCA_RUN_QUOTAS: { starter: { included: 100 } },
  DETECTOR_RUN_QUOTAS: { starter: { included: Infinity } },
  LOOP_RUN_QUOTAS: { starter: { included: Infinity } },
  EVENT_QUOTAS: { starter: { included: 150_000 } },
}));

vi.mock("../clickhouse.js", () => ({
  getWorkspaceUsageDetails: vi.fn().mockResolvedValue({
    traces: 0,
    spans: 0,
    detectorRuns: 0,
    bySource: {
      user: { traces: 0, spans: 0 },
      detector: { traces: 0, spans: 0 },
      agent: { traces: 0, spans: 0 },
    },
  }),
}));

vi.mock("../usageNotifications.js", () => ({ runUsageQuotaNotifications: vi.fn() }));

import { runBillingJob } from "../usageMetering.js";

type MeterEvent = { payload: { stripe_customer_id: string } };
type WorkspaceUpdate = {
  where: { id: string };
  data: { currentUsage: { ai: { lastReportedUnits: number } } };
};

function paidWorkspace(id: string) {
  return {
    id,
    name: id,
    billingPlan: "starter",
    billingCustomerId: `cus_${id}`,
    billingSubscriptionId: `sub_${id}`,
    billingPeriodStart: new Date("2026-10-01T00:00:00Z"),
    billingPeriodEnd: new Date("2026-11-01T00:00:00Z"),
    ingestionBlocked: false,
    aiBlocked: false,
    rcaBlocked: false,
    detectorBlocked: false,
    loopBlocked: false,
    currentUsage: null,
    projects: [{ id: `p_${id}` }],
  };
}

const savedWorkspaceIds = (): string[] =>
  mocks.workspaceUpdate.mock.calls.map(([update]) => (update as WorkspaceUpdate).where.id);

const billedCustomerIds = (): string[] =>
  mocks.meterEventsCreate.mock.calls.map(
    ([event]) => (event as MeterEvent).payload.stripe_customer_id,
  );

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  process.env.STRIPE_SECRET_KEY = "sk_test_shutdown";
  mocks.workspaceFindMany.mockResolvedValue([
    paidWorkspace("ws-1"),
    paidWorkspace("ws-2"),
    paidWorkspace("ws-3"),
  ]);
  mocks.meterEventsCreate.mockResolvedValue({});
  mocks.workspaceUpdate.mockResolvedValue({});
});

afterEach(() => {
  delete process.env.STRIPE_SECRET_KEY;
  vi.restoreAllMocks();
});

describe("runBillingJob when a stop is requested", () => {
  it("saves the baseline of the workspace whose Stripe report was in flight", async () => {
    let isStopRequested = false;
    // The stop lands while ws-1's meter event is on its way to Stripe.
    mocks.meterEventsCreate.mockImplementation(async () => {
      isStopRequested = true;
      return {};
    });

    await runBillingJob({ shouldStop: () => isStopRequested });

    expect(billedCustomerIds()).toEqual(["cus_ws-1"]);
    const [saved] = mocks.workspaceUpdate.mock.calls[0] as [WorkspaceUpdate];
    expect(saved.where.id).toBe("ws-1");
    expect(saved.data.currentUsage.ai.lastReportedUnits).toBe(1000);
  });

  it("starts no workspace after the stop", async () => {
    let isStopRequested = false;
    mocks.workspaceUpdate.mockImplementation(async () => {
      isStopRequested = true;
      return {};
    });

    await runBillingJob({ shouldStop: () => isStopRequested });

    expect(savedWorkspaceIds()).toEqual(["ws-1"]);
    expect(billedCustomerIds()).toEqual(["cus_ws-1"]);
  });

  it("processes every workspace when no stop is requested", async () => {
    await runBillingJob({ shouldStop: () => false });

    expect(savedWorkspaceIds()).toEqual(["ws-1", "ws-2", "ws-3"]);
  });
});
