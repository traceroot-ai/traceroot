/**
 * traceroot Detector Worker
 *
 * Background job processor for:
 * - Detector runs: BullMQ worker for evaluating detectors against traces
 * - Detector RCA: BullMQ worker for root cause analysis of findings
 * - Signal assignment: BullMQ worker grouping detector hits into signals
 * - Web tick: BullMQ scheduler that runs the web app's periodic work
 * - Loops: the Loop tick, the BullMQ worker running Loop runs, and the First look sweep
 *   (LOOP_SCHEDULER_ENABLED)
 * - Repair evidence: the daily sweep of expired repair evidence (on unless switched off)
 * - Repair attempts: the dispatch tick (always), and the BullMQ workers reproducing and verifying them (REPAIR_ATTEMPTS_ENABLED)
 * - Repair publications: the BullMQ worker publishing approved repairs (always, so cut-off publications are reconciled)
 */

import { prisma } from "@traceroot/core";
import { startDetectorRunWorker } from "./processors/detector-run-processor.js";
import { startDetectorRcaWorker } from "./processors/detector-rca-processor.js";
import { startDetectorDigestWorker } from "./processors/detector-digest-processor.js";
import { startSignalAssignWorker } from "./ee/signals/worker.js";
import { initSelfTraceEmitter, shutdownSelfTraceEmitter } from "./detection/self-trace-emitter.js";
import { isAlertsSchedulerEnabled, startAlertScheduler } from "./alerts/scheduler.js";
import { logInfo } from "./alerts/log.js";
import { startAlertNotificationWorker } from "./notifications/alert-slack.js";
import { closeWebTickWorker, startWebTickWorker } from "./web-tick/web-tick.js";
import {
  closeTraceTtlWorker,
  isTraceTtlSchedulerEnabled,
  removeTraceTtlScheduler,
  startTraceTtlWorker,
} from "./trace-ttl/trace-ttl.js";
import {
  closeTraceDeletionWorker,
  isTraceDeletionSchedulerEnabled,
  removeTraceDeletionScheduler,
  startTraceDeletionWorker,
} from "./trace-deletions/trace-deletions.js";
import {
  closeRepairEvidenceWorker,
  isRepairEvidenceSchedulerEnabled,
  removeRepairEvidenceScheduler,
  startRepairEvidenceWorker,
} from "./repair-evidence/repair-evidence.js";
import { drainCronTicks } from "./scheduling/cron-tick.js";
import { isLoopSchedulerEnabled } from "./loops/config.js";
import { closeLoopRunQueue, startLoopScheduler } from "./loops/scheduler.js";
import {
  closeFirstLookWorker,
  removeFirstLookScheduler,
  startFirstLookWorker,
} from "./loops/first-look.js";
import { startLoopRunWorker } from "./processors/loop-run-processor.js";
import { closeRepairDispatchQueue } from "./repairs/dispatch.js";
import { startRepairReproductions } from "./repairs/startup.js";

// Graceful shutdown handling
let isShuttingDown = false;
let detectorRunWorker: ReturnType<typeof startDetectorRunWorker> | undefined;
let detectorRcaWorker: ReturnType<typeof startDetectorRcaWorker> | undefined;
let detectorDigestWorker: ReturnType<typeof startDetectorDigestWorker> | undefined;
let signalAssignWorker: ReturnType<typeof startSignalAssignWorker> | undefined;
let alertNotificationWorker: ReturnType<typeof startAlertNotificationWorker> | undefined;
let alertScheduler: ReturnType<typeof startAlertScheduler> | undefined;
let webTickWorker: ReturnType<typeof startWebTickWorker> | undefined;
let traceTtlWorker: ReturnType<typeof startTraceTtlWorker> | undefined;
let traceDeletionWorker: ReturnType<typeof startTraceDeletionWorker> | undefined;
let repairEvidenceWorker: ReturnType<typeof startRepairEvidenceWorker> | undefined;
let loopRunWorker: ReturnType<typeof startLoopRunWorker> | undefined;
let loopScheduler: ReturnType<typeof startLoopScheduler> | undefined;
let firstLookWorker: ReturnType<typeof startFirstLookWorker> | undefined;
let repairReproductions: ReturnType<typeof startRepairReproductions>;

