import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const bull = vi.hoisted(() => ({
  upsertJobScheduler: vi.fn(),
  removeJobScheduler: vi.fn(),
  queueClose: vi.fn(async () => undefined),
  close: vi.fn(async () => undefined),
  /** The connection each Queue was constructed with, in order. */
  queueConnections: [] as Array<{ disconnect: ReturnType<typeof vi.fn> }>,
  workers: [] as Array<{
    name: string;
    processor: () => Promise<unknown>;
    opts: Record<string, unknown>;
  }>,
}));
vi.mock("bullmq", () => ({
  Queue: class {
    constructor(_name: string, opts: { connection: { disconnect: ReturnType<typeof vi.fn> } }) {
      bull.queueConnections.push(opts.connection);
    }
    upsertJobScheduler = bull.upsertJobScheduler;
    removeJobScheduler = bull.removeJobScheduler;
    close = bull.queueClose;
  },
  Worker: class {
    constructor(name: string, processor: () => Promise<unknown>, opts: Record<string, unknown>) {
      bull.workers.push({ name, processor, opts });
    }
    on() {
      return this;
    }
    close = bull.close;
  },
}));
// A separate connection on every call, as the real helper makes.
vi.mock("../../queues/detector-run-queue.js", () => ({
  createRedisConnection: () => ({ disconnect: vi.fn() }),
}));

import {
  isTraceDeletionSchedulerEnabled,
  removeTraceDeletionScheduler,
  runTraceDeletionTick,
  startTraceDeletionWorker,
  TRACE_DELETION_TIMEOUT_MS,
} from "../trace-deletions.js";

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock
    .mockReset()
    .mockImplementation(async () => new Response('{"locked":true,"requests":[]}', { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("INTERNAL_API_SECRET", "tick-secret");
  vi.stubEnv("BACKEND_INTERNAL_URL", "http://rest.test");
  bull.upsertJobScheduler.mockReset().mockResolvedValue(undefined);
  bull.removeJobScheduler.mockReset().mockResolvedValue(true);
  bull.queueClose.mockClear();
  bull.queueConnections.length = 0;
  bull.workers.length = 0;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("isTraceDeletionSchedulerEnabled", () => {
  it.each(["true", "1", "yes", "ON", " true "])("is on for %j", (value) => {
    expect(isTraceDeletionSchedulerEnabled(value)).toBe(true);
  });

  it.each(["", "false", "0", "off", "maybe"])("is off for %j", (value) => {
    expect(isTraceDeletionSchedulerEnabled(value)).toBe(false);
  });

  it("is off when unset", () => {
    vi.stubEnv("TRACE_DELETION_SCHEDULER_ENABLED", "");

    expect(isTraceDeletionSchedulerEnabled()).toBe(false);
  });

  it("reads TRACE_DELETION_SCHEDULER_ENABLED by default", () => {
    vi.stubEnv("TRACE_DELETION_SCHEDULER_ENABLED", "true");

    expect(isTraceDeletionSchedulerEnabled()).toBe(true);
  });
});

describe("runTraceDeletionTick", () => {
  it("posts to the backend's tick route with the internal secret and a timeout", async () => {
    await runTraceDeletionTick();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://rest.test/api/v1/internal/trace-deletions/tick");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      "Content-Type": "application/json",
      "X-Internal-Secret": "tick-secret",
    });
    expect(init.body).toBe("{}");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("throws when the backend answers with an error", async () => {
    fetchMock.mockResolvedValue(new Response("{}", { status: 503 }));

    await expect(runTraceDeletionTick()).rejects.toThrow("trace deletion tick answered 503");
  });

  describe("when the backend never answers", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      // Node's own timeout signal ignores fake timers, so stand in one that obeys them.
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(new Error("timed out")), ms);
        return controller.signal;
      });
      fetchMock.mockImplementation(
        (_url: string, init: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) =>
            init.signal.addEventListener("abort", () => reject(init.signal.reason)),
          ),
      );
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("gives up once the timeout has passed, and not before", async () => {
      let outcome: "pending" | "rejected" = "pending";
      const tick = runTraceDeletionTick().catch((err: Error) => {
        outcome = "rejected";
        return err;
      });

      await vi.advanceTimersByTimeAsync(TRACE_DELETION_TIMEOUT_MS - 1);
      expect(outcome).toBe("pending");

      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toBe("rejected");
      expect(await tick).toEqual(new Error("timed out"));
    });
  });

  it("is skipped with one warning where the internal secret is not set", async () => {
    vi.stubEnv("INTERNAL_API_SECRET", "");

    await runTraceDeletionTick();
    await runTraceDeletionTick();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledTimes(1);
  });
});

