import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Job } from "bullmq";
import type { DetectorRunJob } from "../../queues/detector-run-queue.js";

const EVALUATOR_DELAY = 60_000;

const {
  mockRunDetection,
  mockWriteRun,
  mockWriteFinding,
  mockQueueAdd,
  mockPrisma,
  mockCalculateCost,
  mockWithSelfTrace,
  mockEnqueueSignalHits,
  mockDownloadSpans,
} = vi.hoisted(() => ({
  mockDownloadSpans: vi.fn(),
  mockEnqueueSignalHits: vi.fn(),
  mockRunDetection: vi.fn(),
  mockWriteRun: vi.fn(),
  mockWriteFinding: vi.fn(),
  mockQueueAdd: vi.fn(),
  mockCalculateCost: vi.fn(),
  mockWithSelfTrace: vi.fn(),
  mockPrisma: {
    detector: { findMany: vi.fn() },
    project: { findUnique: vi.fn() },
    aIMessage: { createMany: vi.fn() },
    detectorRca: { upsert: vi.fn() },
  },
}));

vi.mock("bullmq", () => {
  class MockQueue {
    add = mockQueueAdd;
  }
  class DelayedError extends Error {}
  class UnrecoverableError extends Error {}
  return { Worker: vi.fn(), Queue: MockQueue, DelayedError, UnrecoverableError };
});

vi.mock("@traceroot/core", () => ({
  prisma: mockPrisma,
  PlanType: { FREE: "free", PRO: "pro" },
  calculateCost: mockCalculateCost,
  priceReportedCall: async (
    modelId: string,
    call: {
      input: number;
      output: number;
      cacheRead?: number;
      cacheWrite?: number;
      cacheWrite1h?: number;
      cost: number;
    },
  ) => {
    if (call.cost > 0) return call.cost;
    return mockCalculateCost(
      modelId,
      call.input,
      call.output,
      call.cacheRead ?? 0,
      call.cacheWrite ?? 0,
      call.cacheWrite1h ?? 0,
    );
  },
}));

vi.mock("../../queues/detector-run-queue.js", () => ({
  DETECTOR_RUN_QUEUE: "detector-run",
  DETECTOR_RCA_QUEUE: "detector-rca",
  EVALUATOR_DELAY: 60_000,
  createRedisConnection: () => ({}),
}));

vi.mock("../../detection/sandbox-eval.js", () => ({
  runDetectionForTrace: mockRunDetection,
  SAFETY_TRUNCATE_CHARS: 150_000,
}));
vi.mock("../../detection/clickhouse-writer.js", () => ({
  writeDetectorRun: mockWriteRun,
  writeDetectorFinding: mockWriteFinding,
}));
vi.mock("../../detection/spans-download.js", () => ({ downloadSpansJsonl: mockDownloadSpans }));
vi.mock("../../detection/self-trace-emitter.js", () => ({
  withSelfTrace: mockWithSelfTrace,
}));
vi.mock("../../ee/signals/queue.js", () => ({ enqueueSignalHits: mockEnqueueSignalHits }));
const { mockScheduleFindingDigest } = vi.hoisted(() => ({ mockScheduleFindingDigest: vi.fn() }));
vi.mock("../../notifications/digest-schedule.js", () => ({
  scheduleFindingDigest: mockScheduleFindingDigest,
}));

const { mockTranscriptEnabled, mockBuildTranscript } = vi.hoisted(() => ({
  mockTranscriptEnabled: vi.fn(() => false),
  mockBuildTranscript: vi.fn(),
}));
vi.mock("../../detection/transcript-config.js", () => ({
  isDetectorTranscriptEnabled: mockTranscriptEnabled,
}));
vi.mock("../../detection/trace-transcript.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../detection/trace-transcript.js")>()),
  buildTraceTranscript: mockBuildTranscript,
}));

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import { DelayedError, UnrecoverableError } from "bullmq";
import { handleDetectorRunJob, processTrace } from "../detector-run-processor.js";

const BASE_JOB: DetectorRunJob = { traceId: "t1", detectorIds: ["d1"], projectId: "p1" };

/** Make the time-since-last-span fetch report `ms` of quiet; the spans download returns `spans`. */
function mockFetches(ms: number, spans = "") {
  mockFetch.mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({ time_since_last_span_ms: ms }),
  });
  mockDownloadSpans.mockResolvedValue(spans);
}

function makeJob(over: Partial<Job<DetectorRunJob>> = {}): Job<DetectorRunJob> {
  const job = {
    data: { ...BASE_JOB },
    moveToDelayed: vi.fn(),
    updateData: vi.fn(async (data: DetectorRunJob) => {
      job.data = data;
    }),
    ...over,
  };
  return job as unknown as Job<DetectorRunJob>;
}

type RecordedIo = { input?: string; output?: string; error?: string };
let lastRecordedIo: RecordedIo | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.detector.findMany.mockResolvedValue([]);
  mockPrisma.project.findUnique.mockResolvedValue({
    name: "P",
    workspaceId: "w1",
    workspace: { billingPlan: "pro", detectorBlocked: false },
  });
  // The production code chains `.catch` on these side-effects, so the mocks
  // must return resolved promises rather than the default `undefined`.
  mockWriteRun.mockResolvedValue(undefined);
  mockWriteFinding.mockResolvedValue(undefined);
  mockQueueAdd.mockResolvedValue(undefined);
  mockCalculateCost.mockResolvedValue(0);
  mockPrisma.aIMessage.createMany.mockResolvedValue(undefined);
  mockPrisma.detectorRca.upsert.mockResolvedValue(undefined);
  mockEnqueueSignalHits.mockResolvedValue(0);
  mockScheduleFindingDigest.mockResolvedValue(undefined);
  // Default: tracing works — run fn once, report selfTraced, surface throws
  // as ok:false (mirrors the real withSelfTrace contract).
  lastRecordedIo = undefined;
  // Faithful stand-in: the real withSelfTrace invokes options.recordIo with fn's
  // result to fill the root span's boundary I/O. Dropping the third argument here
  // meant the processor's recordIo body was never executed by any test.
  mockWithSelfTrace.mockImplementation(
    async (
      _meta: unknown,
      fn: () => Promise<unknown>,
      options?: { recordIo?: (v: unknown) => RecordedIo },
    ) => {
      try {
        const value = await fn();
        lastRecordedIo = options?.recordIo?.(value);
        return { ok: true, value, selfTraced: true };
      } catch (error) {
        return { ok: false, error, selfTraced: true };
      }
    },
  );
});

