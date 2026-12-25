import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Executor, ExecResult } from "../../executors/interface.js";
import { createReadTool } from "../sandbox.js";
import { DEFAULT_MAX_BYTES } from "../truncate.js";

describe("sandbox read output", () => {
  let directory: string;
  let file: string;
  const run = (command: string): ExecResult => {
    const result = spawnSync("/bin/bash", ["-c", command], {
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      encoding: "utf8",
      timeout: 5_000,
    });
    if (result.error) throw result.error;
    return { stdout: result.stdout, stderr: result.stderr, code: result.status ?? 1 };
  };
  let execute: ReturnType<typeof vi.fn>;
  let executor: Executor;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "sandbox-read-"));
    file = join(directory, "spans.jsonl");
    execute = vi.fn(async (command: string) => run(command));
    executor = { isReady: () => true, exec: execute } as unknown as Executor;
  });

  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  async function read(params: Record<string, unknown> = {}) {
    const result = await createReadTool(executor).execute("read", {
      label: "Read spans",
      path: file,
      ...params,
    });
    return (result.content[0] as { text: string }).text;
  }

  it("reads the beginning of a large trace while bounding remote output", async () => {
    writeFileSync(
      file,
      Array.from({ length: 3_000 }, (_, i) =>
        JSON.stringify({ n: i + 1, text: "x".repeat(1_000) }),
      ).join("\n") + "\n",
    );
    const output = await read();
    expect(output).toMatch(/^\{"n":1,/);
    expect(output).toMatch(/Showing lines 1-\d+ of 3000/);
    expect(Buffer.byteLength(output)).toBeLessThan(DEFAULT_MAX_BYTES + 300);
    expect(Buffer.byteLength(run(execute.mock.calls[1][0]).stdout)).toBeLessThanOrEqual(
      DEFAULT_MAX_BYTES + 4,
    );
  });

  it("keeps offset and user limit aligned with the real file", async () => {
    writeFileSync(file, Array.from({ length: 3_000 }, (_, i) => `line-${i + 1}`).join("\n"));
    const output = await read({ offset: 1_900, limit: 3 });
    expect(output).toMatch(/^line-1900\nline-1901\nline-1902\n/);
    expect(output).toContain("Use offset=1903 to continue");
  });

  it("bounds an oversized first line and handles the intentional closed pipe", async () => {
    writeFileSync(file, "x".repeat(400_000) + "\nsecond line\n");
    expect(await read()).toMatch(/^\[Line 1 exceeds 50.0KB limit/);
  });

  it("keeps UTF-8 text at complete line boundaries", async () => {
    writeFileSync(file, ("界".repeat(200) + "\n").repeat(300));
    const output = await read();
    expect(output).toMatch(/^界/);
    expect(output).not.toContain("\uFFFD");
    expect(output).toContain("Use offset=");
  });

  it.each(
    ["é", "界", "😀"].flatMap((character) => [undefined, 1].map((limit) => ({ character, limit }))),
  )("detects overflow with toolbox UTF-8 EOF decoding: %j", async ({ character, limit }) => {
    writeFileSync(file, "a".repeat(DEFAULT_MAX_BYTES - 1) + character + "remaining");
    execute.mockImplementation(async (command: string) => {
      const result = spawnSync("/bin/bash", ["-c", command], {
        env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
        timeout: 5_000,
      });
      if (result.error) throw result.error;
      // Toolbox text logs omit an incomplete trailing UTF-8 character.
      return {
        stdout: new TextDecoder().decode(result.stdout, { stream: true }),
        stderr: result.stderr.toString(),
        code: result.status ?? 1,
      };
    });
    expect(await read(limit === undefined ? {} : { limit })).toMatch(/^\[Line 1 exceeds/);
  });

  it("treats shell punctuation in filenames literally", async () => {
    file = join(directory, "quote'$(touch injected);.txt");
    writeFileSync(file, "literal filename");
    expect(await read()).toBe("literal filename");
    expect(existsSync(join(directory, "injected"))).toBe(false);
  });

  it.each(["one", "one\n", "one\ntwo", "one\ntwo\n", "界"])(
    "preserves file content and its final newline: %j",
    async (content) => {
      writeFileSync(file, content);
      expect(await read()).toBe(content);
    },
  );

  it("reports a read failure after the line count instead of a successful empty read", async () => {
    writeFileSync(file, "before deletion\n");
    execute.mockImplementationOnce(async (command: string) => {
      const result = run(command);
      rmSync(file);
      return result;
    });
    await expect(read()).rejects.toThrow(/No such file|cannot open/);
  });

  it("rejects missing provider output rather than inventing line numbers", async () => {
    execute.mockResolvedValueOnce({ code: 0, stdout: "3000\n", stderr: "" });
    execute.mockResolvedValueOnce({
      code: 0,
      stdout: "middle of file",
      stderr: "",
      truncatedHead: true,
    });
    await expect(read()).rejects.toThrow(/line offsets cannot be trusted/);
    expect(execute.mock.calls[1][1].signal).toBeInstanceOf(AbortSignal);
  });

  it.each([0, -1, 1.5, Infinity, NaN])("rejects invalid read ranges: %s", async (value) => {
    await expect(read({ offset: value })).rejects.toThrow(/offset must be a positive integer/);
    await expect(read({ limit: value })).rejects.toThrow(/limit must be a positive integer/);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("sandbox read line counts", () => {
  let directory: string;
  const run = (command: string): ExecResult => {
    const result = spawnSync("/bin/bash", ["-c", command], {
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      encoding: "utf8",
      timeout: 5_000,
    });
    if (result.error) throw result.error;
    return { stdout: result.stdout, stderr: result.stderr, code: result.status ?? 1 };
  };
  const executor = {
    isReady: () => true,
    exec: async (command: string) => run(command),
  } as unknown as Executor;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "sandbox-read-lines-"));
  });

  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  function file(name: string, content: string): string {
    const path = join(directory, name);
    writeFileSync(path, content);
    return path;
  }

  async function read(params: Record<string, unknown>) {
    const result = await createReadTool(executor).execute("read", { label: "Read", ...params });
    return (result.content[0] as { text: string }).text;
  }

  it("does not report an extra line after the last line of a newline-terminated file", async () => {
    const path = file("three.txt", "a\nb\nc\n");
    expect(await read({ path, offset: 3, limit: 1 })).toBe("c");
    expect(await read({ path, limit: 3 })).toBe("a\nb\nc");
  });

  it("reports the real total when a long newline-terminated file is truncated", async () => {
    const content = Array.from({ length: 2500 }, (_, i) => "line" + (i + 1)).join("\n") + "\n";
    const path = file("many.txt", content);
    expect(await read({ path })).toContain(
      "[Showing lines 1-2000 of 2500. Use offset=2001 to continue]",
    );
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
