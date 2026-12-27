import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@traceroot/core";
import {
  captureDetectorReplayConfiguration,
  hashReplayConfiguration,
  parseReplayEvidence,
  replayAttemptId,
} from "@traceroot/core/detector-replay";
import { processDetectorReplay, recoverInterruptedReplays } from "../detector-replay-processor.js";
import { meterDetectorReplays } from "../../ee/billing/detectorReplayMeter.js";
import type { runDetectionForTrace, EvalResult } from "../../detection/sandbox-eval.js";

const url = process.env.TEST_DATABASE_URL;
const suffix = Math.random().toString(36).slice(2);
const ws = `replay_worker_ws_${suffix}`;
const project = `replay_worker_project_${suffix}`;
let versionId: string;
let datasetId: string;
const config = captureDetectorReplayConfiguration({
  id: "criterion",
  name: "Tool error",
  prompt: "Find failed tools",
  outputSchema: [],
});
const kinds = [
  "clean",
  "hit",
  "billed-error",
  "partial-timeout",
  "timeout",
  "pre-call",
  "partial",
  "missing",
  "large",
];
function input(kind: string) {
  return {
    trace_id: `trace-${kind}`,
    completeness: kind === "partial" ? "partial" : "complete",
    spans_jsonl: JSON.stringify({
      trace_id: `trace-${kind}`,
      span_id: "root",
      name: "agent",
      output: kind === "large" ? "x".repeat(250_000) : "recorded outcome",
    }),
  };
}
const result = (identified: boolean): EvalResult => ({
  identified,
  summary: identified ? "Problem found" : "Clean",
  data: {},
  inferenceCost: 0.02,
  inferenceCalls: [{ input: 12, output: 2, cost: 0.02, cacheRead: 0, cacheWrite: 0 }],
  inferenceInputTokens: 12,
  inferenceOutputTokens: 2,
  inferenceSource: "system",
  inferenceModel: config.execution.model,
  inferenceProvider: "openai",
});
async function seedRun(key: string, selected = kinds) {
  const run = await prisma.detectorReplayRun.create({
    data: {
      projectId: project,
      workspaceId: ws,
      detectorId: "criterion",
      detectorName: "Tool error",
      datasetVersionId: versionId,
      idempotencyKey: key,
      requestHash: key,
      configurationHash: hashReplayConfiguration(config),
      configuration: config,
      createdBy: "test-member",
    },
  });
  for (const kind of selected) {
    const parsed = parseReplayEvidence(kind === "missing" ? {} : input(kind));
    const c = await prisma.detectorReplayCase.create({
      data: {
        projectId: project,
        runId: run.id,
        testCaseId: kind,
        sourceTraceId: parsed.ok ? parsed.evidence.trace_id : null,
        inputHash: parsed.ok ? parsed.inputHash : null,
      },
    });
    await prisma.detectorReplayUsage.create({
      data: {
        id: replayAttemptId(project, run.id, c.id),
        workspaceId: ws,
        projectId: project,
        caseId: c.id,
        accountedAt: new Date(),
      },
    });
  }
  return run;
}

