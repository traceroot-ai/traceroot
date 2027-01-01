import { Worker, DelayedError, type Job } from "bullmq";
import { prisma, PlanType, priceReportedCall, type ReportedCall } from "@traceroot/core";
import { evaluateRuleConfig, readRuleTrace, type RuleTrace } from "@traceroot/core/rule-detector";
import type { DetectorRunJob, DetectorRunResult } from "../queues/detector-run-queue.js";
import {
  DETECTOR_RUN_QUEUE,
  EVALUATOR_DELAY,
  createRedisConnection,
} from "../queues/detector-run-queue.js";
import { runDetectionForTrace, SAFETY_TRUNCATE_CHARS } from "../detection/sandbox-eval.js";
import { buildJudgeInput, type JudgeInput } from "../detection/judge-input.js";
import { writeDetectorRun, writeDetectorFinding } from "../detection/clickhouse-writer.js";
import { hash32, hashToUuid } from "../detection/ids.js";
import { downloadSpansJsonl } from "../detection/spans-download.js";
import { withSelfTrace } from "../detection/self-trace-emitter.js";
import { boundedJson } from "../detection/traced-complete.js";
import { enqueueSignalHits } from "../ee/signals/queue.js";

const BACKEND_URL = process.env.BACKEND_INTERNAL_URL || "http://localhost:8000";
const INTERNAL_API_SECRET = process.env.INTERNAL_API_SECRET || "";

/**
 * Returns the AGE of the trace's most recent span arrival in milliseconds —
 * i.e. how long the trace has been quiet (now − last span), NOT an absolute
 * epoch timestamp. The worker evaluates once this age reaches EVALUATOR_DELAY
 * (a simple quiescence debounce). The age is computed inside ClickHouse
 * (now64() vs max(ch_create_time)) to avoid cross-service clock skew.
 */
async function fetchTimeSinceLastSpanMs(projectId: string, traceId: string): Promise<number> {
  const response = await fetch(
    `${BACKEND_URL}/api/v1/internal/traces/${traceId}/time-since-last-span?project_id=${projectId}`,
    { headers: { "X-Internal-Secret": INTERNAL_API_SECRET } },
  );
  if (!response.ok) {
    throw new Error(
      `Failed to fetch time-since-last-span for trace ${traceId}: HTTP ${response.status}`,
    );
  }
  const body = (await response.json()) as { time_since_last_span_ms: number };
  return body.time_since_last_span_ms;
}

/**
 * Deterministic run id keyed on (projectId, traceId, detectorId).
 * On a BullMQ retry, the same triple lands on the same runId — so re-writes
 * collapse with detector_findings.findingId rather than producing duplicate
 * run rows for the same (detector, trace).
 *
 * Dashless 32-hex, the same shape as a trace id: a self-traced run's trace_id
 * is its run_id verbatim, and both render identically in the UI.
 */
function deterministicRunId(projectId: string, traceId: string, detectorId: string): string {
  return hash32(`${projectId}:${traceId}:${detectorId}`);
}

/**
 * Deterministic finding id for a trace — a hash of (projectId, traceId) only.
 * It does NOT depend on which/how many detectors fired, so every detector that
 * triggers on the same trace maps to the SAME finding, and therefore the SAME
 * RCA job (`rca-${findingId}`): exactly one RCA per trace, and a BullMQ retry
 * lands on the same row instead of duplicating it.
 *
 * The stored shape is uuid-hyphenated and must stay stable: a re-evaluation
 * of a trace at any later time must land on the id its finding and RCA rows
 * were written under, or it would duplicate both. Surfaces that want the
 * dashless run/trace-id shape normalize at render, and the finding-detail
 * lookup compares hyphen-insensitively, so display and copy-paste don't
 * depend on the stored shape.
 */
export function traceFindingId(projectId: string, traceId: string): string {
  return hashToUuid(`${projectId}:${traceId}`);
}

