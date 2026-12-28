/**
 * The per-case limits `runAdapterCase` puts on the adapter: `timeout -s KILL`
 * for time, the size of its output, and `ulimit -f` for any one file it writes.
 *
 * Runs on the host shell. The host has no GNU `timeout`, so a stand-in with
 * the same arguments, exit status (137 after SIGKILL) and `-v` message is put
 * first on PATH.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAdapterCase } from "../bridge.js";
import { LocalTestExecutor } from "./local-executor.js";

const TIMEOUT_STAND_IN = `#!${process.execPath}
const { spawn } = require("node:child_process");
const [, , , , , seconds, command, ...args] = process.argv; // timeout -v -s KILL <seconds> cmd...
const child = spawn(command, args, { stdio: "inherit" });
let killed = false;
const timer = setTimeout(() => {
  killed = true;
  process.stderr.write("timeout: sending signal KILL to command 'sh'\\n");
  child.kill("SIGKILL");
}, Number(seconds) * 1000);
child.on("exit", (code, signal) => {
  clearTimeout(timer);
  if (killed) process.exit(137);
  process.exit(signal ? 128 + (require("node:os").constants.signals[signal] || 0) : code);
});
`;

let root: string;
let workdir: string;
let executor: LocalTestExecutor;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "repair-limits-"));
  workdir = join(root, "workspace");
  mkdirSync(workdir);
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "timeout"), TIMEOUT_STAND_IN);
  chmodSync(join(bin, "timeout"), 0o755);
  executor = new LocalTestExecutor();
  const exec = executor.exec.bind(executor);
  executor.exec = (command, options) =>
    exec(command, { ...options, env: { ...options?.env, PATH: `${bin}:${process.env.PATH}` } });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function run(body: string, limits: { timeoutSec?: number; maxOutputBytes?: number }) {
  writeFileSync(join(workdir, "adapter.cjs"), body);
  return runAdapterCase(
    executor,
    {},
    {
      workdir,
      entry: "adapter.cjs",
      scratchDir: join(root, "scratch"),
      ...limits,
    },
  );
}

describe("adapter limits", () => {
  it("kills an adapter that runs past the case time limit and reports a timeout", async () => {
    const started = Date.now();
    const answer = await run("setInterval(() => {}, 1000);", { timeoutSec: 1 });
    expect(answer).toMatchObject({ ok: false, reason: "timeout" });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it.each([124, 137, 153])(
    "reports an adapter that exits %i itself as its own exit, not a timeout or oversized output",
    async (code) => {
      const answer = await run(`process.stdout.write("{}"); process.exit(${code});`, {
        timeoutSec: 5,
        maxOutputBytes: 1000,
      });
      expect(answer).toMatchObject({
        ok: false,
        reason: "exit",
        error: `The adapter exited with ${code}`,
      });
    },
  );

  it("does not stop an adapter that finishes within the limit", async () => {
    const answer = await run(
      "setTimeout(() => process.stdout.write(JSON.stringify({ ok: 1 })), 200);",
      { timeoutSec: 5 },
    );
    expect(answer).toMatchObject({ ok: true, output: { ok: 1 } });
  });

  it.each([
    ["ends well", ""],
    ["then fails", "process.exit(1);"],
    ["then never finishes", "setInterval(() => {}, 1000);"],
  ])("reports output over the limit as oversized when the adapter %s", async (_label, then) => {
    const answer = await run(`require("fs").writeSync(1, Buffer.alloc(65536, 0x31)); ${then}`, {
      maxOutputBytes: 1000,
      timeoutSec: 1,
    });
    expect(answer).toEqual({
      ok: false,
      reason: "oversized",
      error: "The adapter wrote more than 1000 bytes",
    });
  });

  it("lets the adapter write other files larger than its output may be", async () => {
    const answer = await run(
      'require("fs").writeFileSync("cache.bin", Buffer.alloc(5 * 1024 * 1024)); process.stdout.write("{}");',
      {},
    );
    expect(answer).toMatchObject({ ok: true, output: {} });
  });

  it("still limits the size of any one file", async () => {
    // Growing an empty file past the limit fails without using any disk.
    const answer = await run(
      `const fs = require("fs"); fs.writeFileSync("big", "");
       let code = null; try { fs.truncateSync("big", 1024 ** 3); } catch (error) { code = error.code; }
       process.stdout.write(JSON.stringify({ code }));`,
      {},
    );
    expect(answer).toMatchObject({ ok: true, output: { code: "EFBIG" } });
  });
});