// An alert or Loop tick can run tens of seconds but compose's stop grace is 10s: an
// unbounded drain is a SIGKILL.
const TICK_DRAIN_TIMEOUT_MS = 5_000;

async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;

  console.log(`\n[Detector Worker] Received ${signal}, shutting down gracefully...`);

  try {
    await drainCronTicks(
      [alertScheduler, loopScheduler, repairReproductions?.dispatch].filter(
        (tick) => tick !== undefined,
      ),
      TICK_DRAIN_TIMEOUT_MS,
    );
    if (webTickWorker) {
      await closeWebTickWorker(webTickWorker);
    }
    if (traceTtlWorker) {
      await closeTraceTtlWorker(traceTtlWorker);
    }
    if (traceDeletionWorker) {
      await closeTraceDeletionWorker(traceDeletionWorker);
    }
    if (repairEvidenceWorker) {
      await closeRepairEvidenceWorker(repairEvidenceWorker);
    }
    if (firstLookWorker) {
      await closeFirstLookWorker(firstLookWorker);
    }
    await closeLoopRunQueue();
    await closeRepairDispatchQueue();
    if (repairReproductions?.worker) {
      // A reproduction can outlast the stop grace: do not wait. Its lease runs out
      // and the dispatch tick of a live worker marks it interrupted.
      await repairReproductions.worker.close(true);
    }
    if (repairReproductions?.verifyWorker) {
      // The same for a verification, which can run far longer.
      await repairReproductions.verifyWorker.close(true);
    }
    if (repairReproductions?.publishWorker) {
      // A publication cut short is reconciled by the next claim once its lease runs out.
      await repairReproductions.publishWorker.close(true);
    }
    if (loopRunWorker) {
      // A run can take twenty minutes, far past the stop grace, so do not wait for
      // it: a run cut short stays "running" until a tick reclaims it.
      await loopRunWorker.close(true);
    }
    if (alertNotificationWorker) {
      await alertNotificationWorker.close();
    }
    if (detectorRunWorker) {
      await detectorRunWorker.close();
    }
    if (detectorRcaWorker) {
      await detectorRcaWorker.close();
    }
    if (detectorDigestWorker) {
      await detectorDigestWorker.close();
    }
    if (signalAssignWorker) {
      await signalAssignWorker.close();
    }
    // Flush batched self-trace spans; shutdownSelfTraceEmitter catches
    // internally so an export failure cannot crash shutdown.
    await shutdownSelfTraceEmitter();
    await prisma.$disconnect();
    console.log("[Detector Worker] Cleanup complete");
    process.exit(0);
  } catch (error) {
    console.error("[Detector Worker] Error during shutdown:", error);
    process.exit(1);
  }
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

