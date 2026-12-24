import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  rememberExecutors,
  rememberCleanup,
  rememberLoopConsumer,
  rememberRepairReclaimer,
  closePreviousListener,
  registerSignalHandlers,
  rememberListener,
  type ReloadableListener,
} from "../hot-reload.js";
import { SandboxRegistry } from "../executors/registry.js";
import type { Executor } from "../executors/interface.js";

/** The slot the module hands across a `vite-node --watch` re-execution. */
const SLOT = "__traceRootAgentHotState";

function resetHotState(): void {
  delete (globalThis as Record<string, unknown>)[SLOT];
}

function fakeListener(closeError?: Error): ReloadableListener & {
  closed: () => number;
  connectionsClosed: () => number;
} {
  let closed = 0;
  let connectionsClosed = 0;
  return {
    close(callback?: (error?: Error) => void) {
      closed += 1;
      callback?.(closeError);
    },
    closeAllConnections() {
      connectionsClosed += 1;
    },
    closed: () => closed,
    connectionsClosed: () => connectionsClosed,
  };
}

beforeEach(resetHotState);

afterEach(() => {
  // Handlers a test registered are on the real process; drop them.
  registerSignalHandlers([], () => {});
  resetHotState();
  vi.restoreAllMocks();
});

describe("closePreviousListener", () => {
  it("shares concurrent reload cleanup without closing the next listener", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const cleanup = vi.fn(() => {
      entered();
      return pending;
    });
    const oldListener = fakeListener();
    const newListener = fakeListener();
    rememberCleanup(cleanup);
    rememberListener(oldListener);
    const first = closePreviousListener();
    await started;
    const second = closePreviousListener();
    expect(oldListener.closed()).toBe(0);
    expect(cleanup).toHaveBeenCalledTimes(1);
    rememberListener(newListener);
    finish();
    await Promise.all([first, second]);
    expect(oldListener.closed()).toBe(1);
    expect(newListener.closed()).toBe(0);
    await closePreviousListener();
    expect(newListener.closed()).toBe(1);
  });

  it("drains the previous generation's private workers once before closing its listener", async () => {
    const events: string[] = [];
    rememberCleanup(async () => {
      events.push("private workers");
      events.push("sessions");
    });
    rememberListener({
      close(callback) {
        events.push("listener");
        callback?.();
      },
    });
    await closePreviousListener();
    await closePreviousListener();
    expect(events).toEqual(["private workers", "sessions", "listener"]);
  });

  it("continues draining sessions after stopping the consumer rejects", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const destroy = vi.fn(async () => {});
    rememberLoopConsumer(async () => {
      throw new Error("consumer failed");
    });
    rememberExecutors({ destroyAll: destroy });
    await closePreviousListener();
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it("stops the previous Loop consumer once", async () => {
    const stop = vi.fn().mockResolvedValue(undefined);
    rememberLoopConsumer(stop);
    await closePreviousListener();
    await closePreviousListener();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("does nothing when no previous execution left a listener", async () => {
    await expect(closePreviousListener()).resolves.toBeUndefined();
  });

  it("closes the listener a previous execution remembered, dropping its connections", async () => {
    const listener = fakeListener();
    rememberListener(listener);

    await closePreviousListener();

    expect(listener.closed()).toBe(1);
    expect(listener.connectionsClosed()).toBe(1);
  });

  it("closes each listener once, so a second reload does not re-close a dead one", async () => {
    const listener = fakeListener();
    rememberListener(listener);

    await closePreviousListener();
    await closePreviousListener();

    expect(listener.closed()).toBe(1);
  });

  it("logs loudly when the close fails instead of leaving it silent", async () => {
    const error = new Error("EADDRINUSE");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    rememberListener(fakeListener(error));

    await closePreviousListener();

    expect(logged).toHaveBeenCalledWith(expect.stringContaining("stale code"), error);
  });

  it("tolerates a listener with no closeAllConnections (http2 servers have none)", async () => {
    let closed = 0;
    rememberListener({
      close(callback?: (error?: Error) => void) {
        closed += 1;
        callback?.();
      },
    });

    await closePreviousListener();

    expect(closed).toBe(1);
  });
});

describe("rememberExecutors", () => {
  it("destroys the previous execution's executors before the listener is closed", async () => {
    const destroy = vi.fn().mockResolvedValue(undefined);
    const executors = new SandboxRegistry({
      create: () => ({ destroy }) as unknown as Executor,
      idleTtlMs: 60_000,
    });
    executors.acquire("sess-1");
    rememberExecutors(executors);
    await closePreviousListener();
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(executors.size).toBe(0);
    // A second reload finds nothing to destroy.
    await closePreviousListener();
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it("closes each generation's client after its executors and only once", async () => {
    const events: string[] = [];
    for (const generation of [1, 2, 3]) {
      rememberCleanup(async () => {
        events.push(`drain-${generation}`);
        events.push(`close-${generation}`);
      });
      await closePreviousListener();
      await closePreviousListener();
    }
    expect(events).toEqual(["drain-1", "close-1", "drain-2", "close-2", "drain-3", "close-3"]);
  });

  it("closes the old client even when executor destruction rejects", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const close = vi.fn(async () => {});
    rememberCleanup(async () => {
      try {
        throw new Error("teardown");
      } finally {
        await close();
      }
    });
    await closePreviousListener();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("logs a teardown that fails instead of aborting the reload", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    rememberExecutors({ destroyAll: vi.fn().mockRejectedValue(new Error("docker is gone")) });
    await expect(closePreviousListener()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith(
      "[Agent] Failed to destroy the previous execution's executors:",
      expect.any(Error),
    );
    error.mockRestore();
  });
});

describe("rememberRepairReclaimer", () => {
  it("stops the previous execution's reclaimer once", async () => {
    const stop = vi.fn();
    rememberRepairReclaimer(stop);
    await closePreviousListener();
    await closePreviousListener();
    expect(stop).toHaveBeenCalledTimes(1);
  });
});

describe("registerSignalHandlers", () => {
  it("registers a handler per signal", () => {
    const onSignal = vi.fn();
    registerSignalHandlers(["SIGUSR2"], onSignal);

    process.emit("SIGUSR2", "SIGUSR2");

    expect(onSignal).toHaveBeenCalledWith("SIGUSR2");
  });

  it("removes the previous execution's handlers so a reload does not stack them", () => {
    const first = vi.fn();
    registerSignalHandlers(["SIGUSR2"], first);
    const second = vi.fn();
    registerSignalHandlers(["SIGUSR2"], second);

    process.emit("SIGUSR2", "SIGUSR2");

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});
