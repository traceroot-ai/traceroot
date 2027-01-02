import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

type Cursor = { startedAt: Date; frozenThrough: Date; comparedThrough: Date | null };

// An in-memory cursor row whose updateMany behaves as Postgres's compare-and-set does:
// it changes the row only when every condition in `where` still holds.
const mocks = vi.hoisted(() => {
  const cursor = { value: null as null | Cursor };
  return {
    cursor,
    cursorCreateMany: vi.fn(async ({ data }: { data: Cursor[] }) => {
      if (cursor.value) return { count: 0 };
      const { startedAt, frozenThrough } = data[0];
      cursor.value = { startedAt, frozenThrough, comparedThrough: null };
      return { count: 1 };
    }),
    findUniqueOrThrow: vi.fn(async () => {
      if (!cursor.value) throw new Error("no cursor");
      return { ...cursor.value };
    }),
    findUnique: vi.fn(async () => (cursor.value ? { ...cursor.value } : null)),
    updateMany: vi.fn(
      async ({
        where,
        data,
      }: {
        where: Partial<Cursor> & { id: number };
        data: Partial<Cursor>;
      }) => {
        const row = cursor.value;
        const time = (d: Date | null | undefined) => d?.getTime() ?? null;
        const { id: _id, ...conditions } = where;
        const holds =
          row !== null &&
          Object.entries(conditions).every(
            ([key, value]) => time(row[key as keyof Cursor]) === time(value),
          );
        if (!holds) return { count: 0 };
        cursor.value = { ...row, ...data };
        return { count: 1 };
      },
    ),
    createMany: vi.fn(async () => ({ count: 0 })),
    groupBy: vi.fn(async () => [] as unknown[]),
    projectFindMany: vi.fn(async () => [] as { id: string; workspaceId: string }[]),
    logCounts: vi.fn(async (_params: { start: Date; end: Date }) => ({
      counts: [] as unknown[],
    })),
    logRepeats: vi.fn(async (_params: { start: Date; end: Date }) => [] as unknown[]),
    live: vi.fn(),
    deleted: vi.fn(),
  };
});

vi.mock("@traceroot/core", () => {
  const tx = {
    usageHoursCursor: { updateMany: mocks.updateMany },
    usageHour: { createMany: mocks.createMany },
  };
  return {
    prisma: {
      usageHoursCursor: {
        createMany: mocks.cursorCreateMany,
        findUniqueOrThrow: mocks.findUniqueOrThrow,
        findUnique: mocks.findUnique,
        updateMany: mocks.updateMany,
      },
      usageHour: { groupBy: mocks.groupBy },
      project: { findMany: mocks.projectFindMany },
      $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
    },
  };
});
vi.mock("../clickhouse.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../clickhouse.js")>()),
  getUsageLogCounts: mocks.logCounts,
  getUsageLogRepeats: mocks.logRepeats,
  getWorkspaceUsageDetails: mocks.live,
}));
vi.mock("../deletedUsage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../deletedUsage.js")>()),
  getDeletedUsage: mocks.deleted,
}));

import {
  MAX_FREEZE_AGE_MS,
  MAX_HOURS_PER_RUN,
  compareClosedDays,
  floorToHour,
  freezeUsageHours,
  nextDayToCompare,
  runUsageLedger,
  toUsageHourRows,
  wallClockBudget,
} from "../usageLedger.js";

const at = (iso: string) => new Date(iso);
const HOUR_MS = 3_600_000;
const cursorAt = (frozenThrough: string, startedAt = frozenThrough): Cursor => ({
  startedAt: at(startedAt),
  frozenThrough: at(frozenThrough),
  comparedThrough: null,
});
const unlimited = { expired: () => false };
/** A budget that lasts `checks` checks. */
const budgetFor = (checks: number) => {
  let left = checks;
  return { expired: () => left-- <= 0 };
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  mocks.cursor.value = null;
  mocks.logCounts.mockResolvedValue({ counts: [] });
  mocks.logRepeats.mockResolvedValue([]);
  mocks.projectFindMany.mockResolvedValue([]);
  mocks.groupBy.mockResolvedValue([]);
  mocks.live.mockResolvedValue(live());
  mocks.deleted.mockResolvedValue(deleted());
});

