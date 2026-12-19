import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import {
  getSignal,
  lastReopen,
  listSignals,
  recentSignalHits,
  signalVersions,
} from "../ee/signals/index.ts";

const DAY_MS = 86_400_000;

/** A minimal stub signal/db good enough to drive getSignal through hitSeries. */
function stubDb() {
  return {
    signal: {
      findFirst: vi.fn(async () => ({
        id: "a",
        detectorId: "d",
        title: "A",
        reopenSeq: 0,
        mergedIntoId: null,
        rcas: [],
      })),
    },
    signalHit: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => null),
      groupBy: vi.fn(async () => []),
    },
    signalStatusEvent: { findMany: vi.fn(async () => []), findFirst: vi.fn(async () => null) },
    detector: { findMany: vi.fn(async () => [{ id: "d", name: "Failure" }]) },
    $queryRaw: vi.fn(async () => []),
  };
}

const HIT = {
  runId: "run-1",
  traceId: "trace-1",
  findingId: "finding-1",
  seenAt: new Date("2026-10-14T07:12:00Z"),
  traceStartTime: new Date("2026-10-14T07:10:00Z"),
  score: 0.9,
  criteriaVersion: 1,
  assignedAt: new Date("2026-10-14T07:13:00Z"),
};
const HIT_SELECT = {
  runId: true,
  traceId: true,
  findingId: true,
  seenAt: true,
  traceStartTime: true,
  gitRef: true,
  score: true,
  criteriaVersion: true,
  assignedAt: true,
};
const ORDER = [{ traceStartTime: "desc" }, { runId: "asc" }];

describe("recentSignalHits", () => {
  it("reads the window's latest hits by trace start, then by run id, up to the limit", async () => {
    const db = stubDb();
    db.signalHit.findMany.mockResolvedValue([HIT] as never);
    const from = new Date("2026-10-01T00:00:00Z");
    const to = new Date("2026-10-15T00:00:00Z");

    const hits = await recentSignalHits(db as never, { signalId: "a", from, to, limit: 20 });

    expect(hits).toEqual([HIT]);
    expect(db.signalHit.findMany).toHaveBeenCalledWith({
      where: { signalId: "a", traceStartTime: { not: null, gte: from, lt: to } },
      orderBy: ORDER,
      take: 20,
      select: HIT_SELECT,
    });
  });

  it("leaves out hits without a trace start when the window has no bounds", async () => {
    const db = stubDb();

    await recentSignalHits(db as never, { signalId: "a", limit: 5 });

    expect(db.signalHit.findMany).toHaveBeenCalledWith({
      where: { signalId: "a", traceStartTime: { not: null } },
      orderBy: ORDER,
      take: 5,
      select: HIT_SELECT,
    });
  });
});

describe("getSignal hits", () => {
  it("lists the window's 50 latest hits", async () => {
    const db = stubDb();
    db.signalHit.findMany.mockResolvedValue([HIT] as never);
    const from = new Date("2026-10-08T00:00:00Z");
    const to = new Date("2026-10-15T00:00:00Z");

    const result = await getSignal(db as never, { projectId: "p", signalId: "a", from, to });

    expect((result as { hits: unknown[] }).hits).toEqual([HIT]);
    expect(db.signalHit.findMany).toHaveBeenCalledWith({
      where: { signalId: "a", traceStartTime: { not: null, gte: from, lt: to } },
      orderBy: ORDER,
      take: 50,
      select: HIT_SELECT,
    });
  });
});