describe("handleDetectorRunJob — quiescence gate", () => {
  it("evaluates when the trace has been quiet >= EVALUATOR_DELAY", async () => {
    mockFetches(60_000); // quiet 60s == EVALUATOR_DELAY
    const job = makeJob();
    await handleDetectorRunJob(job);
    expect(job.moveToDelayed).not.toHaveBeenCalled();
    // processTrace ran → it downloaded the spans
    expect(mockDownloadSpans).toHaveBeenCalledWith("p1", "t1");
  });

  it("re-delays to exactly EVALUATOR_DELAY after the last span when not quiet", async () => {
    mockFetches(21_000); // quiet 21s → re-check in 39s
    const job = makeJob();
    const before = Date.now();
    await expect(handleDetectorRunJob(job, "tok")).rejects.toBeInstanceOf(DelayedError);
    expect(job.moveToDelayed).toHaveBeenCalledTimes(1);
    const at = (job.moveToDelayed as ReturnType<typeof vi.fn>).mock.calls[0][0] as number;
    const remaining = EVALUATOR_DELAY - 21_000;
    expect(at).toBeGreaterThanOrEqual(before + remaining);
    expect(at).toBeLessThan(before + remaining + 2_000);
    // did NOT evaluate
    expect(mockDownloadSpans).not.toHaveBeenCalled();
  });

  it("returns without fetching when the job has no detector ids", async () => {
    const job = makeJob({ data: { ...BASE_JOB, detectorIds: [] } });
    await handleDetectorRunJob(job);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(job.moveToDelayed).not.toHaveBeenCalled();
  });

  it("throws (for BullMQ retry) when time-since-last-span fetch fails", async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 500 });
    await expect(handleDetectorRunJob(makeJob())).rejects.toThrow();
  });
});

describe("handleDetectorRunJob — span-download failures", () => {
  function failDownload(status: number) {
    mockFetches(60_000);
    const message = `Failed to download spans for trace t1: HTTP ${status}`;
    mockDownloadSpans.mockRejectedValue(
      status >= 400 && status < 500 && status !== 408 && status !== 429
        ? new UnrecoverableError(message)
        : new Error(message),
    );
  }

  it.each([408, 429, 500, 502, 503, 504])(
    "rejects HTTP %s downloads so BullMQ can retry before inference",
    async (status) => {
      failDownload(status);

      const attempt = handleDetectorRunJob(makeJob());

      await expect(attempt).rejects.toThrow(`HTTP ${status}`);
      await expect(attempt).rejects.not.toBeInstanceOf(UnrecoverableError);
      expect(mockWriteRun).toHaveBeenCalledWith(
        expect.objectContaining({ status: "failed", usedInference: false }),
      );
      expect(mockRunDetection).not.toHaveBeenCalled();
      expect(mockWithSelfTrace).not.toHaveBeenCalled();
      expect(mockWriteFinding).not.toHaveBeenCalled();
      expect(mockPrisma.aIMessage.createMany).not.toHaveBeenCalled();
    },
  );

  it.each([400, 401, 403, 404, 422])(
    "marks HTTP %s downloads unrecoverable while preserving failed-run visibility",
    async (status) => {
      failDownload(status);

      await expect(handleDetectorRunJob(makeJob())).rejects.toBeInstanceOf(UnrecoverableError);
      expect(mockWriteRun).toHaveBeenCalledWith(
        expect.objectContaining({ status: "failed", usedInference: false }),
      );
      expect(mockRunDetection).not.toHaveBeenCalled();
    },
  );

  it("propagates a transport failure from the download helper", async () => {
    const error = new TypeError("connection reset");
    mockFetches(60_000);
    mockDownloadSpans.mockRejectedValue(error);

    await expect(handleDetectorRunJob(makeJob())).rejects.toBe(error);
    expect(mockWriteRun).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", usedInference: false }),
    );
    expect(mockRunDetection).not.toHaveBeenCalled();
  });

  it("preserves the download error when failed-run persistence also fails", async () => {
    failDownload(503);
    mockWriteRun.mockRejectedValue(new Error("write unavailable"));
    const job = makeJob({ data: { ...BASE_JOB, detectorIds: ["d1", "d2"] } });

    await expect(handleDetectorRunJob(job)).rejects.toThrow("HTTP 503");

    expect(mockWriteRun).toHaveBeenCalledTimes(2);
    expect(mockRunDetection).not.toHaveBeenCalled();
  });

  it("evaluates once after recovery and updates the same failed run", async () => {
    failDownload(503);
    await expect(handleDetectorRunJob(makeJob())).rejects.toThrow("HTTP 503");
    const failedRunId = mockWriteRun.mock.calls[0][0].runId;

    mockFetches(60_000, '{"span":1}\n');
    mockPrisma.detector.findMany.mockResolvedValue([
      { id: "d1", name: "Failure", prompt: "p", outputSchema: [] },
    ]);
    mockRunDetection.mockResolvedValue({
      identified: false,
      summary: "clean",
      data: {},
      inferenceCost: 0,
      inferenceInputTokens: 10,
      inferenceOutputTokens: 5,
      inferenceSource: "system",
      inferenceModel: "m",
      inferenceProvider: "anthropic",
    });

    await handleDetectorRunJob(makeJob());

    expect(mockRunDetection).toHaveBeenCalledTimes(1);
    expect(mockWriteRun).toHaveBeenLastCalledWith(
      expect.objectContaining({
        runId: failedRunId,
        status: "completed",
        usedInference: true,
      }),
    );
    expect(mockPrisma.aIMessage.createMany).toHaveBeenCalledTimes(1);
  });
});

