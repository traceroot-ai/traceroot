import { agentRequestHeaders } from "@traceroot/core/agent-service";
import { DelayedError, Worker, type Job } from "bullmq";
import { prisma, PlanType, ModelSource, type TraceStatus } from "@traceroot/core";
import {
  allocateExecution,
  finishFindingIfLatest,
  markFindingRunningIfLatest,
} from "@traceroot/core/rca-executions";
import { resolveProjectModel } from "../agent/resolve-model.js";
import { publicErrorMessage } from "@traceroot/core/public-error";
import type { DetectorRcaJob, RcaJob } from "../queues/detector-run-queue.js";
import {
  DETECTOR_RCA_QUEUE,
  createRedisConnection,
  isSignalRcaJob,
} from "../queues/detector-run-queue.js";
import { signalsBackend } from "../ee/signals/backend-client.js";
import { RCA_DELAY_MS } from "../ee/signals/config.js";
import {
  hasUncoveredOpenings,
  closeEmptySignalRca,
  loadSignalRcaContext,
  rootCausesByOpening,
  settledFindings,
  type SignalRcaContext,
} from "../ee/signals/rca.js";
import { isFindingDeleted } from "../trace-deletions/deleted-findings.js";
import { scheduleFindingDigest } from "../notifications/digest-schedule.js";

const AGENT_SERVICE_URL = process.env.AGENT_SERVICE_URL || "http://localhost:8100";

const RCA_CODE_LOCATION =
  '- Code location: [fill in the Source citation returned by git_clone for this trace using the source you read. If you could not verify a location, write "not identified".]';

/**
 * The prompt for an RCA started by signals: each listed hit started or reopened
 * a tracked signal, and hits on one trace can have unrelated causes, so the
 * answer has one section per hit, may say a hit shares another's cause, and may
 * say the trace does not explain a hit. Sections are read back by position
 * (rootCausesByOpening), so their order, the order of `findings`, is part of
 * the contract.
 */
export function signalRcaPrompt(
  findings: DetectorRcaJob["findings"],
  traceId: string,
  githubNote: string,
): string {
  const n = findings.length;
  const list = findings
    .map(
      (f, i) =>
        `${i + 1}. Detector "${f.detectorName}" fired` +
        (f.signalTitle ? ` (recurring problem: "${f.signalTitle}")` : "") +
        `:\n   ${f.summary}`,
    )
    .join("\n\n");
  const intro =
    n === 1
      ? "A detector fired on this trace, and it is the first occurrence (or a return after a fix) of a recurring problem."
      : `${n} detectors fired on this trace, and each is the first occurrence (or a return after a fix) of a recurring problem.`;
  return `${intro}

${list}

Trace ID: ${traceId}

Download and analyze this trace. Analyze each hit separately: hits on one trace can have unrelated causes. If two hits share one root cause, say so in both sections. If the trace does not show enough to explain a hit, write "Insufficient evidence" as its root cause instead of guessing.
${githubNote}

Output one section per hit, in the order above:
### <number>. <detector name>
- Root cause: [one sentence supported by the trace, or "Insufficient evidence". Put hypotheses about unverified source in Code location.]
${RCA_CODE_LOCATION}
- Recent changes: [relevant commits/PRs if found, else "not checked"]
- Recommendation: [one actionable sentence]`;
}