describe.skipIf(!url)("durable managed detector judgments", () => {
  beforeAll(async () => {
    if (process.env.DATABASE_URL !== url)
      throw new Error("Use matching isolated DATABASE_URL and TEST_DATABASE_URL");
    await prisma.workspace.create({ data: { id: ws, name: "Replay worker" } });
    await prisma.project.create({ data: { id: project, workspaceId: ws, name: "Replay worker" } });
    const ds = await prisma.dataset.create({
      data: { projectId: project, name: "Frozen reviewed traces" },
    });
    datasetId = ds.id;
    const version = await prisma.datasetVersion.create({
      data: {
        id: `worker_version_${suffix}`,
        projectId: project,
        datasetId,
        versionNumber: 1,
        label: "reviewed",
      },
    });
    versionId = version.id;
    await prisma.testCase.createMany({
      data: kinds.map((kind) => ({
        projectId: project,
        datasetId,
        datasetVersionId: versionId,
        testCaseId: kind,
        input: JSON.stringify(kind === "missing" ? {} : input(kind)),
        expected: "INDEPENDENT_HIDDEN_LABEL",
      })),
    });
  });
  afterAll(async () => {
    await prisma.workspace.delete({ where: { id: ws } });
    await prisma.$disconnect();
  });

  it("retains clean/hit decisions, billed errors and unknown timeouts without judging missing evidence", async () => {
    const run = await seedRun("outcomes");
    const judge = vi.fn<typeof runDetectionForTrace>(async (params) => {
      expect(JSON.stringify(params)).not.toContain("INDEPENDENT_HIDDEN_LABEL");
      if (params.traceId === "trace-pre-call")
        return {
          ...result(false),
          error: "No key",
          inferenceCost: 0,
          inferenceCalls: [],
          inferenceInputTokens: 0,
          inferenceOutputTokens: 0,
          inferenceModel: null,
        };
      params.onInferenceStart?.();
      if (params.traceId === "trace-partial-timeout") {
        params.onInferenceStart?.();
        return { ...result(false), error: "Second provider attempt timed out" };
      }
      if (params.traceId === "trace-timeout")
        return {
          ...result(false),
          error: "timeout",
          inferenceCost: 0,
          inferenceCalls: [],
          inferenceInputTokens: 0,
          inferenceOutputTokens: 0,
        };
      if (params.traceId === "trace-billed-error")
        return { ...result(false), error: "parse failure" };
      return result(params.traceId === "trace-hit");
    });
    const deps = { db: prisma, judge, now: () => new Date() };
    await Promise.all([processDetectorReplay(run.id, deps), processDetectorReplay(run.id, deps)]);
    expect(judge).toHaveBeenCalledTimes(6);
    const rows = await prisma.detectorReplayCase.findMany({ where: { runId: run.id } });
    const byKind = new Map(rows.map((r) => [r.testCaseId, r]));
    expect(byKind.get("clean")).toMatchObject({
      status: "completed",
      decision: { identified: false },
    });
    expect(byKind.get("hit")).toMatchObject({
      status: "completed",
      decision: { identified: true },
    });
    expect(byKind.get("billed-error")).toMatchObject({ status: "errored", decision: null });
    for (const k of ["partial", "missing", "large"])
      expect(byKind.get(k)?.status).toBe("unavailable");
    const usages = await prisma.detectorReplayUsage.findMany({ where: { workspaceId: ws } });
    expect(usages.filter((u) => u.state === "known")).toHaveLength(3);
    expect(usages.filter((u) => u.state === "unknown")).toHaveLength(2);
    expect(usages.filter((u) => u.state === "released")).toHaveLength(4);
    const unknown = usages.filter((u) => u.state === "unknown");
    expect(unknown.some((u) => u.cost === null)).toBe(true);
    expect(unknown.some((u) => u.cost !== null && Number(u.cost) === 0.02)).toBe(true);
    await processDetectorReplay(run.id, deps);
    expect(judge).toHaveBeenCalledTimes(6);
    // The worker imports no production sink and creates no RCA/Signal/AI-message records.
    expect(await prisma.detectorRca.count({ where: { projectId: project } })).toBe(0);
    expect(await prisma.aIMessage.count({ where: { workspaceId: ws } })).toBe(0);
  });

  it("recovers a stopped worker without a second provider call and releases only unstarted work", async () => {
    const run = await seedRun("stopped", ["clean", "hit"]);
    const row = await prisma.detectorReplayCase.findFirstOrThrow({
      where: { runId: run.id, testCaseId: "clean" },
    });
    const old = new Date(Date.now() - 600_000);
    await prisma.detectorReplayRun.update({ where: { id: run.id }, data: { status: "running" } });
    await prisma.detectorReplayCase.update({
      where: { id: row.id },
      data: { status: "running", claimedAt: old },
    });
    await prisma.detectorReplayUsage.update({
      where: { caseId: row.id },
      data: { state: "unknown", accountedAt: old },
    });
    await recoverInterruptedReplays(prisma);
    expect(await prisma.detectorReplayRun.findUnique({ where: { id: run.id } })).toMatchObject({
      status: "failed",
    });
    expect(
      await prisma.detectorReplayUsage.findUnique({ where: { caseId: row.id } }),
    ).toMatchObject({ state: "unknown", cost: null });
    const other = await prisma.detectorReplayCase.findFirstOrThrow({
      where: { runId: run.id, testCaseId: "hit" },
    });
    expect(
      await prisma.detectorReplayUsage.findUnique({ where: { caseId: other.id } }),
    ).toMatchObject({ state: "released", usedInference: false });
  });

  it("uses paired count/cost windows and preserves consumed usage after evidence/project deletion", async () => {
    const start = new Date(0);
    const end = new Date(Date.now() + 60_000);
    const before = await meterDetectorReplays(ws, start, end);
    expect(before).toMatchObject({
      known: 3,
      reserved: 3,
      cost: 0.06,
      inputTokens: 36,
      outputTokens: 6,
    });
    const future = await meterDetectorReplays(ws, end, new Date(end.getTime() + 60_000));
    expect(future).toMatchObject({ known: 0, reserved: 0, cost: 0 });
    await prisma.project.delete({ where: { id: project } });
    expect(await meterDetectorReplays(ws, start, end)).toEqual(before);
  });
});