/** Metering's /usage/details answer: stored-row counts per source. */
function live(user: [number, number] = [0, 0], agent: [number, number] = [0, 0]) {
  return {
    traces: user[0] + agent[0],
    spans: user[1] + agent[1],
    detectorRuns: 0,
    bySource: {
      user: { traces: user[0], spans: user[1] },
      detector: { traces: 0, spans: 0 },
      agent: { traces: agent[0], spans: agent[1] },
    },
  };
}

/** getDeletedUsage's answer: the usage in the applied deleted-usage records, per source. */
function deleted(user: [number, number] = [0, 0], agent: [number, number] = [0, 0]) {
  return { ...live(user, agent), rcaRuns: 0 };
}

describe("floorToHour", () => {
  it("floors to the whole UTC hour", () => {
    expect(floorToHour(at("2026-12-03T10:59:59.999Z"))).toEqual(at("2026-12-03T10:00:00Z"));
    expect(floorToHour(at("2026-12-03T10:00:00Z"))).toEqual(at("2026-12-03T10:00:00Z"));
  });
});

describe("toUsageHourRows", () => {
  it("writes non-zero meters only, and skips projects with no workspace", () => {
    const hour = at("2026-12-03T10:00:00Z");
    const rows = toUsageHourRows(
      [
        { projectId: "p1", source: "user", traces: 2, spans: 5 },
        { projectId: "p1", source: "agent", traces: 0, spans: 1 },
        { projectId: "gone", source: "user", traces: 1, spans: 1 },
      ],
      new Map([["p1", "ws1"]]),
      hour,
    );

    const row = { workspaceId: "ws1", projectId: "p1", hourStart: hour };
    expect(rows).toEqual([
      { ...row, meter: "traces", source: "user", quantity: 2 },
      { ...row, meter: "spans", source: "user", quantity: 5 },
      { ...row, meter: "spans", source: "agent", quantity: 1 },
    ]);
  });
});