describe("getSignal day-bucket stepping", () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it("steps day buckets coarser than hourly for a long window", async () => {
    // Spy without replacing the implementation: buckets still compute correctly,
    // we just count how many times the formatter actually ran.
    const spy = vi.spyOn(Intl.DateTimeFormat.prototype, "formatToParts");

    const from = new Date("2026-01-01T00:00:00Z");
    const days = 400;
    const to = new Date(from.getTime() + days * DAY_MS);

    await getSignal(stubDb() as never, {
      projectId: "p",
      signalId: "a",
      from,
      to,
      tz: "UTC",
    });

    // A 1h step (the regressed behavior) would call the formatter on the order
    // of days * 24 (~9600) times for this window. A 12h step calls it on the
    // order of days * 2 (~800) times. Guard against sliding back to hourly.
    expect(spy.mock.calls.length).toBeGreaterThan(days);
    expect(spy.mock.calls.length).toBeLessThan(days * 4);
  });

  it("still lands in every calendar day across a DST transition", async () => {
    // America/New_York springs forward on 2026-03-08, so the local day
    // 2026-03-08 is only 23h long. Window is local midnight to local midnight,
    // 14 calendar days later.
    const from = new Date("2026-03-01T05:00:00Z"); // 2026-03-01T00:00 America/New_York (EST, UTC-5)
    const to = new Date("2026-03-15T04:00:00Z"); // 2026-03-15T00:00 America/New_York (EDT, UTC-4)

    const result = await getSignal(stubDb() as never, {
      projectId: "p",
      signalId: "a",
      from,
      to,
      tz: "America/New_York",
    });

    const expectedDays = Array.from(
      { length: 14 },
      (_, i) => `2026-03-${String(i + 1).padStart(2, "0")}`,
    );
    expect(
      (result as { hitSeries: { bucket: string; hits: number }[] }).hitSeries.map((s) => s.bucket),
    ).toEqual(expectedDays);
  });
});

describe("hour buckets across a DST change", () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.restoreAllMocks());

  // America/New_York falls back at 2026-11-01 02:00 local EDT -> 01:00 EST, i.e.
  // 2026-11-01 06:00 UTC. The window below (05:00-07:00 UTC) covers both real
  // occurrences of local "01:00".
  const dstFrom = new Date("2026-11-01T05:00:00Z");
  const dstTo = new Date("2026-11-01T07:00:00Z");

  it("keeps the two real hours of a fall-back night as distinct empty buckets", async () => {
    const result = await getSignal(stubDb() as never, {
      projectId: "p",
      signalId: "a",
      from: dstFrom,
      to: dstTo,
      tz: "America/New_York",
    });
    expect((result as { hitSeries: { bucket: string; hits: number }[] }).hitSeries).toEqual([
      { bucket: "2026-11-01T01:00-04:00", hits: 0 }, // 05:00-05:59 UTC, still EDT
      { bucket: "2026-11-01T01:00-05:00", hits: 0 }, // 06:00-06:59 UTC, now EST
    ]);
  });

  it("assigns Postgres hit rows to the right one of the two ambiguous hours", async () => {
    // Shaped like the real query's output: both rows share the same formatted
    // "bucket" label (Postgres can't know they're different hours without the
    // offset), so the offset column is what the merge in hitSeries keys on.
    const db = {
      ...stubDb(),
      $queryRaw: vi.fn(async () => [
        { bucket: "2026-11-01T01:00", offsetMinutes: -240, hits: 3 },
        { bucket: "2026-11-01T01:00", offsetMinutes: -300, hits: 5 },
      ]),
    };
    const result = await getSignal(db as never, {
      projectId: "p",
      signalId: "a",
      from: dstFrom,
      to: dstTo,
      tz: "America/New_York",
    });
    expect((result as { hitSeries: { bucket: string; hits: number }[] }).hitSeries).toEqual([
      { bucket: "2026-11-01T01:00-04:00", hits: 3 },
      { bucket: "2026-11-01T01:00-05:00", hits: 5 },
    ]);
  });

  it("buckets a :30-offset zone (Asia/Kolkata) by local hour, not by UTC hour", async () => {
    // IST is UTC+5:30, so its hour boundaries fall on the UTC half-hour: this window
    // (00:40-01:40 UTC) is local 06:10-07:10 IST, touching local hours 06:00 and 07:00
    // despite sitting inside a single UTC hour-ish span.
    const result = await getSignal(stubDb() as never, {
      projectId: "p",
      signalId: "a",
      from: new Date("2026-06-01T00:40:00Z"),
      to: new Date("2026-06-01T01:40:00Z"),
      tz: "Asia/Kolkata",
    });
    expect(
      (result as { hitSeries: { bucket: string; hits: number }[] }).hitSeries.map((s) => s.bucket),
    ).toEqual(["2026-06-01T06:00+05:30", "2026-06-01T07:00+05:30"]);
  });
});

