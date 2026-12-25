import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { runAgent, type AgentEventHandler } from "../agent.js";
import { AGENT_SHUTDOWN_SKIP_REASON, PendingDecisions } from "../pending-decisions.js";
import {
  claimRun,
  drainActiveRuns,
  releaseRun,
  runAgentStream,
  waitForRunToSettle,
  type AgentRunStream,
} from "../run-stream.js";

vi.mock("../agent.js", () => ({
  runAgent: vi.fn(),
}));

const mockedRunAgent = vi.mocked(runAgent);

// Every id a test claims, released afterwards so activeRuns never leaks.
const claimed = new Set<string>();
function claim(id: string): void {
  expect(claimRun(id)).toBe(true);
  claimed.add(id);
}

afterEach(() => {
  for (const id of claimed) releaseRun(id);
  claimed.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function park(decisions: PendingDecisions, sessionId: string) {
  return decisions.park({ sessionId, toolCallId: "tc-1", toolName: "create_detector", args: {} });
}

/** Tracks whether a promise has settled, without awaiting it. */
function track<T>(promise: Promise<T>) {
  const state: { settled: boolean; value?: T } = { settled: false };
  void promise.then((value) => {
    state.settled = true;
    state.value = value;
  });
  return state;
}

describe("drainActiveRuns", () => {
  it("resolves true at once without aborting when no run is in flight", async () => {
    const abort = vi.fn();
    await expect(drainActiveRuns(abort, 1_000, new PendingDecisions())).resolves.toBe(true);
    expect(abort).not.toHaveBeenCalled();
  });

  it("aborts a run, skips its parked decision, and resolves true once it releases", async () => {
    vi.useFakeTimers();
    const decisions = new PendingDecisions();
    claim("drain-one");
    const parked = park(decisions, "drain-one");
    const abort = vi.fn((id: string) => releaseRun(id));

    await expect(drainActiveRuns(abort, 1_000, decisions)).resolves.toBe(true);

    expect(abort).toHaveBeenCalledWith("drain-one");
    await expect(parked.outcome).resolves.toEqual({
      action: "skip",
      reason: AGENT_SHUTDOWN_SKIP_REASON,
    });
    expect(decisions.pendingCount("drain-one")).toBe(0);
  });

  it("tears down the run's confirmation channel so a later confirm cannot park", async () => {
    vi.useFakeTimers();
    const decisions = new PendingDecisions();
    claim("drain-channel");
    const channel = { userId: "u1", emit: () => {}, keepalive: () => {} };
    decisions.registerChannel("drain-channel", channel);

    await expect(drainActiveRuns((id) => releaseRun(id), 1_000, decisions)).resolves.toBe(true);

    expect(decisions.channelFor("drain-channel")).toBeUndefined();
  });

  it("resolves false at the deadline when a run never releases", async () => {
    vi.useFakeTimers();
    claim("drain-stuck");
    const abort = vi.fn();
    const result = track(drainActiveRuns(abort, 1_000, new PendingDecisions()));

    await vi.advanceTimersByTimeAsync(999);
    expect(result.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toEqual({ settled: true, value: false });
    expect(abort).toHaveBeenCalledWith("drain-stuck");
  });

  it("waits on every run against one shared deadline, not one per session", async () => {
    vi.useFakeTimers();
    claim("drain-slow");
    claim("drain-forever");
    const abort = vi.fn((id: string) => {
      if (id === "drain-slow") setTimeout(() => releaseRun(id), 600);
    });
    const result = track(drainActiveRuns(abort, 1_000, new PendingDecisions()));

    await vi.advanceTimersByTimeAsync(600);
    expect(result.settled).toBe(false);
    // Sequential waits would run to 1600 ms here; the shared deadline ends at 1000.
    await vi.advanceTimersByTimeAsync(400);
    expect(result).toEqual({ settled: true, value: false });
    expect(abort).toHaveBeenCalledTimes(2);
  });

  it("still aborts and waits on the others when one abort throws", async () => {
    vi.useFakeTimers();
    const decisions = new PendingDecisions();
    claim("drain-throws");
    claim("drain-ok");
    const parkedThrows = park(decisions, "drain-throws");
    const parkedOk = park(decisions, "drain-ok");
    const abort = vi.fn((id: string) => {
      if (id === "drain-throws") throw new Error("abort failed");
      releaseRun(id);
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const drain = drainActiveRuns(abort, 1_000, decisions);
    const result = track(drain);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(result).toEqual({ settled: true, value: false });
    await expect(drain).resolves.toBe(false);
    expect(abort).toHaveBeenCalledWith("drain-throws");
    expect(abort).toHaveBeenCalledWith("drain-ok");
    // Both sessions' parked decisions are released, the throwing one included:
    // a decision left parked would hold that run open until the process dies.
    for (const parked of [parkedOk, parkedThrows]) {
      await expect(parked.outcome).resolves.toEqual({
        action: "skip",
        reason: AGENT_SHUTDOWN_SKIP_REASON,
      });
    }
  });

  it("leaves a run claimed after the snapshot alone", async () => {
    vi.useFakeTimers();
    claim("drain-early");
    const abort = vi.fn((id: string) => {
      if (id === "drain-early") {
        claim("drain-late");
        releaseRun(id);
      }
    });

    await expect(drainActiveRuns(abort, 1_000, new PendingDecisions())).resolves.toBe(true);
    expect(abort).toHaveBeenCalledTimes(1);
    expect(abort).not.toHaveBeenCalledWith("drain-late");
  });
  it("still aborts and releases the others when one session's release throws", async () => {
    vi.useFakeTimers();
    const decisions = new PendingDecisions();
    claim("drain-release-throws");
    claim("drain-release-ok");
    const parkedOk = park(decisions, "drain-release-ok");
    const release = decisions.releaseSession.bind(decisions);
    vi.spyOn(decisions, "releaseSession").mockImplementation((id, reason) => {
      if (id === "drain-release-throws") throw new Error("release failed");
      return release(id, reason);
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const abort = vi.fn((id: string) => releaseRun(id));

    await expect(drainActiveRuns(abort, 1_000, decisions)).resolves.toBe(true);
    expect(abort).toHaveBeenCalledTimes(2);
    await expect(parkedOk.outcome).resolves.toEqual({
      action: "skip",
      reason: AGENT_SHUTDOWN_SKIP_REASON,
    });
  });

  it("settles on the drained run, not a successor that reclaims the same session", async () => {
    vi.useFakeTimers();
    claim("drain-reclaimed");
    const abort = vi.fn((id: string) => {
      setTimeout(() => {
        releaseRun(id);
        // A new turn claims the id as soon as the old one is gone.
        expect(claimRun(id)).toBe(true);
      }, 100);
    });
    const result = track(drainActiveRuns(abort, 1_000, new PendingDecisions()));

    await vi.advanceTimersByTimeAsync(100);
    expect(result).toEqual({ settled: true, value: true });
  });

  it("keeps waiting after a concurrent delete's shorter wait on the same session times out", async () => {
    vi.useFakeTimers();
    claim("drain-and-delete");
    // The delete route's wait and the drain share runSettledWaiters: the
    // delete's timeout must not drop the drain's waiter with it.
    const deleteWait = track(waitForRunToSettle("drain-and-delete", 100));
    const drain = track(
      drainActiveRuns(
        (id) => void setTimeout(() => releaseRun(id), 500),
        1_000,
        new PendingDecisions(),
      ),
    );

    await vi.advanceTimersByTimeAsync(100);
    expect(deleteWait).toEqual({ settled: true, value: false });
    expect(drain.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(400);
    expect(drain).toEqual({ settled: true, value: true });
  });
});

describe("drainActiveRuns with a live runAgentStream", () => {
  it("persists the usage accumulated so far before resolving true", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const decisions = new PendingDecisions();
    let abortRun: () => void = () => {};
    mockedRunAgent.mockImplementation(async (_agent, _msg, handler: AgentEventHandler) => {
      handler.onEvent({
        type: "message_end",
        message: {
          model: "m1",
          provider: "p",
          usage: { input: 3, output: 2, cost: { total: 0.5 } },
        },
      } as unknown as AgentEvent);
      // Mid-turn: wait for the shutdown's abort, as agent.abort() would end the loop.
      await new Promise<void>((resolve) => {
        abortRun = resolve;
      });
      handler.onError(new Error("aborted"));
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const appendMessage = vi.fn(async () => ({}) as never);
    const stream: AgentRunStream = {
      writeSSE: async () => {},
      write: async () => {},
      onAbort: () => {},
    };

    claim("drain-e2e");
    const run = runAgentStream(stream, {
      agent: {} as never,
      message: "investigate",
      sessionId: "drain-e2e",
      channelUserId: "",
      isByok: false,
      sessionManager: { appendMessage },
      attribution: { turnKind: "rca_execution" as const },
      decisions,
    });
    await vi.waitFor(() => expect(mockedRunAgent).toHaveBeenCalled());

    await expect(drainActiveRuns(() => abortRun(), 5_000, decisions)).resolves.toBe(true);

    const usageRows = appendMessage.mock.calls.map((call) => (call as unknown[])[4]);
    expect(usageRows).toContainEqual(
      expect.objectContaining({ inputTokens: 3, outputTokens: 2, cost: 0.5 }),
    );
    await run;
  });
});

describe("drainActiveRuns against pi's abort semantics", () => {
  // pi's Agent.abort() only aborts an activeRun: called while the agent is
  // idle it is a no-op. The message route claims the session, then awaits
  // getOrCreateAgent / appendMessage / updateSessionTitle before the prompt
  // starts, so a drain landing in that window must stop the run some other way.
  it("stops a run whose drain abort landed before its prompt started", async () => {
    mockedRunAgent.mockClear();
    vi.spyOn(console, "log").mockImplementation(() => {});
    let controller: AbortController | undefined;
    const agent = {
      abort: () => controller?.abort(),
      prompt: () =>
        new Promise<void>((resolve) => {
          controller = new AbortController();
          controller.signal.addEventListener("abort", () => resolve());
        }),
    };
    mockedRunAgent.mockImplementation(async (a, _msg, handler: AgentEventHandler) => {
      await (a as unknown as typeof agent).prompt();
      await handler.onDone();
    });
    const stream: AgentRunStream = {
      writeSSE: async () => {},
      write: async () => {},
      onAbort: () => {},
    };

    claim("drain-pre-prompt");
    const drain = drainActiveRuns(() => agent.abort(), 50, new PendingDecisions());
    // The route reaches runAgentStream only after its awaits, i.e. after the abort.
    const run = runAgentStream(stream, {
      agent: agent as never,
      message: "hi",
      sessionId: "drain-pre-prompt",
      channelUserId: "",
      isByok: false,
      sessionManager: { appendMessage: vi.fn(async () => ({}) as never) },
      attribution: { turnKind: "chat" as const },
    });
    try {
      await expect(drain).resolves.toBe(true);
      expect(mockedRunAgent).not.toHaveBeenCalled();
    } finally {
      agent.abort();
      await run;
    }
  });
});
