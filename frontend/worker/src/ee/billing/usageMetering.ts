/**
 * Billing Worker
 *
 * Runs hourly to process all workspaces:
 * 1. Query usage (traces + spans) from ClickHouse ONCE per workspace
 * 2. Count AI runs (assistant messages) from PostgreSQL
 * 3. Update currentUsage JSON (for billing page display)
 * 4. Update ingestionBlocked / aiBlocked flags
 * 5. Report overage to Stripe (paid plans only)
 *
 * AI Run Billing:
 * - Free plan: hard cap at 30 runs/month (blocked when reached)
 * - Starter/Pro: first 100 runs free, then $10/100 runs + 1.05x system model token cost
 * - BYOK runs: only run fee, no token markup (user pays their own API)
 * - Stripe receives units at $0.01 each; traceroot calculates the unit count
 */

import Stripe from "stripe";
import {
  prisma,
  USAGE_CONFIG,
  PlanType,
  isAiRunBlocked,
  isRcaRunBlocked,
  isDetectorRunBlocked,
  isIngestionBlocked,
  DETECTOR_HOSTED_LLM_FREE_THRESHOLD,
  LOOP_HOSTED_LLM_FREE_THRESHOLD,
  AI_RUN_QUOTAS,
  RCA_RUN_QUOTAS,
  DETECTOR_RUN_QUOTAS,
  EVENT_QUOTAS,
  findPlanItem,
} from "@traceroot/core";
import { getWorkspaceUsageDetails } from "./clickhouse.js";
import { addDeletedUsage, getDeletedUsage } from "./deletedUsage.js";
import { runUsageQuotaNotifications } from "./usageNotifications.js";
import { meterLoopRuns, type LoopMeter, type LoopUsage } from "./loopMetering.js";
import { isUsageLedgerEnabled, runUsageLedger } from "./usageLedger.js";

const FAR_FUTURE_END = new Date("2100-01-01T00:00:00Z");

let stripe: Stripe | null = null;

function getStripe(): Stripe {
  if (!stripe) {
    const secretKey = process.env.STRIPE_SECRET_KEY;
    if (!secretKey) {
      throw new Error("STRIPE_SECRET_KEY is not configured");
    }
    stripe = new Stripe(secretKey);
  }
  return stripe;
}

/**
 * Main billing job - processes all workspaces in a single pass.
 */
export async function runBillingJob(): Promise<void> {
  console.log("[Billing] Starting billing job...");

  try {
    // Every workspace, the demo workspace included: it is on the enterprise
    // plan with no Stripe subscription, so it is never billed and never sent a
    // usage email, and its usage numbers stay correct.
    const workspaces = await prisma.workspace.findMany({
      include: {
        projects: {
          where: {
            OR: [
              { deleteTime: null },
              { freeQuotaEligible: true, workspace: { billingPlan: PlanType.FREE } },
            ],
          },
          select: { id: true, deleteTime: true, freeQuotaEligible: true },
        },
      },
    });

    console.log(`[Billing] Processing ${workspaces.length} workspaces`);

    const now = new Date();
    const allTimeStart = new Date(0);

    let stripeClient: Stripe | null = null;
    try {
      stripeClient = getStripe();
    } catch {
      console.warn("[Billing] Stripe not configured, skipping Stripe updates");
    }

    for (const workspace of workspaces) {
      try {
        await processWorkspace(workspace, {
          now,
          allTimeStart,
          stripeClient,
        });
      } catch (error) {
        console.error(`[Billing] Error processing workspace ${workspace.id}:`, error);
      }
    }

    console.log("[Billing] Job completed successfully");

    // Usage ledger, in shadow: once every workspace is billed, so it can neither
    // delay nor change a bill, and after billing's log line, so billing's
    // duration excludes it. It reads the same projects billing did.
    if (isUsageLedgerEnabled()) {
      await runUsageLedger(
        now,
        workspaces.map((w) => ({ workspaceId: w.id, projectIds: billedProjectIds(w) })),
      );
    }
  } catch (error) {
    console.error("[Billing] Job failed:", error);
    throw error;
  }
}

/** The projects whose usage a workspace is billed for. */
function billedProjectIds(workspace: {
  billingPlan: string;
  projects: { id: string; deleteTime: Date | null; freeQuotaEligible: boolean }[];
}): string[] {
  const isFreePlan = workspace.billingPlan === PlanType.FREE;
  // Eligible projects remain in free-plan accounting after soft deletion.
  return workspace.projects
    .filter((p) => (isFreePlan ? p.freeQuotaEligible : p.deleteTime === null))
    .map((p) => p.id);
}

