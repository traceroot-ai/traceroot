import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// The AI run overage meter reports only the delta since the last successful
// report. A failed Stripe call must keep that baseline, or the next hourly run
// re-reports units Stripe already accepted and the customer is billed twice.

const mocks = vi.hoisted(() => ({
  workspaceFindMany: vi.fn(),
  workspaceUpdate: vi.fn(),
  meterEventsCreate: vi.fn(),
  aiRunCount: vi.fn(),
  rcaRunCount: vi.fn(),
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
    deletedUsageHour: {
      groupBy: vi.fn().mockResolvedValue([]),
      aggregate: vi.fn().mockResolvedValue({ _sum: { quantity: null } }),
    },
    detectorRca: { count: mocks.rcaRunCount },
    aIMessage: {
      count: mocks.aiRunCount,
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
  findPlanItem: () => undefined,
  DETECTOR_HOSTED_LLM_FREE_THRESHOLD: 100,
  AI_RUN_QUOTAS: { starter: { included: 100 } },
  RCA_RUN_QUOTAS: { starter: { included: 100 } },
  DETECTOR_RUN_QUOTAS: { starter: { included: Infinity } },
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

// currentUsage as the previous run saved it, fed back into the next run.
let savedUsage: unknown = null;
// Workspace fields that differ from the paid October workspace on the next run.
let workspaceOverrides: Record<string, unknown> = {};

// Meter events Stripe accepted: recorded only when create resolves.
type MeterEvent = { event_name: string; payload: { value: string } };
const acceptedEvents: MeterEvent[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  savedUsage = null;
  workspaceOverrides = {};
  acceptedEvents.length = 0;
  mocks.aiRunCount.mockResolvedValue(0);
  mocks.rcaRunCount.mockResolvedValue(0);
  mocks.meterEventsCreate.mockImplementation(async (event: MeterEvent) => {
    acceptedEvents.push(event);
    return {};
  });
  process.env.STRIPE_SECRET_KEY = "sk_test_ai_delta";
  mocks.workspaceFindMany.mockImplementation(async () => [
    {
      id: "ws-1",
      name: "Workspace",
      billingPlan: "starter",
      billingCustomerId: "cus_1",
      billingSubscriptionId: "sub_1",
      billingPeriodStart: new Date("2026-10-01T00:00:00Z"),
      billingPeriodEnd: new Date("2026-11-01T00:00:00Z"),
      ingestionBlocked: false,
      aiBlocked: false,
      rcaBlocked: false,
      detectorBlocked: false,
      currentUsage: savedUsage,
      projects: [{ id: "p1" }],
      ...workspaceOverrides,
    },
  ]);
  mocks.workspaceUpdate.mockImplementation(
    async ({ data }: { data: { currentUsage: unknown } }) => {
      savedUsage = data.currentUsage;
      return {};
    },
  );
});

afterEach(() => {
  delete process.env.STRIPE_SECRET_KEY;
});

function acceptedUnits(eventName: string): number {
  return acceptedEvents
    .filter((event) => event.event_name === eventName)
    .reduce((sum, event) => sum + Number(event.payload.value), 0);
}

function acceptedAiUnits(): number {
  return acceptedUnits("ai_usage");
}

describe("AI run overage delta after a failed Stripe report", () => {
  it("does not re-report units Stripe already accepted", async () => {
    // Hour 1: 150 runs, 50 over the 100 included = 1 block = 1000 units.
    mocks.aiRunCount.mockResolvedValue(150);
    await runBillingJob();
    expect(acceptedAiUnits()).toBe(1000);

    // Hour 2: 250 runs = 2000 units, a delta of 1000, but Stripe fails.
    mocks.aiRunCount.mockResolvedValue(250);
    // Stripe rejects the create promise, as a real 503 does.
    mocks.meterEventsCreate.mockRejectedValueOnce(new Error("stripe 503"));
    await runBillingJob();
    expect(acceptedAiUnits()).toBe(1000);

    // Hour 3: Stripe is back. Only the missing 1000 units are owed.
    await runBillingJob();
    expect(acceptedAiUnits()).toBe(2000);
  });
});

function describeSkippedStripeRun(
  meter: string,
  eventName: string,
  runCount: typeof mocks.aiRunCount,
): void {
  describe(`${meter} run overage baseline across a run that skips Stripe`, () => {
    const november = {
      billingPeriodStart: new Date("2026-11-01T00:00:00Z"),
      billingPeriodEnd: new Date("2026-12-01T00:00:00Z"),
    };

    it("reports only the new delta once the workspace is billed again", async () => {
      // 150 runs, 50 over the 100 included = 1 block = 1000 units.
      runCount.mockResolvedValue(150);
      await runBillingJob();
      expect(acceptedUnits(eventName)).toBe(1000);

      // No customer id this run, so nothing goes to Stripe.
      workspaceOverrides = { billingCustomerId: null };
      await runBillingJob();
      expect(acceptedUnits(eventName)).toBe(1000);

      // Billed again in the same period at 250 runs = 2000 units: 1000 are new.
      workspaceOverrides = {};
      runCount.mockResolvedValue(250);
      await runBillingJob();
      expect(acceptedUnits(eventName)).toBe(2000);
    });

    it("still starts a new period from zero", async () => {
      runCount.mockResolvedValue(150);
      await runBillingJob();

      // The skipped run already falls in November.
      workspaceOverrides = { ...november, billingCustomerId: null };
      await runBillingJob();

      workspaceOverrides = november;
      await runBillingJob();
      expect(acceptedUnits(eventName)).toBe(2000);
    });
  });
}

describeSkippedStripeRun("AI", "ai_usage", mocks.aiRunCount);
describeSkippedStripeRun("RCA", "rca_usage", mocks.rcaRunCount);

describe("paid-plan fallback calendar month when billingPeriodStart is null", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("resets the AI overage delta across UTC month rollover", async () => {
    vi.useFakeTimers();
    workspaceOverrides = { billingPeriodStart: null, billingPeriodEnd: null };

    // Straddle the exact UTC midnight boundary (Oct 31 23:30Z -> Nov 1 00:30Z) so
    // non-UTC local timezones (e.g. Asia/Kolkata or America/Los_Angeles) would
    // compute the wrong calendar month under local getFullYear/getMonth.
    vi.setSystemTime(new Date("2026-10-31T23:30:00Z"));
    mocks.aiRunCount.mockResolvedValue(150);
    await runBillingJob();
    expect(acceptedAiUnits()).toBe(1000);
    expect(
      (savedUsage as { ai?: { lastReportedPeriodStart?: string } })?.ai?.lastReportedPeriodStart,
    ).toBe("2026-10-01T00:00:00.000Z");

    // Month 2: same 150 runs = 1000 units for November; must not be suppressed by null === null.
    vi.setSystemTime(new Date("2026-11-01T00:30:00Z"));
    mocks.aiRunCount.mockResolvedValue(150);
    await runBillingJob();
    expect(acceptedAiUnits()).toBe(2000);
    expect(
      (savedUsage as { ai?: { lastReportedPeriodStart?: string } })?.ai?.lastReportedPeriodStart,
    ).toBe("2026-11-01T00:00:00.000Z");
  });
});

describe("baselines saved with a null period by the previous version", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-15T12:00:00Z"));
    workspaceOverrides = { billingPeriodStart: null, billingPeriodEnd: null };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const oldRecord = (updatedAt: string) => ({
    updatedAt,
    ai: { lastReportedUnits: 1000, lastReportedPeriodStart: null },
    rca: { lastReportedUnits: 1000, lastReportedPeriodStart: null },
  });

  it("does not send units already reported this month again", async () => {
    savedUsage = oldRecord("2026-10-15T11:00:00.000Z");
    mocks.aiRunCount.mockResolvedValue(150);
    mocks.rcaRunCount.mockResolvedValue(150);

    await runBillingJob();

    expect(acceptedEvents).toEqual([]);
    expect(savedUsage).toMatchObject({
      ai: { lastReportedUnits: 1000, lastReportedPeriodStart: "2026-10-01T00:00:00.000Z" },
      rca: { lastReportedUnits: 1000, lastReportedPeriodStart: "2026-10-01T00:00:00.000Z" },
    });
  });

  it("bills from zero when the record was last saved in an earlier month", async () => {
    savedUsage = oldRecord("2026-09-30T23:00:00.000Z");
    mocks.aiRunCount.mockResolvedValue(150);

    // A run that skips Stripe must not turn the old record into this month's.
    workspaceOverrides = { ...workspaceOverrides, billingCustomerId: null };
    await runBillingJob();
    workspaceOverrides = { billingPeriodStart: null, billingPeriodEnd: null };
    await runBillingJob();

    expect(acceptedAiUnits()).toBe(1000);
  });
});
