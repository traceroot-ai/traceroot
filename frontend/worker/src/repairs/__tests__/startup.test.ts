/**
 * The detector worker starts repair reproductions through startRepairReproductions:
 * the dispatch tick always, and the BullMQ worker only while REPAIR_ATTEMPTS_ENABLED
 * is on.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { startRepairReproductions } from "../startup.js";

afterEach(() => vi.unstubAllEnvs());

function starters() {
  const worker = { close: vi.fn() };
  const dispatch = { label: "Repairs", stop: vi.fn(), waitForIdle: vi.fn() };
  return {
    startWorker: vi.fn(() => worker as never),
    startDispatch: vi.fn(() => dispatch as never),
    log: vi.fn(),
    worker,
    dispatch,
  };
}

describe("starting repair reproductions", () => {
  it.each([undefined, "", "false", "off", "0"])(
    "starts only the tick, which ends expired leases, when REPAIR_ATTEMPTS_ENABLED is %j",
    (value) => {
      vi.stubEnv("REPAIR_ATTEMPTS_ENABLED", value);
      const s = starters();
      expect(startRepairReproductions(s)).toEqual({ dispatch: s.dispatch });
      expect(s.startWorker).not.toHaveBeenCalled();
      expect(s.startDispatch).toHaveBeenCalledTimes(1);
      expect(s.log).toHaveBeenCalledWith(expect.stringContaining("Repair reproductions off"));
    },
  );

  it.each(["true", "1", "yes", "on"])("starts both when REPAIR_ATTEMPTS_ENABLED is %j", (value) => {
    vi.stubEnv("REPAIR_ATTEMPTS_ENABLED", value);
    const s = starters();
    expect(startRepairReproductions(s)).toEqual({ worker: s.worker, dispatch: s.dispatch });
    expect(s.startWorker).toHaveBeenCalledTimes(1);
    expect(s.startDispatch).toHaveBeenCalledTimes(1);
  });
});
