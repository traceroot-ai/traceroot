import { afterEach, describe, expect, it, vi } from "vitest";
import { createCleanup } from "../cleanup.js";

afterEach(() => vi.useRealTimers());

describe("generation cleanup", () => {
  it("settles other drains before finalizers after one drain fails", async () => {
    let finish!: () => void;
    const session = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const closeClient = vi.fn(async () => {});
    const cleanup = createCleanup(
      {
        clones: async () => {
          throw new Error("clone drain failed");
        },
        sessions: () => session,
      },
      { client: closeClient },
    );
    const result = cleanup();
    const rejected = expect(result).rejects.toThrow("Agent cleanup was not confirmed");
    await new Promise((resolve) => setImmediate(resolve));
    expect(closeClient).not.toHaveBeenCalled();
    finish();
    await rejected;
    expect(closeClient).toHaveBeenCalledTimes(1);
  });

  it("shares an ongoing drain between shutdown and reload", async () => {
    let finish!: () => void;
    const destroy = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const close = vi.fn(async () => {});
    const cleanup = createCleanup({ sessions: destroy }, { client: close });
    const first = cleanup();
    expect(cleanup()).toBe(first);
    await Promise.resolve();
    expect(close).not.toHaveBeenCalled();
    finish();
    await first;
    await cleanup();
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("runs every finalizer after a hung or synchronously failing drain", async () => {
    vi.useFakeTimers();
    const close = vi.fn(async () => {
      throw new Error("client failed");
    });
    const disconnect = vi.fn(async () => {});
    const cleanup = createCleanup(
      {
        consumer: () => new Promise(() => {}),
        sessions: () => {
          throw new Error("destroy failed");
        },
      },
      { client: close, database: disconnect },
      10,
    );
    const rejected = expect(cleanup()).rejects.toThrow("Agent cleanup was not confirmed");
    await vi.advanceTimersByTimeAsync(10);
    await rejected;
    expect(close).toHaveBeenCalledTimes(1);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
