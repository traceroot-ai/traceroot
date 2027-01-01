import { describe, expect, it, vi } from "vitest";
import type { Executor } from "../../executors/interface.js";
import { createBashTool } from "../sandbox.js";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "../truncate.js";

async function bash(stdout: string): Promise<string> {
  const executor = {
    isReady: () => true,
    exec: vi.fn(async () => ({ stdout, stderr: "", code: 0 })),
  } as unknown as Executor;
  const result = await createBashTool(executor).execute("bash", {
    label: "Print",
    command: "cat out",
  });
  return (result.content[0] as { text: string }).text;
}

const numbered = (count: number) => Array.from({ length: count }, (_, i) => `line-${i + 1}`);

describe("sandbox bash output", () => {
  it.each(["", "\n"])(
    "keeps the end of an oversized last line, with final newline %j",
    async (newline) => {
      const start = "a".repeat(DEFAULT_MAX_BYTES);
      const end = "z".repeat(DEFAULT_MAX_BYTES);
      expect(await bash(start + end + newline)).toBe(
        `${end}\n\n[Showing last 50.0KB of line 1 (line is 100.0KB).]`,
      );
    },
  );

  it("does not count the final newline as a byte at the byte limit", async () => {
    const content = "x".repeat(DEFAULT_MAX_BYTES) + "\n";
    expect(await bash(content)).toBe(content);
  });

  it("does not count the final newline as a line at the line limit", async () => {
    const content = numbered(DEFAULT_MAX_LINES).join("\n") + "\n";
    expect(await bash(content)).toBe(content);
  });

  it("keeps a full limit of lines from newline-terminated output", async () => {
    const lines = numbered(DEFAULT_MAX_LINES + 1);
    const output = await bash(lines.join("\n") + "\n");
    expect(output).toBe(
      `${lines.slice(1).join("\n")}\n\n[Showing lines 2-${lines.length} of ${lines.length}.]`,
    );
  });
});
