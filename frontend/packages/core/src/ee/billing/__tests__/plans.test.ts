import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  AI_RUN_QUOTAS,
  RCA_RUN_QUOTAS,
  DETECTOR_RUN_QUOTAS,
  LOOP_RUN_QUOTAS,
  USAGE_CONFIG,
  PlanType,
  isAiRunBlocked,
  isRcaRunBlocked,
  isDetectorRunBlocked,
  isLoopRunBlocked,
  isIngestionBlocked,
  hasEntitlement,
  PLANS,
  planFeatures,
  isEntitledStatus,
  planForSubscription,
} from "../plans.ts";

describe("slack-integration entitlement", () => {
  it("is available on every plan (free tier included)", () => {
    expect(hasEntitlement(PlanType.FREE, "slack-integration")).toBe(true);
    expect(hasEntitlement(PlanType.STARTER, "slack-integration")).toBe(true);
    expect(hasEntitlement(PlanType.PRO, "slack-integration")).toBe(true);
    expect(hasEntitlement(PlanType.ENTERPRISE, "slack-integration")).toBe(true);
  });
});

describe("RCA_RUN_QUOTAS", () => {
  it("mirrors AI_RUN_QUOTAS shape and values per resolved decision", () => {
    expect(RCA_RUN_QUOTAS[PlanType.FREE].included).toBe(30);
    expect(RCA_RUN_QUOTAS[PlanType.STARTER].included).toBe(100);
    expect(RCA_RUN_QUOTAS[PlanType.PRO].included).toBe(100);
    expect(RCA_RUN_QUOTAS[PlanType.ENTERPRISE].included).toBe(Infinity);
  });

  it("Starter and Pro share quota (parity rule)", () => {
    expect(RCA_RUN_QUOTAS[PlanType.STARTER].included).toBe(RCA_RUN_QUOTAS[PlanType.PRO].included);
    expect(RCA_RUN_QUOTAS[PlanType.STARTER].overageLabel).toBe(
      RCA_RUN_QUOTAS[PlanType.PRO].overageLabel,
    );
  });
});