interface TriggeredResult {
  detectorId: string;
  detectorName: string;
  summary: string;
  data: unknown;
  /** Whether this run's eval recorded inference usage; persisted on the run. */
  usedInference: boolean;
  /** Whether this run's self-trace was emitted; carried to the triggered run write. */
  selfTraced: boolean;
}

export interface ScanUsage {
  inferenceCost: number;
  inferenceInputTokens: number;
  inferenceOutputTokens: number;
  inferenceSource: "system" | "byok";
  inferenceModel: string | null;
  inferenceProvider: string | null;
  /** See EvalResult.skipCostFallback. */
  skipCostFallback?: boolean;
  /** One entry per attempt. Zero-cost calls are priced here, not as a sum. */
  inferenceCalls: ReportedCall[];
}

async function detectorInferenceCost(usage: ScanUsage): Promise<number> {
  // Decisions bills output at zero. Re-pricing those counts from the catalogue
  // would charge output the list rate. A skipped fallback keeps the eval's cost.
  if (usage.skipCostFallback || !usage.inferenceModel || !usage.inferenceCalls?.length) {
    return usage.inferenceCost;
  }

  try {
    let total = 0;
    for (const call of usage.inferenceCalls) {
      total += await priceReportedCall(usage.inferenceModel, call);
    }
    return total;
  } catch (err) {
    console.error(
      `[Detector] Failed to calculate local pricing fallback for model ${usage.inferenceModel}:`,
      err,
    );
    return usage.inferenceCost;
  }
}

/**
 * Whether a scan recorded inference usage — the model was reached and billed,
 * whatever the run's final status. Token counts are the reliable signal: a
 * provider can be billed with a zero cost (free/system model, BYOK), and an
 * error response can name a model without ever producing tokens, so neither a
 * model id nor a positive cost alone proves a call. The sandbox eval
 * accumulates tokens across attempts, so a run that burned calls and then
 * failed (no submit_result, a rejected TypeSafe answer) still counts; a
 * failure before any call (missing key, unknown model, span download) leaves
 * both counts at zero.
 *
 * Persisted to detector_runs.used_inference, which the usage meter reads
 * alongside status: a run consumes quota (and stays in the paid overage
 * denominator) when its latest version completed OR used inference.
 */
function recordedInferenceUsage(usage: ScanUsage): boolean {
  return usage.inferenceInputTokens + usage.inferenceOutputTokens > 0;
}

interface SingleDetectorOutcome {
  triggered: TriggeredResult | null;
  /** null when the eval threw before pi-ai was called (cost/source unknown). */
  usage: ScanUsage | null;
}

/**
 * Run one detector against a trace. Writes the run record immediately for
 * non-triggered and failed cases (finding_id = null). For triggered cases,
 * returns the result WITHOUT writing anything — processTrace handles the
 * finding write and the run write so all triggered runs share the same
 * finding_id.
 *
 * The eval runs inside withSelfTrace, which records it live as the run's
 * self-trace (the traced pi-ai call becomes a real LLM child span). The
 * failed/not-triggered writes here stamp the resulting selfTraced flag
 * directly; the triggered write in evaluateTrace reads it from the returned
 * TriggeredResult.
 */
