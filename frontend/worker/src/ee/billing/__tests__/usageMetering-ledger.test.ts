import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The ledger runs in shadow: off unless USAGE_LEDGER_ENABLED is "true", and when
// on, it runs only after every workspace is billed, with the project scope
// billing used, so it can neither delay nor change what the billing job writes.
// (runUsageLedger itself never throws; see usageLedger.test.ts.)

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  update: vi.fn(),
  query: vi.fn(),
  notify: vi.fn(),
  runLedger: vi.fn(),
}));

vi.mock("@traceroot/core", async () => ({
  ...(await vi.importActual<Record<string, unknown>>(
    "../../../../../packages/core/src/ee/billing/plans.ts",
  )),
  prisma: {
    workspace: { findMany: mocks.findMany, update: mocks.update },
    detectorRca: { count: vi.fn().mockResolvedValue(0) },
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
vi.mock("../usageLedger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../usageLedger.js")>()),
  runUsageLedger: mocks.runLedger,
}));

import { runBillingJob } from "../usageMetering.js";

const DELETED = new Date("2026-11-01T00:00:00Z");

function workspace(id: string, billingPlan: string, projects: unknown[]) {
  return {
    id,
    name: id,
    billingPlan,
    billingCustomerId: null,
    billingSubscriptionId: null,
    billingPeriodStart: new Date("2026-11-20T00:00:00Z"),
    billingPeriodEnd: new Date("2026-12-20T00:00:00Z"),
    projects,
    currentUsage: {},
    ingestionBlocked: false,
    detectorBlocked: false,
    aiBlocked: false,
    rcaBlocked: false,
    loopBlocked: false,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  // The job stamps currentUsage with its start time; pin it so two runs compare.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-03T10:05:00Z"));
  vi.stubEnv("ENABLE_BILLING", "true");
  vi.stubEnv("STRIPE_SECRET_KEY", "");
  vi.stubEnv("USAGE_LEDGER_ENABLED", "false");
  mocks.findMany.mockResolvedValue([
    workspace("ws-free", "free", [
      { id: "a", deleteTime: null, freeQuotaEligible: true },
      // Free counts a soft-deleted project that was eligible, and never an ineligible one.
      { id: "b", deleteTime: DELETED, freeQuotaEligible: true },
      { id: "c", deleteTime: null, freeQuotaEligible: false },
    ]),
    workspace("ws-paid", "starter", [
      { id: "d", deleteTime: null, freeQuotaEligible: false },
      // Paid leaves deleted projects out.
      { id: "e", deleteTime: DELETED, freeQuotaEligible: false },
    ]),
  ]);
  mocks.update.mockResolvedValue({});
  mocks.query.mockResolvedValue({
    traces: 7,
    spans: 11,
    detectorRuns: 0,
    bySource: {
      user: { traces: 7, spans: 11 },
      detector: { traces: 0, spans: 0 },
      agent: { traces: 0, spans: 0 },
    },
  });
  mocks.runLedger.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function billingWrites() {
  mocks.update.mockClear();
  await runBillingJob();
  return mocks.update.mock.calls;
}

describe("usage ledger in the billing job", () => {
  it("is never called while the flag is off", async () => {
    const writes = await billingWrites();

    expect(mocks.runLedger).not.toHaveBeenCalled();
    expect(writes).toHaveLength(2);
  });

  it("runs once, after every workspace is billed, with billing's project scope", async () => {
    vi.stubEnv("USAGE_LEDGER_ENABLED", "true");

    await runBillingJob();

    expect(mocks.runLedger).toHaveBeenCalledTimes(1);
    expect(mocks.runLedger).toHaveBeenCalledWith(new Date("2026-12-03T10:05:00Z"), [
      { workspaceId: "ws-free", projectIds: ["a", "b"] },
      { workspaceId: "ws-paid", projectIds: ["d"] },
    ]);
    // The scope is exactly what billing read usage for.
    expect(mocks.query.mock.calls.map(([p]) => p.projectIds)).toEqual([["a", "b"], ["d"]]);
    const lastBillingWrite = Math.max(...mocks.update.mock.invocationCallOrder);
    expect(mocks.runLedger.mock.invocationCallOrder[0]).toBeGreaterThan(lastBillingWrite);
  });

  it("leaves billing's writes identical with the flag on", async () => {
    const off = await billingWrites();
    vi.stubEnv("USAGE_LEDGER_ENABLED", "true");
    const on = await billingWrites();

    expect(on).toEqual(off);
    expect(off.map(([args]) => args.data.currentUsage)).toEqual([
      expect.objectContaining({ traces: 7, spans: 11 }),
      expect.objectContaining({ traces: 7, spans: 11 }),
    ]);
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