describe("freezeUsageHours", () => {
  it("starts the cursor at the current hour and freezes nothing on the first run", async () => {
    const frozen = await freezeUsageHours(at("2026-12-03T10:05:00Z"), unlimited);

    expect(frozen).toBe(0);
    expect(mocks.cursor.value).toEqual(cursorAt("2026-12-03T10:00:00Z"));
    expect(mocks.logCounts).not.toHaveBeenCalled();
  });

  it("waits until ten minutes after the hour ends", async () => {
    mocks.cursor.value = cursorAt("2026-12-03T10:00:00Z");

    expect(await freezeUsageHours(at("2026-12-03T11:09:59Z"), unlimited)).toBe(0);
    expect(await freezeUsageHours(at("2026-12-03T11:10:00Z"), unlimited)).toBe(1);
    expect(mocks.cursor.value?.frozenThrough).toEqual(at("2026-12-03T11:00:00Z"));
  });

  it("reads the hour, then moves the cursor before writing its rows", async () => {
    mocks.cursor.value = cursorAt("2026-12-03T10:00:00Z");
    mocks.logCounts.mockResolvedValueOnce({
      counts: [{ projectId: "p1", source: "user", traces: 1, spans: 3 }],
    });
    mocks.projectFindMany.mockResolvedValueOnce([{ id: "p1", workspaceId: "ws1" }]);

    await freezeUsageHours(at("2026-12-03T11:30:00Z"), unlimited);

    expect(mocks.logCounts).toHaveBeenCalledWith({
      start: at("2026-12-03T10:00:00Z"),
      end: at("2026-12-03T11:00:00Z"),
      timeoutMs: expect.any(Number),
    });
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: { id: 1, frozenThrough: at("2026-12-03T10:00:00Z") },
      data: { frozenThrough: at("2026-12-03T11:00:00Z") },
    });
    expect(mocks.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ workspaceId: "ws1", meter: "traces", quantity: 1 }),
        expect.objectContaining({ workspaceId: "ws1", meter: "spans", quantity: 3 }),
      ],
      skipDuplicates: true,
    });
    expect(mocks.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.createMany.mock.invocationCallOrder[0]!,
    );
    expect(mocks.logRepeats).not.toHaveBeenCalled();
  });

  it("logs, for each hour that left any out, the usage of projects Postgres no longer has", async () => {
    mocks.cursor.value = cursorAt("2026-12-03T10:00:00Z");
    mocks.logCounts
      .mockResolvedValueOnce({
        counts: [
          { projectId: "p1", source: "user", traces: 1, spans: 3 },
          { projectId: "gone1", source: "user", traces: 1, spans: 3 },
          { projectId: "gone1", source: "agent", traces: 0, spans: 2 },
          { projectId: "gone2", source: "user", traces: 2, spans: 2 },
        ],
      })
      .mockResolvedValueOnce({
        counts: [{ projectId: "p1", source: "user", traces: 1, spans: 1 }],
      });
    mocks.projectFindMany.mockResolvedValue([{ id: "p1", workspaceId: "ws1" }]);

    expect(await freezeUsageHours(at("2026-12-03T12:30:00Z"), unlimited)).toBe(2);

    // Only p1's rows are written.
    const p1 = expect.objectContaining({ projectId: "p1" });
    expect(mocks.createMany).toHaveBeenNthCalledWith(1, { data: [p1, p1], skipDuplicates: true });
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(
      "[UsageLedger] froze 2026-12-03T10:00:00.000Z without traces=3 spans=7 " +
        "of 2 project(s) that Postgres no longer has",
    );
  });

  it("catches up oldest first, at most a day's hours per run", async () => {
    mocks.cursor.value = cursorAt("2026-12-01T00:00:00Z");

    const frozen = await freezeUsageHours(at("2026-12-03T12:00:00Z"), unlimited);

    expect(frozen).toBe(MAX_HOURS_PER_RUN);
    const starts = mocks.logCounts.mock.calls.map(([p]) => p.start.getTime());
    expect(starts).toHaveLength(24);
    expect(starts[0]).toBe(at("2026-12-01T00:00:00Z").getTime());
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
    expect(mocks.cursor.value?.frozenThrough).toEqual(at("2026-12-02T00:00:00Z"));

    // The next run carries on from there.
    await freezeUsageHours(at("2026-12-03T12:00:00Z"), unlimited);
    expect(mocks.cursor.value?.frozenThrough).toEqual(at("2026-12-03T00:00:00Z"));
  });

  it("refuses an hour older than the log's TTL minus a day, and leaves the cursor", async () => {
    const now = at("2026-12-03T12:00:00Z");
    const tooOld = new Date(now.getTime() - MAX_FREEZE_AGE_MS);
    mocks.cursor.value = cursorAt(tooOld.toISOString());

    expect(await freezeUsageHours(now, unlimited)).toBe(0);
    expect(mocks.logCounts).not.toHaveBeenCalled();
    expect(mocks.cursor.value?.frozenThrough).toEqual(tooOld);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("older than"));

    // An hour younger than the cap is frozen.
    const justInside = new Date(tooOld.getTime() + HOUR_MS);
    mocks.cursor.value = cursorAt(justInside.toISOString());
    expect(await freezeUsageHours(now, budgetFor(1))).toBe(1);
  });

  it("writes nothing when another run froze the hour first", async () => {
    mocks.cursor.value = cursorAt("2026-12-03T10:00:00Z");
    mocks.logCounts.mockImplementationOnce(async () => {
      // The other run commits while this one is reading ClickHouse.
      mocks.cursor.value = cursorAt("2026-12-03T11:00:00Z", "2026-12-03T10:00:00Z");
      return {
        counts: [
          { projectId: "p1", source: "user", traces: 1, spans: 1 },
          { projectId: "gone", source: "user", traces: 1, spans: 1 },
        ],
      };
    });
    mocks.projectFindMany.mockResolvedValueOnce([{ id: "p1", workspaceId: "ws1" }]);

    const frozen = await freezeUsageHours(at("2026-12-03T13:30:00Z"), unlimited);

    expect(frozen).toBe(0);
    expect(mocks.createMany).not.toHaveBeenCalled();
    // The run that froze the hour logs what it left out; this one does not.
    expect(console.warn).not.toHaveBeenCalled();
    // It stops rather than racing the other run through the next hours.
    expect(mocks.logCounts).toHaveBeenCalledTimes(1);
    expect(mocks.cursor.value?.frozenThrough).toEqual(at("2026-12-03T11:00:00Z"));
  });

  it("stops between hours once the budget is spent; the cursor holds its place", async () => {
    mocks.cursor.value = cursorAt("2026-12-03T00:00:00Z");

    const frozen = await freezeUsageHours(at("2026-12-03T12:00:00Z"), budgetFor(3));

    expect(frozen).toBe(3);
    expect(mocks.cursor.value?.frozenThrough).toEqual(at("2026-12-03T03:00:00Z"));
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("freezing resumes at 2026-12-03T03:00:00.000Z"),
    );
  });
});

