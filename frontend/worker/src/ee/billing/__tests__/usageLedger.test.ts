import { beforeEach, describe, expect, it, vi } from "vitest";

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
    projectFindMany: vi.fn(async () => [] as { id: string; workspaceId: string }[]),
    logCounts: vi.fn(async (_params: { start: Date; end: Date; repeats?: boolean }) => ({
      counts: [] as unknown[],
      repeats: null as unknown,
    })),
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
        updateMany: mocks.updateMany,
      },
      project: { findMany: mocks.projectFindMany },
      $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
    },
  };
});
vi.mock("../clickhouse.js", () => ({ getUsageLogCounts: mocks.logCounts }));

import {
  MAX_FREEZE_AGE_MS,
  MAX_HOURS_PER_RUN,
  floorToHour,
  freezeUsageHours,
  toUsageHourRows,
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
  mocks.cursor.value = null;
  mocks.logCounts.mockResolvedValue({ counts: [], repeats: null });
  mocks.projectFindMany.mockResolvedValue([]);
});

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

  it("reads the hour without repeats, then moves the cursor before writing its rows", async () => {
    mocks.cursor.value = cursorAt("2026-12-03T10:00:00Z");
    mocks.logCounts.mockResolvedValueOnce({
      counts: [{ projectId: "p1", source: "user", traces: 1, spans: 3 }],
      repeats: null,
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
      return { counts: [{ projectId: "p1", source: "user", traces: 1, spans: 1 }], repeats: null };
    });
    mocks.projectFindMany.mockResolvedValueOnce([{ id: "p1", workspaceId: "ws1" }]);

    const frozen = await freezeUsageHours(at("2026-12-03T13:30:00Z"), unlimited);

    expect(frozen).toBe(0);
    expect(mocks.createMany).not.toHaveBeenCalled();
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