async function runSingleDetector(params: {
  detector: {
    id: string;
    name: string;
    type: string;
    prompt: string;
    ruleConfig: unknown;
    outputSchema: ReadonlyArray<unknown>;
    detectionModel: string | null;
    detectionProvider: string | null;
    detectionSource: "system" | "byok" | null;
    template: string | null;
  };
  traceId: string;
  projectId: string;
  spansJsonl: string;
  getJudgeInput: () => JudgeInput;
  /** The trace read once for all of its rule detectors; absent, the rule reads spansJsonl. */
  getRuleTrace?: () => RuleTrace;
  workspaceId: string;
}): Promise<SingleDetectorOutcome> {
  const { detector, traceId, projectId, spansJsonl, getJudgeInput, workspaceId } = params;
  if (detector.type === "rule") return runRuleDetector(params);
  // Only "llm" runs the judge. Any other value (a bad write, or a type added
  // later that this worker predates) must not run as an LLM detector with an
  // empty prompt; it fails the run instead.
  if (detector.type !== undefined && detector.type !== "llm") {
    return failUnknownType(params);
  }
  const runId = deterministicRunId(projectId, traceId, detector.id);

  // The eval runs inside the self-trace: the detector-run root span is live
  // for its whole duration, and the traced pi-ai call inside becomes a real
  // LLM child span. fn always runs exactly once; a tracing failure only
  // degrades selfTraced to false.
  const run = await withSelfTrace(
    {
      // The run id is already dashless 32-hex; the self-trace's trace_id is
      // the run id verbatim.
      traceId: runId.replaceAll("-", ""),
      projectId,
      // The trace record inherits this name, so both the trace node and the
      // root row read "which detector's run" at a glance.
      name: `detector-run: ${detector.name}`,
      metadata: {
        detectorId: detector.id,
        detectorName: detector.name,
        scannedTraceId: traceId,
      },
    },
    () =>
      runDetectionForTrace({
        traceId,
        spansJsonl,
        getJudgeInput,
        detector: {
          id: detector.id,
          name: detector.name,
          prompt: detector.prompt,
          outputSchema: detector.outputSchema,
          detectionModel: detector.detectionModel,
          detectionProvider: detector.detectionProvider,
          detectionSource: detector.detectionSource,
          template: detector.template,
        },
        workspaceId,
      }),
    {
      // Root boundary I/O — promoted to the trace record by the transform,
      // so the trace header shows what the run asked and what it concluded.
      // An eval that resolved with a failure result marks the root as errored
      // so the linked trace reflects the failed run.
      recordIo: (result) => ({
        input: boundedJson({
          detector: detector.name,
          prompt: detector.prompt,
          scannedTraceId: traceId,
        }),
        output: boundedJson({
          identified: result.identified,
          summary: result.summary,
        }),
        error: result.error,
      }),
    },
  );

  const selfTraced = run.selfTraced;
  if (!run.ok) {
    console.error(
      `[Detector] Run failed for detector ${detector.id} on trace ${traceId}:`,
      run.error,
    );
    await writeDetectorRun({
      runId,
      detectorId: detector.id,
      projectId,
      traceId,
      findingId: null,
      status: "failed",
      // The eval threw before it returned a usage record: nothing here proves
      // a model call was billed, so the run stays out of the usage meter.
      usedInference: false,
      selfTraced,
    }).catch((err) => console.error("[Detector] Failed to write run:", err));
    return { triggered: null, usage: null };
  }
  const result = run.value;

  const usage: ScanUsage = {
    inferenceCost: result.inferenceCost,
    inferenceInputTokens: result.inferenceInputTokens,
    inferenceOutputTokens: result.inferenceOutputTokens,
    inferenceSource: result.inferenceSource,
    inferenceModel: result.inferenceModel,
    inferenceProvider: result.inferenceProvider,
    skipCostFallback: result.skipCostFallback,
    inferenceCalls: result.inferenceCalls ?? [],
  };

  if (!result.identified) {
    if (result.error) {
      console.error(
        `[Detector] Eval failed for detector ${detector.name} (${detector.id}) on trace ${traceId}: ${result.error}`,
      );
    }
    // Not triggered — write run immediately (no finding_id)
    await writeDetectorRun({
      runId,
      detectorId: detector.id,
      projectId,
      traceId,
      findingId: null,
      status: result.error ? "failed" : "completed",
      usedInference: recordedInferenceUsage(usage),
      selfTraced,
    }).catch((err) => console.error("[Detector] Failed to write run:", err));
    return { triggered: null, usage };
  }

  // Triggered — return result without writing anything.
  // flushTrace will generate the shared finding_id, write the finding, then write this run.
  console.log(
    `[Detector] Detector ${detector.name} triggered on trace ${traceId}: ${result.summary.slice(0, 80)}`,
  );
  return {
    triggered: {
      detectorId: detector.id,
      detectorName: detector.name,
      summary: result.summary,
      data: result.data,
      usedInference: recordedInferenceUsage(usage),
      selfTraced,
    },
    usage,
  };
}