describe("nextDayToCompare", () => {
  const cursor = (startedAt: string, frozenThrough: string, comparedThrough?: string) => ({
    startedAt: at(startedAt),
    frozenThrough: at(frozenThrough),
    comparedThrough: comparedThrough ? at(comparedThrough) : null,
  });

  it("starts with the first UTC day that begins a full day after the freeze started", () => {
    // Started at 05:00 on the 1st: the 2nd begins only 19 h later, so the 3rd is first.
    expect(nextDayToCompare(cursor("2026-12-01T05:00:00Z", "2026-12-10T00:00:00Z"))).toEqual(
      at("2026-12-03T00:00:00Z"),
    );
    // Started at midnight: the 2nd begins exactly 24 h later.
    expect(nextDayToCompare(cursor("2026-12-01T00:00:00Z", "2026-12-10T00:00:00Z"))).toEqual(
      at("2026-12-02T00:00:00Z"),
    );
  });

  it("waits until every hour of the day is frozen", () => {
    expect(nextDayToCompare(cursor("2026-12-01T00:00:00Z", "2026-12-02T23:00:00Z"))).toBeNull();
    expect(nextDayToCompare(cursor("2026-12-01T00:00:00Z", "2026-12-03T00:00:00Z"))).toEqual(
      at("2026-12-02T00:00:00Z"),
    );
  });

  it("carries on from compared_through", () => {
    const c = cursor("2026-12-01T00:00:00Z", "2026-12-10T00:00:00Z", "2026-12-05T00:00:00Z");
    expect(nextDayToCompare(c)).toEqual(at("2026-12-05T00:00:00Z"));
  });
});

