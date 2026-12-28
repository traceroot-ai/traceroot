import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  REPAIR_VERIFY_MAX_DEADLINE_MS,
  REPAIR_VERIFY_MIN_DEADLINE_MS,
} from "@traceroot/core/repair-attempts";
import {
  DEFAULT_REPAIR_DISPATCH_CRON,
  DEFAULT_REPAIR_REPRODUCE_CONCURRENCY,
  DEFAULT_REPAIR_REPRODUCE_TIMEOUT_MS,
  DEFAULT_REPAIR_VERIFY_CONCURRENCY,
  isRepairWorkerEnabled,
  pendingBlockReason,
  repairDispatchCron,
  repairReproduceConcurrency,
  repairReproduceTimeoutMs,
  repairVerifyConcurrency,
  repairVerifyTimeoutMs,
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
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("REPAIR_DISPATCH_CRON", "every minute");
    expect(repairDispatchCron()).toBe(DEFAULT_REPAIR_DISPATCH_CRON);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/"every minute" is not a valid cron/));
    warn.mockRestore();
    vi.stubEnv("REPAIR_DISPATCH_CRON", "*/30 * * * * *");
    expect(repairDispatchCron()).toBe("*/30 * * * * *");
  });

  it("never asks the agent for longer than its own reproduction limit", () => {
    vi.stubEnv("REPAIR_REPRODUCE_TIMEOUT_MS", String(5 * 60 * 60 * 1000));
    expect(repairReproduceTimeoutMs()).toBe(30 * 60 * 1000);
    vi.stubEnv("REPAIR_REPRODUCE_TIMEOUT_MS", "abc");
    expect(repairReproduceTimeoutMs()).toBe(20 * 60 * 1000);
  });

  it("never gives a reproduction less than a minute", () => {
    vi.stubEnv("REPAIR_REPRODUCE_TIMEOUT_MS", "1");
    expect(repairReproduceTimeoutMs()).toBe(60_000);
    vi.stubEnv("REPAIR_REPRODUCE_TIMEOUT_MS", "90000");
    expect(repairReproduceTimeoutMs()).toBe(90_000);
  });

  it("gives a verification at least the shortest deadline the agent takes, and at most its limit", () => {
    expect(repairVerifyTimeoutMs()).toBe(REPAIR_VERIFY_MAX_DEADLINE_MS);
    for (const short of ["1", "60000", "900000", String(REPAIR_VERIFY_MIN_DEADLINE_MS - 1)]) {
      vi.stubEnv("REPAIR_VERIFY_TIMEOUT_MS", short);
      expect(repairVerifyTimeoutMs()).toBe(REPAIR_VERIFY_MIN_DEADLINE_MS);
    }
    vi.stubEnv("REPAIR_VERIFY_TIMEOUT_MS", String(REPAIR_VERIFY_MIN_DEADLINE_MS));
    expect(repairVerifyTimeoutMs()).toBe(REPAIR_VERIFY_MIN_DEADLINE_MS);
    vi.stubEnv("REPAIR_VERIFY_TIMEOUT_MS", "99999999");
    expect(repairVerifyTimeoutMs()).toBe(REPAIR_VERIFY_MAX_DEADLINE_MS);
    vi.stubEnv("REPAIR_VERIFY_TIMEOUT_MS", "abc");
    expect(repairVerifyTimeoutMs()).toBe(REPAIR_VERIFY_MAX_DEADLINE_MS);
  });

  it("reads only plain decimal numbers", () => {
    for (const bad of ["0x493e0", "3e5", "300000.0", "+300000", "300_000"]) {
      vi.stubEnv("REPAIR_REPRODUCE_TIMEOUT_MS", bad);
      expect(repairReproduceTimeoutMs()).toBe(DEFAULT_REPAIR_REPRODUCE_TIMEOUT_MS);
    }
  });
});

