import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@traceroot/core", () => ({
  prisma: {},
  USAGE_CONFIG: { includedUnits: 50_000 },
  PlanType: { FREE: "free", STARTER: "starter", PRO: "pro", ENTERPRISE: "enterprise" },
  isAiRunBlocked: () => false,
  AI_RUN_QUOTAS: {
    free: { included: 30 },
    starter: { included: 100 },
    pro: { included: 100 },
    enterprise: { included: 0 },
  },
  EVENT_QUOTAS: {
    free: { included: 50_000 },
    starter: { included: 150_000 },
    pro: { included: 150_000 },
    enterprise: { included: 0 },
  },
}));

vi.mock("./clickhouse.js", () => ({
  getWorkspaceUsageDetails: vi.fn().mockResolvedValue({
    traces: 0,
    spans: 0,
    detectorRuns: 0,
    bySource: {
      user: { traces: 0, spans: 0 },
      detector: { traces: 0, spans: 0 },
      agent: { traces: 0, spans: 0 },
    },
  }), // unused
}));

import { hostedOverageUnits, reportMeterEvent, reportMeterDelta } from "../usageMetering.js";

function makeStripe() {
  const create = vi.fn().mockResolvedValue({});
  return {
    client: {
      billing: {
        meterEvents: { create },
      },
    } as unknown as import("stripe").default,
    create,
  };
}

