import { describe, expect, it } from "vitest";
import { getTimeGroup } from "./session-history-time";

describe("session history time groups", () => {
  const now = new Date(2026, 5, 2, 8);
  it("uses local calendar days for yesterday", () => {
    expect(getTimeGroup(new Date(2026, 5, 1, 23).toISOString(), now)).toBe("Yesterday");
    expect(getTimeGroup(new Date(2026, 5, 2, 1).toISOString(), now)).toBe("Today");
  });
  it("handles future and invalid timestamps", () => {
    expect(getTimeGroup(new Date(2026, 5, 2, 9).toISOString(), now)).toBe("Today");
    expect(getTimeGroup("invalid", now)).toBe("Unknown date");
  });
  it("keeps dates near a year old out of the zero-year group", () => {
    const date = new Date(2025, 5, 5, 8);
    expect(getTimeGroup(date.toISOString(), now)).toBe("12mo ago");
  });
});
