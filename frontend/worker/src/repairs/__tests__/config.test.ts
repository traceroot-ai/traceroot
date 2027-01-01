import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_REPAIR_DISPATCH_CRON,
  isRepairWorkerEnabled,
  repairDispatchCron,
  repairReproduceTimeoutMs,
} from "../config.js";

afterEach(() => vi.unstubAllEnvs());

describe("repair worker settings", () => {
  it("is off unless REPAIR_ATTEMPTS_ENABLED is a true spelling", () => {
    expect(isRepairWorkerEnabled(undefined)).toBe(false);
    expect(isRepairWorkerEnabled("false")).toBe(false);
    expect(isRepairWorkerEnabled(" On ")).toBe(true);
  });

  it("falls back to the default tick on a bad cron expression", () => {
    vi.stubEnv("REPAIR_DISPATCH_CRON", "every minute");
    expect(repairDispatchCron()).toBe(DEFAULT_REPAIR_DISPATCH_CRON);
    vi.stubEnv("REPAIR_DISPATCH_CRON", "*/30 * * * * *");
    expect(repairDispatchCron()).toBe("*/30 * * * * *");
  });

  it("never asks the agent for longer than its own reproduction limit", () => {
    vi.stubEnv("REPAIR_REPRODUCE_TIMEOUT_MS", String(5 * 60 * 60 * 1000));
    expect(repairReproduceTimeoutMs()).toBe(30 * 60 * 1000);
    vi.stubEnv("REPAIR_REPRODUCE_TIMEOUT_MS", "abc");
    expect(repairReproduceTimeoutMs()).toBe(20 * 60 * 1000);
  });
});
