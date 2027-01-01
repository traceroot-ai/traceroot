import { describe, expect, it, vi } from "vitest";

const add = vi.hoisted(() => vi.fn());

vi.mock("@traceroot/core", () => ({
  ALERT_WINDOWS: { "10m": 600_000 },
  DEFAULT_ALERT_WINDOW: "10m",
  isAlertWindow: (window: string) => window === "10m",
}));
vi.mock("../../queues/digest-queue.js", () => ({
  createDetectorDigestQueue: () => ({ add }),
  createRedisConnection: () => ({}),
  windowStartFor: (ts: number, windowMs: number) => Math.floor(ts / windowMs) * windowMs,
}));

import { scheduleFindingDigest } from "../digest-schedule.js";

describe("scheduleFindingDigest", () => {
  it("retries a failed flush, since a later finding cannot re-enqueue the window", async () => {
    await scheduleFindingDigest("p1", 1_000_000, "10m");

    expect(add.mock.calls[0][2]).toMatchObject({
      jobId: "digest:p1:600000",
      attempts: 5,
      backoff: { type: "exponential", delay: 5000 },
    });
  });
});
