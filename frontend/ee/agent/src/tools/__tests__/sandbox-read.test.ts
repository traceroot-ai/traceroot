import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Executor } from "../../executors/interface.js";
import { createReadTool } from "../sandbox.js";

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sandbox-read-"));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

// Runs the tool's shell commands for real, so line counting uses the host's wc/awk.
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

async function read(params: { path: string; offset?: number; limit?: number }): Promise<string> {
  const tool = createReadTool(shellExecutor());
  const result = await tool.execute("call_1", { label: "read", ...params });
  return (result.content[0] as { text: string }).text;
}

function file(name: string, content: string): string {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

describe("createReadTool line counts", () => {
  it("does not report an extra line after the last line of a newline-terminated file", async () => {
    const path = file("three.txt", "a\nb\nc\n");
    expect(await read({ path, offset: 3, limit: 1 })).toBe("c");
    expect(await read({ path, limit: 3 })).toBe("a\nb\nc");
  });

  it("reports the real total when a long newline-terminated file is truncated", async () => {
    const content = Array.from({ length: 2500 }, (_, i) => "line" + (i + 1)).join("\n") + "\n";
    const path = file("many.txt", content);
    const text = await read({ path });
    expect(text).toContain("[Showing lines 1-2000 of 2500. Use offset=2001 to continue]");
  });

  it("rejects an offset past the end of a newline-terminated file", async () => {
    const path = file("three-offset.txt", "a\nb\nc\n");
    await expect(read({ path, offset: 4 })).rejects.toThrow(
      "Offset 4 is beyond end of file (3 lines total)",
    );
  });

  it("still counts a final line that has no trailing newline", async () => {
    const path = file("no-newline.txt", "a\nb\nc");
    expect(await read({ path, offset: 2, limit: 1 })).toBe(
      "b\n\n[1 more lines in file. Use offset=3 to continue]",
    );
    expect(await read({ path, offset: 3, limit: 1 })).toBe("c");
  });

  it("keeps an empty file readable", async () => {
    const path = file("empty.txt", "");
    expect(await read({ path })).toBe("");
  });
});