describe("startTraceDeletionWorker", () => {
  it("upserts one scheduler with a fixed id, every five minutes in UTC, tried once", () => {
    startTraceDeletionWorker();

    expect(bull.upsertJobScheduler).toHaveBeenCalledWith(
      "trace-deletions-tick",
      { pattern: "*/5 * * * *", tz: "UTC" },
      {
        name: "tick",
        data: {},
        opts: { attempts: 1, removeOnComplete: true, removeOnFail: true },
      },
    );
    expect(bull.upsertJobScheduler.mock.calls[0][2].opts).not.toHaveProperty("backoff");
  });

  it("runs one tick at a time, holding the job longer than the request may take", () => {
    startTraceDeletionWorker();

    const [worker] = bull.workers;
    expect(worker.name).toBe("trace-deletions");
    expect(worker.opts.concurrency).toBe(1);
    expect(worker.opts.lockDuration as number).toBeGreaterThan(TRACE_DELETION_TIMEOUT_MS);
  });

  it("processes each job by running the tick", async () => {
    startTraceDeletionWorker();

    await bull.workers[0].processor();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("removeTraceDeletionScheduler", () => {
  /** The queue is closed, then the Redis connection it was given, which BullMQ leaves open. */
  function expectQueueAndConnectionClosed() {
    expect(bull.queueConnections).toHaveLength(1);
    const [connection] = bull.queueConnections;
    expect(bull.queueClose).toHaveBeenCalledOnce();
    expect(connection.disconnect).toHaveBeenCalledOnce();
    expect(bull.queueClose.mock.invocationCallOrder[0]).toBeLessThan(
      connection.disconnect.mock.invocationCallOrder[0],
    );
  }

  it("removes the scheduler and closes its connection", async () => {
    await removeTraceDeletionScheduler();

    expect(bull.removeJobScheduler).toHaveBeenCalledWith("trace-deletions-tick");
    expectQueueAndConnectionClosed();
  });

  it("logs a failure instead of throwing, and still closes the queue and its connection", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    bull.removeJobScheduler.mockRejectedValue(new Error("Redis is not ready"));

    await expect(removeTraceDeletionScheduler()).resolves.toBeUndefined();

    expect(error).toHaveBeenCalled();
    expectQueueAndConnectionClosed();
  });
});

describe("closeTraceDeletionWorker", () => {
  it("cancels a tick in progress before the worker's close resolves", async () => {
    // A fresh module: shutting down is for good, so no other test may share it.
    vi.resetModules();
    const {
      closeTraceDeletionWorker,
      runTraceDeletionTick: run,
      startTraceDeletionWorker: start,
    } = await import("../trace-deletions.js");
    let requestSignal: AbortSignal | undefined;
    fetchMock.mockImplementation((_url: string, init: { signal: AbortSignal }) => {
      requestSignal = init.signal;
      return new Promise((_resolve, reject) =>
        init.signal.addEventListener("abort", () => reject(init.signal.reason)),
      );
    });
    let abortedWhenWorkerClosed: boolean | undefined;
    bull.close.mockImplementationOnce(async () => {
      abortedWhenWorkerClosed = requestSignal?.aborted;
    });
    const running = run();
    const rejection = expect(running).rejects.toThrow("the detector service is shutting down");
    const worker = start() as unknown as Parameters<typeof closeTraceDeletionWorker>[0];

    await closeTraceDeletionWorker(worker);

    await rejection;
    expect(requestSignal?.aborted).toBe(true);
    expect(abortedWhenWorkerClosed).toBe(true);
    expect(bull.close).toHaveBeenCalledOnce();
  });
});
