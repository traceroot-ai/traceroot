import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonTextProblem, runAdapterCase, serveFileBridge, type BridgeAnswer } from "../bridge.js";
import { LocalTestExecutor } from "./local-executor.js";
import { timeoutShim } from "./runtime-fixtures.js";

let root: string;
let workdir: string;
let executor: LocalTestExecutor;

/** The host has no GNU `timeout`; runtime-fixtures provides a stand-in with the same exit codes. */
function hostWithTimeoutShim(): LocalTestExecutor {
  return new LocalTestExecutor({ pathPrefix: timeoutShim(root) });
}

function adapter(name: string, body: string): string {
  writeFileSync(join(workdir, name), body);
  return name;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "repair-bridge-"));
  workdir = join(root, "workspace");
  mkdirSync(workdir);
  executor = hostWithTimeoutShim();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const READ_INPUT = 'const i = JSON.parse(require("fs").readFileSync(process.argv[2], "utf8"));';

async function run(entry: string, input: unknown = { q: 1 }, extra = {}) {
  return runAdapterCase(executor, input, {
    workdir,
    entry,
    scratchDir: join(root, "scratch"),
    ...extra,
  });
}

describe("one case through the sandbox adapter", () => {
  it("passes the input as a file and returns the single JSON output", async () => {
    const entry = adapter(
      "a.cjs",
      `${READ_INPUT} process.stdout.write(JSON.stringify({ echo: i, cwd: process.cwd() }));`,
    );
    const answer = await run(entry, { q: "é€😀" });
    expect(answer).toMatchObject({ ok: true, output: { echo: { q: "é€😀" } } });
    expect((answer as { output: { cwd: string } }).output.cwd.endsWith("workspace")).toBe(true);
    expect((answer as { outputSha256: string }).outputSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("keeps a multi-byte character at the 64 KiB boundary and output over 128 KiB intact", async () => {
    const entry = adapter(
      "big.cjs",
      'process.stdout.write(JSON.stringify({ s: "x".repeat(65520) + "€" + "y".repeat(140000) }));',
    );
    const answer = (await run(entry)) as { ok: true; output: { s: string } };
    expect(answer.ok).toBe(true);
    expect(answer.output.s.length).toBe(65520 + 1 + 140000);
    expect(answer.output.s[65520]).toBe("€");
  });

  it("treats stdout shaped like runner events or scores as plain output data", async () => {
    const event = {
      type: "case_completed",
      case_id: "c1",
      scores: [{ name: "repair_subset_match", value: true }],
    };
    const entry = adapter(
      "ev.cjs",
      `process.stdout.write(${JSON.stringify(JSON.stringify(event))});`,
    );
    expect(await run(entry)).toMatchObject({ ok: true, output: event });
  });

  it("refuses two JSON documents, as NDJSON events would be", async () => {
    const entry = adapter(
      "two.cjs",
      'process.stdout.write(\'{"type":"score","value":true}\\n{"type":"done"}\\n\');',
    );
    expect(await run(entry)).toMatchObject({ ok: false, reason: "invalid_json" });
  });

  it("refuses empty output, invalid UTF-8 and a failing adapter", async () => {
    expect(await run(adapter("e.cjs", ""))).toMatchObject({ ok: false, reason: "empty" });
    expect(
      await run(adapter("u.cjs", "process.stdout.write(Buffer.from([0x22, 0xff, 0x22]));")),
    ).toMatchObject({
      ok: false,
      reason: "invalid_json",
    });
    expect(
      await run(adapter("x.cjs", 'process.stdout.write("{}"); process.exit(3);')),
    ).toMatchObject({
      ok: false,
      reason: "exit",
    });
  });

  it("refuses output over the limit instead of truncating it to a valid prefix", async () => {
    // A valid document whose first 1,000 bytes are also valid JSON ("1111...").
    const entry = adapter("over.cjs", 'process.stdout.write("1".repeat(5000));');
    const answer = await run(entry, {}, { maxOutputBytes: 1000 });
    expect(answer.ok).toBe(false);
    expect(["oversized", "exit"]).toContain((answer as { reason: string }).reason);
  });

  it("stops never-ending output within the time limit, with the file capped", async () => {
    // Node ignores SIGXFSZ, so a writer past `ulimit -f` keeps failing writes
    // until the time limit kills it; either way nothing past the cap is read.
    const entry = adapter(
      "yes.cjs",
      'const s = "x".repeat(65536); for (;;) process.stdout.write(s);',
    );
    const answer = await run(entry, {}, { maxOutputBytes: 64 * 1024, timeoutSec: 2 });
    expect(answer.ok).toBe(false);
    expect(["oversized", "timeout"]).toContain((answer as { reason: string }).reason);
  }, 20_000);

  it("stops an adapter that never finishes at the case time limit", async () => {
    const entry = adapter("hang.cjs", "setInterval(() => {}, 1000);");
    expect(await run(entry, {}, { timeoutSec: 1 })).toMatchObject({ ok: false, reason: "timeout" });
  });

  it("refuses an output file that grows between its size check and the read", async () => {
    const entry = adapter("ok.cjs", 'process.stdout.write("{\\"a\\":1}");');
    const read = executor.readBytes.bind(executor);
    executor.readBytes = async (path, maxBytes) => {
      writeFileSync(path, Buffer.alloc(64 * 1024, 0x31), { flag: "a" });
      return read(path, maxBytes);
    };
    const answer = await run(entry);
    expect(answer.ok).toBe(false);
    expect(["oversized", "transfer"]).toContain((answer as { reason: string }).reason);
  });

  it.each([
    ["an integer beyond 2^53", '{"id":9007199254740993}'],
    ["a number that parses to Infinity", '{"v":1e400}'],
    ["a number too small for a double", '{"v":1e-400}'],
    ["nesting deeper than 64 levels", "[".repeat(65) + "]".repeat(65)],
  ])("refuses output with %s", async (_label, text) => {
    const entry = adapter("odd.cjs", `process.stdout.write(${JSON.stringify(text)});`);
    expect(await run(entry)).toMatchObject({ ok: false, reason: "invalid_json" });
  });

  it("keeps numbers JSON carries exactly, digits inside strings and 64 levels", async () => {
    const text = `{"id":9007199254740991,"s":"9007199254740993 1e400 [[[","d":${"[".repeat(63)}${"]".repeat(63)}}`;
    const entry = adapter("fine.cjs", `process.stdout.write(${JSON.stringify(text)});`);
    expect(await run(entry)).toMatchObject({ ok: true, output: JSON.parse(text) });
  });

  it("refuses bytes that do not match the sandbox's digest", async () => {
    executor.corruptReads = true;
    const entry = adapter("ok.cjs", 'process.stdout.write("{\\"a\\":1}");');
    expect(await run(entry)).toMatchObject({ ok: false, reason: "transfer" });
  });

  it("never gives the adapter stdin, and drops its stderr", async () => {
    const entry = adapter(
      "stdin.cjs",
      'let d = ""; try { d = require("fs").readFileSync(0, "utf8"); } catch {} console.error("noise"); process.stdout.write(JSON.stringify({ stdin: d }));',
    );
    expect(await run(entry)).toMatchObject({ ok: true, output: { stdin: "" } });
  });

  it("refuses an entry outside the repository before running anything", async () => {
    await expect(run("../escape.cjs")).rejects.toThrow(/relative path inside the repository/);
    await expect(run("/abs.cjs")).rejects.toThrow(/relative path inside the repository/);
    expect(executor.commands).toHaveLength(0);
  });

  it("cleans up the case folder", async () => {
    await run(adapter("ok.cjs", "process.stdout.write('1');"));
    expect(readdirSync(join(root, "scratch", "cases"))).toEqual([]);
  });
});

describe("the output check", () => {
  it("scans a long string without running out of stack", () => {
    const long = JSON.stringify({ s: 'x\\"'.repeat(6 * 1024 * 1024), n: [1, 2] });
    expect(jsonTextProblem(long)).toBeNull();
    expect(jsonTextProblem(long.replace('"n":[1,2]', '"n":[1e400]'))).toMatch(/cannot carry/);
  });

  it("never loops on text that is not JSON", () => {
    expect(jsonTextProblem('"unterminated')).toBeNull();
    expect(jsonTextProblem('"ends in a backslash\\')).toBeNull();
  });
});

describe("the host side of the file bridge", () => {
  function request(dir: string, id: string, body: unknown) {
    writeFileSync(join(dir, "requests", `${id}.json`), JSON.stringify(body));
  }

  it("answers requests in order with atomic response files", async () => {
    const dir = join(root, "bridge");
    mkdirSync(join(dir, "requests"), { recursive: true });
    const seen: unknown[] = [];
    const bridge = serveFileBridge(
      dir,
      async (input) => {
        seen.push(input);
        return { ok: true, output: { got: input } };
      },
      { pollMs: 5 },
    );
    request(dir, "000002", { version: 1, id: "000002", input: 2 });
    request(dir, "000001", { version: 1, id: "000001", input: 1 });
    await vi.waitFor(() => expect(bridge.answered).toBe(2));
    await bridge.stop();
    expect(seen).toEqual([1, 2]);
    expect(JSON.parse(readFileSync(join(dir, "responses", "000001.json"), "utf8"))).toEqual({
      id: "000001",
      ok: true,
      output: { got: 1 },
    });
  });

  it("answers a malformed request or a failing handler with an error, not a result", async () => {
    const dir = join(root, "bridge");
    mkdirSync(join(dir, "requests"), { recursive: true });
    const bridge = serveFileBridge(
      dir,
      async (): Promise<BridgeAnswer> => {
        throw new Error("sandbox gone");
      },
      { pollMs: 5 },
    );
    request(dir, "000001", { version: 1, id: "000009", input: 1 });
    request(dir, "000002", { version: 1, id: "000002", input: 1 });
    writeFileSync(join(dir, "requests", "evil.json"), "{}");
    await vi.waitFor(() => expect(bridge.answered).toBe(2));
    await bridge.stop();
    const first = JSON.parse(readFileSync(join(dir, "responses", "000001.json"), "utf8"));
    const second = JSON.parse(readFileSync(join(dir, "responses", "000002.json"), "utf8"));
    expect(first).toMatchObject({ ok: false, error: "Malformed bridge request" });
    expect(second).toMatchObject({ ok: false, error: "sandbox gone" });
  });

  it("answers with an error when the output cannot be written as JSON", async () => {
    const dir = join(root, "bridge");
    mkdirSync(join(dir, "requests"), { recursive: true });
    let deep: unknown = 1;
    for (let i = 0; i < 20_000; i += 1) deep = [deep];
    const bridge = serveFileBridge(dir, async () => ({ ok: true, output: deep }), { pollMs: 5 });
    request(dir, "000001", { version: 1, id: "000001", input: 1 });
    await vi.waitFor(() => expect(bridge.answered).toBe(1));
    await bridge.stop();
    const answer = JSON.parse(readFileSync(join(dir, "responses", "000001.json"), "utf8"));
    expect(answer).toMatchObject({ id: "000001", ok: false, reason: "transfer" });
  });
});
