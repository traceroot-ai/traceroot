/**
 * What billing counts for a workspace: which projects, and how their trace,
 * span and detector-run usage is read. The billing job and the usage ledger's
 * daily comparison both read usage through here, so the two cannot drift apart.
 */
import { PlanType } from "@traceroot/core";
import { meterDetectorReplays } from "./detectorReplayMeter.js";
import { getWorkspaceUsageDetails } from "./clickhouse.js";
import {
  addDeletedUsage,
  getDeletedUsage,
  type DeletedUsage,
  type LiveUsage,
} from "./deletedUsage.js";

/** The projects whose usage a workspace is billed for. */
export function billedProjectIds(workspace: {
  billingPlan: string;
  projects: { id: string; deleteTime: Date | null; freeQuotaEligible: boolean }[];
}): string[] {
  const isFreePlan = workspace.billingPlan === PlanType.FREE;
  // Eligible projects remain in free-plan accounting after soft deletion.
  return workspace.projects
    .filter((p) => (isFreePlan ? p.freeQuotaEligible : p.deleteTime === null))
    .map((p) => p.id);
}

/**
 * The stored rows over `[start, end)` plus the usage trace deletions removed
 * from them, and the deletion records themselves (billing also needs their RCA
 * runs).
 *
 * The records are read BEFORE the stored rows. A record is applied only once
 * its rows are gone, so one applied before this read was already missing from
 * the stored rows: nothing is counted twice. A deletion that finishes between
 * the two reads can only undercount, and an overcount would stand on the
 * meters Stripe receives only increases for.
 */
export async function getMeteredUsage(params: {
  workspaceId: string;
  projectIds: string[];
  start: Date;
  end: Date;
  rcaStart: Date;
  rcaEnd: Date;
  timeoutMs?: number;
}): Promise<{ usage: LiveUsage; deleted: DeletedUsage }> {
  const { timeoutMs, ...window } = params;
  const deleted = await getDeletedUsage(window);
  // A projectless workspace short-circuits to zeros inside getWorkspaceUsageDetails.
  const stored = await getWorkspaceUsageDetails({
    projectIds: params.projectIds,
    start: params.start,
    end: params.end,
    timeoutMs,
  });
  // Replay accounting belongs to the workspace, survives source project deletion,
  // and uses one attempt-start snapshot for its count and cost population.
  const replay = await meterDetectorReplays(params.workspaceId, params.rcaStart, params.rcaEnd);
  const usage = addDeletedUsage(stored, deleted);
  return {
    usage: {
      ...usage,
      detectorRuns: usage.detectorRuns + replay.known,
      replayScansRun: replay.known,
      replayReservedScans: replay.reserved,
      replaySystemTokenCost: replay.cost,
      replayInputTokens: replay.inputTokens,
      replayOutputTokens: replay.outputTokens,
      replayUnpricedScans: replay.unpriced,
      replayByModel: replay.byModel,
    },
    deleted,
  };
}
