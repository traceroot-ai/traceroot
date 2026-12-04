/**
 * Usage ledger, in shadow.
 *
 * Metering counts traces and spans from the rows still stored, so any delete
 * lowers billed usage. The ledger counts them from the ClickHouse usage log
 * instead (migration 019), which no delete touches, and freezes each closed
 * hour into Postgres `usage_hours`, written once and never recounted.
 *
 * Nothing here feeds a bill.
 */

import { prisma } from "@traceroot/core";
import { getUsageLogCounts, type UsageLogCount } from "./clickhouse.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** How long after an hour ends before it is frozen, for inserts still in flight. */
export const SETTLE_MS = 10 * 60 * 1000;
/** Hours frozen per run at most, oldest first, so a long outage catches up over several runs. */
export const MAX_HOURS_PER_RUN = 24;
/**
 * The oldest hour the freeze reads: the usage log's TTL (62 days, in
 * 019_create_usage_log.sql) minus one day for the hour's 24 h lookback. Past it,
 * the log may already have dropped the lookback or the hour itself, and the hour
 * would freeze too high or as zero. Change the two together.
 */
export const MAX_FREEZE_AGE_MS = 61 * DAY_MS;
/** Every ledger request is aborted after this, so one slow read cannot hold up the worker. */
export const LEDGER_REQUEST_TIMEOUT_MS = 2 * 60 * 1000;
const CURSOR_ID = 1;

/** When the ledger must stop. Checked between units of work, never inside one. */
export type Budget = { readonly expired: () => boolean };

export function floorToHour(date: Date): Date {
  return new Date(Math.floor(date.getTime() / HOUR_MS) * HOUR_MS);
}

type UsageHourRow = {
  workspaceId: string;
  projectId: string;
  meter: "traces" | "spans";
  source: string;
  hourStart: Date;
  quantity: number;
};

/**
 * One row per project, meter and source with a non-zero count. A project
 * Postgres no longer has (its workspace was deleted) has no one to bill and is
 * left out.
 */
export function toUsageHourRows(
  counts: UsageLogCount[],
  workspaceOf: Map<string, string>,
  hourStart: Date,
): UsageHourRow[] {
  const rows: UsageHourRow[] = [];
  for (const count of counts) {
    const workspaceId = workspaceOf.get(count.projectId);
    if (!workspaceId) continue;
    for (const meter of ["traces", "spans"] as const) {
      const quantity = count[meter];
      if (quantity > 0) {
        rows.push({
          workspaceId,
          projectId: count.projectId,
          meter,
          source: count.source,
          hourStart,
          quantity,
        });
      }
    }
  }
  return rows;
}

/** Each counted project's workspace, soft-deleted projects included. */
async function workspacesOf(counts: UsageLogCount[]): Promise<Map<string, string>> {
  const projectIds = [...new Set(counts.map((c) => c.projectId))];
  if (projectIds.length === 0) return new Map();
  const projects = await prisma.project.findMany({
    where: { id: { in: projectIds } },
    select: { id: true, workspaceId: true },
  });
  return new Map(projects.map((p) => [p.id, p.workspaceId]));
}

/**
 * The cursor, created on the first run at the current hour. createMany with
 * skipDuplicates, not upsert, so two first runs at once cannot collide.
 */
export async function readCursor(now: Date) {
  const start = floorToHour(now);
  await prisma.usageHoursCursor.createMany({
    data: [{ id: CURSOR_ID, startedAt: start, frozenThrough: start }],
    skipDuplicates: true,
  });
  return prisma.usageHoursCursor.findUniqueOrThrow({
    where: { id: CURSOR_ID },
    select: { startedAt: true, frozenThrough: true, comparedThrough: true },
  });
}

/**
 * Freeze one hour. The counts are read before the transaction, so no
 * ClickHouse call holds a Postgres lock. The transaction then moves the cursor
 * on, only if it still points at this hour, and only then writes the hour's
 * rows. The cursor's row lock makes a concurrent run wait for this one, and
 * then find the cursor moved: it writes nothing and returns false.
 */
async function freezeHour(hourStart: Date, hourEnd: Date): Promise<boolean> {
  const { counts } = await getUsageLogCounts({
    start: hourStart,
    end: hourEnd,
    timeoutMs: LEDGER_REQUEST_TIMEOUT_MS,
  });
  const rows = toUsageHourRows(counts, await workspacesOf(counts), hourStart);

  return prisma.$transaction(async (tx) => {
    const moved = await tx.usageHoursCursor.updateMany({
      where: { id: CURSOR_ID, frozenThrough: hourStart },
      data: { frozenThrough: hourEnd },
    });
    if (moved.count === 0) return false;
    if (rows.length > 0) {
      await tx.usageHour.createMany({ data: rows, skipDuplicates: true });
    }
    return true;
  });
}

/**
 * Freeze every closed hour after the cursor, from SETTLE_MS after it ends,
 * oldest first, at most MAX_HOURS_PER_RUN per call. Returns the number of
 * hours frozen. It stops early when the budget is spent, or when another run
 * froze the next hour first; the next run carries on from the cursor.
 */
export async function freezeUsageHours(now: Date, budget: Budget): Promise<number> {
  let { frozenThrough: hourStart } = await readCursor(now);
  let frozen = 0;
  while (frozen < MAX_HOURS_PER_RUN) {
    const hourEnd = new Date(hourStart.getTime() + HOUR_MS);
    if (hourEnd.getTime() + SETTLE_MS > now.getTime()) break;
    if (now.getTime() - hourStart.getTime() >= MAX_FREEZE_AGE_MS) {
      // Freezing would count hours the log may no longer hold. Stop and leave
      // the cursor where it is, so the gap stays visible rather than filled.
      console.error(
        `[UsageLedger] not freezing ${hourStart.toISOString()}: older than the usage log keeps. ` +
          "The freeze fell behind; the cursor needs an operator.",
      );
      break;
    }
    if (budget.expired()) {
      console.log(
        `[UsageLedger] time budget spent; freezing resumes at ${hourStart.toISOString()}`,
      );
      break;
    }
    if (!(await freezeHour(hourStart, hourEnd))) {
      console.log(`[UsageLedger] another run froze ${hourStart.toISOString()} first`);
      break;
    }
    frozen++;
    hourStart = hourEnd;
  }
  return frozen;
}
