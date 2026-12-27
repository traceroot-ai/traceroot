import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Queue, QueueEvents, Worker } from "bullmq";
import { prisma } from "@traceroot/core";
import {
  captureDetectorReplayConfiguration,
  hashReplayConfiguration,
  parseReplayEvidence,
  replayAttemptId,
} from "@traceroot/core/detector-replay";

const { complete, productionUsage } = vi.hoisted(() => ({
  complete: vi.fn(),
  productionUsage: vi.fn(),
}));
vi.mock("@earendil-works/pi-ai/compat", async (original) => ({
  ...(await original<typeof import("@earendil-works/pi-ai/compat")>()),
  complete,
}));
// Only the existing backend transport is substituted; its values come from a real ClickHouse fixture below.
vi.mock("../../ee/billing/clickhouse.js", async (original) => ({
  ...(await original<typeof import("../../ee/billing/clickhouse.js")>()),
  getWorkspaceUsageDetails: productionUsage,
}));

import { DETECTOR_REPLAY_QUEUE, processDetectorReplay } from "../detector-replay-processor.js";
import { getMeteredUsage } from "../../ee/billing/meteredUsage.js";
import { hostedOverageUnits } from "../../ee/billing/usageMetering.js";

const enabled =
  !!process.env.TEST_DATABASE_URL &&
  !!process.env.TEST_REDIS_URL &&
  !!process.env.TEST_CLICKHOUSE_URL;
const suffix = Math.random().toString(36).slice(2);
const workspaceId = `replay_queue_ws_${suffix}`;
const projectId = `replay_queue_project_${suffix}`;
const dbName = `scorers_it_${suffix}`;
let queue: Queue;
let events: QueueEvents;
let worker: Worker;
let runId: string;