async function processWorkspace(
  workspace: {
    id: string;
    name: string;
    billingPlan: string;
    billingCustomerId: string | null;
    billingSubscriptionId: string | null;
    billingPeriodStart: Date | null;
    billingPeriodEnd: Date | null;
    ingestionBlocked: boolean;
    aiBlocked: boolean;
    rcaBlocked: boolean;
    detectorBlocked: boolean;
    loopBlocked: boolean;
    currentUsage: any;
    projects: { id: string; deleteTime: Date | null; freeQuotaEligible: boolean }[];
  },
  ctx: {
    now: Date;
    allTimeStart: Date;
    stripeClient: Stripe | null;
  },
): Promise<void> {
  const plan = workspace.billingPlan as PlanType;
  const isFreePlan = plan === PlanType.FREE;
  const projectIds = billedProjectIds(workspace);

  // =========================================================================
  // 1. Query event usage (traces + spans + detector runs) from ClickHouse
  // =========================================================================
  // Free plan: total usage (all time)
  // Paid plans: usage within current billing period (from Stripe webhook)
  let start: Date;
  let end: Date;

  if (isFreePlan) {
    start = ctx.allTimeStart;
    // Rewrites refresh ClickHouse version timestamps. A fixed "now" can exclude
    // the surviving version after a merge, temporarily refunding consumed usage.
    // Keep free telemetry lifetime-scoped; paid periods below remain bounded.
    end = FAR_FUTURE_END;
  } else if (workspace.billingPeriodStart && workspace.billingPeriodEnd) {
    // Use billing period dates from Stripe (updated via webhook each month)
    start = workspace.billingPeriodStart;
    end = workspace.billingPeriodEnd;
  } else {
    // Fallback to calendar month if no billing period set
    start = new Date(ctx.now.getFullYear(), ctx.now.getMonth(), 1);
    end = new Date(ctx.now.getFullYear(), ctx.now.getMonth() + 1, 1);
  }

  const aiPeriodStart = isFreePlan
    ? ctx.allTimeStart
    : (workspace.billingPeriodStart ?? new Date(ctx.now.getFullYear(), ctx.now.getMonth(), 1));
  const aiPeriodEnd = isFreePlan
    ? ctx.now
    : (workspace.billingPeriodEnd ?? new Date(ctx.now.getFullYear(), ctx.now.getMonth() + 1, 1));

  // Usage that trace deletions removed, read BEFORE the live counts below. A
  // record is applied only once its rows are gone, so one applied before this
  // read was already missing from the live reads: nothing is counted twice. A
  // deletion that finishes between this read and the live ones can only
  // undercount, and an overcount would stand on the meters Stripe receives
  // only increases for.
  const deleted = await getDeletedUsage({
    workspaceId: workspace.id,
    projectIds,
    start,
    end,
    rcaStart: aiPeriodStart,
    rcaEnd: aiPeriodEnd,
  });

  // A projectless workspace short-circuits to zeros inside getWorkspaceUsageDetails.
  const usage = addDeletedUsage(
    await getWorkspaceUsageDetails({ projectIds, start, end }),
    deleted,
  );

  // Every stored row, whoever wrote it (747562e2). usage.bySource splits the
  // same total for display; it deliberately does not feed the cap, so blocking
  // and the Stripe quantity stay one number.
  const totalEvents = usage.traces + usage.spans;

  // =========================================================================
  // 2. Query AI usage from PostgreSQL
  // =========================================================================
  // =========================================================================
  // 2a-2d. Aggregate aIMessage rows by kind for billing + usage display.
  //
  // The categorical sources that flow into the same table:
  //   kind = "chat"     — user-initiated chat (and manual triage / issue-gen)
  //   kind = "rca"      — auto-RCA agent turns (system-initiated)
  //   kind = "detector" — single-shot detector LLM scans
  //   kind = "loop"     — Loop run agent turns (metered in loopMetering.ts)
  //
  // `aggregateMessagesForKind` does the per-kind heavy lifting; only the
  // chat block reads `runsUsedCount` + byokAgg (the others don't need them).
  // =========================================================================

  const periodWindow = { createTime: { gte: aiPeriodStart, lt: aiPeriodEnd } };

  const [chatAgg, rcaAgg, detectorAgg, liveRcaRuns] = await Promise.all([
    aggregateMessagesForKind(workspace.id, "chat", periodWindow),
    aggregateMessagesForKind(workspace.id, "rca", periodWindow),
    aggregateMessagesForKind(workspace.id, "detector", periodWindow),
    prisma.detectorRca.count({
      where: { project: { workspaceId: workspace.id }, ...periodWindow },
    }),
  ]);
  const rcaRunsUsed = liveRcaRuns + deleted.rcaRuns;

  const runsUsed = chatAgg.runsUsedCount;
  const systemAgg = chatAgg.systemAgg;
  const byokAgg = chatAgg.byokAgg;
  const byModel = [...chatAgg.systemByModel, ...chatAgg.byokByModel];
  const systemCost = Number(systemAgg._sum.cost ?? 0);

  const rcaSystemTokenCost = Number(rcaAgg.systemAgg._sum.cost ?? 0);
  const rcaSystemInputTokens = Number(rcaAgg.systemAgg._sum.inputTokens ?? 0);
  const rcaSystemOutputTokens = Number(rcaAgg.systemAgg._sum.outputTokens ?? 0);
  const rcaByModel = [...rcaAgg.systemByModel, ...rcaAgg.byokByModel];

  const detectorSystemTokenCost = Number(detectorAgg.systemAgg._sum.cost ?? 0);
  const detectorSystemInputTokens = Number(detectorAgg.systemAgg._sum.inputTokens ?? 0);
  const detectorSystemOutputTokens = Number(detectorAgg.systemAgg._sum.outputTokens ?? 0);
  const detectorByModel = [...detectorAgg.systemByModel, ...detectorAgg.byokByModel];

  // 2e. Loop runs and Loop turn cost, both from kind="loop" turns. Guarded: a
  // failing Loop meter keeps the previous Loop numbers and flag and must not
  // stop the rest of this workspace's billing.
  let loopMeter: LoopMeter | null = null;
  try {
    loopMeter = await meterLoopRuns(
      { id: workspace.id, loopBlocked: workspace.loopBlocked },
      plan,
      periodWindow,
    );
  } catch (error) {
    console.error(`[Billing] Loop metering failed for workspace ${workspace.id}:`, error);
  }
  const previousLoop = (workspace.currentUsage as { loop?: LoopUsage } | null)?.loop;
  const loopUsage: LoopUsage | undefined = loopMeter
    ? {
        ...loopMeter.usage,
        lastReportedUnits: previousLoop?.lastReportedUnits ?? 0,
        lastReportedPeriodStart: previousLoop?.lastReportedPeriodStart ?? null,
      }
    : previousLoop;

  // =========================================================================
  // 3. Build update data
  // =========================================================================
  // Preserve detector cost fields written per-scan by the detector worker.
  // (scansRun comes from ClickHouse on every cron run — no need to preserve.)
  const previousDetector =
    ((workspace.currentUsage as any)?.detector as
      | {
          systemTokenCost?: number;
          systemInputTokens?: number;
          systemOutputTokens?: number;
          lastReportedUnits?: number;
          lastReportedPeriodStart?: string | null;
        }
      | undefined) ?? {};

  const detectorUsage = {
    // scansRun = canonical count from ClickHouse `detector_runs`.
    // Cost + tokens = aIMessage rows tagged kind="detector" (system source).
    scansRun: usage.detectorRuns,
    systemTokenCost: detectorSystemTokenCost,
    systemInputTokens: detectorSystemInputTokens,
    systemOutputTokens: detectorSystemOutputTokens,
    byModel: detectorByModel.map((row) => ({
      model: row.model ?? "unknown",
      provider: row.provider ?? "unknown",
      isByok: row.isByok ?? false,
      messages: row._count.id,
      inputTokens: row._sum.inputTokens ?? 0,
      outputTokens: row._sum.outputTokens ?? 0,
      cost: Number(row._sum.cost ?? 0),
    })),
    lastReportedUnits: previousDetector.lastReportedUnits ?? 0,
    lastReportedPeriodStart: previousDetector.lastReportedPeriodStart ?? null,
  };

  const updateData: {
    currentUsage: object;
    ingestionBlocked?: boolean;
    aiBlocked?: boolean;
    rcaBlocked?: boolean;
    detectorBlocked?: boolean;
    loopBlocked?: boolean;
  } = {
    currentUsage: {
      traces: usage.traces,
      spans: usage.spans,
      bySource: usage.bySource,
      tokens: 0,
      updatedAt: ctx.now.toISOString(),
      ai: {
        runsUsed,
        systemUsage: {
          messages: systemAgg._count.id,
          inputTokens: systemAgg._sum.inputTokens ?? 0,
          outputTokens: systemAgg._sum.outputTokens ?? 0,
          cost: systemCost,
        },
        byokUsage: {
          messages: byokAgg._count.id,
          inputTokens: byokAgg._sum.inputTokens ?? 0,
          outputTokens: byokAgg._sum.outputTokens ?? 0,
          cost: Number(byokAgg._sum.cost ?? 0),
        },
        byModel: byModel.map((row) => ({
          model: row.model ?? "unknown",
          provider: row.provider ?? "unknown",
          isByok: row.isByok ?? false,
          messages: row._count.id,
          inputTokens: row._sum.inputTokens ?? 0,
          outputTokens: row._sum.outputTokens ?? 0,
          cost: Number(row._sum.cost ?? 0),
        })),
      },
      rca: {
        runsUsed: rcaRunsUsed,
        systemTokenCost: rcaSystemTokenCost,
        systemInputTokens: rcaSystemInputTokens,
        systemOutputTokens: rcaSystemOutputTokens,
        byModel: rcaByModel.map((row) => ({
          model: row.model ?? "unknown",
          provider: row.provider ?? "unknown",
          isByok: row.isByok ?? false,
          messages: row._count.id,
          inputTokens: row._sum.inputTokens ?? 0,
          outputTokens: row._sum.outputTokens ?? 0,
          cost: Number(row._sum.cost ?? 0),
        })),
        lastReportedUnits: 0,
        lastReportedPeriodStart: null as string | null,
      },
      detector: detectorUsage,
      // The billing tab's Loop usage card reads currentUsage.loop.runsUsed.
      ...(loopUsage ? { loop: loopUsage } : {}),
    },
  };

  // =========================================================================
  // 4. Update blocking flags
  // =========================================================================

  // 4a. Event ingestion blocking.
  // Computed for ALL plans (not gated on isFreePlan): free plans hard-cap at
  // the included span allowance, paid plans always resolve to false. Evaluating
  // this unconditionally is what clears a stale block when a previously-blocked
  // free workspace upgrades — gating it behind `if (isFreePlan)` left the flag
  // stuck true forever (paid plans never re-entered the branch). Mirrors the
  // paid-plan unblock already done for AI (4c) and RCA (4c-ter).
  const shouldBlockIngestion = isIngestionBlocked(plan, totalEvents);
  if (workspace.ingestionBlocked !== shouldBlockIngestion) {
    updateData.ingestionBlocked = shouldBlockIngestion;
    console.log(
      `[Billing] Workspace ${workspace.id}: ${totalEvents}/${USAGE_CONFIG.includedUnits} events, ingestion_blocked: ${shouldBlockIngestion}`,
    );
  }

  // 4b. AI run blocking
  if (isFreePlan) {
    // Free plan: hard cap based on run count
    const shouldBlockAi = isAiRunBlocked(plan, runsUsed);
    if (workspace.aiBlocked !== shouldBlockAi) {
      updateData.aiBlocked = shouldBlockAi;
      console.log(
        `[Billing] Workspace ${workspace.id}: ${runsUsed}/${AI_RUN_QUOTAS[plan].included} AI runs, ai_blocked: ${shouldBlockAi}`,
      );
    }
  }

  // 4c. Paid plans: always unblock AI (overage is billed, not blocked)
  if (!isFreePlan && workspace.aiBlocked) {
    updateData.aiBlocked = false;
    console.log(`[Billing] Workspace ${workspace.id}: unblocking AI (paid plan)`);
  }

  // 4c-bis. RCA blocking — Free plan only, 30-run hard cap. Mirrors AI at 4b.
  // detectorBlocked alone does NOT cap RCA: the Free RCA quota (30) is lower
  // than the Free detector-scan cap (100), so a workspace can produce 30+
  // findings before hitting the detector cap, each triggering an RCA.
  if (isFreePlan) {
    const shouldBlockRca = isRcaRunBlocked(plan, rcaRunsUsed);
    if (workspace.rcaBlocked !== shouldBlockRca) {
      updateData.rcaBlocked = shouldBlockRca;
      console.log(
        `[Billing] Workspace ${workspace.id}: ${rcaRunsUsed}/${RCA_RUN_QUOTAS[plan].included} RCA runs, rca_blocked: ${shouldBlockRca}`,
      );
    }
  }

  // 4c-ter. Paid plans: always unblock RCA (overage is billed, not blocked)
  if (!isFreePlan && workspace.rcaBlocked) {
    updateData.rcaBlocked = false;
    console.log(`[Billing] Workspace ${workspace.id}: unblocking RCA (paid plan)`);
  }

  // 4d. Detector blocking — Free plan only, 100-scan hard cap (any source).
  // Count comes from the ClickHouse `detector_runs` aggregate we just fetched
  // (same source as traces/spans). Mirrors the AI-runs hard-cap pattern at 4b.
  if (isFreePlan) {
    const shouldBlockDetector = isDetectorRunBlocked(plan, usage.detectorRuns);
    if (workspace.detectorBlocked !== shouldBlockDetector) {
      updateData.detectorBlocked = shouldBlockDetector;
      console.log(
        `[Billing] Workspace ${workspace.id}: ${usage.detectorRuns}/${DETECTOR_RUN_QUOTAS[plan].included} detector scans, detector_blocked: ${shouldBlockDetector}`,
      );
    }
  }

  // 4e. Paid plans: always unblock detector
  if (!isFreePlan && workspace.detectorBlocked) {
    updateData.detectorBlocked = false;
    console.log(`[Billing] Workspace ${workspace.id}: unblocking detector (paid plan)`);
  }

  // 4f. Loop blocking: Free plan only (30-run hard cap), cleared on paid plans;
  // decided in meterLoopRuns the way 4d/4e decide detectorBlocked.
  if (loopMeter?.loopBlocked !== undefined) {
    updateData.loopBlocked = loopMeter.loopBlocked;
  }

  // =========================================================================
  // 5. Stripe metering (paid plans only)
  // =========================================================================
  console.log(
    `[Billing] Stripe check: isFreePlan=${isFreePlan}, subscriptionId=${!!workspace.billingSubscriptionId}, customerId=${!!workspace.billingCustomerId}, stripeClient=${!!ctx.stripeClient}`,
  );
  if (
    !isFreePlan &&
    workspace.billingSubscriptionId &&
    workspace.billingCustomerId &&
    ctx.stripeClient
  ) {
    // 5a. Update Stripe subscription quantity for event blocks (base + overage combined).
    // Enterprise is contact-sales only — no Stripe subscription, skip.
    // Reports total 50k blocks, minimum = included blocks (e.g. 3 for starter = 150k).
    // Stripe tiered graduated price handles the math:
    //   Tier 1: 0-3 blocks → $30 flat fee (base plan cost)
    //   Tier 2: 4+ blocks  → $4/unit     (overage at $4 per 50k block)
    if (plan !== PlanType.ENTERPRISE) {
      const includedEvents = EVENT_QUOTAS[plan].included;
      const includedBlocks = includedEvents / 50_000;
      const totalEventBlocks = Math.max(includedBlocks, Math.ceil(totalEvents / 50_000));
      await updateStripeQuantity(
        workspace.billingSubscriptionId,
        totalEventBlocks,
        ctx.stripeClient,
      );
    }

    // 5b. Report AI run overage to Stripe
    const includedRuns = AI_RUN_QUOTAS[plan].included;
    const overageRuns = Math.max(0, runsUsed - includedRuns);

    // Calculate total billable units:
    // - Run overage: $10 per 100 runs, charged in blocks of 100 (rounded up)
    //   e.g. 5 overage runs = 1 block = $10; 105 overage runs = 2 blocks = $20
    //   1 block = $10 = 1000 units @ $0.01/unit
    // - System model token cost on overage runs: 1.05x markup, converted to $0.01 units (granular)
    let totalBillableUnits = 0;
    let overageSystemCost = 0;

    if (overageRuns > 0) {
      const overageBlocks = Math.ceil(overageRuns / 100);
      const runOverageUnits = overageBlocks * 1000;

      // Get system model token cost for runs beyond the included quota
      overageSystemCost = await getOverageSystemModelCost(
        workspace.id,
        includedRuns,
        aiPeriodStart,
        aiPeriodEnd,
      );
      const tokenMarkupUnits = Math.round(overageSystemCost * 1.05 * 100);

      totalBillableUnits = runOverageUnits + tokenMarkupUnits;
    }

    // Delta calculation: only report the increase since last worker run
    // Reset tracking when billing period changes (prevents negative delta after period rollover)
    const previousUsage = workspace.currentUsage as any;
    const prevPeriodStart = previousUsage?.ai?.lastReportedPeriodStart ?? null;
    const currentPeriodStart = workspace.billingPeriodStart?.toISOString() ?? null;
    const lastReportedUnits =
      prevPeriodStart === currentPeriodStart ? (previousUsage?.ai?.lastReportedUnits ?? 0) : 0;
    const deltaUnits = totalBillableUnits - lastReportedUnits;

    console.log(
      `[Billing] AI run metering: runsUsed=${runsUsed}, included=${includedRuns}, overage=${overageRuns}, ` +
        `overageSystemCost=$${overageSystemCost.toFixed(4)}, totalUnits=${totalBillableUnits}, ` +
        `lastReported=${lastReportedUnits}, delta=${deltaUnits}`,
    );

    if (deltaUnits > 0) {
      const reported = await reportAiRunOverageToStripe(
        workspace.id,
        workspace.billingCustomerId!,
        deltaUnits,
        ctx.stripeClient,
      );
      if (reported) {
        (updateData.currentUsage as any).ai.lastReportedUnits = totalBillableUnits;
        (updateData.currentUsage as any).ai.lastReportedPeriodStart = currentPeriodStart;
      } else {
        // Keep the baseline on a failed report, as the RCA meter does. Dropping it
        // would make the next run re-report units Stripe already accepted.
        (updateData.currentUsage as any).ai.lastReportedUnits = lastReportedUnits;
        (updateData.currentUsage as any).ai.lastReportedPeriodStart = currentPeriodStart;
      }
    } else {
      // Preserve last reported values
      (updateData.currentUsage as any).ai.lastReportedUnits = lastReportedUnits;
      (updateData.currentUsage as any).ai.lastReportedPeriodStart = currentPeriodStart;
    }

    // 5c. Report RCA run overage to Stripe (separate meter / Stripe product)
    const includedRcaRuns = RCA_RUN_QUOTAS[plan].included;
    const overageRcaRuns = Math.max(0, rcaRunsUsed - includedRcaRuns);

    let totalRcaBillableUnits = 0;
    if (overageRcaRuns > 0) {
      const rcaOverageBlocks = Math.ceil(overageRcaRuns / 100);
      const rcaRunOverageUnits = rcaOverageBlocks * 1000;
      // 1.05x markup applied ONLY to the overage portion of token cost.
      // Proportional allocation by run count: same shape as detector's
      // (overageScans / scansRun), and matches chat's getOverageSystemModelCost()
      // behavior. Avoids overbilling customers whose included runs already
      // accrued most of the period's inference cost.
      // BYOK turns are excluded upstream by the kind="rca" isByok=false filter.
      const rcaOverageTokenCost =
        rcaRunsUsed > 0 ? rcaSystemTokenCost * (overageRcaRuns / rcaRunsUsed) : 0;
      const rcaTokenMarkupUnits = Math.round(rcaOverageTokenCost * 1.05 * 100);
      totalRcaBillableUnits = rcaRunOverageUnits + rcaTokenMarkupUnits;
    }

    const prevRcaPeriodStart = previousUsage?.rca?.lastReportedPeriodStart ?? null;
    const lastReportedRcaUnits =
      prevRcaPeriodStart === currentPeriodStart ? (previousUsage?.rca?.lastReportedUnits ?? 0) : 0;
    const deltaRcaUnits = totalRcaBillableUnits - lastReportedRcaUnits;

    console.log(
      `[Billing] RCA run metering: runsUsed=${rcaRunsUsed}, included=${includedRcaRuns}, overage=${overageRcaRuns}, ` +
        `systemTokenCost=$${rcaSystemTokenCost.toFixed(4)}, totalUnits=${totalRcaBillableUnits}, ` +
        `lastReported=${lastReportedRcaUnits}, delta=${deltaRcaUnits}`,
    );

    if (deltaRcaUnits > 0) {
      const reported = await reportRcaRunOverageToStripe(
        workspace.id,
        workspace.billingCustomerId!,
        deltaRcaUnits,
        ctx.stripeClient,
      );
      if (reported) {
        (updateData.currentUsage as any).rca.lastReportedUnits = totalRcaBillableUnits;
        (updateData.currentUsage as any).rca.lastReportedPeriodStart = currentPeriodStart;
      } else {
        (updateData.currentUsage as any).rca.lastReportedUnits = lastReportedRcaUnits;
        (updateData.currentUsage as any).rca.lastReportedPeriodStart = currentPeriodStart;
      }
    } else {
      (updateData.currentUsage as any).rca.lastReportedUnits = lastReportedRcaUnits;
      (updateData.currentUsage as any).rca.lastReportedPeriodStart = currentPeriodStart;
    }

    // 5d. Report managed detector inference token usage (1.05× pass-through).
    //
    // Paid plans inherit Free's "first 100 detector scans/month at $0" — we
    // absorb that hosted-LLM cost so upgrading from Free never *removes* the
    // 100-free benefit. Beyond the threshold, the OVERAGE portion of the
    // hosted-LLM cost is billed at 1.05× passthrough.
    //
    // Proportional split: we don't have per-scan cost in ClickHouse today, so
    // we apportion the period's total cost by scan count (overage / total).
    // Approximation is fine — scans within a single detector have similar cost.
    // BYOK detectors contribute 0 to systemTokenCost (we filter by isByok=false above).
    Object.assign(
      detectorUsage,
      await reportHostedDelta({
        source: "detector",
        totalUnits: hostedOverageUnits(
          usage.detectorRuns,
          detectorSystemTokenCost,
          DETECTOR_HOSTED_LLM_FREE_THRESHOLD,
        ),
        previous: detectorUsage,
        periodStart: currentPeriodStart,
        workspaceId: workspace.id,
        customerId: workspace.billingCustomerId,
        stripeClient: ctx.stripeClient,
        detail:
          `scansRun=${usage.detectorRuns}, included=${DETECTOR_HOSTED_LLM_FREE_THRESHOLD}, ` +
          `totalCost=$${detectorSystemTokenCost.toFixed(4)}`,
      }),
    );

    // 5e. Report managed Loop inference by the detector rule (5d), on the same
    // hosted-inference meter. Only from this run's numbers: when the Loop meter
    // failed, nothing is reported until it reads again.
    if (loopMeter && loopUsage) {
      Object.assign(
        loopUsage,
        await reportHostedDelta({
          source: "loop",
          totalUnits: hostedOverageUnits(
            loopUsage.runsUsed,
            loopUsage.systemTokenCost,
            LOOP_HOSTED_LLM_FREE_THRESHOLD,
          ),
          previous: loopUsage,
          periodStart: currentPeriodStart,
          workspaceId: workspace.id,
          customerId: workspace.billingCustomerId,
          stripeClient: ctx.stripeClient,
          detail:
            `runsUsed=${loopUsage.runsUsed}, included=${LOOP_HOSTED_LLM_FREE_THRESHOLD}, ` +
            `totalCost=$${loopUsage.systemTokenCost.toFixed(4)}`,
        }),
      );
    }
  }

  // =========================================================================
  // 6. Write to database
  // =========================================================================
  await prisma.workspace.update({
    where: { id: workspace.id },
    data: updateData,
  });

  // =========================================================================
  // 7. Free-plan usage-quota emails (80% warn / 100% blocked, per meter).
  // Runs after the DB write so a notification failure can never block the
  // flag/metering updates. Stamps are recorded only on confirmed sends.
  // =========================================================================
  if (isFreePlan) {
    try {
      await runUsageQuotaNotifications({
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        periodStart: ctx.allTimeStart,
        now: ctx.now,
        meters: [
          { meter: "events", used: totalEvents, cap: EVENT_QUOTAS[plan].included },
          { meter: "rca", used: rcaRunsUsed, cap: RCA_RUN_QUOTAS[plan].included },
          { meter: "detector", used: usage.detectorRuns, cap: DETECTOR_RUN_QUOTAS[plan].included },
        ],
      });
    } catch (error) {
      console.error(
        `[Billing] Usage-quota notifications failed for workspace ${workspace.id}:`,
        error,
      );
    }
  }

  console.log(
    `[Billing] Workspace ${workspace.id} (${workspace.billingPlan}): ` +
      `${usage.traces} traces, ${usage.spans} spans | ` +
      `AI runs: ${runsUsed} | ` +
      `system: ${systemAgg._count.id} msgs ($${systemCost.toFixed(4)}) | ` +
      `byok: ${byokAgg._count.id} msgs`,
  );
}

