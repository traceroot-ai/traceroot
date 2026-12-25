/**
 * The detector service's entry point starts the repair evidence sweep unless its
 * switch is off, removes the sweep's schedule when it is off, and closes the sweep
 * on shutdown. Everything else the entry point starts is a stub here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sweep = vi.hoisted(() => ({
  worker: { name: "repair-evidence-worker" },
  start: vi.fn(),
  remove: vi.fn(async () => undefined),
  close: vi.fn(async () => undefined),
}));

// The last thing startup does; while it has not run, startup has not finished.
const initEmitter = vi.hoisted(() => vi.fn());

const closable = () => ({ close: vi.fn(async () => undefined) });

vi.mock("@traceroot/core", () => ({
  prisma: { project: { count: async () => 0 }, $disconnect: async () => undefined },
}));
vi.mock("../processors/detector-run-processor.js", () => ({ startDetectorRunWorker: closable }));
vi.mock("../processors/detector-rca-processor.js", () => ({ startDetectorRcaWorker: closable }));
vi.mock("../processors/detector-digest-processor.js", () => ({
  startDetectorDigestWorker: closable,
}));
vi.mock("../ee/signals/worker.js", () => ({ startSignalAssignWorker: closable }));
vi.mock("../detection/self-trace-emitter.js", () => ({
  initSelfTraceEmitter: initEmitter,
  shutdownSelfTraceEmitter: async () => undefined,
}));
vi.mock("../alerts/scheduler.js", () => ({
  isAlertsSchedulerEnabled: () => false,
  startAlertScheduler: () => undefined,
}));
vi.mock("../alerts/log.js", () => ({ logInfo: () => undefined }));
vi.mock("../notifications/alert-slack.js", () => ({ startAlertNotificationWorker: closable }));
vi.mock("../web-tick/web-tick.js", () => ({
  startWebTickWorker: closable,
  closeWebTickWorker: async () => undefined,
}));
vi.mock("../trace-ttl/trace-ttl.js", () => ({
  isTraceTtlSchedulerEnabled: () => false,
  removeTraceTtlScheduler: async () => undefined,
  startTraceTtlWorker: closable,
  closeTraceTtlWorker: async () => undefined,
}));
vi.mock("../trace-deletions/trace-deletions.js", () => ({
  isTraceDeletionSchedulerEnabled: () => false,
  removeTraceDeletionScheduler: async () => undefined,
  startTraceDeletionWorker: closable,
  closeTraceDeletionWorker: async () => undefined,
}));
// The real switch, so this checks the entry point against the switch's own rules.
vi.mock("../repair-evidence/repair-evidence.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../repair-evidence/repair-evidence.js")>()),
  startRepairEvidenceWorker: sweep.start,
  removeRepairEvidenceScheduler: sweep.remove,
  closeRepairEvidenceWorker: sweep.close,
}));
vi.mock("../scheduling/cron-tick.js", () => ({ drainCronTicks: async () => undefined }));
vi.mock("../repairs/startup.js", () => ({ startRepairReproductions: () => ({ dispatch: {} }) }));
vi.mock("../loops/config.js", () => ({ isLoopSchedulerEnabled: () => false }));
vi.mock("../loops/scheduler.js", () => ({
  closeLoopRunQueue: async () => undefined,
  startLoopScheduler: () => undefined,
}));
vi.mock("../processors/loop-run-processor.js", () => ({ startLoopRunWorker: closable }));

type Listener = (...args: unknown[]) => void;
let added: Listener[] = [];
let addedInt: Listener[] = [];

/** Load the entry point afresh and wait until its startup has finished, without failing. */
async function startEntryPoint() {
  const before = new Set([...process.listeners("SIGTERM"), ...process.listeners("SIGINT")]);
  vi.resetModules();
  await import("../detector-main.js");
  added = process.listeners("SIGTERM").filter((l) => !before.has(l)) as Listener[];
  addedInt = process.listeners("SIGINT").filter((l) => !before.has(l)) as Listener[];
  await vi.waitFor(() => expect(initEmitter).toHaveBeenCalledTimes(1));
  expect(process.exit).not.toHaveBeenCalled();
}

beforeEach(() => {
  sweep.start.mockReset().mockReturnValue(sweep.worker);
  sweep.remove.mockClear();
  sweep.close.mockClear();
  initEmitter.mockClear();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
});

afterEach(() => {
  for (const listener of added) process.removeListener("SIGTERM", listener);
  for (const listener of addedInt) process.removeListener("SIGINT", listener);
  added = [];
  addedInt = [];
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("detector service: repair evidence sweep", () => {
  it("starts the sweep when its switch is unset", async () => {
    vi.stubEnv("REPAIR_EVIDENCE_SCHEDULER_ENABLED", undefined);
    await startEntryPoint();
    expect(sweep.start).toHaveBeenCalledTimes(1);
    expect(sweep.remove).not.toHaveBeenCalled();
  });

  it("removes the sweep's schedule, and starts nothing, when switched off", async () => {
    vi.stubEnv("REPAIR_EVIDENCE_SCHEDULER_ENABLED", "false");
    await startEntryPoint();
    expect(sweep.remove).toHaveBeenCalledTimes(1);
    expect(sweep.start).not.toHaveBeenCalled();
  });

  it("closes the running sweep on shutdown", async () => {
    vi.stubEnv("REPAIR_EVIDENCE_SCHEDULER_ENABLED", "true");
    await startEntryPoint();
    expect(added).toHaveLength(1);
    added[0]("SIGTERM");
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalledWith(0));
    expect(sweep.close).toHaveBeenCalledWith(sweep.worker);
  });

  it("has nothing to close on shutdown when switched off", async () => {
    vi.stubEnv("REPAIR_EVIDENCE_SCHEDULER_ENABLED", "off");
    await startEntryPoint();
    added[0]("SIGTERM");
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalledWith(0));
    expect(sweep.close).not.toHaveBeenCalled();
  });
});