async function main(): Promise<void> {
  console.log("[Detector Worker] starting...");

  // Test database connection
  try {
    const projectCount = await prisma.project.count();
    console.log(`[Detector Worker] Connected to database. Found ${projectCount} projects.`);
  } catch (error) {
    console.error("[Detector Worker] Failed to connect to database:", error);
    process.exit(1);
  }

  // Start BullMQ detector run worker
  detectorRunWorker = startDetectorRunWorker();
  console.log("[Detector Worker] Detector run worker started");

  // Start BullMQ detector RCA worker
  detectorRcaWorker = startDetectorRcaWorker();
  console.log("[Detector Worker] Detector RCA worker started");

  // Start BullMQ detector digest worker
  detectorDigestWorker = startDetectorDigestWorker();
  console.log("[Detector Worker] Detector digest worker started");

  // Assigns detector hits to signals, one job per (project, detector).
  signalAssignWorker = startSignalAssignWorker();
  console.log("[Detector Worker] Signal assignment worker started");

  // Every 15 minutes, asks the web app to run its periodic work.
  webTickWorker = startWebTickWorker();
  console.log("[Detector Worker] Web tick worker started");

  // Once a day, asks the backend to delete trace data older than each project's
  // trace_ttl_days. Off unless TRACE_TTL_SCHEDULER_ENABLED is set; while off, a
  // schedule left in Redis by an earlier start is removed, so no sweep runs.
  if (isTraceTtlSchedulerEnabled()) {
    traceTtlWorker = startTraceTtlWorker();
    console.log("[Detector Worker] Trace TTL sweep scheduled");
  } else {
    void removeTraceTtlScheduler();
    console.log(
      '[Detector Worker] Trace TTL sweep off (set TRACE_TTL_SCHEDULER_ENABLED="true" to run it)',
    );
  }

  // Every five minutes, asks the backend to move trace deletion requests forward.
  // Off unless TRACE_DELETION_SCHEDULER_ENABLED is set; while off, requests are
  // accepted and wait, and a schedule left in Redis by an earlier start is removed.
  if (isTraceDeletionSchedulerEnabled()) {
    traceDeletionWorker = startTraceDeletionWorker();
    console.log("[Detector Worker] Trace deletion tick scheduled");
  } else {
    void removeTraceDeletionScheduler();
    console.log(
      '[Detector Worker] Trace deletion tick off (set TRACE_DELETION_SCHEDULER_ENABLED="true" to run it)',
    );
  }

  // Once a day, asks the backend to delete repair evidence past its retention and
  // objects no live attempt owns. On unless REPAIR_EVIDENCE_SCHEDULER_ENABLED is
  // "false": evidence must expire whether or not repairs are enabled.
  if (isRepairEvidenceSchedulerEnabled()) {
    repairEvidenceWorker = startRepairEvidenceWorker();
    console.log("[Detector Worker] Repair evidence sweep scheduled");
  } else {
    void removeRepairEvidenceScheduler();
    console.log(
      "[Detector Worker] Repair evidence sweep off (REPAIR_EVIDENCE_SCHEDULER_ENABLED is false)",
    );
  }

  // Alert delivery consumer and the once-a-minute evaluation tick. Both live
  // here rather than in a process of their own (ruling B5), and the flag gates
  // both at boot: a consumer started when alerting is off would page from a
  // backlog nobody is watching. Only the tick re-reads the flag afterwards, so
  // a switch flipped later stops new pages while the consumer drains what is
  // already queued — bounded by each job's retry budget, and by the staleness
  // check that drops a job whose emission the rule has since moved past.
  if (isAlertsSchedulerEnabled()) {
    alertNotificationWorker = startAlertNotificationWorker();
    alertScheduler = startAlertScheduler();
  } else {
    logInfo('alerts disabled (set ALERTS_SCHEDULER_ENABLED="true" to run them)');
  }

  // Loops: the tick that claims and enqueues runs, the worker that runs them, and
  // the hourly First look sweep. Off unless LOOP_SCHEDULER_ENABLED is set (LOOPS_ENABLED
  // only shows the UI); while off, a sweep schedule left in Redis is removed.
  if (isLoopSchedulerEnabled()) {
    loopRunWorker = startLoopRunWorker();
    loopScheduler = startLoopScheduler();
    firstLookWorker = startFirstLookWorker();
    console.log("[Detector Worker] Loop run worker, tick and First look sweep started");
  } else {
    void removeFirstLookScheduler();
    console.log('[Detector Worker] Loops disabled (set LOOP_SCHEDULER_ENABLED="true" to run them)');
  }

  // Repair attempts: the workers that reproduce and verify them, off unless
  // REPAIR_ATTEMPTS_ENABLED is set (each attempt's project must also be on
  // REPAIR_ATTEMPTS_PROJECT_IDS), which also gates presenting verified attempts for
  // approval and publishing approved ones; the dispatch tick and the publication
  // worker are always on, so expired leases end and cut-off publications are
  // reconciled whatever the switch says.
  repairReproductions = startRepairReproductions();

  // Construct the self-trace emitter up front so the first detector run does
  // not pay the provider setup, and misconfiguration (no secret) logs at boot.
  // Best-effort like every other tracing path: runs degrade to untraced rather
  // than the worker crashing. The emitter latches its own errors internally, so
  // an init failure is never retried (a missing secret is the deliberate
  // exception — it re-checks each run so a late-injected env still takes effect,
  // and logs only once). This try/catch is therefore belt-and-braces against a
  // future throwing path, not the mechanism — nothing it calls today escapes.
  try {
    initSelfTraceEmitter();
  } catch (error) {
    console.error("[Detector Worker] self-trace emitter init failed at boot:", error);
  }

  console.log("[Detector Worker] Workers are running. Press Ctrl+C to stop.");

  // Keep the process alive
  await new Promise(() => {});
}

main().catch((error) => {
  console.error("[Detector Worker] Fatal error:", error);
  process.exit(1);
});