describe("a Loop's signals", () => {
  const LOOP = { id: "loop-1", name: "Checkout watch", createdBy: "user-1" };
  const SYSTEM_LOOP = { id: "loop-2", name: "First look", createdBy: "system:first-look" };

  /** A user detector, the Loop's hidden one and a deleted Loop's, as findMany narrows them. */
  function listDb() {
    const detectors = [
      { id: "d", name: "Failure", owner: "user", loop: null },
      { id: "d-loop", name: "loop:d-loop", owner: "loop", loop: LOOP },
      { id: "d-orphan", name: "loop:d-orphan", owner: "loop", loop: null },
      { id: "d-system", name: "loop:d-system", owner: "loop", loop: SYSTEM_LOOP },
    ];
    return {
      signal: {
        findMany: vi.fn(async () => [
          { id: "s1", detectorId: "d", reopenSeq: 0, rcas: [] },
          { id: "s2", detectorId: "d-loop", reopenSeq: 0, rcas: [] },
        ]),
        count: vi.fn(async () => 2),
      },
      signalHit: { groupBy: vi.fn(async () => []) },
      detector: {
        findMany: vi.fn(
          async ({ where }: { where: { id?: { in: string[] }; name?: { in: string[] } } }) =>
            detectors.filter(
              (d) =>
                (!where.id || where.id.in.includes(d.id)) &&
                (!where.name || where.name.in.includes(d.name)),
            ),
        ),
      },
      loop: {
        findMany: vi.fn(async ({ where }: { where: { name: { in: string[] } } }) =>
          where.name.in.includes(LOOP.name) ? [{ detectorId: "d-loop" }] : [],
        ),
      },
    };
  }
  const whereOf = (db: ReturnType<typeof listDb>) =>
    (db.signal.findMany.mock.calls[0] as unknown as [{ where: Record<string, unknown> }])[0].where;
  const base = { projectId: "p", page: 0, limit: 50 };

  it("names the Loop, not its hidden detector, in one detector read", async () => {
    const db = listDb();
    const { signals } = await listSignals(db as never, base);
    expect(signals.map((s) => [s.detectorName, s.source])).toEqual([
      ["Failure", { kind: "detector" }],
      [null, { kind: "loop", loopId: "loop-1", loopName: "Checkout watch", firstLook: false }],
    ]);
    expect(db.detector.findMany).toHaveBeenCalledTimes(1);
    expect(db.loop.findMany).not.toHaveBeenCalled();
  });

  it("marks the system-created First look Loop by its creator", async () => {
    const db = listDb();
    db.signal.findMany.mockResolvedValue([
      { id: "s6", detectorId: "d-system", reopenSeq: 0, rcas: [] },
    ] as never);
    const { signals } = await listSignals(db as never, base);
    expect(signals[0].source).toEqual({
      kind: "loop",
      loopId: "loop-2",
      loopName: "First look",
      firstLook: true,
    });
  });

  it("tells a deleted Loop's signal from a deleted detector's", async () => {
    const db = listDb();
    db.signal.findMany.mockResolvedValue([
      { id: "s3", detectorId: "d-orphan", reopenSeq: 0, rcas: [] },
      { id: "s4", detectorId: "d-gone", reopenSeq: 0, rcas: [] },
      { id: "s5", detectorId: "d-loop", reopenSeq: 0, rcas: [] },
    ] as never);
    const { signals } = await listSignals(db as never, base);
    expect(signals.map((s) => [s.id, s.detectorName, s.source.kind])).toEqual([
      ["s3", null, "deleted_loop"],
      ["s4", null, "detector"],
      ["s5", null, "loop"],
    ]);
    expect(signals[1].source).toEqual({ kind: "detector" });
  });

  it("does not narrow without a filter", async () => {
    const db = listDb();
    await listSignals(db as never, base);
    expect(whereOf(db)).not.toHaveProperty("detectorId");
  });

  it("narrows to a Loop picked by name, via its hidden detector", async () => {
    const db = listDb();
    await listSignals(db as never, { ...base, loopNames: ["Checkout watch"] });
    expect(whereOf(db).detectorId).toEqual({ in: ["d-loop"] });
    expect(db.loop.findMany).toHaveBeenCalledWith({
      where: { projectId: "p", name: { in: ["Checkout watch"] } },
      select: { detectorId: true },
    });
  });

  it("matches nothing for a Loop name the project does not have", async () => {
    const db = listDb();
    await listSignals(db as never, { ...base, loopNames: ["Renamed away"] });
    expect(whereOf(db).detectorId).toEqual({ in: [] });
  });

  it("intersects a Loop filter with a detector-name filter", async () => {
    const db = listDb();
    await listSignals(db as never, {
      ...base,
      loopNames: ["Checkout watch"],
      detectorNames: ["Failure"],
    });
    expect(whereOf(db).detectorId).toEqual({ in: [] });
  });

  it("getSignal returns the Loop as its source and no detector name", async () => {
    const db = {
      ...stubDb(),
      detector: {
        findMany: vi.fn(async () => [{ id: "d", name: "loop:d", owner: "loop", loop: LOOP }]),
      },
    };
    const result = await getSignal(db as never, { projectId: "p", signalId: "a", tz: "UTC" });
    expect(result).toMatchObject({
      signal: {
        detectorName: null,
        source: { kind: "loop", loopId: "loop-1", loopName: "Checkout watch", firstLook: false },
      },
    });
  });
});