type MessageKind = "chat" | "rca" | "detector" | "loop";

/**
 * Aggregate `aIMessage` rows for one `kind` over a billing window. Returns:
 *   - runsUsedCount: usage-carrying assistant rows (chat uses this for the
 *     run-count meter; rca/detector get their canonical counts from elsewhere)
 *   - systemAgg / byokAgg: cost + token sums split by inference source
 *   - systemByModel / byokByModel: per-(model, provider) breakdowns for UI
 *
 * `inputTokens: { not: null }` matters everywhere here: a run persists one
 * assistant row per text segment (segments are split at tool boundaries) and
 * only the FINAL segment carries usage, so counting raw assistant rows would
 * bill each tool boundary as an extra run. Rows with null tokens have null
 * cost too, so the filter is also a no-op for cost sums.
 */
export async function aggregateMessagesForKind(
  workspaceId: string,
  kind: MessageKind,
  periodWindow: { createTime: { gte: Date; lt: Date } },
) {
  const baseWhere = {
    workspaceId,
    kind,
    role: "assistant",
    inputTokens: { not: null },
    ...periodWindow,
  };
  const systemWhere = { ...baseWhere, isByok: false };
  const byokWhere = { ...baseWhere, isByok: true };

  const [runsUsedCount, systemAgg, byokAgg, systemByModel, byokByModel] = await Promise.all([
    prisma.aIMessage.count({ where: baseWhere }),
    prisma.aIMessage.aggregate({
      where: systemWhere,
      _count: { id: true },
      _sum: { inputTokens: true, outputTokens: true, cost: true },
    }),
    prisma.aIMessage.aggregate({
      where: byokWhere,
      _count: { id: true },
      _sum: { inputTokens: true, outputTokens: true, cost: true },
    }),
    prisma.aIMessage.groupBy({
      by: ["model", "provider", "isByok"],
      where: systemWhere,
      _count: { id: true },
      _sum: { inputTokens: true, outputTokens: true, cost: true },
    }),
    prisma.aIMessage.groupBy({
      by: ["model", "provider", "isByok"],
      where: byokWhere,
      _count: { id: true },
      _sum: { inputTokens: true, outputTokens: true, cost: true },
    }),
  ]);

  return { runsUsedCount, systemAgg, byokAgg, systemByModel, byokByModel };
}

