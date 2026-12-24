import { describe, expect, it } from "vitest";
import { formatCaseCost } from "./cost-format";

describe("formatCaseCost", () => {
  it("keeps significant digits for a sub-cent cost", () => {
    expect(formatCaseCost(0.000012)).toBe("$0.000012");
  });

  it("keeps four decimals at and above one cent", () => {
    expect(formatCaseCost(0.01)).toBe("$0.0100");
    expect(formatCaseCost(0.0123)).toBe("$0.0123");
    expect(formatCaseCost(1.5)).toBe("$1.5000");
  });

  it("keeps a genuine zero readable as zero", () => {
    expect(formatCaseCost(0)).toBe("$0.0000");
  });
});