describe("compareClosedDays", () => {
  const scopes = [
    { workspaceId: "ws1", projectIds: ["p1", "p2"] },
    { workspaceId: "ws2", projectIds: ["p3"] },
    { workspaceId: "projectless", projectIds: [] },
  ];
  /** Frozen through `frozenThrough`, started early enough that 2026-12-02 is the first day. */
  const readyThrough = (frozenThrough: string, comparedThrough: Date | null = null) => {
    mocks.cursor.value = {
      startedAt: at("2026-12-01T00:00:00Z"),
      frozenThrough: at(frozenThrough),
      comparedThrough,
    };
  };
  const logged = (mock: unknown, prefix: string) =>
    (mock as Mock).mock.calls
      .map(([line]) => line)
      .filter((line): line is string => typeof line === "string" && line.startsWith(prefix));
  const dailyLines = () =>
    logged(console.log, "[UsageLedger] daily").filter((line) => line.includes(" workspace="));
  const doneLines = () =>
    logged(console.log, "[UsageLedger] daily").filter((line) => line.includes(" done: "));

  it("compares each fully frozen day once, oldest first, reading it before claiming it", async () => {
    readyThrough("2026-12-04T00:00:00Z");

    expect(await compareClosedDays(scopes, unlimited)).toBe(2);

    expect(mocks.updateMany.mock.calls.map(([args]) => args)).toEqual([
      { where: { id: 1, comparedThrough: null }, data: { comparedThrough: at("2026-12-03") } },
      {
        where: { id: 1, comparedThrough: at("2026-12-03") },
        data: { comparedThrough: at("2026-12-04") },
      },
    ]);
    expect(mocks.cursor.value?.comparedThrough).toEqual(at("2026-12-04"));
    // Metering once per workspace with projects and day, over [D, D+1).
    expect(mocks.live.mock.calls.map(([p]) => [p.projectIds, p.start, p.end])).toEqual([
      [["p1", "p2"], at("2026-12-02"), at("2026-12-03")],
      [["p3"], at("2026-12-02"), at("2026-12-03")],
      [["p1", "p2"], at("2026-12-03"), at("2026-12-04")],
      [["p3"], at("2026-12-03"), at("2026-12-04")],
    ]);
    // The day's reads all come before its claim, and its lines after it.
    const claimedAt = mocks.updateMany.mock.invocationCallOrder[0]!;
    const firstLineAt = (console.log as unknown as Mock).mock.invocationCallOrder[
      (console.log as unknown as Mock).mock.calls.findIndex(([line]) => line === dailyLines()[0])
    ]!;
    expect(mocks.live.mock.invocationCallOrder[1]).toBeLessThan(claimedAt);
    expect(claimedAt).toBeLessThan(firstLineAt);
    // The repeats are read once per day, for every project at once.
    expect(mocks.logRepeats.mock.calls.map(([p]) => p)).toEqual([
      { start: at("2026-12-02"), end: at("2026-12-03"), timeoutMs: expect.any(Number) },
      { start: at("2026-12-03"), end: at("2026-12-04"), timeoutMs: expect.any(Number) },
    ]);
    expect(mocks.logCounts).not.toHaveBeenCalled();
    expect(dailyLines()).toHaveLength(4);
  });

  it("logs one line per workspace and day: ledger, live and diff per meter and source, and repeats", async () => {
    readyThrough("2026-12-03T00:00:00Z");
    mocks.groupBy.mockResolvedValueOnce([
      { projectId: "p1", meter: "traces", source: "user", _sum: { quantity: 5 } },
      { projectId: "p1", meter: "spans", source: "user", _sum: { quantity: 20 } },
      { projectId: "p2", meter: "spans", source: "agent", _sum: { quantity: 3 } },
      { projectId: "p3", meter: "traces", source: "user", _sum: { quantity: 1 } },
      { projectId: "p3", meter: "spans", source: "user", _sum: { quantity: 2 } },
      // Outside every workspace's scope (a paid workspace's deleted project): left out.
      { projectId: "p-deleted", meter: "spans", source: "user", _sum: { quantity: 100 } },
    ]);
    mocks.live.mockResolvedValueOnce(live([4, 20], [0, 3])).mockResolvedValueOnce(live([1, 2]));
    mocks.logRepeats.mockResolvedValueOnce([
      { projectId: "p1", traces: 1, spans: 2 },
      { projectId: "p-deleted", traces: 9, spans: 9 },
    ]);

    await compareClosedDays(scopes, unlimited);

    expect(mocks.groupBy).toHaveBeenCalledWith({
      by: ["projectId", "meter", "source"],
      where: { hourStart: { gte: at("2026-12-02"), lt: at("2026-12-03") } },
      _sum: { quantity: true },
    });
    expect(dailyLines()).toEqual([
      "[UsageLedger] daily day=2026-12-02 workspace=ws1 " +
        "traces.user=5/4/+1 traces.detector=0/0/0 traces.agent=0/0/0 " +
        "spans.user=20/20/0 spans.detector=0/0/0 spans.agent=3/3/0 " +
        "repeats=1/2 (ledger/live/diff; repeats traces/spans)",
      "[UsageLedger] daily day=2026-12-02 workspace=ws2 " +
        "traces.user=1/1/0 traces.detector=0/0/0 traces.agent=0/0/0 " +
        "spans.user=2/2/0 spans.detector=0/0/0 spans.agent=0/0/0 " +
        "repeats=0/0 (ledger/live/diff; repeats traces/spans)",
    ]);
    expect(doneLines()).toEqual([
      "[UsageLedger] daily day=2026-12-02 done: 2 compared, 0 failed, 1 with a difference " +
        "(workspaces)",
    ]);
  });

  it("shows a source that only one side has, and a negative difference", async () => {
    readyThrough("2026-12-03T00:00:00Z");
    mocks.live.mockResolvedValueOnce({
      ...live([2, 2]),
      bySource: { ...live([2, 2]).bySource, internal: { traces: 0, spans: 1 } },
    });

    await compareClosedDays([{ workspaceId: "ws1", projectIds: ["p1"] }], unlimited);

    expect(dailyLines()[0]).toContain(" traces.user=0/2/-2 ");
    expect(dailyLines()[0]).toContain(" spans.internal=0/1/-1 ");
  });

  it("adds the deleted-usage records applied for the day to the live side, per source", async () => {
    readyThrough("2026-12-03T00:00:00Z");
    mocks.groupBy.mockResolvedValueOnce([
      { projectId: "p1", meter: "traces", source: "user", _sum: { quantity: 5 } },
      { projectId: "p1", meter: "spans", source: "user", _sum: { quantity: 20 } },
      { projectId: "p2", meter: "spans", source: "agent", _sum: { quantity: 3 } },
    ]);
    mocks.live.mockResolvedValueOnce(live([4, 20], [0, 1]));
    mocks.deleted.mockResolvedValueOnce(deleted([2, 0], [0, 2]));

    await compareClosedDays([{ workspaceId: "ws1", projectIds: ["p1", "p2"] }], unlimited);

    // Stored rows plus records: traces.user 4 + 2, spans.agent 1 + 2.
    expect(dailyLines()).toEqual([
      "[UsageLedger] daily day=2026-12-02 workspace=ws1 " +
        "traces.user=5/6/-1 traces.detector=0/0/0 traces.agent=0/0/0 " +
        "spans.user=20/20/0 spans.detector=0/0/0 spans.agent=3/3/0 " +
        "repeats=0/0 (ledger/live/diff; repeats traces/spans)",
    ]);
    // The records of the workspace's billed projects, for the day's hours.
    expect(mocks.deleted).toHaveBeenCalledWith({
      workspaceId: "ws1",
      projectIds: ["p1", "p2"],
      start: at("2026-12-02"),
      end: at("2026-12-03"),
      rcaStart: at("2026-12-02"),
      rcaEnd: at("2026-12-03"),
    });
  });

  it("reads each workspace's deleted-usage records before its stored rows", async () => {
    readyThrough("2026-12-03T00:00:00Z");

    await compareClosedDays(scopes, unlimited);

    const order = [
      ...mocks.deleted.mock.invocationCallOrder.map((n) => [n, "deleted"] as const),
      ...mocks.live.mock.invocationCallOrder.map((n) => [n, "live"] as const),
    ]
      .sort(([a], [b]) => a - b)
      .map(([, read]) => read);
    expect(order).toEqual(["deleted", "live", "deleted", "live"]);
  });

  it("shows no difference for a day whose deletion the records cover", async () => {
    readyThrough("2026-12-03T00:00:00Z");
    mocks.groupBy.mockResolvedValueOnce([
      { projectId: "p1", meter: "traces", source: "user", _sum: { quantity: 5 } },
      { projectId: "p1", meter: "spans", source: "user", _sum: { quantity: 20 } },
      { projectId: "p3", meter: "traces", source: "agent", _sum: { quantity: 1 } },
    ]);
    // ws1 deleted 2 traces and 8 spans of the day; ws2 its one trace.
    mocks.live.mockResolvedValueOnce(live([3, 12])).mockResolvedValueOnce(live());
    mocks.deleted
      .mockResolvedValueOnce(deleted([2, 8]))
      .mockResolvedValueOnce(deleted([0, 0], [1, 0]));

    await compareClosedDays(scopes, unlimited);

    expect(dailyLines()).toHaveLength(2);
    expect(dailyLines()[0]).toContain(" traces.user=5/5/0 ");
    expect(dailyLines()[0]).toContain(" spans.user=20/20/0 ");
    expect(dailyLines()[1]).toContain(" traces.agent=1/1/0 ");
    expect(doneLines()).toEqual([
      "[UsageLedger] daily day=2026-12-02 done: 2 compared, 0 failed, 0 with a difference " +
        "(workspaces)",
    ]);
  });

  it("never logs a day another run claimed first", async () => {
    readyThrough("2026-12-03T00:00:00Z");
    mocks.findUnique.mockImplementationOnce(async () => {
      const seen = { ...mocks.cursor.value! };
      // The other run claims the day between this run's read and its claim.
      mocks.cursor.value = { ...seen, comparedThrough: at("2026-12-03") };
      return seen;
    });

    expect(await compareClosedDays(scopes, unlimited)).toBe(0);

    expect(dailyLines()).toEqual([]);
    expect(doneLines()).toEqual([]);
    expect(console.log).toHaveBeenCalledWith(
      "[UsageLedger] another run claimed day 2026-12-02 first",
    );
  });

  it.each([
    ["the repeats", () => mocks.logRepeats.mockRejectedValueOnce(new Error("timeout"))],
    ["the ledger", () => mocks.groupBy.mockRejectedValueOnce(new Error("postgres down"))],
  ])(
    "leaves a day unclaimed when reading %s fails, and the next run compares it",
    async (_, fail) => {
      readyThrough("2026-12-03T00:00:00Z");
      fail();

      expect(await compareClosedDays(scopes, unlimited)).toBe(0);

      expect(mocks.updateMany).not.toHaveBeenCalled();
      expect(mocks.cursor.value?.comparedThrough).toBeNull();
      expect(dailyLines()).toEqual([]);
      expect(console.error).toHaveBeenCalledWith(
        "[UsageLedger] daily day=2026-12-02 not compared: a shared read failed; " +
          "the next run reads the day again",
        expect.any(Error),
      );

      expect(await compareClosedDays(scopes, unlimited)).toBe(1);
      expect(mocks.cursor.value?.comparedThrough).toEqual(at("2026-12-03"));
      expect(dailyLines().map((line) => line.split(" ")[3])).toEqual([
        "workspace=ws1",
        "workspace=ws2",
      ]);
    },
  );

  it("carries on past a workspace whose comparison fails, and tallies it as failed", async () => {
    readyThrough("2026-12-03T00:00:00Z");
    mocks.live.mockRejectedValueOnce(new Error("timeout"));

    expect(await compareClosedDays(scopes, unlimited)).toBe(1);

    expect(dailyLines().map((line) => line.split(" ")[3])).toEqual(["workspace=ws2"]);
    expect(console.error).toHaveBeenCalledWith(
      "[UsageLedger] daily day=2026-12-02 workspace=ws1 comparison failed:",
      expect.any(Error),
    );
    expect(doneLines()).toEqual([
      "[UsageLedger] daily day=2026-12-02 done: 1 compared, 1 failed, 0 with a difference " +
        "(workspaces)",
    ]);
  });

  it("tallies a workspace whose deleted-usage records read fails as failed, and still claims the day", async () => {
    readyThrough("2026-12-03T00:00:00Z");
    mocks.deleted.mockRejectedValueOnce(new Error("postgres down"));

    expect(await compareClosedDays(scopes, unlimited)).toBe(1);

    expect(mocks.cursor.value?.comparedThrough).toEqual(at("2026-12-03"));
    // ws1's stored rows are never read, so nothing half-read is compared.
    expect(mocks.live.mock.calls.map(([p]) => p.projectIds)).toEqual([["p3"]]);
    expect(dailyLines().map((line) => line.split(" ")[3])).toEqual(["workspace=ws2"]);
    expect(console.error).toHaveBeenCalledWith(
      "[UsageLedger] daily day=2026-12-02 workspace=ws1 comparison failed:",
      expect.any(Error),
    );
    expect(doneLines()).toEqual([
      "[UsageLedger] daily day=2026-12-02 done: 1 compared, 1 failed, 0 with a difference " +
        "(workspaces)",
    ]);
  });

  it("never shows a day whose every metering read failed as clean", async () => {
    readyThrough("2026-12-03T00:00:00Z");
    mocks.live.mockRejectedValue(new Error("REST down"));

    expect(await compareClosedDays(scopes, unlimited)).toBe(1);

    expect(dailyLines()).toEqual([]);
    expect(doneLines()).toEqual([
      "[UsageLedger] daily day=2026-12-02 done: 0 compared, 2 failed, 0 with a difference " +
        "(workspaces)",
    ]);
  });

  it("leaves a day unclaimed when the budget runs out while reading it, and the next run compares it", async () => {
    readyThrough("2026-12-04T00:00:00Z");

    // One check before reading the day, one before ws1; the check before ws2 fails.
    expect(await compareClosedDays(scopes, budgetFor(2))).toBe(0);

    expect(mocks.live).toHaveBeenCalledTimes(1);
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.cursor.value?.comparedThrough).toBeNull();
    expect(dailyLines()).toEqual([]);
    expect(logged(console.warn, "[UsageLedger] daily")).toEqual([
      "[UsageLedger] daily day=2026-12-02 not compared: the time budget ran out while " +
        "reading it; the next run reads the day again",
    ]);

    expect(await compareClosedDays(scopes, unlimited)).toBe(2);
    expect(mocks.cursor.value?.comparedThrough).toEqual(at("2026-12-04"));
    expect(dailyLines().map((line) => line.split(" ").slice(2, 4).join(" "))).toEqual([
      "day=2026-12-02 workspace=ws1",
      "day=2026-12-02 workspace=ws2",
      "day=2026-12-03 workspace=ws1",
      "day=2026-12-03 workspace=ws2",
    ]);
  });

  it("claims no day once the budget is spent", async () => {
    readyThrough("2026-12-03T00:00:00Z");

    expect(await compareClosedDays(scopes, budgetFor(0))).toBe(0);

    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.cursor.value?.comparedThrough).toBeNull();
  });

  it("does nothing before the freeze has started", async () => {
    expect(await compareClosedDays(scopes, unlimited)).toBe(0);
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });
});