/**
 * Get the total system model token cost for AI runs beyond the included quota.
 *
 * Two-step approach to avoid loading all overage messages into memory:
 * 1. Find the cutoff timestamp (createTime of the first overage message)
 * 2. Aggregate system model cost from that timestamp onward
 */
export async function getOverageSystemModelCost(
  workspaceId: string,
  includedRuns: number,
  start: Date,
  end: Date,
): Promise<number> {
  // Step 1: Find the cutoff timestamp — the createTime of the first chat
  // run after the included quota (e.g., the 101st run for Starter/Pro).
  // kind="chat" so RCA/detector turns living in the same table don't shift
  // the cutoff or inflate the cost sum; inputTokens NOT NULL so the skip
  // walks over runs (final segments), not every persisted text segment.
  const cutoff = await prisma.aIMessage.findMany({
    where: {
      workspaceId,
      kind: "chat",
      role: "assistant",
      inputTokens: { not: null },
      createTime: { gte: start, lt: end },
    },
    orderBy: { createTime: "asc" },
    skip: includedRuns,
    take: 1,
    select: { createTime: true },
  });

  if (cutoff.length === 0) return 0;

  // Step 2: Aggregate system model cost from the cutoff onward (DB-side sum)
  const agg = await prisma.aIMessage.aggregate({
    where: {
      workspaceId,
      kind: "chat",
      role: "assistant",
      isByok: false,
      createTime: { gte: cutoff[0].createTime, lt: end },
    },
    _sum: { cost: true },
  });

  return Number(agg._sum.cost ?? 0);
}

