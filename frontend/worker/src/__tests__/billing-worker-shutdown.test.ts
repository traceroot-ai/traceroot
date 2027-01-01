import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// The billing job reports overage to Stripe and then saves what it reported.
// A SIGTERM that exits between the two leaves Stripe holding units the database
// never recorded, and the next hourly run bills them again. So shutdown waits
// for the running job, up to a bound, before it closes anything.

type CronHandler = () => Promise<void> | void;

const mocks = vi.hoisted(() => ({
  cronSchedule: vi.fn((_expression: string, _handler: () => Promise<void> | void) => ({
    stop: vi.fn(),
  })),
  runBillingJob: vi.fn(),
  closeClickHouseClient: vi.fn(),
  disconnect: vi.fn(),
}));

vi.mock("node-cron", () => ({
  default: {
    schedule: (expression: string, handler: CronHandler) => mocks.cronSchedule(expression, handler),
  },
}));

vi.mock("@traceroot/core", () => ({
  prisma: { project: { count: async () => 1 }, $disconnect: mocks.disconnect },
  syncStandardPrices: async () => {},
}));

vi.mock("../ee/billing/index.js", () => ({
  runBillingJob: mocks.runBillingJob,
  closeClickHouseClient: mocks.closeClickHouseClient,
}));

type JobOptions = { shouldStop?: () => boolean } | undefined;

const signalHandlers = new Map<string, () => void>();
let exit: ReturnType<typeof vi.fn>;

/** Boots the worker entry point and returns its cron callback. */
async function bootWorker(): Promise<CronHandler> {
  await import("../index.js");
  await vi.waitFor(() => expect(mocks.cronSchedule).toHaveBeenCalledTimes(1));
  return mocks.cronSchedule.mock.calls[0][1];
}

function blockedJob(): { release: () => void } {
  let release = () => {};
  mocks.runBillingJob.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  return { release: () => release() };
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  signalHandlers.clear();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(process, "on").mockImplementation(((signal: string, handler: () => void) => {
    signalHandlers.set(signal, handler);
    return process;
  }) as typeof process.on);
  exit = vi.fn();
  vi.spyOn(process, "exit").mockImplementation(exit as unknown as typeof process.exit);
  mocks.closeClickHouseClient.mockResolvedValue(undefined);
  mocks.disconnect.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("billing worker shutdown", () => {
  it("waits for the running billing job before disconnecting and exiting", async () => {
    const job = blockedJob();
    const runScheduledJob = await bootWorker();
    void runScheduledJob();
    await vi.waitFor(() => expect(mocks.runBillingJob).toHaveBeenCalledTimes(1));

    signalHandlers.get("SIGTERM")!();
    // Long enough for an unguarded shutdown to have disconnected and exited.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mocks.disconnect).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();

    job.release();
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(mocks.disconnect).toHaveBeenCalledTimes(1);
  });

  it("tells the running job to stop once shutdown begins", async () => {
    const job = blockedJob();
    const runScheduledJob = await bootWorker();
    void runScheduledJob();
    await vi.waitFor(() => expect(mocks.runBillingJob).toHaveBeenCalledTimes(1));
    const options = mocks.runBillingJob.mock.calls[0][0] as JobOptions;
    expect(options?.shouldStop?.()).toBe(false);

    signalHandlers.get("SIGTERM")!();

    expect(options?.shouldStop?.()).toBe(true);
    job.release();
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
  });

  it("exits anyway when the job outlasts the drain bound", async () => {
    blockedJob();
    const runScheduledJob = await bootWorker();
    void runScheduledJob();
    await vi.waitFor(() => expect(mocks.runBillingJob).toHaveBeenCalledTimes(1));

    vi.useFakeTimers();
    signalHandlers.get("SIGTERM")!();
    await vi.advanceTimersByTimeAsync(49_999);
    expect(exit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
  });

  it("exits at once when no job is running", async () => {
    await bootWorker();

    signalHandlers.get("SIGTERM")!();

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(mocks.runBillingJob).not.toHaveBeenCalled();
  });
});