describe("wallClockBudget", () => {
  it("expires once the clock reaches the deadline", () => {
    let now = 1_000;
    const budget = wallClockBudget(500, () => now);

    expect(budget.expired()).toBe(false);
    now = 1_499;
    expect(budget.expired()).toBe(false);
    now = 1_500;
    expect(budget.expired()).toBe(true);
  });
});

describe("runUsageLedger", () => {
  const scopes = [{ workspaceId: "ws1", projectIds: ["p1"] }];
  const now = at("2026-12-03T00:30:00Z");

  it("freezes first, then compares the day that freezing completed", async () => {
    mocks.cursor.value = cursorAt("2026-12-02T23:00:00Z", "2026-12-01T00:00:00Z");

    await runUsageLedger(now, scopes, unlimited);

    expect(mocks.cursor.value).toMatchObject({
      frozenThrough: at("2026-12-03T00:00:00Z"),
      comparedThrough: at("2026-12-03T00:00:00Z"),
    });
    expect(mocks.logCounts.mock.calls.map(([p]) => p.start)).toEqual([at("2026-12-02T23:00:00Z")]);
    expect(mocks.logRepeats.mock.calls.map(([p]) => p.start)).toEqual([at("2026-12-02T00:00:00Z")]);
    expect(mocks.logCounts.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.logRepeats.mock.invocationCallOrder[0]!,
    );
    expect(console.log).toHaveBeenCalledWith(
      expect.stringMatching(
        /^\[UsageLedger\] phase done in \d+ ms: froze 1 hour\(s\), compared 1 day\(s\)$/,
      ),
    );
  });

  it("never throws: a failed freeze is logged, and closed days are still compared", async () => {
    // 2026-12-02 is frozen already; the freeze fails before it reads the cursor.
    mocks.cursor.value = cursorAt("2026-12-03T00:00:00Z", "2026-12-01T00:00:00Z");
    mocks.cursorCreateMany.mockRejectedValueOnce(new Error("postgres down"));

    await expect(runUsageLedger(now, scopes, unlimited)).resolves.toBeUndefined();

    expect(console.error).toHaveBeenCalledWith("[UsageLedger] freeze failed:", expect.any(Error));
    expect(mocks.live).toHaveBeenCalledWith(
      expect.objectContaining({ projectIds: ["p1"], start: at("2026-12-02T00:00:00Z") }),
    );
  });

  it("never throws when the comparison fails", async () => {
    mocks.findUnique.mockRejectedValueOnce(new Error("postgres down"));

    await expect(runUsageLedger(now, scopes, unlimited)).resolves.toBeUndefined();

    expect(console.error).toHaveBeenCalledWith(
      "[UsageLedger] daily comparison failed:",
      expect.any(Error),
    );
  });

  it("skips a phase while the previous one is still running", async () => {
    let release!: () => void;
    mocks.cursorCreateMany.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve({ count: 0 }))),
    );
    mocks.cursor.value = cursorAt("2026-12-03T00:00:00Z");

    const first = runUsageLedger(now, scopes, unlimited);
    await runUsageLedger(now, scopes, unlimited);

    expect(console.warn).toHaveBeenCalledWith(
      "[UsageLedger] previous ledger phase still running, skipping this one",
    );
    expect(mocks.cursorCreateMany).toHaveBeenCalledTimes(1);

    release();
    await first;
    // Once it has finished, the next phase runs.
    await runUsageLedger(now, scopes, unlimited);
    expect(mocks.cursorCreateMany).toHaveBeenCalledTimes(2);
  });
});

// Existing-workflow fixtures have no replay usage; the real replay source has dedicated DB/integration coverage.
vi.mock("../detectorReplayMeter.js", () => ({
  meterDetectorReplays: vi.fn(async () => ({
    known: 0,
    reserved: 0,
    cost: 0,
    inputTokens: 0,
    outputTokens: 0,
    unpriced: 0,
    byModel: [],
  })),
}));