async function updateStripeQuantity(
  subscriptionId: string,
  quantity: number,
  stripeClient: Stripe,
): Promise<void> {
  try {
    const subscription = await stripeClient.subscriptions.retrieve(subscriptionId);
    // Find the plan item (not the metered usage items — AI runs, RCA runs, detector usage)
    const planItem = findPlanItem(subscription.items.data);

    if (!planItem) {
      console.warn(`[Billing] No plan subscription item found for ${subscriptionId}`);
      return;
    }

    if (planItem.quantity !== quantity) {
      await stripeClient.subscriptionItems.update(planItem.id, {
        quantity,
        proration_behavior: "none",
      });
      console.log(`[Billing] Updated Stripe quantity: ${planItem.quantity} -> ${quantity}`);
    }
  } catch (error) {
    console.error(`[Billing] Failed to update Stripe for subscription ${subscriptionId}:`, error);
  }
}

/**
 * Report AI run overage to Stripe via meter events.
 * Units are at $0.01 each. The unit count includes both:
 * - Run overage fee: $10 per 100-run block (rounded up), 1 block = 1000 units
 * - System model token markup: 1.05x of token cost on overage runs (granular)
 * Returns true if successfully reported.
 */
/**
 * Hosted inference to charge, in $0.01 units, for detector scans or Loop runs
 * on a paid plan: the period's first `freeThreshold` runs are absorbed (paid
 * plans keep Free's free runs), and the share of the hosted cost of the runs
 * past it is billed at 1.05x passthrough. The cost is apportioned by run
 * count, as there is no per-run cost; BYOK cost is never in `systemCost`.
 */
