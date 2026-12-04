import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const bull = vi.hoisted(() => ({
  upsertJobScheduler: vi.fn(),
  removeJobScheduler: vi.fn(),
  queueClose: vi.fn(async () => undefined),
  close: vi.fn(async () => undefined),
  workers: [] as Array<{
    name: string;
    processor: () => Promise<unknown>;
    opts: Record<string, unknown>;
  }>,
}));
vi.mock("bullmq", () => ({
  Queue: class {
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
vi.mock("../../queues/detector-run-queue.js", () => ({ createRedisConnection: () => ({}) }));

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
      expect.objectContaining({
        name: "tick",
        opts: expect.objectContaining({ attempts: 1, removeOnComplete: true, removeOnFail: true }),
      }),
    );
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
  it("removes the scheduler and closes its connection", async () => {
    await removeTraceDeletionScheduler();

    expect(bull.removeJobScheduler).toHaveBeenCalledWith("trace-deletions-tick");
    expect(bull.queueClose).toHaveBeenCalledOnce();
  });
});
