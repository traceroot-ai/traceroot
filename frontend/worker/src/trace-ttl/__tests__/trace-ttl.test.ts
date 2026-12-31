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
  isTraceTtlSchedulerEnabled,
  removeTraceTtlScheduler,
  runTraceTtlSweep,
  startTraceTtlWorker,
  TRACE_TTL_TIMEOUT_MS,
} from "../trace-ttl.js";

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock
    .mockReset()
    .mockImplementation(async () => new Response('{"projects":0}', { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("INTERNAL_API_SECRET", "sweep-secret");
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

describe("isTraceTtlSchedulerEnabled", () => {
  it.each(["true", "1", "yes", "ON", " true "])("is on for %j", (value) => {
    expect(isTraceTtlSchedulerEnabled(value)).toBe(true);
  });

  it.each(["", "false", "0", "off", "maybe"])("is off for %j", (value) => {
    expect(isTraceTtlSchedulerEnabled(value)).toBe(false);
  });

  it("is off when unset", () => {
    vi.stubEnv("TRACE_TTL_SCHEDULER_ENABLED", undefined);

    expect(isTraceTtlSchedulerEnabled()).toBe(false);
  });

  it("reads TRACE_TTL_SCHEDULER_ENABLED by default", () => {
    vi.stubEnv("TRACE_TTL_SCHEDULER_ENABLED", "true");

    expect(isTraceTtlSchedulerEnabled()).toBe(true);
  });
});

describe("runTraceTtlSweep", () => {
  it("posts to the backend's sweep route with the internal secret and a timeout", async () => {
    await runTraceTtlSweep();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://rest.test/api/v1/internal/trace-ttl/sweep");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      "Content-Type": "application/json",
      "X-Internal-Secret": "sweep-secret",
    });
    expect(init.body).toBe('{"dry_run":false}');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("throws when the backend answers with an error, so BullMQ retries the sweep", async () => {
    fetchMock.mockResolvedValue(new Response("{}", { status: 503 }));

    await expect(runTraceTtlSweep()).rejects.toThrow("trace TTL sweep answered 503");
  });

  it("throws when the backend cannot be reached", async () => {
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));

    await expect(runTraceTtlSweep()).rejects.toThrow("fetch failed");
  });

  it("is skipped where the internal secret is not set", async () => {
    vi.stubEnv("INTERNAL_API_SECRET", "");

    await runTraceTtlSweep();

    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("startTraceTtlWorker", () => {
  it("upserts one scheduler with a fixed id, daily at 03:00 UTC, retried with backoff", () => {
    startTraceTtlWorker();

    expect(bull.upsertJobScheduler).toHaveBeenCalledWith(
      "trace-ttl-sweep",
      { pattern: "0 3 * * *", tz: "UTC" },
      {
        name: "sweep",
        data: {},
        opts: {
          attempts: 3,
          backoff: { type: "exponential", delay: 60_000 },
          removeOnComplete: true,
          removeOnFail: true,
        },
      },
    );
  });

  it("runs one sweep at a time, holding the job longer than the request may take", () => {
    startTraceTtlWorker();

    const [worker] = bull.workers;
    expect(worker.name).toBe("trace-ttl");
    expect(worker.opts.concurrency).toBe(1);
    expect(worker.opts.lockDuration as number).toBeGreaterThan(TRACE_TTL_TIMEOUT_MS);
  });

  it("processes each job by running the sweep", async () => {
    startTraceTtlWorker();

    await bull.workers[0].processor();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("removeTraceTtlScheduler", () => {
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
    await removeTraceTtlScheduler();

    expect(bull.removeJobScheduler).toHaveBeenCalledWith("trace-ttl-sweep");
    expectQueueAndConnectionClosed();
  });

  it("logs a failure instead of throwing, and still closes the connection", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    bull.removeJobScheduler.mockRejectedValue(new Error("Redis is not ready"));

    await expect(removeTraceTtlScheduler()).resolves.toBeUndefined();

    expect(error).toHaveBeenCalled();
    expectQueueAndConnectionClosed();
  });
});

describe("closeTraceTtlWorker", () => {
  it("cancels a sweep in progress instead of waiting it out, then closes the worker", async () => {
    // A fresh module: shutting down is for good, so no other test may share it.
    vi.resetModules();
    const {
      closeTraceTtlWorker,
      runTraceTtlSweep: run,
      startTraceTtlWorker: start,
    } = await import("../trace-ttl.js");
    fetchMock.mockImplementation(
      (_url: string, init: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) =>
          init.signal.addEventListener("abort", () => reject(init.signal.reason)),
        ),
    );
    const running = run();
    const worker = start() as unknown as Parameters<typeof closeTraceTtlWorker>[0];

    await closeTraceTtlWorker(worker);

    await expect(running).rejects.toThrow("the detector service is shutting down");
    expect(bull.close).toHaveBeenCalledOnce();
  });
});

describe("scheduler registration", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("registers the scheduler again until it succeeds when the first attempt fails", async () => {
    const { startTraceTtlWorker: start, TRACE_TTL_REGISTER_RETRY_MS: firstWait } =
      await import("../trace-ttl.js");
    bull.upsertJobScheduler
      .mockRejectedValueOnce(new Error("Redis is not ready"))
      .mockResolvedValue(undefined);

    start();
    await vi.advanceTimersByTimeAsync(0);
    expect(bull.upsertJobScheduler).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(firstWait);
    expect(bull.upsertJobScheduler).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(bull.upsertJobScheduler).toHaveBeenCalledTimes(2);
  });

  it("stops trying once the worker is shutting down", async () => {
    const { closeTraceTtlWorker, startTraceTtlWorker: start } = await import("../trace-ttl.js");
    bull.upsertJobScheduler.mockRejectedValue(new Error("Redis is not ready"));

    const worker = start() as unknown as Parameters<typeof closeTraceTtlWorker>[0];
    await vi.advanceTimersByTimeAsync(0);
    await closeTraceTtlWorker(worker);
    await vi.advanceTimersByTimeAsync(60 * 60_000);

    expect(bull.upsertJobScheduler).toHaveBeenCalledTimes(1);
  });
});