export function hostedOverageUnits(
  runs: number,
  systemCost: number,
  freeThreshold: number,
): number {
  const overageRuns = Math.max(0, runs - freeThreshold);
  const billableCost = runs > 0 ? systemCost * (overageRuns / runs) : 0;
  return Math.round(billableCost * 1.05 * 100);
}

/** What a hosted meter has already reported this billing period. */
export interface HostedBaseline {
  lastReportedUnits?: number;
  lastReportedPeriodStart?: string | null;
}

/**
 * Report the units of `totalUnits` not yet reported this period on the
 * detector_usage meter, and return the baseline to store: moved to
 * `totalUnits` once reported, rolled to this period when there was nothing to
 * report, and left as it was when Stripe refused (the next run retries).
 */
export async function reportHostedDelta(params: {
  source: "detector" | "loop";
  totalUnits: number;
  previous: HostedBaseline;
  periodStart: string | null;
  workspaceId: string;
  customerId: string;
  stripeClient: Stripe;
  /** Logged with the units: what the total was computed from. */
  detail: string;
}): Promise<HostedBaseline> {
  const { previous, periodStart, totalUnits } = params;
  const lastReportedUnits =
    (previous.lastReportedPeriodStart ?? null) === periodStart
      ? (previous.lastReportedUnits ?? 0)
      : 0;
  const deltaUnits = totalUnits - lastReportedUnits;
  console.log(
    `[Billing] ${params.source === "loop" ? "Loop" : "Detector"} token metering: ${params.detail}, ` +
      `totalUnits=${totalUnits}, lastReported=${lastReportedUnits}, delta=${deltaUnits}`,
  );
  if (deltaUnits <= 0) return { lastReportedUnits, lastReportedPeriodStart: periodStart };
  const reported = await reportDetectorOverageToStripe(
    params.workspaceId,
    params.customerId,
    deltaUnits,
    params.stripeClient,
    params.source,
  );
  return reported ? { lastReportedUnits: totalUnits, lastReportedPeriodStart: periodStart } : {};
}

