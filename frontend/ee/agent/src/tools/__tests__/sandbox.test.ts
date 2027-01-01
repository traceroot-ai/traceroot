import { describe, expect, it, vi } from "vitest";
import type { Executor, ExecResult } from "../../executors/interface.js";
import { createWriteTool } from "../sandbox.js";

function makeExecutor(execImpl?: (command: string) => Promise<ExecResult> | ExecResult) {
  const commands: string[] = [];
  const executor: Executor = {
    init: vi.fn(async () => {}),
    isReady: () => true,
    getWorkspacePath: () => "/workspace",
    exec: vi.fn(async (command: string) => {
      commands.push(command);
      if (execImpl) {
        return await execImpl(command);
      }
      return { stdout: "", stderr: "", code: 0 };
    }),
    writeFile: vi.fn(async () => {}),
    readFile: vi.fn(async () => ""),
    destroy: vi.fn(async () => {}),
    hasNativeGit: () => true,
    cloneRepo: vi.fn(async () => {}),
  };
  return { executor, commands };
}

describe("createWriteTool", () => {
  it("uses '/' as the parent directory for root-level paths instead of an empty string", async () => {
    const { executor, commands } = makeExecutor((cmd) => {
      if (cmd.includes("mkdir -p ''")) {
        return {
          stdout: "",
          stderr: "mkdir: cannot create directory '': No such file or directory",
          code: 1,
        };
      }
      return { stdout: "", stderr: "", code: 0 };
    });
    const tool = createWriteTool(executor);

    const result = await tool.execute("call_1", {
      label: "Write root file",
      path: "/notes.txt",
      content: "hello",
    });

    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain("mkdir -p '/'");
    expect(commands[0]).not.toContain("mkdir -p ''");
    expect(result.content).toEqual([
      { type: "text", text: "Successfully wrote 5 bytes to /notes.txt" },
    ]);
  });

  it("uses '/' as the parent directory for root-level paths with leading repeated slashes", async () => {
    const { executor, commands } = makeExecutor();
    const tool = createWriteTool(executor);

    await tool.execute("call_2", {
      label: "Write root file",
      path: "///notes.txt",
      content: "hi",
    });

    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain("mkdir -p '/'");
  });

  it("preserves nested directory creation and relative paths", async () => {
    const { executor, commands } = makeExecutor();
    const tool = createWriteTool(executor);

    await tool.execute("call_3", {
      label: "Write nested file",
      path: "/workspace/notes/summary.md",
      content: "ok",
    });
    await tool.execute("call_4", {
      label: "Write relative file",
      path: "summary.md",
      content: "ok",
    });

    expect(commands[0]).toContain("mkdir -p '/workspace/notes'");
    expect(commands[1]).toContain("mkdir -p '.'");
  });

  it("escapes single quotes in path and content", async () => {
    const { executor, commands } = makeExecutor();
    const tool = createWriteTool(executor);

    await tool.execute("call_5", {
      label: "Write quoted",
      path: "/workspace/it's.txt",
      content: "don't panic",
    });

    expect(commands[0]).toBe(
      "mkdir -p '/workspace' && printf '%s' 'don'\\''t panic' > '/workspace/it'\\''s.txt'",
    );
  });

  it("reports UTF-8 byte count rather than UTF-16 code-unit length", async () => {
    const { executor } = makeExecutor();
    const tool = createWriteTool(executor);
    const content = "你好🚀"; // 4 UTF-16 code units, 10 UTF-8 bytes

    const result = await tool.execute("call_6", {
      label: "Write multibyte text",
      path: "/workspace/utf8.txt",
      content,
    });

    expect(result.content).toEqual([
      { type: "text", text: "Successfully wrote 10 bytes to /workspace/utf8.txt" },
    ]);
  });

  it("initializes the executor when not ready and throws on non-zero exit", async () => {
    const { executor } = makeExecutor(() => ({
      stdout: "",
      stderr: "permission denied",
      code: 1,
    }));
    executor.isReady = () => false;
    const tool = createWriteTool(executor);

    await expect(
      tool.execute("call_7", {
        label: "Write failing file",
        path: "/workspace/fail.txt",
        content: "x",
      }),
    ).rejects.toThrow("permission denied");
    expect(executor.init).toHaveBeenCalledTimes(1);
  });
});