/**
 * Run a rule detector: check the trace's spans against its rule, with no model
 * call. Writes and returns as runSingleDetector does for an LLM detector, so a
 * triggered rule joins the trace's shared finding and the signal/RCA pipeline.
 * It records no inference: usage is null (no AIMessage row) and the run's
 * usedInference is false.
 */
/** A detector row whose type this worker does not know: record a failed run, run nothing. */
async function failUnknownType(params: {
  detector: { id: string; type: string };
  traceId: string;
  projectId: string;
}): Promise<SingleDetectorOutcome> {
  const { detector, traceId, projectId } = params;
  console.error(
    `[Detector] Detector ${detector.id} has unknown type "${detector.type}"; skipping trace ${traceId}`,
  );
  await writeDetectorRun({
    runId: deterministicRunId(projectId, traceId, detector.id),
    detectorId: detector.id,
    projectId,
    traceId,
    findingId: null,
    status: "failed",
    usedInference: false,
    selfTraced: false,
  }).catch((err) => console.error("[Detector] Failed to write run:", err));
  return { triggered: null, usage: null };
}

async function runRuleDetector(params: {
  detector: { id: string; name: string; ruleConfig: unknown };
  traceId: string;
  projectId: string;
  spansJsonl: string;
  getRuleTrace?: () => RuleTrace;
}): Promise<SingleDetectorOutcome> {
  const { detector, traceId, projectId, spansJsonl, getRuleTrace } = params;
  const runId = deterministicRunId(projectId, traceId, detector.id);

  const run = await withSelfTrace(
    {
      traceId: runId.replaceAll("-", ""),
      projectId,
      name: `detector-run: ${detector.name}`,
      metadata: {
        detectorId: detector.id,
        detectorName: detector.name,
        detectorType: "rule",
        scannedTraceId: traceId,
      },
    },
    async () => evaluateRuleConfig(getRuleTrace?.() ?? spansJsonl, detector.ruleConfig),
    {
      recordIo: (result) => ({
        input: boundedJson({
          detector: detector.name,
          rule: detector.ruleConfig,
          scannedTraceId: traceId,
        }),
        output: boundedJson({
          identified: result.identified,
          summary: result.summary,
          matchedSpanCount: result.data.matched_span_count,
          checkedSpanCount: result.data.checked_span_count,
        }),
        error: result.error,
      }),
    },
  );

  const selfTraced = run.selfTraced;
  const failedOrDone = async (status: "failed" | "completed") => {
    await writeDetectorRun({
      runId,
      detectorId: detector.id,
      projectId,
      traceId,
      findingId: null,
      status,
      usedInference: false,
      selfTraced,
    }).catch((err) => console.error("[Detector] Failed to write run:", err));
    return { triggered: null, usage: null };
  };

  if (!run.ok) {
    console.error(
      `[Detector] Rule run failed for detector ${detector.id} on trace ${traceId}:`,
      run.error,
    );
    return failedOrDone("failed");
  }
  const result = run.value;
  if (result.error) {
    console.error(
      `[Detector] Rule detector ${detector.id} on trace ${traceId}: ${JSON.stringify(result.error)}`,
    );
    return failedOrDone("failed");
  }
  if (!result.identified) return failedOrDone("completed");

  // The summary carries span names from ingested data: JSON-encode it so a
  // name with a newline cannot forge a log line.
  console.log(
    `[Detector] Rule detector ${detector.id} triggered on trace ${traceId}: ${JSON.stringify(result.summary.slice(0, 80))}`,
  );
  return {
    triggered: {
      detectorId: detector.id,
      detectorName: detector.name,
      summary: result.summary,
      data: result.data,
      usedInference: false,
      selfTraced,
    },
    usage: null,
  };
}

