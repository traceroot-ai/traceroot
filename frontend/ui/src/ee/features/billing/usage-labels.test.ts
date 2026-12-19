import { describe, it, expect } from "vitest";
import { PlanType } from "@traceroot/core";
import {
  RCA_RUN_QUOTAS,
  formatQuotaLabel,
  formatDetectorScanLabel,
  formatRunsLabel,
} from "./usage-labels";

describe("RCA_RUN_QUOTAS", () => {
  it("matches the Phase 2 spec — 30 / 100 / 100 / unlimited", () => {
    expect(RCA_RUN_QUOTAS[PlanType.FREE].included).toBe(30);
    expect(RCA_RUN_QUOTAS[PlanType.STARTER].included).toBe(100);
    expect(RCA_RUN_QUOTAS[PlanType.PRO].included).toBe(100);
    expect(RCA_RUN_QUOTAS[PlanType.ENTERPRISE].included).toBe(Infinity);
  });

  it("Starter and Pro share the same RCA pool (quota-parity rule)", () => {
    expect(RCA_RUN_QUOTAS[PlanType.STARTER].included).toBe(RCA_RUN_QUOTAS[PlanType.PRO].included);
    expect(RCA_RUN_QUOTAS[PlanType.STARTER].overageLabel).toBe(
      RCA_RUN_QUOTAS[PlanType.PRO].overageLabel,
    );
  });
});

describe("formatQuotaLabel", () => {
  it("renders quota for finite plans", () => {
    expect(formatQuotaLabel({ included: 100, overageLabel: "x" }, 7)).toBe("7 / 100");
    expect(formatQuotaLabel({ included: 30, overageLabel: "x" }, 0)).toBe("0 / 30");
  });

  it("renders Unlimited for enterprise plans", () => {
    expect(formatQuotaLabel({ included: Infinity, overageLabel: "x" }, 42)).toBe("42 (Unlimited)");
  });
});

describe("formatDetectorScanLabel", () => {
  it("formats with the host locale's digit grouping", () => {
    expect(formatDetectorScanLabel(0)).toBe("0");
    // The host decides the separator and the grouping: en-US 1,234,567, en-IN 12,34,567.
    expect(formatDetectorScanLabel(1234)).toBe((1234).toLocaleString());
    expect(formatDetectorScanLabel(1_234_567)).toBe((1_234_567).toLocaleString());
  });
});

describe("formatRunsLabel", () => {
  it("renders used / included for a capped plan", () => {
    expect(formatRunsLabel(12, 30)).toBe("12 / 30");
  });

  it("renders a bare count for an unlimited plan", () => {
    expect(formatRunsLabel(1234, Infinity)).toBe((1234).toLocaleString());
  });
});
