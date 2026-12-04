/**
 * Usage ledger, in shadow.
 *
 * Metering counts traces and spans from the rows still stored, so a delete
 * lowers billed usage unless it records what it removes, as trace deletion does
 * (deletedUsage.ts). The ledger counts them from the ClickHouse usage log
 * instead (migration 019), which no delete touches, and freezes each closed
 * hour into Postgres `usage_hours`, written once and never recounted.
 *
 * Nothing here feeds a bill. Once every workspace is billed, the billing job
 * hands the ledger each workspace's project scope; the ledger freezes the hours
 * that have closed, then, once a day, compares each closed UTC day with what
 * metering counts over the same day (stored rows plus applied deleted-usage
 * records) and logs both. So a recorded deletion leaves the day's difference as it was.
 * Everything is off unless USAGE_LEDGER_ENABLED is "true".
 */

import { prisma } from "@traceroot/core";
import {
  getUsageLogCounts,
  getUsageLogRepeats,
  getWorkspaceUsageDetails,
  USAGE_SOURCES,
  type UsageLogCount,
  type UsageLogRepeat,
} from "./clickhouse.js";
import { addDeletedUsage, getDeletedUsage } from "./deletedUsage.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** How long after an hour ends before it is frozen, for inserts still in flight. */
const SETTLE_MS = 10 * 60 * 1000;
/** Hours frozen per run at most, oldest first, so a long outage catches up over several runs. */
export const MAX_HOURS_PER_RUN = 24;
/**
 * The oldest hour the freeze reads: the usage log's TTL (62 days, in
 * 019_create_usage_log.sql) minus one day for the hour's 24 h lookback. Past it,
 * the log may already have dropped the lookback or the hour itself, and the hour
 * would freeze too high or as zero. Change the two together.
 */
export const MAX_FREEZE_AGE_MS = 61 * DAY_MS;
/**
 * Every ledger request to the REST API is aborted after this, so one slow
 * ClickHouse read cannot hold up the worker. The Postgres reads take none.
 */
const LEDGER_REQUEST_TIMEOUT_MS = 2 * 60 * 1000;
/**
 * The ledger phase's wall-clock budget, freeze and comparison together. It is
 * checked between units of work (an hour frozen, a workspace's day read), so a
 * phase can overrun it by one unit at most. The next run resumes at the next
 * hour to freeze, or rereads the day it was comparing.
 */
const LEDGER_BUDGET_MS = 10 * 60 * 1000;
/**
 * The reader looks 24 hours back for ids it has already seen, so the log needs
 * a full day of history before a day's counts mean what metering's do. Only days
 * that start at least this long after the freeze started are compared.
 */
const COMPARE_AFTER_START_MS = DAY_MS;
const CURSOR_ID = 1;
const CURSOR_FIELDS = { startedAt: true, frozenThrough: true, comparedThrough: true } as const;
const METERS = ["traces", "spans"] as const;
type Meter = (typeof METERS)[number];

export function isUsageLedgerEnabled(): boolean {
  return process.env.USAGE_LEDGER_ENABLED === "true";
}

/** When the ledger must stop. Checked between units of work, never inside one. */
export type Budget = { readonly expired: () => boolean };

export function wallClockBudget(ms: number, clock: () => number = Date.now): Budget {
  const deadline = clock() + ms;
  return { expired: () => clock() >= deadline };
}

export function floorToHour(date: Date): Date {
  return new Date(Math.floor(date.getTime() / HOUR_MS) * HOUR_MS);
}

type UsageHourRow = {
  workspaceId: string;
  projectId: string;
  meter: Meter;
  source: string;
  hourStart: Date;
  quantity: number;
};

/**
 * One row per project, meter and source with a non-zero count. A project
 * Postgres no longer has (its workspace was deleted) has no one to bill and is
 * left out; the freeze logs what it leaves out (logLeftOut).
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
    for (const meter of METERS) {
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
async function readCursor(now: Date) {
  const start = floorToHour(now);
  await prisma.usageHoursCursor.createMany({
    data: [{ id: CURSOR_ID, startedAt: start, frozenThrough: start }],
    skipDuplicates: true,
  });
  return prisma.usageHoursCursor.findUniqueOrThrow({
    where: { id: CURSOR_ID },
    select: CURSOR_FIELDS,
  });
}

/**
 * Log what an hour's freeze left out: the usage of projects Postgres no longer
 * has. Nobody is billed for it, but usage attributed to the wrong project id
 * would look the same, so it is never dropped silently.
 */