async function clickhouse(query: string) {
  const base = new URL(process.env.TEST_CLICKHOUSE_URL!);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(base.hostname))
    throw new Error("ClickHouse fixture must be isolated on loopback");
  const response = await fetch(base, {
    method: "POST",
    body: query,
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Fixture ClickHouse returned ${response.status}`);
  return response.text();
}

describe.skipIf(!enabled)("Postgres/Redis/native-judge replay integration", () => {
  beforeAll(async () => {
    if (process.env.DATABASE_URL !== process.env.TEST_DATABASE_URL)
      throw new Error("Use isolated matching database URLs");
    process.env.OPENAI_API_KEY = "fake-provider-test-only";
    await prisma.workspace.create({ data: { id: workspaceId, name: "Queue fixture" } });
    await prisma.project.create({ data: { id: projectId, workspaceId, name: "Queue fixture" } });
    const dataset = await prisma.dataset.create({ data: { projectId, name: "Queue fixture" } });
    const version = await prisma.datasetVersion.create({
      data: {
        id: `queue_version_${suffix}`,
        datasetId: dataset.id,
        projectId,
        versionNumber: 1,
        label: "reviewed",
      },
    });
    const evidence = {
      trace_id: "queue-trace",
      completeness: "complete",
      spans_jsonl: JSON.stringify({
        span_id: "root",
        trace_id: "queue-trace",
        name: "agent",
        output: "done",
      }),
    };
    await prisma.testCase.create({
      data: {
        datasetId: dataset.id,
        datasetVersionId: version.id,
        projectId,
        testCaseId: "client-case",
        input: JSON.stringify(evidence),
        expected: "MUST_NOT_SHOW_IN_PROVIDER",
      },
    });
    const config = captureDetectorReplayConfiguration({
      id: "detector",
      name: "Tool error",
      prompt: "Find tool errors",
      outputSchema: [],
    });
    const run = await prisma.detectorReplayRun.create({
      data: {
        projectId,
        workspaceId,
        detectorId: "detector",
        detectorName: "Tool error",
        datasetVersionId: version.id,
        idempotencyKey: "queue",
        requestHash: "queue",
        configurationHash: hashReplayConfiguration(config),
        configuration: config,
        createdBy: "member",
      },
    });
    runId = run.id;
    const parsed = parseReplayEvidence(evidence);
    if (!parsed.ok) throw new Error(parsed.error);
    const c = await prisma.detectorReplayCase.create({
      data: {
        projectId,
        runId,
        testCaseId: "client-case",
        sourceTraceId: "queue-trace",
        inputHash: parsed.inputHash,
      },
    });
    await prisma.detectorReplayUsage.create({
      data: {
        id: replayAttemptId(projectId, runId, c.id),
        workspaceId,
        projectId,
        caseId: c.id,
        accountedAt: new Date(),
      },
    });
    complete.mockResolvedValue({
      content: [
        {
          type: "toolCall",
          name: "submit_result",
          arguments: { identified: false, summary: "Clean", data: {} },
        },
      ],
      usage: {
        input: 12,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 14,
        cost: { input: 0.01, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
      },
      stopReason: "toolUse",
    });
    const redis = new URL(process.env.TEST_REDIS_URL!);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(redis.hostname))
      throw new Error("Redis fixture must be isolated on loopback");
    const options = {
      connection: {
        host: redis.hostname,
        port: Number(redis.port || 6379),
        maxRetriesPerRequest: null,
      },
      prefix: `scorers-it-${suffix}`,
    };
    queue = new Queue(DETECTOR_REPLAY_QUEUE, options);
    events = new QueueEvents(DETECTOR_REPLAY_QUEUE, options);
    await events.waitUntilReady();
    worker = new Worker(
      DETECTOR_REPLAY_QUEUE,
      async (job) => processDetectorReplay(job.data.replayId),
      { ...options, concurrency: 2 },
    );
    await worker.waitUntilReady();
    await clickhouse(`CREATE DATABASE ${dbName}`);
    await clickhouse(
      `CREATE TABLE ${dbName}.production_scans (id UInt64, cost Float64) ENGINE=MergeTree ORDER BY id`,
    );
    await clickhouse(`INSERT INTO ${dbName}.production_scans SELECT number,0.01 FROM numbers(100)`);
  }, 30_000);
  afterAll(async () => {
    if (worker) await worker.close();
    if (events) await events.close();
    if (queue) {
      await queue.obliterate({ force: true });
      await queue.close();
    }
    await clickhouse(`DROP DATABASE IF EXISTS ${dbName}`);
    await prisma.workspace.deleteMany({ where: { id: workspaceId } });
    await prisma.$disconnect();
    delete process.env.OPENAI_API_KEY;
  });
  it("deduplicates queue delivery, uses the actual native judge and pairs both stores in the meter", async () => {
    const [job] = await Promise.all([
      queue.add("replay", { replayId: runId }, { jobId: runId, attempts: 1 }),
      queue.add("replay", { replayId: runId }, { jobId: runId, attempts: 1 }),
    ]);
    await job.waitUntilFinished(events, 15_000);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(complete.mock.calls[0])).not.toContain("MUST_NOT_SHOW_IN_PROVIDER");
    expect(await prisma.detectorReplayCase.findFirst({ where: { runId } })).toMatchObject({
      status: "completed",
      decision: { identified: false },
    });
    const production = JSON.parse(
      await clickhouse(
        `SELECT count() AS count,sum(cost) AS cost FROM ${dbName}.production_scans FORMAT JSON`,
      ),
    ).data[0];
    productionUsage.mockResolvedValue({
      traces: 0,
      spans: 0,
      detectorRuns: Number(production.count),
      bySource: {
        user: { traces: 0, spans: 0 },
        detector: { traces: 0, spans: 0 },
        agent: { traces: 0, spans: 0 },
      },
    });
    const start = new Date(0);
    const end = new Date(Date.now() + 60_000);
    const { usage } = await getMeteredUsage({
      workspaceId,
      projectIds: [projectId],
      start,
      end,
      rcaStart: start,
      rcaEnd: end,
    });
    expect(usage.detectorRuns).toBe(101);
    expect(usage.replayScansRun).toBe(1);
    expect(usage.replaySystemTokenCost).toBe(0.01);
    expect(
      hostedOverageUnits(
        usage.detectorRuns,
        Number(production.cost) + (usage.replaySystemTokenCost ?? 0),
        100,
      ),
    ).toBe(1);
  }, 30_000);
});
