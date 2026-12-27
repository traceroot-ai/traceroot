/**
 * Usage that trace deletions removed, added back to what billing counts.
 *
 * Billing recounts usage every hour from the rows still stored, so a deletion
 * would lower it. The deletion job records what billing would have counted
 * for the rows it removes, per project, meter, source and hour, in
 * `deleted_usage_hours`, and marks the records applied once the rows are gone.
 * This module sums the applied records for one workspace and window.
 *
 * An hour counts only when it lies wholly inside the window, so a record can
 * never add usage from outside it: a period that starts or ends mid-hour
 * leaves out that hour's deleted usage, an undercount of at most one hour at
 * each edge.
 */
import { prisma } from "@traceroot/core";
import type { SourceBreakdown } from "./clickhouse.js";

const HOUR_MS = 3_600_000;
const EVENT_METERS = ["traces", "spans", "detector_runs"];

export type LiveUsage = {
  traces: number;
  spans: number;
  detectorRuns: number;
  bySource: SourceBreakdown;
  /** Managed replay facts survive payload deletion and are not ClickHouse production rows. */
  replayScansRun?: number;
  replayReservedScans?: number;
  replaySystemTokenCost?: number;
  replayInputTokens?: number;
  replayOutputTokens?: number;
  replayUnpricedScans?: number;
  replayByModel?: import("./detectorReplayMeter.js").ReplayMeter["byModel"];
};

export type DeletedUsage = LiveUsage & { rcaRuns: number };

function emptyBreakdown(): SourceBreakdown {
  return {
    user: { traces: 0, spans: 0 },
    detector: { traces: 0, spans: 0 },
    agent: { traces: 0, spans: 0 },
  };
}

/** The `hour_start` range of the hours that lie wholly inside `[start, end)`. */
export function wholeHours(start: Date, end: Date): { gte: Date; lte: Date } {
  return { gte: start, lte: new Date(end.getTime() - HOUR_MS) };
}

export async function getDeletedUsage(params: {
  workspaceId: string;
  /** The projects billing counts events and detector runs for. */
  projectIds: string[];
  start: Date;
  end: Date;
  /** RCA runs are counted for the whole workspace, over their own window. */
  rcaStart: Date;
  rcaEnd: Date;
}): Promise<DeletedUsage> {
  const [eventRows, rca] = await Promise.all([
    params.projectIds.length === 0
      ? Promise.resolve([])
      : prisma.deletedUsageHour.groupBy({
          by: ["meter", "source"],
          where: {
            workspaceId: params.workspaceId,
            projectId: { in: params.projectIds },
            state: "applied",
            meter: { in: EVENT_METERS },
            hourStart: wholeHours(params.start, params.end),
          },
          _sum: { quantity: true },
        }),
    prisma.deletedUsageHour.aggregate({
      where: {
        workspaceId: params.workspaceId,
        state: "applied",
        meter: "rca_runs",
        hourStart: wholeHours(params.rcaStart, params.rcaEnd),
      },
      _sum: { quantity: true },
    }),
  ]);

  const usage: DeletedUsage = {
    traces: 0,
    spans: 0,
    detectorRuns: 0,
    rcaRuns: rca._sum.quantity ?? 0,
    bySource: emptyBreakdown(),
  };
  const buckets = usage.bySource as Record<string, { traces: number; spans: number }>;
  for (const row of eventRows) {
    const quantity = row._sum.quantity ?? 0;
    if (row.meter === "detector_runs") {
      usage.detectorRuns += quantity;
      continue;
    }
    const meter = row.meter as "traces" | "spans";
    usage[meter] += quantity;
    (buckets[row.source] ??= { traces: 0, spans: 0 })[meter] += quantity;
  }
  return usage;
}

/** `live` plus `deleted`, meter by meter and source by source. */
export function addDeletedUsage(live: LiveUsage, deleted: DeletedUsage): LiveUsage {
  const bySource = structuredClone(live.bySource) as Record<
    string,
    { traces: number; spans: number }
  >;
  for (const [source, counts] of Object.entries(deleted.bySource)) {
    const bucket = (bySource[source] ??= { traces: 0, spans: 0 });
    bucket.traces += counts.traces;
    bucket.spans += counts.spans;
  }
  return {
    traces: live.traces + deleted.traces,
    spans: live.spans + deleted.spans,
    detectorRuns: live.detectorRuns + deleted.detectorRuns,
    bySource: bySource as SourceBreakdown,
  };
}
