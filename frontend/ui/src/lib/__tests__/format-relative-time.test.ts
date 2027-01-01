import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { formatRelativeTime } from "../utils";

// A fixed "now" so the relative buckets don't depend on when the test runs.
const NOW = new Date("2026-06-10T12:00:00Z");

describe("formatRelativeTime", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns the placeholder for empty input", () => {
    expect(formatRelativeTime(null)).toBe("-");
    expect(formatRelativeTime(undefined)).toBe("-");
    expect(formatRelativeTime("")).toBe("-");
  });

  it("returns the placeholder for an unparseable string instead of 'Invalid Date'", () => {
    expect(formatRelativeTime("bad-date")).toBe("-");
    expect(formatRelativeTime("not a timestamp at all")).toBe("-");
  });

  it("returns the placeholder for an invalid Date object", () => {
    expect(formatRelativeTime(new Date("bad-date"))).toBe("-");
  });

  it("formats recent timestamps relative to now", () => {
    expect(formatRelativeTime("2026-06-10T11:59:30Z")).toBe("just now");
    expect(formatRelativeTime("2026-06-10T11:59:00Z")).toBe("1 minute ago");
    expect(formatRelativeTime("2026-06-10T11:15:00Z")).toBe("45 minutes ago");
    expect(formatRelativeTime("2026-06-10T11:00:00Z")).toBe("1 hour ago");
    expect(formatRelativeTime("2026-06-10T02:00:00Z")).toBe("10 hours ago");
    expect(formatRelativeTime("2026-06-09T12:00:00Z")).toBe("yesterday");
    expect(formatRelativeTime("2026-06-06T12:00:00Z")).toBe("4 days ago");
  });

  it("reads a backend timestamp without a zone marker as UTC", () => {
    expect(formatRelativeTime("2026-06-10T11:15:00")).toBe("45 minutes ago");
  });

  it("shows the calendar date for timestamps a week or more old", () => {
    const old = "2026-05-01T12:00:00Z";
    // Compare against the runtime's own locale formatting so the test passes on any locale.
    expect(formatRelativeTime(old)).toBe(new Date(old).toLocaleDateString());
  });
});
