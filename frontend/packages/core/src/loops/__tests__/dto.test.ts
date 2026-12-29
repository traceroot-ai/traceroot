import { describe, expect, it } from "vitest";
import type { Loop, LoopRun } from "@prisma/client";
import { Prisma } from "@prisma/client";
import {
  isExpired,
  loopToDto,
  loopToPublic,
  runToDto,
  runToPublic,
  type LoopWithDetector,
} from "../queries.ts";

const at = new Date("2026-11-11T10:00:00Z");

const loop = (over: Partial<Loop> = {}, enableRca = false): LoopWithDetector =>
  ({
    id: "l1",
    projectId: "p1",
    detectorId: "d1",
    name: "Daily review",
    template: null,
    instructions: "look",
    scheduleKind: "interval",
    intervalHours: 6,
    weekday: null,
    hour: null,
    timezone: null,
    status: "active",
    dryRun: false,
    model: null,
    provider: null,
    source: null,
    lookbackHours: 24,
    nextRunAt: null,
    lastRunAt: null,
    failureStreak: 0,
    createdBy: "u1",
    createTime: at,
    updateTime: at,
    ...over,
    detector: { enableRca },
  }) as LoopWithDetector;

const run = (over: Partial<LoopRun> = {}): LoopRun =>
  ({
    id: "r1",
    loopId: "l1",
    seq: 1,
    trigger: "manual",
    slotAt: null,
    status: "pending",
    attempts: 0,
    sessionId: null,
    startedAt: null,
    finishedAt: null,
    summary: null,
    findingKeys: [],
    tracesRead: 0,
    error: null,
    metadata: null,
    costUsd: null,
    createTime: at,
    ...over,
  }) as LoopRun;

describe("a Loop's JSON shape", () => {
  it("writes dates as ISO strings and leaves unset ones null", () => {
    expect(loopToDto(loop())).toMatchObject({
      schedule: { kind: "interval", intervalHours: 6 },
      nextRunAt: null,
      lastRunAt: null,
      createTime: at.toISOString(),
    });
    expect(loopToDto(loop({ nextRunAt: at, lastRunAt: at }))).toMatchObject({
      nextRunAt: at.toISOString(),
      lastRunAt: at.toISOString(),
    });
  });

  it("carries its hidden detector's RCA setting", () => {
    expect(loopToDto(loop()).enableRca).toBe(false);
    expect(loopToDto(loop({}, true)).enableRca).toBe(true);
  });
});

describe("a run's JSON shape", () => {
  it("leaves a pending run's times, metadata and cost null", () => {
    expect(runToDto(run())).toMatchObject({
      slotAt: null,
      startedAt: null,
      finishedAt: null,
      metadata: null,
      costUsd: null,
    });
  });

  it("writes a finished run's times and its cost as a number", () => {
    expect(
      runToDto(
        run({
          slotAt: at,
          startedAt: at,
          finishedAt: at,
          status: "succeeded",
          metadata: { tracesInWindow: 3 },
          costUsd: new Prisma.Decimal("0.25"),
        }),
      ),
    ).toMatchObject({
      slotAt: at.toISOString(),
      startedAt: at.toISOString(),
      finishedAt: at.toISOString(),
      metadata: { tracesInWindow: 3 },
      costUsd: 0.25,
    });
  });
});

describe("the public API's shapes", () => {
  const meta = {
    pendingFindings: [{ key: "k" }],
    toolCalls: 4,
    agentStatus: "submitted",
    model: "m1",
    provider: "openai",
    source: "byok",
  };

  it("drops a run's internals, and lifts its tool calls and model out of the metadata", () => {
    const shaped = runToPublic(runToDto(run({ sessionId: "s1", metadata: meta })));
    expect(shaped).not.toHaveProperty("sessionId");
    expect(shaped).not.toHaveProperty("attempts");
    expect(shaped).not.toHaveProperty("metadata");
    expect(shaped).not.toHaveProperty("agentStatus");
    expect(shaped).toMatchObject({
      toolCalls: 4,
      modelUsed: { model: "m1", provider: "openai", source: "byok" },
    });
  });

  it("leaves tool calls and model null when the metadata has none", () => {
    expect(runToPublic(runToDto(run()))).toMatchObject({
      toolCalls: null,
      modelUsed: null,
    });
    expect(runToPublic(runToDto(run({ metadata: { model: "m1" } }))).modelUsed).toEqual({
      model: "m1",
      provider: null,
      source: null,
    });
  });

  it("drops a Loop's creator and RCA setting, and shapes its last run", () => {
    const summary = { runCount: 1, avgCostUsd: null, signalCount: 0 };
    const lastRun = runToDto(run({ sessionId: "s1", metadata: meta }));
    const shaped = loopToPublic({ ...loopToDto(loop({}, true)), ...summary, lastRun });
    expect(shaped).not.toHaveProperty("createdBy");
    expect(shaped).not.toHaveProperty("enableRca");
    expect(shaped.lastRun).toEqual(runToPublic(lastRun));
    expect(loopToPublic({ ...loopToDto(loop()), ...summary, lastRun: null }).lastRun).toBeNull();
  });
});

describe("a memory note's expiry", () => {
  it("never expires without a date, and expires at its date", () => {
    expect(isExpired({ expiresAt: null }, at)).toBe(false);
    expect(isExpired({ expiresAt: new Date(at.getTime() + 1) }, at)).toBe(false);
    expect(isExpired({ expiresAt: at }, at)).toBe(true);
  });
});

it("keeps report data but hides delivery state from project readers", () => {
  const metadata = {
    reportV1: { version: 1 },
    firstLookEmail: "sending",
    firstLookEmailDelivered: ["recipient"],
    firstLookEmailLease: "claim",
  };
  expect(runToDto(run({ metadata })).metadata).toEqual({ reportV1: { version: 1 } });
  expect(metadata.firstLookEmail).toBe("sending");
});
