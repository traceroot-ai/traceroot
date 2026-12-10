/**
 * Starting repair reproductions in the detector worker: the BullMQ worker that runs
 * them and the dispatch tick that enqueues pending attempts. Both start only while
 * REPAIR_ATTEMPTS_ENABLED is on; while it is off, neither exists.
 */
import { startRepairReproduceWorker } from "../processors/repair-reproduce-processor.js";
import { isRepairWorkerEnabled } from "./config.js";
import { startRepairDispatch } from "./dispatch.js";

export interface RepairReproductionHandles {
  worker: ReturnType<typeof startRepairReproduceWorker>;
  dispatch: ReturnType<typeof startRepairDispatch>;
}

export interface RepairStartupDeps {
  enabled: () => boolean;
  startWorker: () => RepairReproductionHandles["worker"];
  startDispatch: () => RepairReproductionHandles["dispatch"];
  log: (message: string) => void;
}

const DEFAULT_DEPS: RepairStartupDeps = {
  enabled: () => isRepairWorkerEnabled(),
  startWorker: startRepairReproduceWorker,
  startDispatch: startRepairDispatch,
  log: (message) => console.log(message),
};

/** The started worker and tick, or undefined when repairs are switched off. */
export function startRepairReproductions(
  overrides: Partial<RepairStartupDeps> = {},
): RepairReproductionHandles | undefined {
  const deps = { ...DEFAULT_DEPS, ...overrides };
  if (!deps.enabled()) {
    deps.log(
      '[Detector Worker] Repair reproductions off (set REPAIR_ATTEMPTS_ENABLED="true" to run them)',
    );
    return undefined;
  }
  const worker = deps.startWorker();
  const dispatch = deps.startDispatch();
  deps.log("[Detector Worker] Repair reproduction worker and dispatch tick started");
  return { worker, dispatch };
}
