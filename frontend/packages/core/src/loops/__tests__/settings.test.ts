import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_LOOP_RUN_CONCURRENCY,
  isDurableLoopExecutionEnabled,
  loopRunConcurrency,
} from "../settings.ts";

afterEach(() => {
  delete process.env.LOOP_DURABLE_EXECUTION;
  delete process.env.LOOP_RUN_CONCURRENCY;
});

describe("isDurableLoopExecutionEnabled", () => {
  it.each([
    ["true", true],
    [" ON ", true],
    ["1", true],
    ["Yes", true],
    ["false", false],
    ["", false],
    [undefined, false],
  ])("reads LOOP_DURABLE_EXECUTION=%j as %s", (value, enabled) => {
    expect(isDurableLoopExecutionEnabled(value)).toBe(enabled);
  });

  it("reads the environment when called without a value", () => {
    expect(isDurableLoopExecutionEnabled()).toBe(false);
    process.env.LOOP_DURABLE_EXECUTION = "on";
    expect(isDurableLoopExecutionEnabled()).toBe(true);
  });
});

describe("loopRunConcurrency", () => {
  it.each([undefined, "", "0", "-1", "1.5", "two"])(
    "falls back to the default for LOOP_RUN_CONCURRENCY=%j",
    (value) => {
      if (value !== undefined) process.env.LOOP_RUN_CONCURRENCY = value;
      expect(loopRunConcurrency()).toBe(DEFAULT_LOOP_RUN_CONCURRENCY);
    },
  );

  it("reads a positive integer", () => {
    process.env.LOOP_RUN_CONCURRENCY = " 4 ";
    expect(loopRunConcurrency()).toBe(4);
  });
});
