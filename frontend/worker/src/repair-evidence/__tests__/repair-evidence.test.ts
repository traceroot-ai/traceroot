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
vi.mock("../../queues/detector-run-queue.js", () => ({
  createRedisConnection: () => ({ disconnect: vi.fn() }),
}));

import {
  closeRepairEvidenceWorker,
  isRepairEvidenceSchedulerEnabled,
  removeRepairEvidenceScheduler,
  REPAIR_EVIDENCE_TIMEOUT_MS,
  runRepairEvidenceSweep,
  startRepairEvidenceWorker,
} from "../repair-evidence.js";

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock
    .mockReset()
    .mockImplementation(async () => new Response('{"expired_attempts":0}', { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("INTERNAL_API_SECRET", "sweep-secret");
  vi.stubEnv("BACKEND_INTERNAL_URL", "http://rest.test");
  bull.upsertJobScheduler.mockReset().mockResolvedValue(undefined);
  bull.removeJobScheduler.mockReset().mockResolvedValue(true);
  bull.workers.length = 0;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("isRepairEvidenceSchedulerEnabled", () => {
  // On unless switched off: evidence must expire whether or not repairs are enabled.
  it.each([undefined, "", "true", "1", "yes", "anything"])("is on for %j", (value) => {
    expect(isRepairEvidenceSchedulerEnabled(value)).toBe(true);
  });

  it.each(["false", "0", "no", "OFF", " false "])("is off for %j", (value) => {
    expect(isRepairEvidenceSchedulerEnabled(value)).toBe(false);
  });

  it("reads REPAIR_EVIDENCE_SCHEDULER_ENABLED by default", () => {
    vi.stubEnv("REPAIR_EVIDENCE_SCHEDULER_ENABLED", "false");
    expect(isRepairEvidenceSchedulerEnabled()).toBe(false);
    vi.stubEnv("REPAIR_EVIDENCE_SCHEDULER_ENABLED", undefined);
    expect(isRepairEvidenceSchedulerEnabled()).toBe(true);
  });
});

/** What the backend answers for a sweep in which nothing failed. */
const CLEAN = {
  dry_run: false,
  expired_attempts: 3,
  deleted_objects: 9,
  failed_attempts: 0,
  expiry_incomplete: false,
  orphan_objects: 1,
  failed_objects: 0,
  unrecognized_keys: 0,
  orphans_incomplete: false,
  orphan_listing_failed: false,
  orphan_settle_failed: false,
};

describe("runRepairEvidenceSweep", () => {
  it("posts a deleting sweep with the internal secret and a timeout", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await runRepairEvidenceSweep();

    expect(timeout).toHaveBeenCalledWith(REPAIR_EVIDENCE_TIMEOUT_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://rest.test/api/v1/internal/repair-evidence/sweep");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      "Content-Type": "application/json",
      "X-Internal-Secret": "sweep-secret",
    });
    expect(init.body).toBe('{"dry_run":false}');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("throws on an error answer, so BullMQ retries", async () => {
    fetchMock.mockResolvedValue(new Response("{}", { status: 500 }));
    await expect(runRepairEvidenceSweep()).rejects.toThrow("repair evidence sweep answered 500");
  });

  it.each([
    { failed_attempts: 1 },
    { failed_objects: 2 },
    { orphan_listing_failed: true },
    { orphan_settle_failed: true },
  ])("throws when the sweep reports %j, so it is logged and retried", async (failure) => {
    fetchMock.mockResolvedValue(Response.json({ ...CLEAN, ...failure }));
    await expect(runRepairEvidenceSweep()).rejects.toThrow(/left failures behind: .*/);
    expect(console.log).not.toHaveBeenCalled();
  });

  it("logs a clean sweep, and one that only ran out of time", async () => {
    for (const report of [CLEAN, { ...CLEAN, expiry_incomplete: true, orphans_incomplete: true }]) {
      fetchMock.mockResolvedValue(Response.json(report));
      await runRepairEvidenceSweep();
      expect(console.log).toHaveBeenLastCalledWith(
        "[Repair evidence] sweep:",
        JSON.stringify(report),
      );
    }
  });

  it("throws when the backend cannot be reached", async () => {
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    await expect(runRepairEvidenceSweep()).rejects.toThrow("fetch failed");
  });

  it("is skipped where the internal secret is not set", async () => {
    vi.stubEnv("INTERNAL_API_SECRET", "");
    await runRepairEvidenceSweep();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("startRepairEvidenceWorker", () => {
  it("upserts one scheduler with a fixed id, daily at 03:30 UTC, retried with backoff", () => {
    startRepairEvidenceWorker();

    expect(bull.upsertJobScheduler).toHaveBeenCalledWith(
      "repair-evidence-sweep",
      { pattern: "30 3 * * *", tz: "UTC" },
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
    expect(bull.workers).toHaveLength(1);
    expect(bull.workers[0].name).toBe("repair-evidence");
    expect(bull.workers[0].opts).toMatchObject({
      concurrency: 1,
      lockDuration: REPAIR_EVIDENCE_TIMEOUT_MS * 2,
    });
  });

  it("runs the sweep for each job", async () => {
    startRepairEvidenceWorker();
    await bull.workers[0].processor();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("removes its scheduler when switched off, and closes", async () => {
    await removeRepairEvidenceScheduler();
    expect(bull.removeJobScheduler).toHaveBeenCalledWith("repair-evidence-sweep");
    const worker = startRepairEvidenceWorker();
    await closeRepairEvidenceWorker(worker);
    expect(bull.close).toHaveBeenCalled();
  });
});
