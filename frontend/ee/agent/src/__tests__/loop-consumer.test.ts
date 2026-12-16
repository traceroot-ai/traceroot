import { afterEach, describe, expect, it, vi } from "vitest";

const { claim, heartbeat, store, execute, release, finalize } = vi.hoisted(() => ({
  claim: vi.fn(),
  heartbeat: vi.fn(),
  store: vi.fn(),
  execute: vi.fn(),
  release: vi.fn(),
  finalize: vi.fn(),
}));
vi.mock("@traceroot/core", () => ({ prisma: {} }));
vi.mock("@traceroot/core/loops", () => ({
  claimNextLoopAttempt: claim,
  heartbeatLoopAttempt: heartbeat,
  releaseUnstartedLoopAttempt: release,
  finalizeLoopUsage: finalize,
  storeLoopAttemptResult: store,
}));
vi.mock("../loop-run-route.js", () => ({ executeDurableLoopTurn: execute }));
import { startLoopConsumer } from "../loop-consumer.js";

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

  it("executes and stores the claimed attempt", async () => {
    process.env.LOOP_DURABLE_EXECUTION = "true";
    const identity = {
      runId: "run",
      loopId: "loop",
      projectId: "project",
      sessionId: "session",
      attempt: 1,
      owner: "owner",
    };
    const deadline = new Date(Date.now() + 60_000);
    claim
      .mockResolvedValueOnce({ identity, deadline, model: null, provider: null, source: null })
      .mockResolvedValue(null);
    execute.mockResolvedValue({ status: "submitted" });
    store.mockResolvedValue(true);
    const stop = startLoopConsumer();
    await vi.waitFor(() =>
      expect(store).toHaveBeenCalledWith({}, identity, { status: "submitted" }),
    );
    expect(finalize).toHaveBeenCalledWith({}, identity);
    expect(execute).toHaveBeenCalledWith(
      identity,
      deadline,
      null,
      null,
      null,
      expect.any(AbortSignal),
    );
    stop();
  });

  it("settles usage when execution throws", async () => {
    process.env.LOOP_DURABLE_EXECUTION = "true";
    const identity = {
      runId: "run",
      loopId: "loop",
      projectId: "project",
      sessionId: "session",
      attempt: 1,
      owner: "owner",
    };
    claim
      .mockResolvedValueOnce({
        identity,
        deadline: new Date(Date.now() + 60_000),
        model: null,
        provider: null,
        source: null,
      })
      .mockResolvedValue(null);
    execute.mockRejectedValueOnce(new Error("execution failed"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const stop = startLoopConsumer();
    await vi.waitFor(() => expect(finalize).toHaveBeenCalledWith({}, identity));
    expect(store).not.toHaveBeenCalled();
    await stop();
    logged.mockRestore();
  });

  it("releases a claim that completes after shutdown before disconnecting", async () => {
    process.env.LOOP_DURABLE_EXECUTION = "true";
    const identity = {
      runId: "run",
      loopId: "loop",
      projectId: "project",
      sessionId: "session",
      attempt: 1,
      owner: "owner",
    };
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
    finishClaim({
      identity,
      deadline: new Date(Date.now() + 60_000),
      model: null,
      provider: null,
      source: null,
    });
    await shutdown;
    expect(release).toHaveBeenCalledWith({}, identity);
    expect(execute).not.toHaveBeenCalled();
  });

  it("waits for an aborted execution and usage settlement during shutdown", async () => {
    process.env.LOOP_DURABLE_EXECUTION = "true";
    const identity = {
      runId: "run",
      loopId: "loop",
      projectId: "project",
      sessionId: "session",
      attempt: 1,
      owner: "owner",
    };
    claim
      .mockResolvedValueOnce({
        identity,
        deadline: new Date(Date.now() + 60_000),
        model: null,
        provider: null,
        source: null,
      })
      .mockResolvedValue(null);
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
    expect(finalize).toHaveBeenCalledWith({}, identity);
    expect(store).not.toHaveBeenCalled();
  });

  it.each(["heartbeat", "deadline", "shutdown"])(
    "aborts on %s without storing a result",
    async (reason) => {
      vi.useFakeTimers();
      process.env.LOOP_DURABLE_EXECUTION = "true";
      const identity = {
        runId: "run",
        loopId: "loop",
        projectId: "project",
        sessionId: "session",
        attempt: 1,
        owner: "owner",
      };
      const deadline = new Date(Date.now() + (reason === "deadline" ? 5_000 : 60_000));
      claim
        .mockResolvedValueOnce({ identity, deadline, model: null, provider: null, source: null })
        .mockResolvedValue(null);
      heartbeat.mockResolvedValue(false);
      let signal: AbortSignal | undefined;
      execute.mockImplementation(
        (_identity, _deadline, _model, _provider, _source, abortSignal: AbortSignal) => {
          signal = abortSignal;
          return new Promise((resolve) =>
            abortSignal.addEventListener("abort", () => resolve({ status: "error" })),
          );
        },
      );
      const stop = startLoopConsumer();
      await vi.advanceTimersByTimeAsync(0);
      expect(signal?.aborted).toBe(false);
      if (reason === "shutdown") stop();
      else await vi.advanceTimersByTimeAsync(reason === "deadline" ? 5_000 : 10_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(signal?.aborted).toBe(true);
      expect(store).not.toHaveBeenCalled();
      stop();
    },
  );
});
