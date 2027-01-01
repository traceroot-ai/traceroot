import { describe, expect, it, vi } from "vitest";
import type { Executor } from "../../executors/interface.js";
import { MAX_TIMEOUT_SECONDS } from "../../executors/timeout.js";
import { createBashTool } from "../sandbox.js";

function fakeExecutor() {
  return {
    isReady: () => true,
    init: vi.fn(),
    exec: vi.fn(async () => ({ stdout: "ok", stderr: "", code: 0 })),
  } as unknown as Executor & { exec: ReturnType<typeof vi.fn> };
}

/** The timeout the bash tool handed the executor for a model-supplied value. */
async function passedTimeout(timeout: number | undefined): Promise<number | undefined> {
  const executor = fakeExecutor();
  await createBashTool(executor).execute("call-1", { label: "t", command: "true", timeout });
  return (executor.exec.mock.calls[0][1] as { timeout?: number }).timeout;
}

describe("bash tool timeout", () => {
  it("passes a positive timeout through, fractions included", async () => {
    expect(await passedTimeout(90)).toBe(90);
    expect(await passedTimeout(0.5)).toBe(0.5);
  });

  // Every executor then applies its own default, so 0 means the same everywhere.
  it.each([undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    "passes no timeout when the model gives %s",
    async (timeout) => {
      expect(await passedTimeout(timeout)).toBeUndefined();
    },
  );

  it("caps a timeout too long for a Node timer", async () => {
    expect(await passedTimeout(2_147_484)).toBe(MAX_TIMEOUT_SECONDS);
    expect(await passedTimeout(1e12)).toBe(MAX_TIMEOUT_SECONDS);
  });
});