export async function runRcaSession(params: {
  findingId: string;
  projectId: string;
  workspaceId: string;
  traceId: string;
  findings: DetectorRcaJob["findings"];
  hasGitHub: boolean;
  rcaModel?: string | null;
  rcaProvider?: string | null;
  rcaSource?: string | null;
  // Execution identity, allocated by processRcaJob BEFORE this call.
  executionId: string;
  attempt: number;
  executionTraceId: string;
  /** Signal RCAs ask for one section per hit (see signalRcaPrompt). */
  sectioned?: boolean;
}): Promise<{ result: string; sessionId: string; traceStatus: TraceStatus }> {
  const sessionRes = await fetch(
    `${AGENT_SERVICE_URL}/api/v1/projects/${params.projectId}/sessions`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        // a system call, not a user's: the session's userId is stored as null
        ...agentRequestHeaders({ workspaceId: params.workspaceId, system: true }),
      },
      body: JSON.stringify({
        title: `[RCA] ${params.findings.map((f) => f.detectorName).join(", ")} — ${params.traceId.slice(0, 8)}`,
        executionId: params.executionId,
      }),
    },
  );
  if (!sessionRes.ok) {
    throw new Error(`Failed to create RCA session: HTTP ${sessionRes.status}`);
  }
  const session = await sessionRes.json();

  // Persist sessionId immediately so the UI can open the RCA chat even if the
  // agent run later fails — the user can read the prompt + partial output and
  // continue the conversation in the same session. Upsert (not update) because
  // the seed row from detector-run-processor is best-effort and may be missing.
  await prisma.detectorRca.upsert({
    where: { findingId: params.findingId },
    create: {
      findingId: params.findingId,
      projectId: params.projectId,
      status: "running",
      sessionId: session.id,
    },
    update: { sessionId: session.id },
  });
  // Also stamp it onto this attempt's own execution row, and do so on this
  // same success path a failure takes: the RCA route treats an execution row
  // as authoritative over the legacy DetectorRca.sessionId once one exists
  // (rca/route.ts), so a failed run that only updated the legacy column would
  // leave that row's sessionId null and its chat unreachable even though the
  // session was created and holds the prompt/partial output.
  await prisma.detectorRcaExecution.update({
    where: { id: params.executionId },
    data: { sessionId: session.id },
  });

  const findingsList = params.findings
    .map((f, i) => `${i + 1}. Detector "${f.detectorName}" fired:\n   ${f.summary}`)
    .join("\n\n");

  const githubNote = params.hasGitHub
    ? "When the trace names a git_repo, check access, clone it and read the matching source with line numbers (cat -n) before citing a location. Pass the requested revision to git_clone, or omit ref to inspect the default branch if no revision was supplied."
    : "";

  const prompt = params.sectioned
    ? signalRcaPrompt(params.findings, params.traceId, githubNote)
    : `${params.findings.length === 1 ? "A detector fired" : `${params.findings.length} detectors fired`} on this trace.

${findingsList}

Trace ID: ${params.traceId}

Download and analyze this trace. Identify the root cause${params.findings.length > 1 ? " shared across these findings" : ""}.
${githubNote}

Output your findings in this format:
- Root cause: [one sentence supported by the trace. Put hypotheses about unverified source in Code location.]
${RCA_CODE_LOCATION}
- Recent changes: [relevant commits/PRs if found, else "not checked"]
- Recommendation: [one actionable sentence]`;

  const msgHeaders: Record<string, string> = {
    "Content-Type": "application/json",
    ...agentRequestHeaders({ workspaceId: params.workspaceId, system: true }),
  };

  const resolved = await resolveProjectModel(
    params.rcaModel,
    params.rcaProvider,
    params.rcaSource,
    params.workspaceId,
  );
  const msgBody: {
    message: string;
    traceId: string;
    model?: string;
    providerName?: string;
    source?: ModelSource;
    agentTrace: { traceId: string; kind: "rca"; metadata: Record<string, unknown> };
  } = {
    message: prompt,
    traceId: params.traceId,
    agentTrace: {
      traceId: params.executionTraceId,
      kind: "rca",
      metadata: {
        finding_id: params.findingId,
        execution_id: params.executionId,
        attempt: params.attempt,
        scanned_trace_id: params.traceId,
        detectors: params.findings.map((f) => f.detectorName),
      },
    },
  };
  // A missing BYOK provider falls back to the agent's default model, like an unknown one.
  if (resolved && !("error" in resolved)) {
    msgBody.model = resolved.model;
    msgBody.providerName = resolved.providerName;
    msgBody.source = resolved.source;
  }

  const msgRes = await fetch(
    `${AGENT_SERVICE_URL}/api/v1/projects/${params.projectId}/sessions/${session.id}/messages`,
    {
      method: "POST",
      headers: msgHeaders,
      body: JSON.stringify(msgBody),
    },
  );

  if (!msgRes.ok) {
    throw new Error(`Failed to send RCA message: HTTP ${msgRes.status}`);
  }

  // Consume SSE stream, accumulate assistant text. The agent service reports
  // mid-stream failures on the SSE `event:` field (an `error` frame, or a
  // `message_end` whose message.stopReason is "error") — both arrive over an
  // HTTP 200 stream, so they must be read from the frames, not the response
  // status. Track the current `event:` name to recognize an `error` frame,
  // since its data payload (just `{ message }`) carries no `type` of its own.
  let rcaResult = "";
  let agentErrorMessage: string | undefined;
  let currentEventName: string | undefined;
  // Set by the agent's `trace` frame, which it writes after persisting the
  // run. Unset once output arrived means the stream broke before that frame
  // (persist failure, proxy truncation): the trace may or may not have
  // exported, so it is recorded as `failed` — never as `disabled`.
  let traceStatus: TraceStatus | undefined;
  const reader = msgRes.body!.getReader();
  const decoder = new TextDecoder();
  let remainder = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    const text = remainder + decoder.decode(value, { stream: true });
    const lines = text.split("\n");
    remainder = lines.pop() ?? ""; // last element: incomplete or empty
    for (const line of lines) {
      if (line.startsWith("event: ")) {
        currentEventName = line.slice(7).trim();
      } else if (line.startsWith("data: ")) {
        const raw = line.slice(6);
        if (currentEventName === "error") {
          // Our own onError handler sends JSON (`{ message }`), but hono's
          // generic streamSSE `run()` wrapper — triggered when the route
          // callback throws outside that handler — sends the raw
          // Error.message string instead. Fall back to the raw line whenever
          // it isn't JSON with a `.message` field, so that error isn't lost.
          try {
            const parsed = JSON.parse(raw);
            agentErrorMessage = parsed?.message || raw || "unknown agent error";
          } catch {
            agentErrorMessage = raw || "unknown agent error";
          }
        } else if (currentEventName === "trace") {
          try {
            const parsed = JSON.parse(raw);
            if (
              parsed?.status === "available" ||
              parsed?.status === "failed" ||
              parsed?.status === "disabled"
            ) {
              traceStatus = parsed.status;
            }
          } catch {
            // malformed trace frame — treated as no frame at all
          }
        } else {
          try {
            const event = JSON.parse(raw);
            if (
              event.type === "message_update" &&
              event.assistantMessageEvent?.type === "text_delta" &&
              event.assistantMessageEvent.delta
            ) {
              rcaResult += event.assistantMessageEvent.delta;
            } else if (event.type === "message_end" && event.message?.stopReason === "error") {
              agentErrorMessage = event.message?.errorMessage || "unknown agent error";
            }
          } catch {
            // skip malformed SSE lines
          }
        }
      } else if (line === "") {
        currentEventName = undefined;
      }
    }
  }

  if (agentErrorMessage) {
    throw new Error(`RCA agent failed: ${agentErrorMessage}`);
  }
  // An empty-but-clean stream is indistinguishable from a swallowed failure,
  // so it fails deliberately rather than being recorded as done. BullMQ
  // retries this per the `attempts`/`backoff` set on the RCA job enqueue
  // (detector-run-processor.ts), which is what actually catches transient
  // causes like rate limits or provider 5xx.
  if (!rcaResult.trim()) {
    throw new Error("RCA agent produced no output");
  }

  return { result: rcaResult, sessionId: session.id, traceStatus: traceStatus ?? "failed" };
}

