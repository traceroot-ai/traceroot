/**
 * Starting repair reproductions and verifications in the detector worker: the BullMQ
 * workers that run them, only while REPAIR_ATTEMPTS_ENABLED is on, and the dispatch
 * tick, always. With
 * repairs off the tick enqueues nothing new; it only ends reproductions whose lease ran
 * out and blocks pending attempts, so a rollback never leaves one shown as running.
 *
 * The publication worker runs always, too: a publication cut off by a crash or by
 * the switch may already have written to GitHub, so it is reconciled (read and
 * recorded, nothing new written while off) rather than left publishing.
 */
import { startRepairPublishWorker } from "../processors/repair-publish-processor.js";
import { startRepairReproduceWorker } from "../processors/repair-reproduce-processor.js";
import { startRepairVerifyWorker } from "../processors/repair-verify-processor.js";
import { isRepairWorkerEnabled } from "./config.js";
import { startRepairDispatch } from "./dispatch.js";

export interface RepairReproductionHandles {
  /** Absent while repairs are switched off. */
  worker?: ReturnType<typeof startRepairReproduceWorker>;
  /** Absent while repairs are switched off. */
  verifyWorker?: ReturnType<typeof startRepairVerifyWorker>;
  /** Always running: it reconciles cut-off publications even while repairs are off. */
  publishWorker: ReturnType<typeof startRepairPublishWorker>;
  dispatch: ReturnType<typeof startRepairDispatch>;
}

export interface RepairStartupDeps {
  enabled: () => boolean;
  startWorker: () => NonNullable<RepairReproductionHandles["worker"]>;
  startVerifyWorker: () => NonNullable<RepairReproductionHandles["verifyWorker"]>;
  startPublishWorker: () => RepairReproductionHandles["publishWorker"];
  startDispatch: () => RepairReproductionHandles["dispatch"];
  log: (message: string) => void;
}

const DEFAULT_DEPS: RepairStartupDeps = {
  enabled: () => isRepairWorkerEnabled(),
  startWorker: startRepairReproduceWorker,
  startVerifyWorker: startRepairVerifyWorker,
  startPublishWorker: startRepairPublishWorker,
  startDispatch: startRepairDispatch,
  log: (message) => console.log(message),
};

/** The started tick and publication worker, and the other workers when repairs are switched on. */
export function startRepairReproductions(
  overrides: Partial<RepairStartupDeps> = {},
): RepairReproductionHandles {
  const deps = { ...DEFAULT_DEPS, ...overrides };
  const dispatch = deps.startDispatch();
  const publishWorker = deps.startPublishWorker();
  if (!deps.enabled()) {
    deps.log(
      '[Detector Worker] Repair attempts off (set REPAIR_ATTEMPTS_ENABLED="true" to reproduce, verify and publish them); the dispatch tick still ends expired leases and cut-off publications are reconciled',
    );
    return { dispatch, publishWorker };
  }
  const worker = deps.startWorker();
  const verifyWorker = deps.startVerifyWorker();
  deps.log(
    "[Detector Worker] Repair reproduction and verification workers and dispatch tick started",
  );
  return { worker, verifyWorker, publishWorker, dispatch };
}