describe("reportMeterEvent (detector)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("emits a detector_usage meter event with correct units", async () => {
    const { client, create } = makeStripe();

    const ok = await reportMeterEvent("detector", "ws-1", "cus_x", 42, client);

    expect(ok).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
    const args = create.mock.calls[0][0];
    expect(args.event_name).toBe("detector_usage");
    expect(args.payload.stripe_customer_id).toBe("cus_x");
    expect(args.payload.value).toBe("42");
  });

  it("skips and returns false when units <= 0 (idempotency: nothing to report)", async () => {
    const { client, create } = makeStripe();

    const a = await reportMeterEvent("detector", "ws-1", "cus_x", 0, client);
    const b = await reportMeterEvent("detector", "ws-1", "cus_x", -5, client);

    expect(a).toBe(false);
    expect(b).toBe(false);
    expect(create).not.toHaveBeenCalled();
  });

  it("returns false when Stripe call throws (caller decides whether to advance lastReportedUnits)", async () => {
    const { client, create } = makeStripe();
    create.mockRejectedValueOnce(new Error("stripe down"));

    const ok = await reportMeterEvent("detector", "ws-1", "cus_x", 100, client);

    expect(ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Pure-math sanity checks for the detector billing path.
// These mirror the inline math in processWorkspace so a refactor of either
// the rounding rule or the markup rate must touch this test.
// ---------------------------------------------------------------------------
describe("detector unit math (1.05× pass-through, $0.01/unit)", () => {
  function detectorUnits(systemCost: number): number {
    return Math.round(systemCost * 1.05 * 100);
  }

  it("$1.00 of system token cost → 105 units ($1.05 billed)", () => {
    expect(detectorUnits(1.0)).toBe(105);
  });

  it("$0 → 0 units", () => {
    expect(detectorUnits(0)).toBe(0);
  });

  it("very small cost rounds correctly ($0.001 → 0 units, $0.005 → 1 unit)", () => {
    expect(detectorUnits(0.001)).toBe(0);
    // 0.005 * 1.05 * 100 = 0.525 → rounds to 1
    expect(detectorUnits(0.005)).toBe(1);
  });
});

describe("detector delta tracking (idempotency contract)", () => {
  // Replicates the delta-calc shape of processWorkspace for the detector path:
  //   totalUnits = round(systemCost * 1.05 * 100)
  //   delta      = totalUnits - lastReportedUnits   (when same period)
  //   delta      = totalUnits                        (when period rolled over)
  function computeDelta(
    systemCost: number,
    lastReportedUnits: number,
    prevPeriodStart: string | null,
    currentPeriodStart: string | null,
  ): { totalUnits: number; deltaUnits: number } {
    const totalUnits = Math.round(systemCost * 1.05 * 100);
    const effectiveLast = prevPeriodStart === currentPeriodStart ? lastReportedUnits : 0;
    return { totalUnits, deltaUnits: totalUnits - effectiveLast };
  }

  it("first hour of period: full units billed", () => {
    const { deltaUnits } = computeDelta(1.0, 0, "2026-05-01T00:00:00Z", "2026-05-01T00:00:00Z");
    expect(deltaUnits).toBe(105);
  });

  it("re-running same hour with no new cost: delta=0 (idempotent)", () => {
    const { deltaUnits } = computeDelta(1.0, 105, "2026-05-01T00:00:00Z", "2026-05-01T00:00:00Z");
    expect(deltaUnits).toBe(0);
  });

  it("incremental cost in next hour: only delta billed", () => {
    // last hour: $1.00 → 105; new total: $1.50 → 158; delta = 53
    const { totalUnits, deltaUnits } = computeDelta(
      1.5,
      105,
      "2026-05-01T00:00:00Z",
      "2026-05-01T00:00:00Z",
    );
    expect(totalUnits).toBe(158);
    expect(deltaUnits).toBe(53);
  });

  it("billing period rollover resets the delta baseline", () => {
    const { deltaUnits } = computeDelta(0.5, 105, "2026-04-01T00:00:00Z", "2026-05-01T00:00:00Z");
    // 0.5 * 1.05 * 100 = 52.5 → 53. Period changed, baseline resets to 0.
    expect(deltaUnits).toBe(53);
  });
});

// ---------------------------------------------------------------------------
// First-100-free included threshold for paid plans. Mirrors the inline math in
// the 5d block of processWorkspace.
// ---------------------------------------------------------------------------
describe("detector included-threshold math (first 100 free on paid plans)", () => {
  const INCLUDED = 100;

  function billableUnits(systemCost: number, scansRun: number): number {
    const overageScans = Math.max(0, scansRun - INCLUDED);
    const billable = scansRun > 0 ? systemCost * (overageScans / scansRun) : 0;
    return Math.round(billable * 1.05 * 100);
  }

  it("50 scans (within 100 included): $0 billable, 0 units", () => {
    expect(billableUnits(0.05, 50)).toBe(0);
  });

  it("100 scans (exactly at threshold): $0 billable, 0 units", () => {
    expect(billableUnits(0.1, 100)).toBe(0);
  });

  it("200 scans, $0.20 total cost: half is overage → $0.10 × 1.05 = $0.105 → 11 units", () => {
    // overage proportion = 100/200 = 0.5; billable = 0.20 * 0.5 = 0.10
    // 0.10 * 1.05 * 100 = 10.5 → rounds to 11
    expect(billableUnits(0.2, 200)).toBe(11);
  });

  it("1000 scans, $1.30 total cost: 90% overage → $1.17 × 1.05 → $1.2285 → 123 units", () => {
    // overage = 900/1000 = 0.9; billable = 1.30 * 0.9 = 1.17
    // 1.17 * 1.05 * 100 = 122.85 → rounds to 123
    expect(billableUnits(1.3, 1000)).toBe(123);
  });

  it("counts failed scans that used inference in the denominator: 100 completed + 50 failed-billed = 150", () => {
    // scansRun is the canonical ClickHouse count of runs whose latest version
    // completed OR recorded inference usage — a failed run that burned model
    // calls is one scan. Before the fix this read as 100 scans (no overage);
    // now 50 of 150 scans are billable.
    // billable = 0.30 * (50/150) = 0.10 → 0.10 * 1.05 * 100 = 10.5 → 11
    expect(billableUnits(0.3, 150)).toBe(11);
  });

  it("upgrading from Free preserves the 100-free benefit: 99 scans on Starter bills $0", () => {
    // Reflects the "Starter is never worse than Free" invariant.
    expect(billableUnits(0.1, 99)).toBe(0);
  });

  it("0 scans guards against divide-by-zero", () => {
    expect(billableUnits(0, 0)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// The code the detector (5d) and Loop (5e) paths share, against the examples
// the mirrors above pin down.
// ---------------------------------------------------------------------------
describe("hostedOverageUnits", () => {
  it("bills the overage share of the hosted cost at 1.05x, in $0.01 units", () => {
    expect(hostedOverageUnits(50, 0.05, 100)).toBe(0);
    expect(hostedOverageUnits(100, 0.1, 100)).toBe(0);
    expect(hostedOverageUnits(200, 0.2, 100)).toBe(11);
    expect(hostedOverageUnits(1000, 1.3, 100)).toBe(123);
    expect(hostedOverageUnits(0, 0, 100)).toBe(0);
  });
});

describe("reportMeterDelta", () => {
  const PERIOD = "2026-05-01T00:00:00Z";
  const report = (
    client: import("stripe").default,
    totalUnits: number,
    previous: { lastReportedUnits?: number; lastReportedPeriodStart?: string | null },
  ) =>
    reportMeterDelta({
      source: "detector",
      totalUnits,
      previous,
      periodStart: PERIOD,
      workspaceId: "ws-1",
      customerId: "cus_x",
      stripeClient: client,
      detail: "test",
    });

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("reports only the units new this period and moves the baseline to the total", async () => {
    const { client, create } = makeStripe();
    const baseline = await report(client, 158, {
      lastReportedUnits: 105,
      lastReportedPeriodStart: PERIOD,
    });
    expect(create.mock.calls[0][0].payload.value).toBe("53");
    expect(baseline).toEqual({ lastReportedUnits: 158, lastReportedPeriodStart: PERIOD });
  });

  it("resets the baseline when the period rolled over", async () => {
    const { client, create } = makeStripe();
    await report(client, 53, {
      lastReportedUnits: 105,
      lastReportedPeriodStart: "2026-04-01T00:00:00Z",
    });
    expect(create.mock.calls[0][0].payload.value).toBe("53");
  });

  it("reports nothing when nothing is new, rolling the baseline to this period", async () => {
    const { client, create } = makeStripe();
    const baseline = await report(client, 105, {
      lastReportedUnits: 105,
      lastReportedPeriodStart: PERIOD,
    });
    expect(create).not.toHaveBeenCalled();
    expect(baseline).toEqual({ lastReportedUnits: 105, lastReportedPeriodStart: PERIOD });
  });

  it("reports the whole total when this period has no reported units yet", async () => {
    const { client, create } = makeStripe();
    const baseline = await report(client, 40, { lastReportedPeriodStart: PERIOD });
    expect(create.mock.calls[0][0].payload.value).toBe("40");
    expect(baseline).toEqual({ lastReportedUnits: 40, lastReportedPeriodStart: PERIOD });
  });

  it("leaves the baseline as it was when Stripe refuses, so the next run retries", async () => {
    const { client, create } = makeStripe();
    create.mockRejectedValueOnce(new Error("stripe 503"));
    expect(
      await report(client, 158, { lastReportedUnits: 105, lastReportedPeriodStart: PERIOD }),
    ).toEqual({});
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
