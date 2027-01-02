import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Executor } from "../../executors/interface.js";
import { createWriteTool } from "../sandbox.js";

describe("sandbox write output", () => {
  let directory: string;
  const executor = {
    isReady: () => true,
    exec: async (command: string) => {
      const result = spawnSync("/bin/bash", ["-c", command], { encoding: "utf8", timeout: 5_000 });
      return { stdout: result.stdout, stderr: result.stderr, code: result.status ?? 1 };
    },
  } as unknown as Executor;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "sandbox-write-"));
  });

  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it.each([
    ["plain text", "hello\n", 6],
    ["accents, CJK and emoji", "é 日本 😀", 14],
    ["an empty file", "", 0],
  ])("reports the size the file has on disk for %s", async (_, content, size) => {
    const path = join(directory, "notes", "out.txt");

    const result = await createWriteTool(executor).execute("write", {
      label: "Write notes",
      path,
      content,
    });

    expect(statSync(path).size).toBe(size);
    expect(result.content).toEqual([
      { type: "text", text: `Successfully wrote ${size} bytes to ${path}` },
    ]);
  });
});