/**
 * Report managed (system-source) detector inference token cost to Stripe.
 * Pricing: 1.05× pass-through, billed at $0.01/unit. No quota, no cap —
 * informational meter; every system-source dollar is billed.
 *
 * Idempotent across hourly runs via lastReportedUnits delta tracking. The
 * underlying system-token cost is aggregated from `aIMessage` rows with
 * kind="detector" and isByok=false; this function just pushes the delta.
 * Loop hosted inference (kind="loop") is reported on the same meter; `source`
 * only names it in the logs.
 */
export async function reportDetectorOverageToStripe(
  workspaceId: string,
  customerId: string,
  units: number,
  stripeClient: Stripe,
  source: "detector" | "loop" = "detector",
): Promise<boolean> {
  if (units <= 0) return false;

  try {
    await stripeClient.billing.meterEvents.create({
      event_name: "detector_usage",
      payload: {
        stripe_customer_id: customerId,
        value: String(units),
      },
      timestamp: Math.floor(Date.now() / 1000),
    });
    console.log(
      `[Billing] Reported ${source} usage to Stripe (detector_usage meter): workspace=${workspaceId}, delta=${units} units ($${(units * 0.01).toFixed(2)})`,
    );
    return true;
  } catch (error) {
    console.error(
      `[Billing] Failed to report ${source} usage to Stripe for workspace ${workspaceId}:`,
      error,
    );
    return false;
  }
}