describe("signalVersions", () => {
  it("groups a signal's lifetime hits by git ref, the most recently hit first", async () => {
    const db = stubDb();
    db.signalHit.groupBy.mockResolvedValue([
      {
        gitRef: "f9e8d7c",
        _count: { _all: 2 },
        _min: { seenAt: new Date("2026-10-14T09:00:00Z") },
        _max: { seenAt: new Date("2026-10-14T10:00:00Z") },
      },
      {
        gitRef: null,
        _count: { _all: 1 },
        _min: { seenAt: new Date("2026-10-13T08:00:00Z") },
        _max: { seenAt: new Date("2026-10-13T08:00:00Z") },
      },
    ] as never);

    const versions = await signalVersions(db as never, "a");

    expect(db.signalHit.groupBy).toHaveBeenCalledWith({
      by: ["gitRef"],
      where: { signalId: "a" },
      _count: { _all: true },
      _min: { seenAt: true },
      _max: { seenAt: true },
      orderBy: { _max: { seenAt: "desc" } },
      take: 20,
    });
    expect(versions).toEqual([
      {
        gitRef: "f9e8d7c",
        hits: 2,
        firstSeenAt: new Date("2026-10-14T09:00:00Z"),
        lastSeenAt: new Date("2026-10-14T10:00:00Z"),
      },
      {
        gitRef: null,
        hits: 1,
        firstSeenAt: new Date("2026-10-13T08:00:00Z"),
        lastSeenAt: new Date("2026-10-13T08:00:00Z"),
      },
    ]);
  });

  it("is part of a signal's detail, whatever window its hits are read in", async () => {
    const db = stubDb();
    const result = await getSignal(db as never, {
      projectId: "p",
      signalId: "a",
      from: new Date("2026-10-01T00:00:00Z"),
      to: new Date("2026-10-02T00:00:00Z"),
    });
    expect(result && "versions" in result && result.versions).toEqual([]);
    expect(db.signalHit.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ where: { signalId: "a" } }),
    );
  });
});

describe("lastReopen", () => {
  it("reads the latest automatic reopen and the ref of the hit behind it", async () => {
    const db = stubDb();
    const at = new Date("2026-10-14T13:04:00Z");
    db.signalStatusEvent.findFirst.mockResolvedValue({
      gitRef: "c58b0e4",
      createTime: at,
    } as never);

    await expect(lastReopen(db as never, "a")).resolves.toEqual({
      gitRef: "c58b0e4",
      reopenedAt: at,
    });
    // Only reopens made by a new hit count; a person reopening the signal is not one.
    expect(db.signalStatusEvent.findFirst).toHaveBeenCalledWith({
      where: { signalId: "a", actorUserId: "system", reason: "new_hit" },
      orderBy: { createTime: "desc" },
      select: { gitRef: true, createTime: true },
    });
  });

  it("is null for a signal no hit has reopened, and part of its detail", async () => {
    const db = stubDb();
    const result = await getSignal(db as never, {
      projectId: "p",
      signalId: "a",
      from: new Date("2026-10-01T00:00:00Z"),
      to: new Date("2026-10-02T00:00:00Z"),
    });
    expect(result && "lastReopen" in result && result.lastReopen).toBeNull();
  });
});