export async function processTrace(
  traceId: string,
  projectId: string,
  detectorIds: string[],
  saveResult?: (result: DetectorRunResult) => Promise<void>,
): Promise<void> {
  console.log(`[Detector] Processing trace ${traceId} with ${detectorIds.length} detector(s)`);

  let spansJsonl: string;
  try {
    spansJsonl = await downloadSpansJsonl(projectId, traceId);
  } catch (e) {
    console.error(`[Detector] Failed to download spans for trace ${traceId}:`, e);
    await Promise.allSettled(
      detectorIds.map((detectorId) =>
        writeDetectorRun({
          runId: deterministicRunId(projectId, traceId, detectorId),
          detectorId,
          projectId,
          traceId,
          findingId: null,
          status: "failed",
          // No detector ever ran, so nothing was billed: this failure must not
          // consume detector-scan quota.
          usedInference: false,
        }).catch((err) => console.error("[Detector] Failed to write run:", err)),
      ),
    );
    // No detector has run yet. Let BullMQ retry transient download failures;
    // terminal HTTP errors are UnrecoverableError and consume no more attempts.
    throw e;
  }

  await evaluateTrace(traceId, projectId, detectorIds, spansJsonl, saveResult);
}

async function evaluateTrace(
  traceId: string,
  projectId: string,
  detectorIds: string[],
  spansJsonl: string,
  saveResult?: (result: DetectorRunResult) => Promise<void>,
): Promise<void> {
  const [detectors, project] = await Promise.all([
    prisma.detector.findMany({
      where: { id: { in: detectorIds }, enabled: true },
    }),
    prisma.project.findUnique({
      where: { id: projectId },
      select: {
        workspaceId: true,
        workspace: { select: { billingPlan: true, detectorBlocked: true } },
      },
    }),
  ]);

  const workspaceId = project?.workspaceId ?? "";

  // Free-plan detector cap enforcement — read the cached `detectorBlocked`
  // flag set by the hourly billing job (same pattern as `aiBlocked` and
  // `ingestionBlocked`). Worst-case overshoot: ~1h of scans between cron
  // runs, which costs us a few cents of judge tokens — acceptable as
  // customer-acquisition spend per the pricing rule "Free is truly free."
  const billingPlan = (project?.workspace?.billingPlan ?? "free") as PlanType;
  if (project?.workspace?.detectorBlocked && billingPlan === PlanType.FREE) {
    console.log(
      `[Detector] Workspace ${workspaceId} is detector-blocked (Free plan cap exceeded); ` +
        `skipping ${detectors.length} scan(s) for trace ${traceId}`,
    );
    return;
  }

  // Built on first use and shared by this trace's detectors.
  let judgeInput: JudgeInput | undefined;
  const getJudgeInput = () =>
    (judgeInput ??= buildJudgeInput(traceId, spansJsonl, { budgetChars: SAFETY_TRUNCATE_CHARS }));
  // Rule detectors share one read of the trace: its lines are parsed once and
  // each span's JSON fields at most once, however many rules check it.
  let ruleTrace: RuleTrace | undefined;
  const getRuleTrace = () => (ruleTrace ??= readRuleTrace(spansJsonl));

  // Run all detectors in parallel; collect triggered results
  const settled = await Promise.allSettled(
    detectors.map((detector) => {
      const outputSchema = Array.isArray(detector.outputSchema) ? detector.outputSchema : [];

      return runSingleDetector({
        detector: {
          id: detector.id,
          name: detector.name,
          type: detector.type,
          prompt: detector.prompt,
          ruleConfig: detector.ruleConfig,
          outputSchema,
          detectionModel: detector.detectionModel,
          detectionProvider: detector.detectionProvider,
          detectionSource: detector.detectionSource as "system" | "byok" | null,
          template: detector.template,
        },
        traceId,
        projectId,
        spansJsonl,
        getJudgeInput,
        getRuleTrace,
        workspaceId,
      });
    }),
  );

  const fulfilled = settled
    .filter((r): r is PromiseFulfilledResult<SingleDetectorOutcome> => r.status === "fulfilled")
    .map((r) => r.value);

  // Persist one AIMessage row per scan with kind="detector". This is the
  // source of truth for detector by-model + cost aggregations in the hourly
  // billing cron — same role aIMessage plays for chat + RCA.
  const usages = fulfilled
    .map((o) => o.usage)
    .filter((u): u is ScanUsage => u !== null && u.inferenceModel !== null);
  if (usages.length > 0 && workspaceId) {
    const aiMessageRows = await Promise.all(
      usages.map(async (u) => ({
        workspaceId,
        sessionId: null,
        kind: "detector",
        turnKind: "detector" as const,
        role: "assistant",
        content: "", // detector scans don't have a chat-like content payload
        model: u.inferenceModel,
        provider: u.inferenceProvider,
        isByok: u.inferenceSource === "byok",
        inputTokens: u.inferenceInputTokens,
        outputTokens: u.inferenceOutputTokens,
        cost: await detectorInferenceCost(u),
      })),
    );
    try {
      await prisma.aIMessage.createMany({ data: aiMessageRows });
    } catch (err) {
      console.error(`[Detector] Failed to write aIMessage rows for trace ${traceId}:`, err);
    }
  }

  const triggered = fulfilled
    .map((o) => o.triggered)
    .filter((t): t is TriggeredResult => t !== null);

  if (triggered.length === 0) return;

  // ONE finding per trace — aggregate all triggered detector summaries.
  // findingId is a deterministic hash of (projectId, traceId) so a job retry
  // lands on the same finding/RCA row instead of creating
  // a duplicate. ClickHouse-level dedup of finding rows is a follow-up
  // (ReplacingMergeTree on finding_id), but Postgres DetectorRca + the RCA
  // queue jobId are now both keyed by this stable id.
  const findingId = traceFindingId(projectId, traceId);
  const combinedSummary = triggered.map((r) => `[${r.detectorName}] ${r.summary}`).join("\n");
  const payload = JSON.stringify(
    triggered.map((r) => ({
      detectorId: r.detectorId,
      detectorName: r.detectorName,
      summary: r.summary,
      data: r.data,
    })),
  );

  // Single capture time for this finding. Stamped onto the finding row AND every
  // triggered run below (timestampMs), and keys the per-finding digest flush
  // scheduled below. Because the same value is both the row timestamp the flush
  // counts and the window key, a finding always falls in exactly the window its
  // flush covers — no boundary skew between the worker and server clocks.
  const findingTimestamp = Date.now();

  const result: DetectorRunResult = {
    findingId,
    summary: combinedSummary,
    payload,
    timestampMs: findingTimestamp,
    detectors: detectors.map((d) => ({ id: d.id, enableSignals: d.enableSignals })),
    triggered: triggered.map(({ detectorId, usedInference, selfTraced }) => ({
      detectorId,
      usedInference,
      selfTraced,
    })),
  };
  // Acknowledged before any result writes: subsequent attempts can finish
  // persistence without repeating inference or its usage records.
  await saveResult?.(result);
  await persistTraceResult(traceId, projectId, result);
}

