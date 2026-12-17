import { afterEach, describe, expect, it, vi } from "vitest";

const { claim, heartbeat, store, execute, release } = vi.hoisted(() => ({
  claim: vi.fn(),
  heartbeat: vi.fn(),
  store: vi.fn(),
  execute: vi.fn(),
  release: vi.fn(),
}));
vi.mock("@traceroot/core", () => ({ prisma: {} }));
vi.mock("@traceroot/core/loops", () => ({
  claimNextLoopAttempt: claim,
  heartbeatLoopAttempt: heartbeat,
  releaseLoopAttempt: release,
  storeLoopAttemptResult: store,
}));
vi.mock("../loop-run-route.js", () => ({ executeDurableLoopTurn: execute }));
import { isDurableLoopExecutionEnabled, startLoopConsumer } from "../loop-consumer.js";

const job = (deadline = new Date(Date.now() + 60_000)) => ({
  owner: "owner",
  runId: "run",
  loopId: "loop",
  projectId: "project",
  sessionId: "session",
  deadline,
  model: null,
  provider: null,
  source: null,
});

afterEach(() => {
  delete process.env.LOOP_DURABLE_EXECUTION;
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("durable Loop consumer", () => {
  it("does not claim work by default", () => {
    startLoopConsumer()();
    expect(claim).not.toHaveBeenCalled();
  });

  it.each([
    ["true", true],
    [" ON ", true],
    ["1", true],
    ["Yes", true],
    ["false", false],
    ["", false],
    [undefined, false],
  ])("reads LOOP_DURABLE_EXECUTION=%j as %s", (value, enabled) => {
    expect(isDurableLoopExecutionEnabled(value)).toBe(enabled);
  });

  it("executes and stores the claimed attempt", async () => {
    process.env.LOOP_DURABLE_EXECUTION = "true";
    const claimed = job();
    claim.mockResolvedValueOnce(claimed).mockResolvedValue(null);
    execute.mockResolvedValue({ status: "submitted" });
    store.mockResolvedValue(true);
    const stop = startLoopConsumer();
    await vi.waitFor(() =>
      expect(store).toHaveBeenCalledWith({}, "owner", { status: "submitted" }),
    );
    expect(execute).toHaveBeenCalledWith(claimed, expect.any(AbortSignal));
    await stop();
  });

  it("logs a failed execution without storing a result", async () => {
    process.env.LOOP_DURABLE_EXECUTION = "true";
    claim.mockResolvedValueOnce(job()).mockResolvedValue(null);
    const failure = new Error("execution failed");
    execute.mockRejectedValueOnce(failure);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const stop = startLoopConsumer();
    await vi.waitFor(() => expect(logged).toHaveBeenCalledWith(expect.any(String), failure));
    expect(store).not.toHaveBeenCalled();
    await stop();
    logged.mockRestore();
  });

  it("releases a claim that completes after shutdown", async () => {
    process.env.LOOP_DURABLE_EXECUTION = "true";
    let finishClaim!: (value: unknown) => void;
    claim
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishClaim = resolve;
          }),
      )
      .mockResolvedValue(null);
    release.mockResolvedValue(true);
    const stop = startLoopConsumer();
    let stopped = false;
    const shutdown = stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    finishClaim(job());
    await shutdown;
    expect(release).toHaveBeenCalledWith({}, "owner");
    expect(execute).not.toHaveBeenCalled();
  });

  it("waits for an aborted execution during shutdown", async () => {
    process.env.LOOP_DURABLE_EXECUTION = "true";
    claim.mockResolvedValueOnce(job()).mockResolvedValue(null);
    let finish!: () => void;
    execute.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ status: "error" });
        }),
    );
    const stop = startLoopConsumer();
    await vi.waitFor(() => expect(finish).toBeDefined());
    let stopped = false;
    const shutdown = stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    finish();
    await shutdown;
    expect(store).not.toHaveBeenCalled();
  });

  it.each(["heartbeat", "deadline", "shutdown"])(
    "aborts on %s without storing a result",
    async (reason) => {
      vi.useFakeTimers();
      process.env.LOOP_DURABLE_EXECUTION = "true";
      const deadline = new Date(Date.now() + (reason === "deadline" ? 5_000 : 60_000));
      claim.mockResolvedValueOnce(job(deadline)).mockResolvedValue(null);
      heartbeat.mockResolvedValue(false);
      let signal: AbortSignal | undefined;
      execute.mockImplementation((_job, abortSignal: AbortSignal) => {
        signal = abortSignal;
        return new Promise((resolve) =>
          abortSignal.addEventListener("abort", () => resolve({ status: "error" })),
        );
      });
      const stop = startLoopConsumer();
      await vi.advanceTimersByTimeAsync(0);
      expect(signal?.aborted).toBe(false);
      if (reason === "shutdown") void stop();
      else await vi.advanceTimersByTimeAsync(reason === "deadline" ? 5_000 : 10_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(signal?.aborted).toBe(true);
      expect(store).not.toHaveBeenCalled();
      await stop();
    },
  );
});