describe("handleDetectorRunJob — result persistence", () => {
  beforeEach(() => {
    mockFetches(60_000, '{"span":1}\n');
    mockPrisma.detector.findMany.mockResolvedValue([
      { id: "d1", name: "Failure", prompt: "p", outputSchema: [], enableSignals: true },
    ]);
    mockRunDetection.mockResolvedValue({
      identified: true,
      summary: "found it",
      data: { reason: "fixture" },
      inferenceCost: 0,
      inferenceInputTokens: 10,
      inferenceOutputTokens: 5,
      inferenceSource: "system",
      inferenceModel: "m",
      inferenceProvider: "anthropic",
    });
  });

  function retryJob(job: Job<DetectorRunJob>) {
    return makeJob({ data: JSON.parse(JSON.stringify(job.data)) });
  }

  it("acknowledges the result checkpoint before writing findings or runs", async () => {
    const job = makeJob();
    await handleDetectorRunJob(job);

    expect(job.updateData).toHaveBeenCalledTimes(1);
    const checkpointOrder = vi.mocked(job.updateData).mock.invocationCallOrder[0];
    expect(checkpointOrder).toBeLessThan(mockWriteFinding.mock.invocationCallOrder[0]);
    expect(checkpointOrder).toBeLessThan(mockWriteRun.mock.invocationCallOrder[0]);
    expect(job.data.result).toMatchObject({
      findingId: expect.any(String),
      timestampMs: expect.any(Number),
      detectors: [{ id: "d1", enableSignals: true }],
      triggered: [{ detectorId: "d1", usedInference: true, selfTraced: true }],
    });
    expect(JSON.parse(job.data.result!.payload)[0].data).toEqual({ reason: "fixture" });
  });

  it("recovers a failed run write from serialized job data without inference or usage replay", async () => {
    const failure = new Error("run insert unavailable");
    mockWriteRun.mockRejectedValueOnce(failure);
    const job = makeJob();
    await expect(handleDetectorRunJob(job)).rejects.toBe(failure);
    expect(mockEnqueueSignalHits).not.toHaveBeenCalled();
    const firstRun = mockWriteRun.mock.calls[0][0];

    mockFetch.mockRejectedValue(new Error("backend reads unavailable"));
    mockPrisma.detector.findMany.mockRejectedValue(new Error("configuration unavailable"));
    const retry = retryJob(job);
    await handleDetectorRunJob(retry);

    expect(mockRunDetection).toHaveBeenCalledTimes(1);
    expect(mockPrisma.aIMessage.createMany).toHaveBeenCalledTimes(1);
    expect(mockDownloadSpans).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockPrisma.detector.findMany).toHaveBeenCalledTimes(1);
    expect(retry.updateData).not.toHaveBeenCalled();
    expect(mockWriteRun).toHaveBeenLastCalledWith(firstRun);
    expect(mockWriteFinding.mock.calls[1][0]).toEqual(mockWriteFinding.mock.calls[0][0]);
    expect(mockEnqueueSignalHits).toHaveBeenCalledTimes(1);
  });

  it("retries finding persistence without evaluating again", async () => {
    const failure = new Error("finding insert unavailable");
    mockWriteFinding.mockRejectedValueOnce(failure);
    const job = makeJob();
    await expect(handleDetectorRunJob(job)).rejects.toBe(failure);
    expect(mockWriteRun).not.toHaveBeenCalled();

    await handleDetectorRunJob(retryJob(job));

    expect(mockRunDetection).toHaveBeenCalledTimes(1);
    expect(mockPrisma.aIMessage.createMany).toHaveBeenCalledTimes(1);
    expect(mockWriteRun).toHaveBeenCalledTimes(1);
    expect(mockWriteFinding.mock.calls[1][0]).toEqual(mockWriteFinding.mock.calls[0][0]);
  });

  it("does not write results when Redis refuses the checkpoint", async () => {
    const failure = new Error("checkpoint unavailable");
    const job = makeJob({ updateData: vi.fn().mockRejectedValue(failure) });

    await expect(handleDetectorRunJob(job)).rejects.toBe(failure);

    expect(job.data.result).toBeUndefined();
    expect(mockWriteFinding).not.toHaveBeenCalled();
    expect(mockWriteRun).not.toHaveBeenCalled();
    expect(mockEnqueueSignalHits).not.toHaveBeenCalled();
  });

  it("replays a partial write using the same IDs and timestamps for every detector", async () => {
    mockPrisma.detector.findMany.mockResolvedValue([
      { id: "d1", name: "First", prompt: "p", outputSchema: [], enableSignals: true },
      { id: "d2", name: "Second", prompt: "p", outputSchema: [], enableSignals: false },
    ]);
    mockWriteRun.mockRejectedValueOnce(new Error("first insert failed"));
    const job = makeJob({ data: { ...BASE_JOB, detectorIds: ["d1", "d2"] } });
    await expect(handleDetectorRunJob(job)).rejects.toThrow("first insert failed");
    expect(mockWriteRun).toHaveBeenCalledTimes(2);
    expect(mockEnqueueSignalHits).toHaveBeenCalledTimes(1);
    expect(mockEnqueueSignalHits).toHaveBeenLastCalledWith(
      expect.objectContaining({ triggered: [expect.objectContaining({ detectorId: "d2" })] }),
    );
    const writes = mockWriteRun.mock.calls.map(([params]) => params);

    await handleDetectorRunJob(retryJob(job));

    expect(mockRunDetection).toHaveBeenCalledTimes(2);
    expect(mockWriteRun.mock.calls.slice(2).map(([params]) => params)).toEqual(writes);
    expect(mockEnqueueSignalHits).toHaveBeenCalledTimes(2);
    expect(mockEnqueueSignalHits).toHaveBeenLastCalledWith(
      expect.objectContaining({
        triggered: [
          expect.objectContaining({ detectorId: "d1" }),
          expect.objectContaining({ detectorId: "d2" }),
        ],
        detectors: [
          { id: "d1", enableSignals: true },
          { id: "d2", enableSignals: false },
        ],
      }),
    );
  });

  it("keeps failing persistence attempts visible without further model calls", async () => {
    mockWriteRun.mockRejectedValue(new Error("storage remains unavailable"));
    const job = makeJob();
    await expect(handleDetectorRunJob(job)).rejects.toThrow("storage remains unavailable");
    for (let i = 0; i < 4; i++) {
      await expect(handleDetectorRunJob(retryJob(job))).rejects.toThrow(
        "storage remains unavailable",
      );
    }

    expect(mockRunDetection).toHaveBeenCalledTimes(1);
    expect(mockPrisma.aIMessage.createMany).toHaveBeenCalledTimes(1);
    expect(mockWriteRun).toHaveBeenCalledTimes(5);
    expect(mockEnqueueSignalHits).not.toHaveBeenCalled();
    expect(job.data.result).toBeDefined();
  });

  it.each(["d1", "d2"])(
    "enqueues the healthy detector across exhausted retries when %s keeps failing",
    async (failedId) => {
      mockPrisma.detector.findMany.mockResolvedValue(
        ["d1", "d2"].map((id) => ({
          id,
          name: id,
          prompt: "p",
          outputSchema: [],
          enableSignals: true,
        })),
      );
      const failure = new Error("one detector remains unavailable");
      mockWriteRun.mockImplementation(async ({ detectorId }) => {
        if (detectorId === failedId) throw failure;
      });
      const job = makeJob({ data: { ...BASE_JOB, detectorIds: ["d1", "d2"] } });
      const healthyId = failedId === "d1" ? "d2" : "d1";
      for (let attempt = 0; attempt < 5; attempt++) {
        await expect(handleDetectorRunJob(attempt === 0 ? job : retryJob(job))).rejects.toBe(
          failure,
        );
        expect(mockEnqueueSignalHits).toHaveBeenCalledTimes(attempt + 1);
        expect(mockEnqueueSignalHits).toHaveBeenLastCalledWith({
          projectId: BASE_JOB.projectId,
          detectors: [
            { id: "d1", enableSignals: true },
            { id: "d2", enableSignals: true },
          ],
          triggered: [expect.objectContaining({ detectorId: healthyId })],
        });
      }
      expect(mockRunDetection).toHaveBeenCalledTimes(2);
      expect(mockPrisma.aIMessage.createMany).toHaveBeenCalledTimes(1);
      expect(mockWriteRun).toHaveBeenCalledTimes(10);
      const originalWrites = mockWriteRun.mock.calls.slice(0, 2);
      for (let attempt = 1; attempt < 5; attempt++) {
        expect(mockWriteRun.mock.calls.slice(attempt * 2, attempt * 2 + 2)).toEqual(originalWrites);
      }
      expect(job.data.result).toBeDefined();
    },
  );

  it("still retries the failed write if enqueueing its healthy sibling also fails", async () => {
    mockPrisma.detector.findMany.mockResolvedValue(
      ["d1", "d2"].map((id) => ({
        id,
        name: id,
        prompt: "p",
        outputSchema: [],
        enableSignals: true,
      })),
    );
    const writeFailure = new Error("run insert unavailable");
    mockWriteRun.mockRejectedValueOnce(writeFailure);
    mockEnqueueSignalHits.mockRejectedValueOnce(new Error("signal enqueue unavailable"));
    const job = makeJob({ data: { ...BASE_JOB, detectorIds: ["d1", "d2"] } });

    await expect(handleDetectorRunJob(job)).rejects.toBe(writeFailure);
    expect(mockEnqueueSignalHits).toHaveBeenCalledWith(
      expect.objectContaining({ triggered: [expect.objectContaining({ detectorId: "d2" })] }),
    );
    await handleDetectorRunJob(retryJob(job));
    expect(mockRunDetection).toHaveBeenCalledTimes(2);
    expect(mockPrisma.aIMessage.createMany).toHaveBeenCalledTimes(1);
    expect(mockEnqueueSignalHits).toHaveBeenLastCalledWith(
      expect.objectContaining({
        triggered: [
          expect.objectContaining({ detectorId: "d1" }),
          expect.objectContaining({ detectorId: "d2" }),
        ],
      }),
    );
  });

  it("does not create a result checkpoint for a clean evaluation", async () => {
    mockRunDetection.mockResolvedValue({
      identified: false,
      summary: "clean",
      data: {},
      inferenceCost: 0,
      inferenceInputTokens: 0,
      inferenceOutputTokens: 0,
      inferenceSource: "system",
      inferenceModel: null,
      inferenceProvider: null,
    });
    const job = makeJob();

    await handleDetectorRunJob(job);

    expect(job.updateData).not.toHaveBeenCalled();
    expect(mockWriteFinding).not.toHaveBeenCalled();
    expect(mockWriteRun).toHaveBeenCalledWith(expect.objectContaining({ findingId: null }));
  });
});

