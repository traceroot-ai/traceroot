import { NextResponse } from "next/server";
import { prisma, Prisma, CompleteRunRequestSchema } from "@traceroot/core";
import { requireEvalApiKeyProject } from "@/lib/eval/auth";
import { mergeScorerManifests, scorerManifestsEqual } from "@/lib/eval/metrics";
import { syncFinishedRunCounts } from "@/lib/eval/run-counts";

type RouteParams = { params: Promise<{ runId: string }> };

// POST /api/public/evaluation-runs/[runId]/complete — SDK marks a run
// completed/completed_with_errors/failed/incomplete.
//
// Metric-first: a run has no single headline score and no run-level pass/fail, so
// completion neither resolves a headline-metric name nor reconciles per-case pass/fail. Each
// case's terminal status is what the SDK reported through the results endpoint; completion
// only fixes the run's status + counts, and folds in the scorer manifest the SDK resolved
// while running (see `mergeScorerManifests`). A finished run's scored / task-error /
// scorer-error counts come from its stored results, not from the counts sent here (see
// `syncFinishedRunCounts`).
//
// Completion is one-way and idempotent: a completion of a run that has already finished is a
// replay, which keeps the status, case count and timestamp the first completion stored, and a
// finished run cannot be moved back to running.
export async function POST(request: Request, { params }: RouteParams) {
  const auth = await requireEvalApiKeyProject(request);
  if (auth.error) return auth.error;
  const { projectId } = auth;
  const { runId } = await params;

  const run = await prisma.evaluationRun.findFirst({
    where: { id: runId, projectId },
    select: { id: true, status: true, scorers: true },
  });
  if (!run) return NextResponse.json({ error: "Evaluation run not found" }, { status: 404 });

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const parsed = CompleteRunRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 });
  }
  const c = parsed.data;

  // Fold in any scorer manifest the SDK resolved during the run (which metrics each
  // definition actually emitted is only known once the run has run) so the stored
  // manifest carries each emitted metric's policy for read-back. Additive + idempotent —
  // a replay carrying the same manifest merges to an equal value and writes nothing.
  const mergedScorers = mergeScorerManifests(run.scorers, c.scorers ?? null);
  // Canonical (key-order-independent) compare: the stored manifest reads back with jsonb's own
  // key ordering, so a raw JSON.stringify would report "changed" on every idempotent replay.
  const scorersChanged =
    c.scorers != null && !scorerManifestsEqual(mergedScorers, run.scorers ?? null);

  const terminal = c.status !== "running";
  // A finished run stays finished. Accepting "running" here would leave status
  // and completedAt describing different things for the same row, so readers
  // filtering on status disagree with readers filtering on completedAt IS NULL.
  const refuseReopen = (status: string) =>
    NextResponse.json(
      { error: `Run is already ${status} and cannot be reopened` },
      { status: 409 },
    );
  if (!terminal && run.status !== "running") return refuseReopen(run.status);

  // Every write below is made only while the run is running. The counts sent here are kept
  // until the run's stored results are counted: while it is still running, and on the call
  // that finishes it, so a count that fails below leaves these rather than zeros.
  const data = {
    status: c.status,
    ...(scorersChanged ? { scorers: mergedScorers as unknown as Prisma.InputJsonValue } : {}),
    ...(c.case_count != null ? { caseCount: c.case_count } : {}),
    ...(c.scored_count != null ? { scoredCount: c.scored_count } : {}),
    ...(c.task_error_count != null ? { taskErrorCount: c.task_error_count } : {}),
    ...(c.scorer_error_count != null ? { scorerErrorCount: c.scorer_error_count } : {}),
  };

  if (!terminal) {
    // A completion that finished the run since the read above keeps its status and counts.
    const { count } = await prisma.evaluationRun.updateMany({
      where: { id: runId, status: "running" },
      data,
    });
    if (count === 0) return refuseReopen("finished");
    return NextResponse.json({ evaluation_run_id: runId, status: c.status });
  }

  // A completion of a run that has finished, before the read above or since, is a replay of
  // the one that finished it: it writes nothing, so that completion's status, case count,
  // timestamp and counts stay, and it still counts again below. A retried or re-uploaded run
  // can't rewrite how the run ended, or move its finish time and with it its duration.
  const { count } = await prisma.evaluationRun.updateMany({
    where: { id: runId, status: "running" },
    data: { ...data, completedAt: new Date() },
  });
  const stored =
    count > 0
      ? { status: c.status }
      : await prisma.evaluationRun.findFirst({ where: { id: runId }, select: { status: true } });
  if (!stored) return NextResponse.json({ error: "Evaluation run not found" }, { status: 404 });

  // After the status write has committed, not in one transaction with it: a result stored
  // from here on must find the run finished, so its own writer counts it.
  try {
    await syncFinishedRunCounts(runId, projectId);
  } catch (err) {
    // The status is saved; a retried completion counts again.
    console.error(
      `Failed to update the counts of evaluation run ${runId} (project ${projectId})`,
      err,
    );
    return NextResponse.json({ error: "Failed to update the run's counts" }, { status: 500 });
  }

  return NextResponse.json({ evaluation_run_id: runId, status: stored.status });
}