async function persistTraceResult(
  traceId: string,
  projectId: string,
  result: DetectorRunResult,
): Promise<void> {
  const { findingId, summary, payload, timestampMs, detectors, triggered } = result;
  await writeDetectorFinding({
    findingId,
    projectId,
    traceId,
    summary,
    payload,
    timestampMs,
  });

  // Write runs for all triggered detectors, all pointing to the same finding_id
  // and stamped with the saved timestampMs so the digest count window matches
  // the flush key.
  const writes = await Promise.allSettled(
    triggered.map((r) =>
      writeDetectorRun({
        runId: deterministicRunId(projectId, traceId, r.detectorId),
        detectorId: r.detectorId,
        projectId,
        traceId,
        findingId,
        status: "completed",
        usedInference: r.usedInference,
        timestampMs,
        selfTraced: r.selfTraced,
      }),
    ),
  );
  const failed = writes.find((r): r is PromiseRejectedResult => r.status === "rejected");
  const persisted = triggered.filter((_, i) => writes[i].status === "fulfilled");

  // Signals (ee): enqueue assignment for detectors with signals on; the job
  // reads the hits back from ClickHouse. Notifications come only from the
  // signal digest, for new and reopened signals. A failure here must not fail
  // the finding, which is written: the partition is on record in Postgres, or in
  // Redis when Postgres refused it, and the sweeper picks the hits up later.
  // A failed sibling must not strand these hits when retries are exhausted.
  if (persisted.length > 0) {
    await enqueueSignalHits({ projectId, detectors, triggered: persisted }).catch((err) =>
      console.error(
        `[Detector] Failed to enqueue signal assignment for finding ${findingId}:`,
        err,
      ),
    );
  }
  if (failed) throw failed.reason;

  console.log(
    `[Detector] Finding ${findingId} created for trace ${traceId} (${triggered.length} detector(s) triggered)`,
  );
}