describe("processTrace — finding + RCA", () => {
  it("writes a finding and its runs with one capture time, and starts no RCA itself", async () => {
    mockFetches(60_000, '{"span":1}\n');
    mockPrisma.detector.findMany.mockResolvedValue([
      {
        id: "d1",
        name: "Slow",
        prompt: "p",
        outputSchema: [],
        detectionModel: null,
        detectionProvider: null,
        detectionSource: "system",
        enableRca: true,
        enableSignals: false,
      },
    ]);
    mockRunDetection.mockResolvedValue({
      identified: true,
      summary: "found it",
      data: {},
      inferenceCost: 0,
      inferenceInputTokens: 0,
      inferenceOutputTokens: 0,
      inferenceSource: "system",
      inferenceModel: "m",
      inferenceProvider: "anthropic",
    });

    await processTrace("t1", "p1", ["d1"]);

    expect(mockWriteFinding).toHaveBeenCalledTimes(1);
    // never passes a `retracted` flag anymore
    expect(mockWriteFinding.mock.calls[0][0]).not.toHaveProperty("retracted");
    expect(mockWriteRun).toHaveBeenCalled();
    // RCA follows signals: the assignment job starts it when a hit opens a
    // signal. Detection itself neither seeds an RCA row nor enqueues a job.
    expect(mockPrisma.detectorRca.upsert).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();

    // The finding row and its triggered run carry the SAME capture time.
    const ts = mockWriteFinding.mock.calls[0][0].timestampMs;
    expect(typeof ts).toBe("number");
    expect(mockWriteRun.mock.calls[0][0].timestampMs).toBe(ts);
  });

  it("writes no finding when nothing triggers", async () => {
    mockFetches(60_000, '{"span":1}\n');
    mockPrisma.detector.findMany.mockResolvedValue([
      {
        id: "d1",
        name: "Slow",
        prompt: "p",
        outputSchema: [],
        detectionModel: null,
        detectionProvider: null,
        detectionSource: "system",
        enableRca: true,
      },
    ]);
    mockRunDetection.mockResolvedValue({
      identified: false,
      summary: "clean",
      data: {},
      inferenceCost: 0,
      inferenceInputTokens: 0,
      inferenceOutputTokens: 0,
      inferenceSource: "system",
      inferenceModel: "m",
      inferenceProvider: "anthropic",
    });

    await processTrace("t1", "p1", ["d1"]);

    expect(mockWriteFinding).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("uses local model pricing when detector inference reports zero cost", async () => {
    mockFetches(60_000, '{"span":1}\n');
    mockPrisma.detector.findMany.mockResolvedValue([
      {
        id: "d1",
        name: "Slow",
        prompt: "p",
        outputSchema: [],
        detectionModel: "glm-5.2",
        detectionProvider: "zai",
        detectionSource: "byok",
        enableRca: false,
      },
    ]);
    mockRunDetection.mockResolvedValue({
      identified: false,
      summary: "clean",
      data: {},
      inferenceCost: 0,
      inferenceCalls: [
        {
          input: 1000,
          output: 500,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          cost: 0,
        },
      ],
      inferenceInputTokens: 1000,
      inferenceOutputTokens: 500,
      inferenceSource: "byok",
      inferenceModel: "glm-5.2",
      inferenceProvider: "zai",
    });
    mockCalculateCost.mockResolvedValue(0.0015);

    await processTrace("t1", "p1", ["d1"]);

    expect(mockCalculateCost).toHaveBeenCalledWith("glm-5.2", 1000, 500, 0, 0, 0);
    expect(mockPrisma.aIMessage.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          model: "glm-5.2",
          provider: "zai",
          isByok: true,
          inputTokens: 1000,
          outputTokens: 500,
          cost: 0.0015,
        }),
      ],
    });
  });

  it("keeps a self-priced eval's zero cost instead of re-pricing its token counts", async () => {
    mockFetches(60_000, '{"span":1}\n');
    mockPrisma.detector.findMany.mockResolvedValue([
      {
        id: "d1",
        name: "Failure",
        prompt: "p",
        outputSchema: [],
        detectionModel: "gpt-6-luna-decisions",
        detectionProvider: "my-openai",
        detectionSource: "byok",
        enableRca: false,
      },
    ]);
    // The Decisions eval could not price the call: output is free there, so
    // list-pricing these counts would overcharge.
    mockRunDetection.mockResolvedValue({
      identified: false,
      summary: "clean",
      data: {},
      inferenceCost: 0,
      inferenceInputTokens: 1000,
      inferenceOutputTokens: 7,
      inferenceSource: "byok",
      inferenceModel: "gpt-6-luna",
      inferenceProvider: "openai",
      skipCostFallback: true,
    });
    mockCalculateCost.mockResolvedValue(0.0015);

    await processTrace("t1", "p1", ["d1"]);

    expect(mockCalculateCost).not.toHaveBeenCalled();
    expect(mockPrisma.aIMessage.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          model: "gpt-6-luna",
          provider: "openai",
          inputTokens: 1000,
          outputTokens: 7,
          cost: 0,
        }),
      ],
    });
  });

  it("prices each zero-cost call on its own counts, including a long prompt", async () => {
    mockFetches(60_000, '{"span":1}\n');
    mockPrisma.detector.findMany.mockResolvedValue([
      {
        id: "d1",
        name: "Slow",
        prompt: "p",
        outputSchema: [],
        detectionModel: "glm-5.2",
        detectionProvider: "zai",
        detectionSource: "byok",
        enableRca: false,
      },
    ]);
    mockRunDetection.mockResolvedValue({
      identified: false,
      summary: "clean",
      data: {},
      inferenceCost: 0,
      inferenceCalls: [
        {
          input: 150_000,
          output: 10,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          cost: 0,
        },
      ],
      inferenceInputTokens: 150_000,
      inferenceOutputTokens: 10,
      inferenceSource: "byok",
      inferenceModel: "glm-5.2",
      inferenceProvider: "zai",
    });
    mockCalculateCost.mockResolvedValue(0.02);

    await processTrace("t1", "p1", ["d1"]);

    expect(mockCalculateCost).toHaveBeenCalledWith("glm-5.2", 150_000, 10, 0, 0, 0);
  });

  it("keeps a positive reported cost and still prices an earlier zero-cost attempt", async () => {
    mockFetches(60_000, '{"span":1}\n');
    mockPrisma.detector.findMany.mockResolvedValue([
      {
        id: "d1",
        name: "Slow",
        prompt: "p",
        outputSchema: [],
        detectionModel: "glm-5.2",
        detectionProvider: "zai",
        detectionSource: "byok",
        enableRca: false,
      },
    ]);
    mockRunDetection.mockResolvedValue({
      identified: false,
      summary: "clean",
      data: {},
      inferenceCost: 0.01,
      inferenceCalls: [
        {
          input: 20_000,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          cost: 0,
        },
        {
          input: 20_000,
          output: 20,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          cost: 0.01,
        },
      ],
      inferenceInputTokens: 40_000,
      inferenceOutputTokens: 20,
      inferenceSource: "byok",
      inferenceModel: "glm-5.2",
      inferenceProvider: "zai",
    });
    mockCalculateCost.mockResolvedValueOnce(0.02);

    await processTrace("t1", "p1", ["d1"]);

    expect(mockCalculateCost).toHaveBeenCalledTimes(1);
    expect(mockCalculateCost).toHaveBeenCalledWith("glm-5.2", 20_000, 0, 0, 0, 0);
    expect(mockPrisma.aIMessage.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          model: "glm-5.2",
          inputTokens: 40_000,
          outputTokens: 20,
          cost: 0.03,
        }),
      ],
    });
  });

  it("does not write detector AI usage when inference has no model attribution", async () => {
    mockFetches(60_000, '{"span":1}\n');
    mockPrisma.detector.findMany.mockResolvedValue([
      {
        id: "d1",
        name: "Slow",
        prompt: "p",
        outputSchema: [],
        detectionModel: null,
        detectionProvider: null,
        detectionSource: "system",
        enableRca: false,
      },
    ]);
    mockRunDetection.mockResolvedValue({
      identified: false,
      summary: "Analysis failed",
      data: {},
      error: 'No API key configured for provider "anthropic"',
      inferenceCost: 0,
      inferenceInputTokens: 0,
      inferenceOutputTokens: 0,
      inferenceSource: "system",
      inferenceModel: null,
      inferenceProvider: null,
    });

    await processTrace("t1", "p1", ["d1"]);

    expect(mockPrisma.aIMessage.createMany).not.toHaveBeenCalled();
  });
});

