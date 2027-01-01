import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_REPAIR_DISPATCH_CRON,
  DEFAULT_REPAIR_REPRODUCE_CONCURRENCY,
  DEFAULT_REPAIR_REPRODUCE_TIMEOUT_MS,
  isRepairWorkerEnabled,
  repairDispatchCron,
  repairReproduceConcurrency,
  repairReproduceTimeoutMs,
} from "../config.js";

const ROOT = join(import.meta.dirname, "../../../../..");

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

describe("repair worker concurrency", () => {
  it("defaults to two reproductions and takes a positive integer", () => {
    expect(repairReproduceConcurrency()).toBe(DEFAULT_REPAIR_REPRODUCE_CONCURRENCY);
    vi.stubEnv("REPAIR_REPRODUCE_CONCURRENCY", "4");
    expect(repairReproduceConcurrency()).toBe(4);
    for (const bad of ["0", "-1", "1.5", "many"]) {
      vi.stubEnv("REPAIR_REPRODUCE_CONCURRENCY", bad);
      expect(repairReproduceConcurrency()).toBe(DEFAULT_REPAIR_REPRODUCE_CONCURRENCY);
    }
  });
});

describe("the documented repair worker defaults", () => {
  it("are the code's defaults, in .env.example and the detector's compose environment", () => {
    const example = readFileSync(join(ROOT, ".env.example"), "utf8");
    const compose = readFileSync(join(ROOT, "docker-compose.prod.yml"), "utf8");
    const defaults: Record<string, string> = {
      REPAIR_DISPATCH_CRON: DEFAULT_REPAIR_DISPATCH_CRON,
      REPAIR_REPRODUCE_TIMEOUT_MS: String(DEFAULT_REPAIR_REPRODUCE_TIMEOUT_MS),
      REPAIR_REPRODUCE_CONCURRENCY: String(DEFAULT_REPAIR_REPRODUCE_CONCURRENCY),
    };
    for (const [name, value] of Object.entries(defaults)) {
      const quoted = value.includes(" ") ? `"${value}"` : value;
      expect(example).toMatch(new RegExp(`^# ${name}=${escape(quoted)}\\s`, "m"));
      expect(compose).toContain(`${name}: \${${name}:-${value}}`);
    }
  });
});

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
