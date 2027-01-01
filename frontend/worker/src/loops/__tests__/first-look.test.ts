/**
 * Whether the hourly sweep is started at all, with its BullMQ job stubbed. The
 * sweep itself is tested against Postgres in scheduler.db.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const job = vi.hoisted(() => ({ start: vi.fn(), remove: vi.fn() }));
vi.mock("../../scheduling/scheduled-job.js", () => ({ createScheduledJob: () => job }));

import { startFirstLookWorker } from "../first-look.js";

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("startFirstLookWorker", () => {
  it.each([undefined, "", " ", "true", "1", "yes", "ON", " true "])(
    "starts the sweep when FIRST_LOOK_SCHEDULER_ENABLED is %j",
    (value) => {
      vi.stubEnv("FIRST_LOOK_SCHEDULER_ENABLED", value);
      const worker = {};
      job.start.mockReturnValue(worker);

      expect(startFirstLookWorker()).toBe(worker);
      expect(job.remove).not.toHaveBeenCalled();
    },
  );

  it.each(["false", "0", "no", "OFF", "ture"])(
    "removes the schedule left in Redis instead, and logs the value, when it is %j",
    (value) => {
      vi.stubEnv("FIRST_LOOK_SCHEDULER_ENABLED", value);

      expect(startFirstLookWorker()).toBeUndefined();
      expect(job.start).not.toHaveBeenCalled();
      expect(job.remove).toHaveBeenCalledTimes(1);
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining(`is "${value}"`));
    },
  );
});