describe("processTrace — self-trace emission", () => {
  const DETECTOR = {
    id: "d1",
    name: "Slow",
    prompt: "p",
    outputSchema: [],
    detectionModel: null,
    detectionProvider: null,
    detectionSource: "system",
    enableRca: false,
  };
  const CLEAN_RESULT = {
    identified: false,
    summary: "clean",
    data: {},
    inferenceCost: 0,
    inferenceInputTokens: 10,
    inferenceOutputTokens: 2,
    inferenceSource: "system",
    inferenceModel: "m",
    inferenceProvider: "anthropic",
  };

  beforeEach(() => {
    mockFetches(60_000, '{"span":1}\n');
    mockPrisma.detector.findMany.mockResolvedValue([DETECTOR]);
  });

  it("wraps the eval in a self-trace and stamps selfTraced on a not-triggered run write", async () => {
    mockRunDetection.mockResolvedValue(CLEAN_RESULT);

    await processTrace("t1", "p1", ["d1"]);

    expect(mockWithSelfTrace).toHaveBeenCalledTimes(1);
    const meta = mockWithSelfTrace.mock.calls[0][0];
    expect(meta.projectId).toBe("p1");
    expect(meta.name).toBe("detector-run: Slow");
    expect(meta.metadata).toEqual({ detectorId: "d1", detectorName: "Slow", scannedTraceId: "t1" });
    // Dashless 32-hex — the run id verbatim, forced as the self-trace's trace_id.
    expect(meta.traceId).toMatch(/^[0-9a-f]{32}$/);
    // The eval genuinely ran inside the wrapper.
    expect(mockRunDetection).toHaveBeenCalledTimes(1);
    expect(mockWriteRun).toHaveBeenCalledWith(expect.objectContaining({ selfTraced: true }));
  });

  it("supplies the self-trace root's boundary I/O, and the eval error when one is reported", async () => {
    // recordIo fills the root span's input/output — which the transform promotes to the
    // trace record, so it is what the trace header shows — and marks the root ERROR for
    // an eval that resolved with a failure rather than throwing.
    mockRunDetection.mockResolvedValue({ ...CLEAN_RESULT, error: "provider down" });

    await processTrace("t1", "p1", ["d1"]);

    expect(lastRecordedIo).toBeDefined();
    expect(typeof lastRecordedIo?.input).toBe("string");
    expect(lastRecordedIo?.input).toContain("Slow");
    expect(typeof lastRecordedIo?.output).toBe("string");
    expect(lastRecordedIo?.error).toBe("provider down");
  });

  it("stamps the failed run write when the eval throws inside the wrapper", async () => {
    mockRunDetection.mockRejectedValue(new Error("boom"));

    await processTrace("t1", "p1", ["d1"]);

    expect(mockWithSelfTrace).toHaveBeenCalledTimes(1);
    expect(mockWriteRun).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", selfTraced: true }),
    );
  });

  it("carries selfTraced onto the triggered run write", async () => {
    mockRunDetection.mockResolvedValue({ ...CLEAN_RESULT, identified: true, summary: "found" });

    await processTrace("t1", "p1", ["d1"]);

    const runWrites = mockWriteRun.mock.calls.map((c) => c[0]);
    const triggeredWrite = runWrites.find((w) => w.findingId !== null);
    expect(triggeredWrite?.selfTraced).toBe(true);
  });

  it("records selfTraced false when tracing declines but the eval still runs", async () => {
    mockWithSelfTrace.mockImplementation(async (_meta: unknown, fn: () => Promise<unknown>) => ({
      ok: true,
      value: await fn(),
      selfTraced: false,
    }));
    mockRunDetection.mockResolvedValue(CLEAN_RESULT);

    await processTrace("t1", "p1", ["d1"]);

    expect(mockRunDetection).toHaveBeenCalledTimes(1);
    expect(mockWriteRun).toHaveBeenCalledWith(expect.objectContaining({ selfTraced: false }));
  });

  it("does not start a self-trace when the spans download fails before any run", async () => {
    mockFetches(60_000);
    mockDownloadSpans.mockRejectedValue(new Error("Failed to download spans: HTTP 500"));

    await expect(processTrace("t1", "p1", ["d1"])).rejects.toThrow("HTTP 500");

    expect(mockWithSelfTrace).not.toHaveBeenCalled();
    expect(mockWriteRun).toHaveBeenCalledWith(
      expect.not.objectContaining({ selfTraced: expect.anything() }),
    );
  });
});

