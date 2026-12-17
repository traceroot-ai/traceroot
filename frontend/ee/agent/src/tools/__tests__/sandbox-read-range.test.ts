import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Executor } from "../../executors/interface.js";
import { createReadTool } from "../sandbox.js";

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sandbox-read-range-"));
  writeFileSync(join(dir, "five.txt"), "l1\nl2\nl3\nl4\nl5\n");
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

// Runs the tool's shell commands for real, so offset and limit handling
// goes through the host's tail/cat.
function shellExecutor(): Executor {
  return {
    init: vi.fn(async () => {}),
    isReady: () => true,
    getWorkspacePath: () => dir,
    exec: vi.fn(async (command: string) => {
      try {
        const stdout = execFileSync("bash", ["-c", command], { cwd: dir }).toString();
        return { stdout, stderr: "", code: 0 };
      } catch (error) {
        const e = error as { status?: number; stdout?: Buffer; stderr?: Buffer };
        return {
          stdout: e.stdout?.toString() ?? "",
          stderr: e.stderr?.toString() ?? "",
          code: e.status ?? 1,
        };
      }
    }),
    writeFile: vi.fn(async () => {}),
    readFile: vi.fn(async () => ""),
    destroy: vi.fn(async () => {}),
    hasNativeGit: () => true,
    cloneRepo: vi.fn(async () => {}),
  } as unknown as Executor;
}

async function read(params: { offset?: number; limit?: number }): Promise<string> {
  const tool = createReadTool(shellExecutor());
  const result = await tool.execute("call_1", {
    label: "read",
    path: join(dir, "five.txt"),
    ...params,
  });
  return (result.content[0] as { text: string }).text;
}

describe("createReadTool offset and limit validation", () => {
  it("rejects a negative limit instead of dropping lines from the end", async () => {
    await expect(read({ limit: -1 })).rejects.toThrow(
      "limit must be a positive whole number, got -1",
    );
    await expect(read({ offset: 2, limit: -2 })).rejects.toThrow(
      "limit must be a positive whole number, got -2",
    );
  });

  it("rejects a zero limit instead of returning no lines", async () => {
    await expect(read({ limit: 0 })).rejects.toThrow(
      "limit must be a positive whole number, got 0",
    );
  });

  it("rejects a fractional limit instead of reporting fractional line counts", async () => {
    await expect(read({ limit: 1.5 })).rejects.toThrow(
      "limit must be a positive whole number, got 1.5",
    );
  });

  it("rejects a fractional offset with a clear message instead of a tail error", async () => {
    await expect(read({ offset: 2.5 })).rejects.toThrow(
      "offset must be a positive whole number, got 2.5",
    );
  });

  it("keeps reading normally with whole-number offset and limit", async () => {
    for (const [params, kept, dropped] of [
      [{ offset: 2, limit: 2 }, ["l2", "l3"], ["l1", "l4", "l5"]],
      [{ limit: 2 }, ["l1", "l2"], ["l3", "l4", "l5"]],
    ] as const) {
      const text = await read(params);
      const shown = text.split("\n\n[")[0].split("\n");
      expect(shown).toEqual(kept);
      for (const line of dropped) expect(shown).not.toContain(line);
    }
    expect(await read({ offset: -3 })).toContain("l1\nl2");
    expect(await read({})).toContain("l1\nl2\nl3\nl4\nl5");
  });

  it("reports the invalid range even when the file does not exist", async () => {
    const tool = createReadTool(shellExecutor());
    await expect(
      tool.execute("call_2", { label: "read", path: join(dir, "missing.txt"), limit: -1 }),
    ).rejects.toThrow("limit must be a positive whole number, got -1");
  });
});