function logLeftOut(hourStart: Date, counts: UsageLogCount[], workspaceOf: Map<string, string>) {
  const gone = counts.filter((count) => !workspaceOf.has(count.projectId));
  if (gone.length === 0) return;
  const sum = (meter: Meter) => gone.reduce((n, count) => n + count[meter], 0);
  const projects = new Set(gone.map((count) => count.projectId)).size;
  console.warn(
    `[UsageLedger] froze ${hourStart.toISOString()} without traces=${sum("traces")} ` +
      `spans=${sum("spans")} of ${projects} project(s) that Postgres no longer has`,
  );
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
  const workspaceOf = await workspacesOf(counts);
  const rows = toUsageHourRows(counts, workspaceOf, hourStart);

  const frozen = await prisma.$transaction(async (tx) => {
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
  if (frozen) logLeftOut(hourStart, counts, workspaceOf);
  return frozen;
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

/** One workspace's projects, exactly as the billing job scoped its usage read. */
export type LedgerScope = { workspaceId: string; projectIds: string[] };

type Cursor = { startedAt: Date; frozenThrough: Date; comparedThrough: Date | null };

/**
 * The next UTC day to compare, or null while it is not fully frozen. The first
 * day compared is the first that starts COMPARE_AFTER_START_MS after the freeze
 * started.
 */
export function nextDayToCompare(cursor: Cursor): Date | null {
  const firstMs =
    Math.ceil((cursor.startedAt.getTime() + COMPARE_AFTER_START_MS) / DAY_MS) * DAY_MS;
  const dayMs = Math.max(firstMs, cursor.comparedThrough?.getTime() ?? 0);
  return dayMs + DAY_MS <= cursor.frozenThrough.getTime() ? new Date(dayMs) : null;
}

type MeterCounts = Record<Meter, Record<string, number>>;

function isMeter(meter: string): meter is Meter {
  return (METERS as readonly string[]).includes(meter);
}

function emptyCounts(): MeterCounts {
  return { traces: {}, spans: {} };
}

/** Σ usage_hours over the day, per project, then meter and source. */
async function ledgerByProject(day: Date, dayEnd: Date): Promise<Map<string, MeterCounts>> {
  const rows = await prisma.usageHour.groupBy({
    by: ["projectId", "meter", "source"],
    where: { hourStart: { gte: day, lt: dayEnd } },
    _sum: { quantity: true },
  });
  const byProject = new Map<string, MeterCounts>();
  for (const row of rows) {
    if (!isMeter(row.meter)) continue;
    const counts = byProject.get(row.projectId) ?? emptyCounts();
    counts[row.meter][row.source] = row._sum.quantity ?? 0;
    byProject.set(row.projectId, counts);
  }
  return byProject;
}

/** Per project, the ids the day's hours counted again after more than 24 h, summed over the hours. */
async function readRepeats(day: Date, dayEnd: Date): Promise<Map<string, UsageLogRepeat>> {
  const repeats = await getUsageLogRepeats({
    start: day,
    end: dayEnd,
    timeoutMs: LEDGER_REQUEST_TIMEOUT_MS,
  });
  return new Map(repeats.map((r) => [r.projectId, r]));
}

function dayLabel(day: Date): string {
  return day.toISOString().slice(0, 10);
}

/**
 * One workspace's line for one day. Per meter and source: the ledger's Σ of the
 * day's frozen hours, metering's count over the same day (stored rows plus
 * applied deleted-usage records), and ledger minus metering. Then the day's
 * repeats: of the ids its hours counted, those the log also holds from before
 * the hour's 24 h lookback, which the ledger counted again. Differences are not
 * categorised here; the runbook's reconciliation query lists the ids behind one.
 */
function formatDailyLine(params: {
  day: Date;
  workspaceId: string;
  ledger: MeterCounts;
  /** By source, as readLive returns it; it may hold sources beyond the three. */
  live: Record<string, { traces: number; spans: number }>;
  repeats: { traces: number; spans: number };
}): { line: string; differs: boolean } {
  const { ledger, live } = params;
  const sources = [
    ...new Set([
      ...USAGE_SOURCES,
      ...Object.keys(ledger.traces),
      ...Object.keys(ledger.spans),
      ...Object.keys(live),
    ]),
  ];
  let differs = false;
  const fields = METERS.flatMap((meter) =>
    sources.map((source) => {
      const fromLedger = ledger[meter][source] ?? 0;
      const fromLive = live[source]?.[meter] ?? 0;
      const diff = fromLedger - fromLive;
      if (diff !== 0) differs = true;
      return `${meter}.${source}=${fromLedger}/${fromLive}/${diff > 0 ? "+" : ""}${diff}`;
    }),
  );
  const { repeats } = params;
  const line =
    `[UsageLedger] daily day=${dayLabel(params.day)} workspace=${params.workspaceId} ` +
    `${fields.join(" ")} repeats=${repeats.traces}/${repeats.spans} ` +
    "(ledger/live/diff; repeats traces/spans)";
  return { line, differs };
}

/** A workspace's ledger counts and repeats: the sum of its projects'. */
function sumOverProjects(
  projectIds: string[],
  ledger: Map<string, MeterCounts>,
  repeats: Map<string, UsageLogRepeat>,
): { ledger: MeterCounts; repeats: { traces: number; spans: number } } {
  const sum = emptyCounts();
  const repeated = { traces: 0, spans: 0 };
  for (const projectId of projectIds) {
    for (const meter of METERS) {
      for (const [source, n] of Object.entries(ledger.get(projectId)?.[meter] ?? {})) {
        sum[meter][source] = (sum[meter][source] ?? 0) + n;
      }
      repeated[meter] += repeats.get(projectId)?.[meter] ?? 0;
    }
  }
  return { ledger: sum, repeats: repeated };
}

/** One workspace's comparison for a day: its line, or the error one of its reads threw. */
type WorkspaceResult = { workspaceId: string } & (
  | { line: string; differs: boolean }
  | { error: unknown }
);

/**
 * What metering counts for one workspace over the day, by source: the stored
 * rows, plus the usage trace deletions removed from them, from the deletion
 * records applied for the day's hours. Billing adds the same records back, but
 * its totals cover a whole period, so they are never used here.
 */
async function readLive(scope: LedgerScope, day: Date, dayEnd: Date) {
  // The records are read BEFORE the stored rows, as billing reads them. A record
  // is applied only once its rows are gone, so one applied before this read is
  // already missing from the stored rows: nothing is counted twice. A deletion
  // that finishes between the two reads can only make this side lower.
  const deleted = await getDeletedUsage({
    workspaceId: scope.workspaceId,
    projectIds: scope.projectIds,
    start: day,
    end: dayEnd,
    // Required, but only traces and spans are compared.
    rcaStart: day,
    rcaEnd: dayEnd,
  });
  const stored = await getWorkspaceUsageDetails({
    projectIds: scope.projectIds,
    start: day,
    end: dayEnd,
    timeoutMs: LEDGER_REQUEST_TIMEOUT_MS,
  });
  return addDeletedUsage(stored, deleted).bySource;
}

/**
 * Read one day for every workspace with projects, logging none of it yet. The
 * ledger side and the repeats are read once for all workspaces, and a failure
 * there throws. Metering's side is read once per workspace (readLive); a
 * workspace whose read fails is kept as failed. Returns null when the budget is
 * spent before every workspace is read.
 */
async function readDay(
  day: Date,
  scopes: LedgerScope[],
  budget: Budget,
): Promise<WorkspaceResult[] | null> {
  const dayEnd = new Date(day.getTime() + DAY_MS);
  const repeats = await readRepeats(day, dayEnd);
  const ledger = await ledgerByProject(day, dayEnd);
  const results: WorkspaceResult[] = [];
  for (const scope of scopes.filter((s) => s.projectIds.length > 0)) {
    if (budget.expired()) return null;
    const { workspaceId } = scope;
    try {
      const live = await readLive(scope, day, dayEnd);
      results.push({
        workspaceId,
        ...formatDailyLine({
          day,
          workspaceId,
          ...sumOverProjects(scope.projectIds, ledger, repeats),
          live,
        }),
      });
    } catch (error) {
      results.push({ workspaceId, error });
    }
  }
  return results;
}

/** Log a claimed day: each workspace's line or failure, then the tally. */
function logDay(day: Date, results: WorkspaceResult[]): void {
  const label = dayLabel(day);
  let failed = 0;
  let differing = 0;
  for (const result of results) {
    if ("error" in result) {
      failed++;
      console.error(
        `[UsageLedger] daily day=${label} workspace=${result.workspaceId} comparison failed:`,
        result.error,
      );
    } else {
      console.log(result.line);
      if (result.differs) differing++;
    }
  }
  console.log(
    `[UsageLedger] daily day=${label} done: ${results.length - failed} compared, ` +
      `${failed} failed, ${differing} with a difference (workspaces)`,
  );
}

/**
 * Compare every closed UTC day that is fully frozen and not yet compared,
 * oldest first. A day is read in full first, then claimed by moving
 * compared_through past it only if no other run has, and logged only once
 * claimed, so two runs never both log a day. If the budget runs out or a shared
 * read fails before the claim, the day stays unclaimed and the next run reads
 * it again from the start. So a day that could never be read within the budget
 * would be retried on every run; with two reads per workspace that is unlikely,
 * and every attempt shows in the log. Returns the number of days compared.
 */
export async function compareClosedDays(scopes: LedgerScope[], budget: Budget): Promise<number> {
  let compared = 0;
  for (;;) {
    const cursor = await prisma.usageHoursCursor.findUnique({
      where: { id: CURSOR_ID },
      select: CURSOR_FIELDS,
    });
    if (!cursor) return compared;
    const day = nextDayToCompare(cursor);
    if (!day) return compared;
    const label = dayLabel(day);
    if (budget.expired()) {
      console.log(`[UsageLedger] time budget spent; comparing resumes at ${label}`);
      return compared;
    }
    let results: WorkspaceResult[] | null;
    try {
      results = await readDay(day, scopes, budget);
    } catch (error) {
      console.error(
        `[UsageLedger] daily day=${label} not compared: a shared read failed; ` +
          "the next run reads the day again",
        error,
      );
      return compared;
    }
    if (!results) {
      console.warn(
        `[UsageLedger] daily day=${label} not compared: the time budget ran out while ` +
          "reading it; the next run reads the day again",
      );
      return compared;
    }
    const claimed = await prisma.usageHoursCursor.updateMany({
      where: { id: CURSOR_ID, comparedThrough: cursor.comparedThrough },
      data: { comparedThrough: new Date(day.getTime() + DAY_MS) },
    });
    if (claimed.count === 0) {
      console.log(`[UsageLedger] another run claimed day ${label} first`);
      return compared;
    }
    logDay(day, results);
    compared++;
  }
}

// In-process guard: one ledger phase at a time. The billing cron does not skip
// a tick that is still running, so a slow run could otherwise start a second
// phase beside the first. (Across processes, the cursor's compare-and-set keeps
// each hour and day to one run.)
let phaseRunning = false;

/**
 * The ledger's part of a billing run, called once every workspace is billed:
 * freeze the closed hours, then compare the closed days, within one time
 * budget. It never throws, so nothing here can fail the billing job.
 */
export async function runUsageLedger(
  now: Date,
  scopes: LedgerScope[],
  budget: Budget = wallClockBudget(LEDGER_BUDGET_MS),
): Promise<void> {
  if (phaseRunning) {
    console.warn("[UsageLedger] previous ledger phase still running, skipping this one");
    return;
  }
  phaseRunning = true;
  const startedMs = Date.now();
  try {
    const frozen = await freezeUsageHours(now, budget).catch((error) => {
      console.error("[UsageLedger] freeze failed:", error);
      return 0;
    });
    const compared = await compareClosedDays(scopes, budget).catch((error) => {
      console.error("[UsageLedger] daily comparison failed:", error);
      return 0;
    });
    console.log(
      `[UsageLedger] phase done in ${Date.now() - startedMs} ms: ` +
        `froze ${frozen} hour(s), compared ${compared} day(s)`,
    );
  } finally {
    phaseRunning = false;
  }
}