/**
 * Worker entry point: evaluate the trace once it has gone quiet for
 * EVALUATOR_DELAY (no span ingested for that long). Otherwise re-delay the job
 * to fire exactly EVALUATOR_DELAY after the most recent span and re-check.
 * Exported for tests.
 */
export async function handleDetectorRunJob(
  job: Job<DetectorRunJob>,
  token?: string,
): Promise<void> {
  const { traceId, detectorIds, projectId } = job.data;
  if (job.data.result) {
    await persistTraceResult(traceId, projectId, job.data.result);
    return;
  }
  if (!detectorIds || detectorIds.length === 0) return;

  // A time-since-last-span fetch failure is transient: throw and let the
  // normal BullMQ retry policy handle it.
  const timeSinceLastSpanMs = await fetchTimeSinceLastSpanMs(projectId, traceId);

  if (timeSinceLastSpanMs >= EVALUATOR_DELAY) {
    await processTrace(traceId, projectId, detectorIds, (result) =>
      job.updateData({ ...job.data, result }),
    );
    return;
  }

  // Not quiet yet — sleep until exactly EVALUATOR_DELAY after the most recent
  // span, then re-check. moveToDelayed + DelayedError is BullMQ's supported
  // re-delay pattern; unlike a thrown failure it does not consume an attempt.
  const delayMs = EVALUATOR_DELAY - timeSinceLastSpanMs;
  console.log(
    `[Detector] settle-wait trace=${traceId} quiet=${Math.round(timeSinceLastSpanMs / 1000)}s ` +
      `re-check in ${Math.round(delayMs / 1000)}s`,
  );
  await job.moveToDelayed(Date.now() + delayMs, token);
  throw new DelayedError();
}

export function startDetectorRunWorker(): Worker<DetectorRunJob> {
  const connection = createRedisConnection();

  const worker = new Worker<DetectorRunJob>(DETECTOR_RUN_QUEUE, handleDetectorRunJob, {
    connection,
    concurrency: 10,
  });

  worker.on("failed", (job, err) => {
    // DelayedError is BullMQ's re-delay control signal (thrown on every
    // quiescence re-check), not a real failure — ignore it so routine
    // re-delays never pollute error monitoring.
    if (err instanceof DelayedError) return;
    console.error(`[Detector] Job ${job?.id} failed:`, err.message);
  });

  return worker;
}
