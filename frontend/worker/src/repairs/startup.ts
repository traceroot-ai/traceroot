/**
 * Starting repair reproductions and verifications in the detector worker: the BullMQ
 * workers that run them, only while REPAIR_ATTEMPTS_ENABLED is on, and the dispatch
 * tick, always. With
 * repairs off the tick enqueues nothing; it only ends reproductions whose lease ran
 * out and blocks pending attempts, so a rollback never leaves one shown as running.
 */
import { startRepairReproduceWorker } from "../processors/repair-reproduce-processor.js";
import { startRepairVerifyWorker } from "../processors/repair-verify-processor.js";
import { isRepairWorkerEnabled } from "./config.js";
import { startRepairDispatch } from "./dispatch.js";

export interface RepairReproductionHandles {
  /** Absent while repairs are switched off. */
  worker?: ReturnType<typeof startRepairReproduceWorker>;
  /** Absent while repairs are switched off. */
  verifyWorker?: ReturnType<typeof startRepairVerifyWorker>;
  dispatch: ReturnType<typeof startRepairDispatch>;
}

export interface RepairStartupDeps {
  enabled: () => boolean;
  startWorker: () => NonNullable<RepairReproductionHandles["worker"]>;
  startVerifyWorker: () => NonNullable<RepairReproductionHandles["verifyWorker"]>;
  startDispatch: () => RepairReproductionHandles["dispatch"];
  log: (message: string) => void;
}

const DEFAULT_DEPS: RepairStartupDeps = {
  enabled: () => isRepairWorkerEnabled(),
  startWorker: startRepairReproduceWorker,
  startVerifyWorker: startRepairVerifyWorker,
  startDispatch: startRepairDispatch,
  log: (message) => console.log(message),
};

/** The started tick, and the worker when repairs are switched on. */
export function startRepairReproductions(
  overrides: Partial<RepairStartupDeps> = {},
): RepairReproductionHandles {
  const deps = { ...DEFAULT_DEPS, ...overrides };
  const dispatch = deps.startDispatch();
  if (!deps.enabled()) {
    deps.log(
      '[Detector Worker] Repair reproductions off (set REPAIR_ATTEMPTS_ENABLED="true" to run them); the dispatch tick still ends expired leases',
    );
    return { dispatch };
  }
  const worker = deps.startWorker();
  const verifyWorker = deps.startVerifyWorker();
  deps.log(
    "[Detector Worker] Repair reproduction and verification workers and dispatch tick started",
  );
  return { worker, verifyWorker, dispatch };
}