export async function processRcaJob(job: Job<RcaJob>, token?: string) {
  // Before any read or write: a finding whose trace is being deleted must not be
  // recreated (its RCA row, session or messages). Returning completes the job.
  if (await isFindingDeleted(job.data.projectId, job.data.findingId)) {
    console.log(`[RCA] finding ${job.data.findingId}: its trace is being deleted; skipped`);
    return;
  }
  // A signal RCA carries only the finding: which hits to analyse is read now,
  // so signals opened for this trace since the job was enqueued are included.
  let signalContext: SignalRcaContext | null = null;
  let data: DetectorRcaJob;
  if (isSignalRcaJob(job.data)) {
    // Run once every hit of the trace is settled, so one run analyses all the
    // signals it started or reopened. The round that settles the last hit, or
    // the sweeper, starts the job again.
    const settled = await settledFindings(prisma, signalsBackend, job.data.projectId, [
      job.data.findingId,
    ]);
    if (!settled.has(job.data.findingId)) {
      console.log(`[RCA] finding ${job.data.findingId}: hits of the trace still being assigned`);
      return;
    }
    signalContext = await loadSignalRcaContext(
      prisma,
      signalsBackend,
      job.data.findingId,
      job.data.projectId,
    );
    if (!signalContext) {
      // Its hits were removed with their project or detector: close the seeded
      // row rather than leave it pending (the sweeper would retry it forever).
      if (!(await closeEmptySignalRca(prisma, job.data.findingId, job.data.projectId))) {
        await job.moveToDelayed(Date.now() + RCA_DELAY_MS, token);
        throw new DelayedError();
      }
      console.log(`[RCA] finding ${job.data.findingId}: no signal needs an RCA; nothing to run`);
      return;
    }
    data = {
      findingId: job.data.findingId,
      projectId: job.data.projectId,
      traceId: signalContext.traceId,
      workspaceId: signalContext.workspaceId,
      findings: signalContext.findings,
      findingTimestamp: signalContext.findingTimestamp,
    };
  } else {
    data = job.data;
  }
  const { findingId, projectId, traceId, workspaceId, findings, findingTimestamp } = data;

  // The finding row must exist before allocation, on every path — including
  // quota-skipped below, which now allocates an execution too (executions
  // reference this row and allocation locks it). detector-run-processor's
  // seed is best-effort. Status is not touched here: only the latest attempt
  // (through the guarded helpers below) may write it.
  await prisma.detectorRca.upsert({
    where: { findingId },
    create: { findingId, projectId, status: "pending" },
    update: { projectId },
  });

  // Free-plan RCA cap enforcement — read the cached `rcaBlocked` flag
  // set by the hourly billing job (same pattern as `detectorBlocked` in
  // detector-run-processor). Worst-case overshoot: ~1h of RCA runs
  // between cron passes.
  const ws = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { billingPlan: true, rcaBlocked: true },
  });
  if (ws?.rcaBlocked && (ws.billingPlan as PlanType) === PlanType.FREE) {
    // A quota-skipped run is still a run: allocate its execution like any
    // other attempt and mark it disabled (no agent run happened), then finish
    // the finding ONLY through the latest-attempt-guarded helper. Writing the
    // shared finding row directly here (as before) bypassed that guard — a
    // delayed/stalled quota check redelivered after a newer attempt already
    // completed could overwrite that attempt's result with "Skipped...".
    const execution = await allocateExecution(prisma, { findingId, projectId });
    await prisma.detectorRcaExecution.update({
      where: { id: execution.executionId },
      data: { traceStatus: "disabled", finishedAt: new Date() },
    });
    await finishFindingIfLatest(prisma, {
      findingId,
      attempt: execution.attempt,
      status: "failed",
      result: "Skipped — Free plan RCA quota exceeded. Upgrade to continue.",
    });
    console.log(
      `[RCA] Workspace ${workspaceId} is rca-blocked (Free plan cap exceeded); ` +
        `skipping RCA for finding ${findingId}`,
    );
    return;
  }

  // Fix attempt + trace id BEFORE the agent runs. A crash between export and the
  // status write must not let the retry reuse this trace id: the retry allocates
  // attempt+1 (Decision 1 in the spec).
  const execution = await allocateExecution(prisma, { findingId, projectId });

  // Every write to the shared finding row from here on is gated on this attempt
  // still being the highest: a stalled job redelivered after its retry was
  // allocated must not flip the finding back to running, nor overwrite the
  // retry's outcome. Its own execution row is always written.
  if (
    !(await markFindingRunningIfLatest(prisma, {
      findingId,
      projectId,
      attempt: execution.attempt,
    }))
  ) {
    console.log(
      `[RCA] finding ${findingId}: attempt ${execution.attempt} is superseded; not marking running`,
    );
  }

  // Project alert aggregation window, for the per-finding digest of legacy
  // jobs. Hoisted because `scheduleDigestFlush` closes over it but `project` is
  // fetched later in the try below.
  let alertWindow: string | null = null;

  // Legacy per-finding jobs (in flight from before signals) still key the
  // per-finding digest, on both the success and failure paths: findings must
  // never fail silently. A signal RCA schedules nothing: the signal digest goes
  // out on the project's window whatever the RCA's state, and an RCA finishing
  // later does not notify again.
  const scheduleDigestFlush = () =>
    signalContext
      ? Promise.resolve()
      : scheduleFindingDigest(projectId, findingTimestamp, alertWindow);

  // Remembered across the catch below: once the run itself has settled, a
  // later persistence failure must not rewrite an exported trace as `failed`
  // — the trace exists, and the RCA route and the next attempt read this row
  // to find it.
  let settledTraceStatus: TraceStatus | undefined;
  try {
    // Pull project-scoped rca_model and alert recipients in one read.
    // Inside the try so a Prisma failure routes through the catch's
    // failure-state + fallback-alert handling.
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: {
        rcaModel: true,
        rcaProvider: true,
        rcaSource: true,
        alertConfig: { select: { alertWindow: true } },
      },
    });
    alertWindow = project?.alertConfig?.alertWindow ?? null;

    // Workspace-level GitHub installations now drive the GitHub tool.
    // Any installation in this workspace is enough to flip the tool on.
    const ghCount = await prisma.gitHubInstallation.count({
      where: { workspaceId },
    });
    const hasGitHub = ghCount > 0;

    const {
      result: rcaResult,
      sessionId,
      traceStatus,
    } = await runRcaSession({
      findingId,
      projectId,
      workspaceId,
      traceId,
      findings,
      hasGitHub,
      rcaModel: project?.rcaModel,
      rcaProvider: project?.rcaProvider,
      rcaSource: project?.rcaSource,
      executionId: execution.executionId,
      attempt: execution.attempt,
      executionTraceId: execution.traceId,
      sectioned: signalContext !== null,
    });

    settledTraceStatus = traceStatus;
    // The execution row first (this attempt's own history — nothing else writes
    // it), then the finding, which only the latest attempt may write.
    await prisma.detectorRcaExecution.update({
      where: { id: execution.executionId },
      data: { traceStatus, sessionId, finishedAt: new Date() },
    });
    const applied = await finishFindingIfLatest(prisma, {
      findingId,
      attempt: execution.attempt,
      status: "done",
      result: rcaResult,
      ...(signalContext
        ? {
            coveredOpenings: signalContext.covered,
            openingResults: rootCausesByOpening(rcaResult, signalContext),
            sessionId,
          }
        : {}),
    });
    if (!applied) {
      // Execution rows don't store `result` — only the shared finding row
      // does, and a newer attempt already owns it. This attempt's answer is
      // discarded; its session transcript (AISession/AIMessage, linked via
      // this execution's sessionId) is what remains of it.
      console.log(
        `[RCA] finding ${findingId}: attempt ${execution.attempt} finished but a newer attempt owns the finding; its result is discarded, its session transcript remains`,
      );
    }
  } catch (e) {
    // The raw error can carry provider/database internals (connection
    // strings, stack frames) — log it in full server-side, but persist only
    // a sanitised first line: `result` is returned to project users by the
    // RCA route.
    console.error(`[RCA] finding ${findingId}: run failed:`, e);
    const message = publicErrorMessage(e);
    await prisma.detectorRcaExecution
      .update({
        where: { id: execution.executionId },
        // A run that settled keeps the trace status it settled with; only a
        // run that failed before settling is recorded as `failed`.
        data: { traceStatus: settledTraceStatus ?? "failed", finishedAt: new Date() },
      })
      .catch(() => {}); // best-effort

    // A signal RCA that BullMQ will retry stays pending, and its digest waits
    // for the retry: the digest takes a failed RCA as final and would announce
    // the signal without the retry's result.
    if (signalContext && job.attemptsMade + 1 < (job.opts.attempts ?? 1)) {
      await prisma.detectorRca
        .updateMany({
          where: { findingId, executions: { none: { attempt: { gt: execution.attempt } } } },
          data: { status: "pending" },
        })
        .catch(() => {}); // best-effort
      throw e;
    }

    await finishFindingIfLatest(prisma, {
      findingId,
      attempt: execution.attempt,
      status: "failed",
      result: `RCA failed: ${message}`,
      ...(signalContext ? { coveredOpenings: signalContext.covered } : {}),
    })
      .then((applied) => {
        if (!applied) {
          console.log(
            `[RCA] finding ${findingId}: attempt ${execution.attempt} failed but a newer attempt owns the finding; not marking it failed`,
          );
        }
      })
      .catch(() => {}); // best-effort

    // A later opening is still pending even if this attempt exhausted its
    // retry budget. Keep the job alive to analyse that opening separately.
    if (signalContext && (await hasUncoveredOpenings(prisma, findingId, signalContext.covered))) {
      await job.moveToDelayed(Date.now() + RCA_DELAY_MS, token);
      throw new DelayedError();
    }
    await scheduleDigestFlush();

    throw e; // re-throw so BullMQ marks job as failed
  }

  // RCA state is persisted above; schedule the digest outside the try so a
  // transient enqueue failure retries the job without the catch reverting a
  // completed RCA to "failed".
  await scheduleDigestFlush();

  // Another hit of this trace opened a signal while the agent ran: its add was
  // absorbed by this job, so run again (a new attempt) to cover it.
  if (signalContext && (await hasUncoveredOpenings(prisma, findingId, signalContext.covered))) {
    console.log(`[RCA] finding ${findingId}: signals opened during the run; running again`);
    await job.moveToDelayed(Date.now() + RCA_DELAY_MS, token);
    throw new DelayedError();
  }
}

export function startDetectorRcaWorker(): Worker<RcaJob> {
  const connection = createRedisConnection();
  const worker = new Worker<RcaJob>(DETECTOR_RCA_QUEUE, processRcaJob, {
    connection,
    concurrency: 3,
  });

  worker.on("failed", (job, err) => {
    // DelayedError is a signal RCA re-running to cover a later hit, not a failure.
    if (err instanceof DelayedError) return;
    console.error(`[RCA] Job ${job?.id} failed:`, err.message);
  });

  return worker;
}
