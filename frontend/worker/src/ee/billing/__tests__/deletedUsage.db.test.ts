/**
 * getDeletedUsage against a real Postgres with the migrations applied: only
 * applied records of the workspace count, only for hours wholly inside the
 * window, and the billed-project filter applies to events but not to RCA runs.
 * Skipped unless TEST_DATABASE_URL is set:
 *   TEST_DATABASE_URL=postgresql://... pnpm --filter traceroot-worker test db.test
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@traceroot/core";
import { getDeletedUsage } from "../deletedUsage.js";

vi.mock("@traceroot/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@traceroot/core")>();
  const url = process.env.TEST_DATABASE_URL;
  return url
    ? { ...actual, prisma: new actual.PrismaClient({ datasources: { db: { url } } }) }
    : actual;
});

const url = process.env.TEST_DATABASE_URL;
const suffix = Math.random().toString(36).slice(2, 8);
const ws = `w_deleted_${suffix}`;
const otherWs = `w_deleted_other_${suffix}`;
const p1 = `p_deleted_1_${suffix}`;
const p2 = `p_deleted_2_${suffix}`;
const otherProject = `p_deleted_other_${suffix}`;
const at = (iso: string) => new Date(iso);

type Row = {
  workspaceId?: string;
  projectId?: string;
  meter: string;
  source?: string;
  hourStart: string;
  quantity: number;
  state?: string;
};

let requests = 0;
async function insert(rows: Row[]) {
  requests += 1;
  await prisma.deletedUsageHour.createMany({
    data: rows.map((row) => ({
      requestId: `r_${suffix}_${requests}`,
      workspaceId: row.workspaceId ?? ws,
      projectId: row.projectId ?? p1,
      meter: row.meter,
      source: row.source ?? "user",
      hourStart: at(row.hourStart),
      quantity: row.quantity,
      state: row.state ?? "applied",
    })),
  });
}

describe.skipIf(!url)("getDeletedUsage (Postgres)", () => {
  beforeAll(async () => {
    await prisma.workspace.create({ data: { id: ws, name: ws } });
    await prisma.workspace.create({ data: { id: otherWs, name: otherWs } });
  });

  afterAll(async () => {
    // The records cascade with their workspace.
    await prisma.workspace.deleteMany({ where: { id: { in: [ws, otherWs] } } });
    await prisma.$disconnect();
  });

  const clear = () =>
    prisma.deletedUsageHour.deleteMany({ where: { workspaceId: { in: [ws, otherWs] } } });

  it("counts applied records of every billed project over all time, not pending ones", async () => {
    await clear();
    await insert([
      { meter: "traces", hourStart: "2026-11-10T08:00:00Z", quantity: 3 },
      { projectId: p2, meter: "traces", hourStart: "2026-12-10T08:00:00Z", quantity: 4 },
      { meter: "spans", source: "agent", hourStart: "2026-12-10T08:00:00Z", quantity: 40 },
      {
        meter: "detector_runs",
        source: "detector",
        hourStart: "2026-12-10T08:00:00Z",
        quantity: 2,
      },
      { meter: "traces", hourStart: "2026-12-10T09:00:00Z", quantity: 100, state: "pending" },
    ]);

    const usage = await getDeletedUsage({
      workspaceId: ws,
      projectIds: [p1, p2],
      start: new Date(0),
      end: at("2100-01-01T00:00:00Z"),
      rcaStart: new Date(0),
      rcaEnd: at("2100-01-01T00:00:00Z"),
    });

    expect(usage).toEqual({
      traces: 7,
      spans: 40,
      detectorRuns: 2,
      rcaRuns: 0,
      bySource: {
        user: { traces: 7, spans: 0 },
        detector: { traces: 0, spans: 0 },
        agent: { traces: 0, spans: 40 },
      },
    });
  });

  it("counts only hours wholly inside a window that starts and ends mid-hour", async () => {
    await clear();
    await insert([
      { meter: "traces", hourStart: "2026-12-01T14:00:00Z", quantity: 1 },
      { meter: "traces", hourStart: "2026-12-01T15:00:00Z", quantity: 10 },
      { meter: "traces", hourStart: "2026-12-31T14:00:00Z", quantity: 100 },
      { meter: "traces", hourStart: "2026-12-31T15:00:00Z", quantity: 1000 },
    ]);

    const usage = await getDeletedUsage({
      workspaceId: ws,
      projectIds: [p1],
      start: at("2026-12-01T14:23:00Z"),
      end: at("2026-12-31T15:23:00Z"),
      rcaStart: at("2026-12-01T14:23:00Z"),
      rcaEnd: at("2026-12-31T15:23:00Z"),
    });

    expect(usage.traces).toBe(110);
  });

  it("leaves out events of projects billing does not count, but keeps their RCA runs", async () => {
    await clear();
    await insert([
      { meter: "traces", hourStart: "2026-12-10T08:00:00Z", quantity: 5 },
      { projectId: p2, meter: "traces", hourStart: "2026-12-10T08:00:00Z", quantity: 50 },
      { projectId: p2, meter: "detector_runs", hourStart: "2026-12-10T08:00:00Z", quantity: 6 },
      { projectId: p2, meter: "rca_runs", hourStart: "2026-12-10T08:00:00Z", quantity: 7 },
    ]);

    const usage = await getDeletedUsage({
      workspaceId: ws,
      projectIds: [p1],
      start: at("2026-12-01T00:00:00Z"),
      end: at("2027-01-01T00:00:00Z"),
      rcaStart: at("2026-12-01T00:00:00Z"),
      rcaEnd: at("2027-01-01T00:00:00Z"),
    });

    expect(usage.traces).toBe(5);
    expect(usage.detectorRuns).toBe(0);
    expect(usage.rcaRuns).toBe(7);
  });

  it("counts RCA runs over their own window", async () => {
    await clear();
    await insert([
      { meter: "rca_runs", hourStart: "2026-12-04T09:00:00Z", quantity: 2 },
      { meter: "rca_runs", hourStart: "2026-12-04T10:00:00Z", quantity: 20 },
    ]);

    const usage = await getDeletedUsage({
      workspaceId: ws,
      projectIds: [p1],
      start: at("2026-12-01T00:00:00Z"),
      end: at("2027-01-01T00:00:00Z"),
      rcaStart: at("1970-01-01T00:00:00Z"),
      rcaEnd: at("2026-12-04T10:30:00Z"),
    });

    expect(usage.rcaRuns).toBe(2);
  });

  it("never counts another workspace's records", async () => {
    await clear();
    await insert([
      {
        workspaceId: otherWs,
        projectId: otherProject,
        meter: "traces",
        hourStart: "2026-12-10T08:00:00Z",
        quantity: 9,
      },
      {
        workspaceId: otherWs,
        projectId: otherProject,
        meter: "rca_runs",
        hourStart: "2026-12-10T08:00:00Z",
        quantity: 9,
      },
    ]);

    const usage = await getDeletedUsage({
      workspaceId: ws,
      projectIds: [p1, otherProject],
      start: at("2026-12-01T00:00:00Z"),
      end: at("2027-01-01T00:00:00Z"),
      rcaStart: at("2026-12-01T00:00:00Z"),
      rcaEnd: at("2027-01-01T00:00:00Z"),
    });

    expect(usage.traces).toBe(0);
    expect(usage.rcaRuns).toBe(0);
  });
});