async function reportAiRunOverageToStripe(
  workspaceId: string,
  customerId: string,
  units: number,
  stripeClient: Stripe,
): Promise<boolean> {
  if (units <= 0) return false;

  try {
    await stripeClient.billing.meterEvents.create({
      event_name: "ai_usage",
      payload: {
        stripe_customer_id: customerId,
        value: String(units),
      },
      timestamp: Math.floor(Date.now() / 1000),
    });
    console.log(
      `[Billing] Reported AI run overage to Stripe: workspace=${workspaceId}, delta=${units} units ($${(units * 0.01).toFixed(2)})`,
    );
    return true;
  } catch (error) {
    console.error(
      `[Billing] Failed to report AI run overage to Stripe for workspace ${workspaceId}:`,
      error,
    );
    return false;
  }
}

/**
 * Report RCA run overage to Stripe via meter events on a separate Stripe
 * product (`STRIPE_PRICE_ID_RCA_USAGE`). Same shape as AI run overage:
 * units at $0.01 each, including:
 *  - Run overage fee: $10 per 100-run block (rounded up), 1 block = 1000 units
 *  - System token markup: 1.05x of system-source RCA inference cost (granular)
 * Returns true if successfully reported.
 */
export async function reportRcaRunOverageToStripe(
  workspaceId: string,
  customerId: string,
  units: number,
  stripeClient: Stripe,
): Promise<boolean> {
  if (units <= 0) return false;

  try {
    await stripeClient.billing.meterEvents.create({
      event_name: "rca_usage",
      payload: {
        stripe_customer_id: customerId,
        value: String(units),
      },
      timestamp: Math.floor(Date.now() / 1000),
    });
    console.log(
      `[Billing] Reported RCA run overage to Stripe: workspace=${workspaceId}, delta=${units} units ($${(units * 0.01).toFixed(2)})`,
    );
    return true;
  } catch (error) {
    console.error(
      `[Billing] Failed to report RCA run overage to Stripe for workspace ${workspaceId}:`,
      error,
    );
    return false;
  }
}