describe("processTrace — usage-meter classification", () => {
  const DETECTOR = {
    id: "d1",
    name: "Slow",
    prompt: "p",
    outputSchema: [],
    detectionModel: "m",
    detectionProvider: "anthropic",
    detectionSource: "system",
    enableRca: false,
  };
  const BASE_RESULT = {
    identified: false,
    summary: "clean",
    data: {},
    inferenceCost: 0,
    inferenceCalls: [] as Array<{
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      cacheWrite1h: number;
      cost: number;
    }>,
    inferenceInputTokens: 0,
    inferenceOutputTokens: 0,
    inferenceSource: "system",
    inferenceModel: "m",
    inferenceProvider: "anthropic",
  };

  beforeEach(() => {
    mockFetches(60_000, '{"span":1}\n');
    mockPrisma.detector.findMany.mockResolvedValue([DETECTOR]);
  });

  it("marks a failed run that recorded tokens as inference-using", async () => {
    // The eval reached the model, burned calls, then failed (e.g. no
    // submit_result). The scan consumed quota even though it failed.
    mockRunDetection.mockResolvedValue({
      ...BASE_RESULT,
      summary: "Analysis failed",
      error: "No submit_result tool call",
      inferenceInputTokens: 900,
      inferenceOutputTokens: 120,
    });

    await processTrace("t1", "p1", ["d1"]);

    expect(mockWriteRun).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", usedInference: true }),
    );
  });

  it("does not mark a cache-only run as inference-using", async () => {
    // Cache tokens alone do not count toward detector quota. Long-context
    // tiers are not modelled on this path (#2940).
    mockRunDetection.mockResolvedValue({
      ...BASE_RESULT,
      inferenceCalls: [
        {
          input: 0,
          output: 0,
          cacheRead: 900,
          cacheWrite: 100,
          cacheWrite1h: 0,
          cost: 0,
        },
      ],
    });

    await processTrace("t1", "p1", ["d1"]);

    expect(mockWriteRun).toHaveBeenCalledWith(
      expect.objectContaining({ status: "completed", usedInference: false }),
    );
  });

  it("marks a clean run that recorded tokens as inference-using", async () => {
    mockRunDetection.mockResolvedValue({
      ...BASE_RESULT,
      inferenceInputTokens: 500,
      inferenceOutputTokens: 40,
    });

    await processTrace("t1", "p1", ["d1"]);

    expect(mockWriteRun).toHaveBeenCalledWith(
      expect.objectContaining({ status: "completed", usedInference: true }),
    );
  });

  it("leaves a pre-model failure out of the meter even when it names a provider", async () => {
    // Missing API key / unknown model: an error that names a provider or model
    // without tokens is not a billed call.
    mockRunDetection.mockResolvedValue({
      ...BASE_RESULT,
      summary: "Analysis failed",
      error: 'No API key configured for provider "anthropic"',
      inferenceModel: null,
      inferenceProvider: null,
    });

    await processTrace("t1", "p1", ["d1"]);

    expect(mockWriteRun).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", usedInference: false }),
    );
  });

  it("does not infer usage from a positive cost without tokens", async () => {
    // Token counts are the evidence a model was reached; cost alone is not.
    mockRunDetection.mockResolvedValue({
      ...BASE_RESULT,
      summary: "Analysis failed",
      error: "provider overloaded",
      inferenceCost: 0.01,
    });

    await processTrace("t1", "p1", ["d1"]);

    expect(mockWriteRun).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", usedInference: false }),
    );
  });

  it("leaves a thrown eval out of the meter", async () => {
    mockRunDetection.mockRejectedValue(new Error("boom"));

    await processTrace("t1", "p1", ["d1"]);

    expect(mockWriteRun).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", usedInference: false }),
    );
  });

  it("leaves a spans-download failure out of the meter", async () => {
    mockFetches(60_000);
    mockDownloadSpans.mockRejectedValue(new Error("Failed to download spans: HTTP 500"));

    await expect(processTrace("t1", "p1", ["d1"])).rejects.toThrow("HTTP 500");

    expect(mockWriteRun).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", usedInference: false }),
    );
  });

  it("carries usage onto the triggered run write", async () => {
    mockRunDetection.mockResolvedValue({
      ...BASE_RESULT,
      identified: true,
      summary: "found it",
      inferenceInputTokens: 700,
      inferenceOutputTokens: 60,
    });

    await processTrace("t1", "p1", ["d1"]);

    const triggeredWrite = mockWriteRun.mock.calls
      .map((c) => c[0])
      .find((w) => w.findingId !== null);
    expect(triggeredWrite?.usedInference).toBe(true);
  });
});