describe("RCA vs AI quota separation", () => {
  beforeEach(() => {
    vi.stubEnv("ENABLE_BILLING", "true");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("free plan: RCA usage does not count against AI run quota", () => {
    expect(isAiRunBlocked(PlanType.FREE, 0)).toBe(false);
    expect(isRcaRunBlocked(PlanType.FREE, 30)).toBe(true);
  });

  it("free plan: AI usage does not count against RCA quota", () => {
    expect(isRcaRunBlocked(PlanType.FREE, 0)).toBe(false);
    expect(isAiRunBlocked(PlanType.FREE, 30)).toBe(true);
  });

  it("paid plans: never hard-block on either meter", () => {
    expect(isAiRunBlocked(PlanType.STARTER, 9999)).toBe(false);
    expect(isRcaRunBlocked(PlanType.STARTER, 9999)).toBe(false);
    expect(isAiRunBlocked(PlanType.PRO, 9999)).toBe(false);
    expect(isRcaRunBlocked(PlanType.PRO, 9999)).toBe(false);
    expect(isAiRunBlocked(PlanType.ENTERPRISE, 99999)).toBe(false);
    expect(isRcaRunBlocked(PlanType.ENTERPRISE, 99999)).toBe(false);
  });
});

describe("DETECTOR_RUN_QUOTAS", () => {
  it("Free has a 100-scan hard cap; paid plans are unlimited", () => {
    expect(DETECTOR_RUN_QUOTAS[PlanType.FREE].included).toBe(100);
    expect(DETECTOR_RUN_QUOTAS[PlanType.STARTER].included).toBe(Infinity);
    expect(DETECTOR_RUN_QUOTAS[PlanType.PRO].included).toBe(Infinity);
    expect(DETECTOR_RUN_QUOTAS[PlanType.ENTERPRISE].included).toBe(Infinity);
  });
});

describe("isIngestionBlocked", () => {
  beforeEach(() => {
    vi.stubEnv("ENABLE_BILLING", "true");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("Free: blocked at exactly the 50k span cap (hard cap)", () => {
    const cap = USAGE_CONFIG.includedUnits;
    expect(isIngestionBlocked(PlanType.FREE, 0)).toBe(false);
    expect(isIngestionBlocked(PlanType.FREE, cap - 1)).toBe(false);
    expect(isIngestionBlocked(PlanType.FREE, cap)).toBe(true);
    expect(isIngestionBlocked(PlanType.FREE, cap + 100_000)).toBe(true);
  });

  // Regression: the free→paid upgrade case. A workspace that tripped the Free
  // cap (ingestion_blocked=true) and upgraded must NOT remain blocked — paid
  // ingestion overage is billed via Stripe, never hard-blocked. Mirrors the
  // paid-plan unblock branch already present for AI/RCA/detector.
  it("Paid plans: never blocked, even far above the free cap", () => {
    const wayOverFreeCap = USAGE_CONFIG.includedUnits * 100;
    expect(isIngestionBlocked(PlanType.STARTER, wayOverFreeCap)).toBe(false);
    expect(isIngestionBlocked(PlanType.PRO, wayOverFreeCap)).toBe(false);
    expect(isIngestionBlocked(PlanType.ENTERPRISE, wayOverFreeCap)).toBe(false);
  });

  it("respects ENABLE_BILLING=false (unblocks all)", () => {
    vi.stubEnv("ENABLE_BILLING", "false");
    expect(isIngestionBlocked(PlanType.FREE, 9_999_999)).toBe(false);
  });
});

describe("isDetectorRunBlocked", () => {
  beforeEach(() => {
    vi.stubEnv("ENABLE_BILLING", "true");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("Free: blocked at exactly 100 scans (hard cap)", () => {
    expect(isDetectorRunBlocked(PlanType.FREE, 0)).toBe(false);
    expect(isDetectorRunBlocked(PlanType.FREE, 99)).toBe(false);
    expect(isDetectorRunBlocked(PlanType.FREE, 100)).toBe(true);
    expect(isDetectorRunBlocked(PlanType.FREE, 5000)).toBe(true);
  });

  it("Paid plans: never blocked", () => {
    expect(isDetectorRunBlocked(PlanType.STARTER, 100_000)).toBe(false);
    expect(isDetectorRunBlocked(PlanType.PRO, 100_000)).toBe(false);
    expect(isDetectorRunBlocked(PlanType.ENTERPRISE, 100_000)).toBe(false);
  });

  it("respects ENABLE_BILLING=false (unblocks all)", () => {
    vi.stubEnv("ENABLE_BILLING", "false");
    expect(isDetectorRunBlocked(PlanType.FREE, 9999)).toBe(false);
  });
});

describe("LOOP_RUN_QUOTAS", () => {
  it("caps Free at 30 runs and leaves paid plans unlimited", () => {
    expect(LOOP_RUN_QUOTAS[PlanType.FREE].included).toBe(30);
    expect(LOOP_RUN_QUOTAS[PlanType.STARTER].included).toBe(Infinity);
    expect(LOOP_RUN_QUOTAS[PlanType.PRO].included).toBe(Infinity);
    expect(LOOP_RUN_QUOTAS[PlanType.ENTERPRISE].included).toBe(Infinity);
  });
});

describe("isLoopRunBlocked", () => {
  beforeEach(() => {
    vi.stubEnv("ENABLE_BILLING", "true");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("Free: blocked at exactly 30 runs (hard cap)", () => {
    expect(isLoopRunBlocked(PlanType.FREE, 0)).toBe(false);
    expect(isLoopRunBlocked(PlanType.FREE, 29)).toBe(false);
    expect(isLoopRunBlocked(PlanType.FREE, 30)).toBe(true);
    expect(isLoopRunBlocked(PlanType.FREE, 5000)).toBe(true);
  });

  it("Paid plans: never blocked", () => {
    expect(isLoopRunBlocked(PlanType.STARTER, 100_000)).toBe(false);
    expect(isLoopRunBlocked(PlanType.PRO, 100_000)).toBe(false);
    expect(isLoopRunBlocked(PlanType.ENTERPRISE, 100_000)).toBe(false);
  });

  it("respects ENABLE_BILLING=false (unblocks all)", () => {
    vi.stubEnv("ENABLE_BILLING", "false");
    expect(isLoopRunBlocked(PlanType.FREE, 5000)).toBe(false);
  });
});

describe("planForSubscription", () => {
  const originalPriceId = PLANS[PlanType.PRO].billingPriceId;
  beforeEach(() => {
    PLANS[PlanType.PRO].billingPriceId = "price_pro_test";
  });
  afterEach(() => {
    PLANS[PlanType.PRO].billingPriceId = originalPriceId;
  });

  it.each(["active", "trialing", "past_due"])("grants the price's plan while %s", (status) => {
    expect(isEntitledStatus(status)).toBe(true);
    expect(planForSubscription("price_pro_test", status)).toBe(PlanType.PRO);
  });

  it.each(["unpaid", "canceled", "incomplete", "incomplete_expired", "paused", null, undefined])(
    "falls back to free when the status is %s",
    (status) => {
      expect(isEntitledStatus(status)).toBe(false);
      expect(planForSubscription("price_pro_test", status)).toBe(PlanType.FREE);
    },
  );

  it("is free for an unknown or missing price even while active", () => {
    expect(planForSubscription("price_unknown", "active")).toBe(PlanType.FREE);
    expect(planForSubscription(null, "active")).toBe(PlanType.FREE);
  });
});

describe("planFeatures", () => {
  it("shows the Loop lines only while Loops are on", () => {
    expect(planFeatures(PLANS[PlanType.FREE], true)).toContain("30 loop runs / month");
    expect(planFeatures(PLANS[PlanType.STARTER], true)).toContain(
      "Unlimited detector and loop runs",
    );
    expect(planFeatures(PLANS[PlanType.FREE], false)).toEqual([
      "2 seats",
      "50k events / month included",
      "15-day retention",
      "100 detector runs / month",
      "30 chat + 30 RCA runs / month",
      "Slack alerts · BYOK or hosted LLM",
    ]);
    expect(planFeatures(PLANS[PlanType.STARTER], false)).toContain("Unlimited detector runs");
    for (const plan of Object.values(PLANS)) {
      expect(
        planFeatures(plan, false).filter((f) => /loop/i.test(f)),
        plan.name,
      ).toEqual([]);
    }
  });
});