describe("the pending-attempt rule", () => {
  const now = new Date("2026-12-10T12:00:00Z");
  const on = { REPAIR_ATTEMPTS_ENABLED: "true", REPAIR_ATTEMPTS_PROJECT_IDS: "p1" };
  const createdAgo = (ms: number) => ({
    projectId: "p1",
    createTime: new Date(now.getTime() - ms),
  });

  it("runs an attended attempt of a rolled-out project", () => {
    expect(pendingBlockReason(createdAgo(60_000), on, now)).toBeNull();
  });

  it("blocks one whose project left the rollout, before checking its age", () => {
    expect(pendingBlockReason(createdAgo(60_000), {}, now)).toBe("repairs_disabled");
    expect(pendingBlockReason(createdAgo(31 * 60_000), {}, now)).toBe("repairs_disabled");
  });

  it("blocks one that waited past the attended window", () => {
    expect(pendingBlockReason(createdAgo(31 * 60_000), on, now)).toBe("dispatch_expired");
  });
});

describe("repair worker concurrency", () => {
  it("defaults to two reproductions and takes a positive integer", () => {
    expect(repairReproduceConcurrency()).toBe(DEFAULT_REPAIR_REPRODUCE_CONCURRENCY);
    vi.stubEnv("REPAIR_REPRODUCE_CONCURRENCY", "4");
    expect(repairReproduceConcurrency()).toBe(4);
    for (const bad of ["0", "-1", "1.5", "many", "0x10", "1e9"]) {
      vi.stubEnv("REPAIR_REPRODUCE_CONCURRENCY", bad);
      expect(repairReproduceConcurrency()).toBe(DEFAULT_REPAIR_REPRODUCE_CONCURRENCY);
    }
  });

  it("runs at most 16 reproductions at once", () => {
    for (const many of ["17", "1000000000", "99999999999"]) {
      vi.stubEnv("REPAIR_REPRODUCE_CONCURRENCY", many);
      expect(repairReproduceConcurrency()).toBe(16);
    }
  });

  it("runs one verification at a time unless set, and at most 8", () => {
    expect(repairVerifyConcurrency()).toBe(DEFAULT_REPAIR_VERIFY_CONCURRENCY);
    vi.stubEnv("REPAIR_VERIFY_CONCURRENCY", "3");
    expect(repairVerifyConcurrency()).toBe(3);
    vi.stubEnv("REPAIR_VERIFY_CONCURRENCY", "99");
    expect(repairVerifyConcurrency()).toBe(8);
    for (const bad of ["0", "-1", "2.5", "0x2", "x"]) {
      vi.stubEnv("REPAIR_VERIFY_CONCURRENCY", bad);
      expect(repairVerifyConcurrency()).toBe(DEFAULT_REPAIR_VERIFY_CONCURRENCY);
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
      REPAIR_VERIFY_TIMEOUT_MS: String(REPAIR_VERIFY_MAX_DEADLINE_MS),
      REPAIR_VERIFY_CONCURRENCY: String(DEFAULT_REPAIR_VERIFY_CONCURRENCY),
    };
    for (const [name, value] of Object.entries(defaults)) {
      const quoted = value.includes(" ") ? `"${value}"` : value;
      expect(example).toMatch(new RegExp(`^# ${name}=${escape(quoted)}\\s`, "m"));
      expect(compose).toContain(`${name}: \${${name}:-${value}}`);
    }
  });

  it("give a verification's shortest and longest deadline in minutes, as the code does", () => {
    const example = readFileSync(join(ROOT, ".env.example"), "utf8");
    const compose = readFileSync(join(ROOT, "docker-compose.prod.yml"), "utf8");
    const least = REPAIR_VERIFY_MIN_DEADLINE_MS / 60_000;
    const most = REPAIR_VERIFY_MAX_DEADLINE_MS / 60_000;
    expect(example).toMatch(
      new RegExp(
        `^# REPAIR_VERIFY_TIMEOUT_MS=.*at least ${least} minutes, at most ${most}\\)`,
        "m",
      ),
    );
    expect(compose).toContain(`at least ${least},`);
    expect(compose).toMatch(new RegExp(`at least ${least},\\s+# at most ${most}\\)`));
  });
});

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