describe("processTrace — signals call site", () => {
  const spans = JSON.stringify({ span_id: "s", span_start_time: "2026-09-30T09:00:00" });

  function triggerOne() {
    mockPrisma.detector.findMany.mockResolvedValue([
      {
        id: "d1",
        name: "Failure",
        prompt: "p",
        outputSchema: [],
        enableRca: true,
        enableSignals: true,
        template: "failure",
      },
    ]);
    mockRunDetection.mockResolvedValue({
      identified: true,
      summary: "tool timed out",
      data: { tool: "search" },
      inferenceCost: 0,
      inferenceInputTokens: 0,
      inferenceOutputTokens: 0,
      inferenceSource: "system",
      inferenceModel: null,
      inferenceProvider: "anthropic",
    });
  }

  it("enqueues assignment for the finding's triggered detectors after the finding is written", async () => {
    mockFetches(60_000, spans);
    triggerOne();
    await processTrace("t1", "p1", ["d1"]);
    expect(mockEnqueueSignalHits).toHaveBeenCalledOnce();
    const args = mockEnqueueSignalHits.mock.calls[0][0];
    expect(args.projectId).toBe("p1");
    expect(args.detectors[0]).toMatchObject({ id: "d1", enableSignals: true });
    expect(args.triggered.map((t: { detectorId: string }) => t.detectorId)).toEqual(["d1"]);
    // The job reads hits back from ClickHouse, so they must be written first.
    const enqueueOrder = mockEnqueueSignalHits.mock.invocationCallOrder[0];
    const lastRunWrite = Math.max(...mockWriteRun.mock.invocationCallOrder);
    expect(enqueueOrder).toBeGreaterThan(lastRunWrite);
    expect(enqueueOrder).toBeGreaterThan(mockWriteFinding.mock.invocationCallOrder[0]);
  });

  it("keeps the finding when enqueueing for signals fails", async () => {
    mockFetches(60_000, spans);
    triggerOne();
    mockEnqueueSignalHits.mockRejectedValueOnce(new Error("pg down"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(processTrace("t1", "p1", ["d1"])).resolves.toBeUndefined();
    expect(mockWriteFinding).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to enqueue signal assignment"),
      expect.any(Error),
    );
    error.mockRestore();
  });

  it("does not queue anything when a detector with signals on evaluates clean", async () => {
    mockFetches(60_000, spans);
    triggerOne();
    mockRunDetection.mockResolvedValue({
      identified: false,
      summary: "clean",
      data: {},
      inferenceCost: 0,
      inferenceInputTokens: 0,
      inferenceOutputTokens: 0,
      inferenceSource: "system",
      inferenceModel: null,
      inferenceProvider: "anthropic",
    });
    await processTrace("t1", "p1", ["d1"]);
    expect(mockRunDetection).toHaveBeenCalledOnce();
    expect(mockEnqueueSignalHits).not.toHaveBeenCalled();
  });
});

describe("processTrace — notifications", () => {
  const spans = JSON.stringify({ span_id: "s", span_start_time: "2026-09-30T09:00:00" });
  function trigger(enableSignals: boolean) {
    mockPrisma.detector.findMany.mockResolvedValue([
      { id: "d1", name: "Failure", prompt: "p", outputSchema: [], enableRca: true, enableSignals },
    ]);
    mockRunDetection.mockResolvedValue({
      identified: true,
      summary: "tool timed out",
      data: {},
      inferenceCost: 0,
      inferenceInputTokens: 0,
      inferenceOutputTokens: 0,
      inferenceSource: "system",
      inferenceModel: null,
      inferenceProvider: "anthropic",
    });
    mockPrisma.project.findUnique.mockResolvedValue({
      workspaceId: "w1",
      workspace: { billingPlan: "pro", detectorBlocked: false },
    });
  }

  // Only the signal digest notifies, for new and reopened signals: a finding
  // never schedules a per-finding notification, whatever its detector does.
  it.each([
    ["grouping into signals", true, "sk"],
    ["not grouping into signals", false, "sk"],
    ["in a deployment without the signals key", true, ""],
  ])("schedules no per-finding notification for a detector %s", async (_, enableSignals, key) => {
    vi.stubEnv("OPENAI_API_KEY", key);
    mockFetches(60_000, spans);
    trigger(enableSignals);
    await processTrace("t1", "p1", ["d1"]);
    expect(mockWriteFinding).toHaveBeenCalled();
    expect(mockScheduleFindingDigest).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });
});

describe("processTrace — shared transcript", () => {
  const detector = (id: string) => ({
    id,
    name: id,
    prompt: "p",
    outputSchema: [],
    detectionModel: null,
    detectionProvider: null,
    detectionSource: "system",
    enableRca: false,
  });
  const CLEAN = {
    identified: false,
    summary: "clean",
    data: {},
    inferenceCost: 0,
    inferenceInputTokens: 0,
    inferenceOutputTokens: 0,
    inferenceSource: "system",
    inferenceModel: null,
    inferenceProvider: null,
  };
  const TRANSCRIPT = { trace_id: "t1", turns: [], spans: [], stats: {} };
  /** Each detector's eval calls getTranscript twice and records what it got. */
  let seen: unknown[];

  beforeEach(() => {
    mockFetches(60_000, '{"span":1}\n');
    mockPrisma.detector.findMany.mockResolvedValue([detector("d1"), detector("d2")]);
    seen = [];
    mockRunDetection.mockImplementation(async (params: { getTranscript?: () => unknown }) => {
      seen.push(params.getTranscript?.(), params.getTranscript?.());
      return CLEAN;
    });
  });

  it("returns null without building when the switch is off", async () => {
    mockTranscriptEnabled.mockReturnValue(false);

    await processTrace("t1", "p1", ["d1", "d2"]);

    expect(seen).toEqual([null, null, null, null]);
    expect(mockBuildTranscript).not.toHaveBeenCalled();
    expect(mockTranscriptEnabled).toHaveBeenCalledTimes(1);
  });

  it("builds once and shares the transcript across the trace's detectors", async () => {
    mockTranscriptEnabled.mockReturnValue(true);
    mockBuildTranscript.mockReturnValue(TRANSCRIPT);

    await processTrace("t1", "p1", ["d1", "d2"]);

    expect(seen).toEqual([TRANSCRIPT, TRANSCRIPT, TRANSCRIPT, TRANSCRIPT]);
    expect(mockBuildTranscript).toHaveBeenCalledTimes(1);
    expect(mockBuildTranscript).toHaveBeenCalledWith('{"span":1}\n');
  });

  it("builds the shared judge input once, from the transcript when there is one", async () => {
    const modes: unknown[] = [];
    mockRunDetection.mockImplementation(
      async (params: { getJudgeInput: () => { stats: { input_mode: string } } }) => {
        modes.push(params.getJudgeInput().stats.input_mode);
        return CLEAN;
      },
    );
    mockTranscriptEnabled.mockReturnValue(true);
    mockBuildTranscript.mockReturnValue({
      ...TRANSCRIPT,
      turns: [{ role: "user", text: "hi", span: 1, kind: "message", thread: 1 }],
      stats: { threads: 1, skipped_lines: 0 },
    });

    await processTrace("t1", "p1", ["d1", "d2"]);
    expect(modes).toEqual(["transcript", "transcript"]);
    expect(mockBuildTranscript).toHaveBeenCalledTimes(1);

    modes.length = 0;
    mockTranscriptEnabled.mockReturnValue(false);
    await processTrace("t1", "p1", ["d1", "d2"]);
    expect(modes).toEqual(["spans", "spans"]);
  });

  it("builds the redacted transcript once, apart from the shared one", async () => {
    const REDACTED = { ...TRANSCRIPT, trace_id: "t1-redacted" };
    mockTranscriptEnabled.mockReturnValue(true);
    mockBuildTranscript.mockImplementation((_: string, opts?: { redact?: boolean }) =>
      opts?.redact ? REDACTED : TRANSCRIPT,
    );
    mockRunDetection.mockImplementation(
      async (params: { getTranscript?: () => unknown; getRedactedTranscript?: () => unknown }) => {
        seen.push(params.getRedactedTranscript?.(), params.getRedactedTranscript?.());
        seen.push(params.getTranscript?.());
        return CLEAN;
      },
    );

    await processTrace("t1", "p1", ["d1", "d2"]);

    expect(seen).toEqual([REDACTED, REDACTED, TRANSCRIPT, REDACTED, REDACTED, TRANSCRIPT]);
    expect(mockBuildTranscript).toHaveBeenCalledTimes(2);
    expect(mockBuildTranscript).toHaveBeenCalledWith('{"span":1}\n', { redact: true });
    expect(mockBuildTranscript).toHaveBeenCalledWith('{"span":1}\n');
  });

  it("caches a null redacted transcript when the switch is off or the build throws", async () => {
    mockRunDetection.mockImplementation(
      async (params: { getRedactedTranscript?: () => unknown }) => {
        seen.push(params.getRedactedTranscript?.());
        return CLEAN;
      },
    );
    mockTranscriptEnabled.mockReturnValue(false);
    await processTrace("t1", "p1", ["d1", "d2"]);
    expect(seen).toEqual([null, null]);
    expect(mockBuildTranscript).not.toHaveBeenCalled();

    seen = [];
    mockTranscriptEnabled.mockReturnValue(true);
    mockBuildTranscript.mockImplementation(() => {
      throw new Error("bad trace");
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await processTrace("t1", "p1", ["d1", "d2"]);
    expect(seen).toEqual([null, null]);
    expect(mockBuildTranscript).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to build the redacted transcript for trace t1"),
      expect.any(Error),
    );
    error.mockRestore();
  });

  it("caches null after a build that throws, so every detector falls back to spans", async () => {
    mockTranscriptEnabled.mockReturnValue(true);
    mockBuildTranscript.mockImplementation(() => {
      throw new Error("bad trace");
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await processTrace("t1", "p1", ["d1", "d2"]);

    expect(seen).toEqual([null, null, null, null]);
    expect(mockBuildTranscript).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to build the transcript for trace t1"),
      expect.any(Error),
    );
    // Both detectors still ran and wrote clean runs.
    expect(mockWriteRun).toHaveBeenCalledTimes(2);
    error.mockRestore();
  });
});
